// Nyx Trawl service worker.
//
// Downloads do NOT need this worker. chrome.downloads is available to the
// content script and that path is tried first, because it is synchronous and
// cannot be defeated by a stale worker.
//
// This stays as the fallback for when the page context lacks the API. The
// worker fetches the image itself rather than accepting bytes: a 20 MB PNG
// becomes a ~27 MB base64 data: URL, and sendMessage either stalls forever or
// blows the size limit. So only a few hundred bytes ever cross the wire.
//
// A blob: URL made in a content script is also unusable here, since it is
// scoped to the page origin; a data: URL built in this context is not.

const LADDER = ['originals', '736x', '564x'];

function swapSize(url, size) {
  const u = new URL(url);
  const parts = u.pathname.split('/');
  const i = parts.findIndex(p => /\d+x/.test(p) || p === 'originals');
  if (i === -1) return null;
  parts[i] = size;
  u.pathname = parts.join('/');
  return u.toString();
}

/** Pinterest 403s the "originals" variant for roughly a third of pins. */
function candidates(url) {
  const out = [url];
  for (const size of LADDER) {
    const v = swapSize(url, size);
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

async function toDataUrl(response) {
  const buf = await response.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${response.headers.get('content-type') || 'image/jpeg'};base64,${btoa(bin)}`;
}

/**
 * Saves via the downloads API using only the relative `filename` path.
 *
 * Deliberately does NOT call setDownloadBehavior. That call is global: it
 * redirects every download the profile makes, including the user's own, and it
 * composes with `filename` — so setting the directory to NyxTrawl/<board> and
 * then passing a filename that already begins with NyxTrawl/<board> nests the
 * folder inside itself.
 */
async function download(url, filename) {
  return new Promise(resolve => {
    chrome.downloads.download(
      { url, filename, conflictAction: 'uniquify' },
      id => {
        const err = chrome.runtime.lastError;
        if (err) { resolve({ ok: false, error: err.message }); return; }
        chrome.downloads.search({ id }, items => {
          const it = items && items[0];
          resolve({
            ok: true,
            id,
            path: it ? it.filename : filename,
            bytes: it ? it.fileSize : -1
          });
        });
      }
    );
  });
}

const PROBE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Writes a real file and reads the path Chrome actually used. */
async function probe() {
  const path = 'NyxTrawl/_selftest/probe.png';
  const saved = await download(PROBE_PNG, path);
  if (!saved.ok) return { ...saved, stage: 'download' };

  await new Promise(r => setTimeout(r, 400));
  const found = await new Promise(resolve => {
    chrome.downloads.search({ id: saved.id }, items => resolve(items && items[0]));
  });
  const actual = found ? found.filename : saved.path;
  return {
    ok: true,
    via: 'worker',
    stage: 'done',
    path: actual,
    inFolder: /NyxTrawl[\\/]/.test(actual || ''),
    bytes: found ? found.fileSize : -1
  };
}

chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
  if (req?.action === 'openOptions') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return;
  }

  if (req?.action === 'ping') {
    sendResponse({
      ok: true,
      hasDownloads: typeof chrome.downloads?.download === 'function'
    });
    return;
  }

  if (req?.action === 'selfTest') {
    probe().then(sendResponse);
    return true;
  }

  // Fetch in the worker and encode here. Small message, big file.
  if (req?.action === 'saveUrl') {
    (async () => {
      let last = 'no size variant responded';
      for (const cand of candidates(req.url)) {
        try {
          const res = await fetch(cand, { referrerPolicy: 'no-referrer' });
          if (!res.ok) { last = `HTTP ${res.status}`; continue; }
          const type = res.headers.get('content-type') || '';
          if (!type.startsWith('image/')) { last = `not an image (${type})`; continue; }
          const dataUrl = await toDataUrl(res);
          const out = await download(dataUrl, req.path);
          if (out.ok) return sendResponse({ ...out, via: 'worker', used: cand === req.url });
          last = out.error;
        } catch (e) {
          last = e.message;
        }
      }
      sendResponse({ ok: false, error: last });
    })();
    return true;
  }

  // Small files with no source URL (CSV, JSON) come across as a data: URL.
  // Bounded: anything large must go through saveUrl, because a huge message
  // is what stalls the queue.
  if (req?.action === 'saveBlob') {
    if (typeof req.dataUrl !== 'string' || !req.dataUrl.startsWith('data:')) {
      sendResponse({ ok: false, error: 'expected a data: URL' });
      return;
    }
    if (req.dataUrl.length > 3 * 1024 * 1024) {
      sendResponse({ ok: false, error: 'too large for the message channel' });
      return;
    }
    (async () => {
      const out = await download(req.dataUrl, req.path);
      sendResponse(out);
    })();
    return true;
  }
});

chrome.runtime.onInstalled.addListener(details => {
  chrome.storage.local.get(['maxSelection'], vals => {
    if (vals.maxSelection === undefined) {
      chrome.storage.local.set({ maxSelection: 500 });
    }
  });

  // Earlier builds shipped with PNG selected by default and wrote it to storage
  // the first time the options page was saved. A stored value always beats the
  // built-in default, so without this the user keeps getting PNG forever and no
  // amount of editing the defaults will change it.
  if (details.reason === 'update') {
    chrome.storage.local.get(['outputFormat', 'concurrency', 'upscaleTo'], vals => {
      const patch = {};
      // Both PNG and JPEG were defaults in earlier builds, and a value written
      // to storage outranks whatever the current default says. Migrate both, so
      // the profile actually gets WebP instead of being pinned to a format the
      // user never chose.
      if (vals.outputFormat === 'image/png' || vals.outputFormat === 'image/jpeg') {
        patch.outputFormat = 'image/webp';
      }
      // Same problem, worse effect: the old default of 6 was silently capped at
      // 4 lanes, and a stored 6 keeps beating the new default of 12. Raise it
      // so the speedup actually reaches anyone who used the extension before.
      if (typeof vals.concurrency === 'number' && vals.concurrency < 12) {
        patch.concurrency = 12;
      }
      // 1600 was the old upscale floor and it is ours, not a user choice, so it
      // is safe to move. Left in place it would outrank the new 800 default and
      // the halving would never reach anyone.
      if (vals.upscaleTo === 1600) patch.upscaleTo = 800;

      if (Object.keys(patch).length) chrome.storage.local.set(patch);
    });
  }
});
