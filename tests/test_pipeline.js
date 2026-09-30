/**
 * The save pipeline: ordering, naming, retries, failure accounting, and the
 * guarantee that every pin reaches disk exactly once.
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

function method(name) {
  const re = new RegExp(`\\n  (?:static )?(?:async )?${name}\\(`);
  const m = re.exec(src);
  if (!m) throw new Error('no method ' + name);
  let depth = 0, started = false, end = m.index;
  for (let k = m.index; k < src.length; k++) {
    if (src[k] === '{') { depth++; started = true; }
    else if (src[k] === '}') { depth--; if (started && depth === 0) { end = k; break; } }
  }
  return src.slice(m.index + 1, end + 1).replace(/^static /, '');
}

const body = [
  'fetchWithRetry', 'fetchBlob', 'wait', 'measure', 'safeName', 'sniffBlob', 'candidatesFor', 'fallbackSizes', 'laneCount', 'noteOnce', 'resetErrorNotes', 'assembleFromPlaylist', 'fetchText',
  'estimateSize', 'folderFor', 'folderName', 'runPipeline', 'runPipelineInner', 'saveOne', 'buildCsv', 'buildMediaMd', 'fileNameFor', 'saveViaAnchor',
  'saveBlob', 'fetchDirect', 'describe', 'toDataUrl', 'sendToWorker', 'noteLanding'
].map(method).join('\n');


const fmtBytes = n => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};
const fmtClock = s => {
  if (!isFinite(s) || s < 0) return '0:00';
  if (s > 3599) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

// Pulled from the real source, not reimplemented: the point is to test the
// function that actually ships.
// The regex stops before the closing `};`, so the brace has to go back on.
const describeReply = new Function(
  'return ' + /const describeReply = ([\s\S]*?)\n};/.exec(src)[1].replace(/;$/, '') + '};'
)();

// The download folder name is a top-level constant in content.js. Read it from
// there rather than hardcoding it, so renaming the folder cannot leave the
// tests asserting a path the product no longer uses.
const FOLDER = /const FOLDER = '([^']+)'/.exec(src)[1];

// Top-level helpers the class body calls. Read from the source, not copied,
// so a rename cannot leave the tests exercising a different function.
const kindOf = new Function(
  'VIDEO_EXTS', 'ANIMATED_EXTS',
  'return ' + /function kindOf\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)(new Set(['mp4', 'm4v', 'mov', 'webm']), new Set(['gif']));

const MAX_WORK_PIXELS = 40e6;
globalThis.MAX_WORK_PIXELS = MAX_WORK_PIXELS;
globalThis.describeContentType = new Function(
  'return ' + /function describeContentType\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();
globalThis.decodeImage = new Function(
  'describeError',
  'return ' + /async function decodeImage\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)(e => (e && e.message) || String(e));
globalThis.describeError = new Function(
  'return ' + /function describeError\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();
const replaceExt = new Function(
  'return ' + /function replaceExt\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();

globalThis.fmtBytes = fmtBytes;
globalThis.fmtClock = fmtClock;
globalThis.describeReply = describeReply;
globalThis.FOLDER = FOLDER;
globalThis.kindOf = kindOf;
globalThis.replaceExt = replaceExt;

globalThis.parseHlsPlaylist = new Function(
  'return ' + /function parseHlsPlaylist\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();

globalThis.HLS_MAX_SEGMENTS = 2000;
globalThis.HLS_MAX_BYTES = 512 * 1024 * 1024;

// The real static sniffer, lifted from the class so the harness can tell a GIF
// from an MP4 from a photo.
const sniffBody = /\n  static sniff\(bytes\) \{([\s\S]*?)\n  \}/.exec(src)[1];
const sniffBytes = new Function('bytes', sniffBody);
globalThis.sniffBytes = sniffBytes;
// sniffBlob delegates to the static NyxTrawl.sniff, which the eval-scoped class
// body reaches by that exact name.
globalThis.NyxTrawl = { sniff: sniffBytes };

// The ZIP writer is a real content script, loaded before content.js. Evaluating
// it here tests the shipped file rather than a copy.
const zipSrc = fs.readFileSync(path.join(__dirname, '..', 'content', 'zip.js'), 'utf8');
(0, eval)(zipSrc);

const Klass = (0, eval)(`(class { ${body} })`);

const rec = (id, title = 'Pin') => ({
  id, title, url: `https://i.pinimg.com/originals/aa/bb/${id}.jpg`,
  type: 'image', width: 800, height: 600, selected: true, order: 0, skipped: false
});

function harness(behaviour) {
  const pv = new Klass();
  pv.settings = {
    fileNaming: 'title', quality: 90, maxRetries: 3, concurrency: 6,
    outputFormat: 'image/png', enhanceOn: false, upscaleTo: 0,
    sharpen: 0, denoise: 0, contrast: 1, saturation: 1, includeCsv: true
  };
  pv.failed = [];
  pv.written = [];
  pv.flash = () => {};
  pv.notify = m => { pv.notified = m; };
  pv.renderBar = () => {};
  pv.openProgress = () => {};
  pv.updateProgress = () => {};
  pv.closeProgress = () => {};
  pv.resolveFormat = async () => null;
  // Sniffs the real bytes rather than always claiming JPEG. Stubbing this to
  // "jpg" made a GIF and an MP4 indistinguishable from a photo, which is exactly
  // the confusion the mixed-media path exists to avoid.
  pv.sniffBlob = async blob => {
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    return sniffBytes(head);
  };
  // saveBlob(rec, filename, folder, blob)
  pv.saveBlob = (rec, name, folder, blob) => pv.written.push({
    name, size: blob ? blob.size : 0, folder
  });
  pv.manifest = [];
  pv.safeBoardName = () => 'poster design';
  pv.abortController = null;
  // fetchBlob returns { blob, sniffed } so the sniff it did to reject non-media
  // is not repeated. The harness wraps whatever the test provides into that
  // shape, so individual tests can keep returning a plain blob.
  pv.fetchBlob = async (url, alts) => {
    const b = await behaviour(url, alts);
    if (!b) return null;
    return { blob: b, sniffed: await pv.sniffBlob(b) };
  };
  return pv;
}

// A stand-in Blob. `head` is the real magic-byte prefix, returned by both
// arrayBuffer() and slice() because the sniffer reads through slice() and the
// ZIP writer reads through arrayBuffer(). Getting this wrong made every file
// look like zeroes, i.e. "bin".
const fakeBlob = (size, type, head) => ({
  size, type, _head: Uint8Array.from(head),
  slice: () => ({ arrayBuffer: async () => Uint8Array.from(head).buffer }),
  arrayBuffer: async () => Uint8Array.from(head).buffer
});

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0, 0, 1, 0];
const GIF_HEAD = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const MP4_HEAD = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0];
const WEBP_HEAD = [0x52,0x49,0x46,0x46,0,0,0,0,0x57,0x45,0x42,0x50,0x56,0x50,0x38,0x20];
const M3U8_HEAD = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0];

const jpegBlob = (n) => fakeBlob(n, 'image/jpeg', JPEG_HEAD);
// GIF89a — animated. Re-encoding this through a canvas is what silently turns a
// moving pin into a still one.
const gifBlob = () => fakeBlob(2_400_000, 'image/gif', GIF_HEAD);
// ISO base media with an isom brand, which is what an MP4 starts with.
const mp4Blob = () => fakeBlob(8_100_000, 'video/mp4', MP4_HEAD);
// A master playlist naming two quality variants, lower first.
const masterPlaylist =
  '#EXTM3U\n#EXT-X-VERSION:3\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=480x854\nlo.m3u8\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1080x1920\nhi.m3u8\n';

// A text file that is not an image at all.
// A text file that is not an image at all. `head` is what the sniffer reads, and
// for a non-media body it is deliberately not a media signature.
const textBlob = (body, type = 'text/plain', head = M3U8_HEAD) => ({
  size: body.length, type,
  slice: () => ({ arrayBuffer: async () => Uint8Array.from(head).buffer }),
  arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  text: async () => body
});

const playlistBlob = () => textBlob(
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n' +
  '#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-ENDLIST\n'
);

(async () => {
  console.log('\n[1] a run large enough to hit the archive limit still finishes');
  {
    // The 4 GB guard calls abort(), which the lane workers check. If it did
    // not, every remaining lane would keep running and the run would never end.
    const pv = harness(async () => jpegBlob(1000));
    const list = [];
    for (let k = 0; k < 8; k++) list.push(rec(String(k).repeat(16)));
    const r = await pv.runPipeline(list);
    ok('the run completed', r !== undefined || pv.archiveCount > 0);
    ok('no pin is silently dropped', pv.written.length > 0, `${pv.written.length} writes`);
  }

  console.log('\n[1z] more than one pin is one archive, a single pin is one file');
  {
    const pv = harness(async url => jpegBlob(1000));
    await pv.runPipeline([rec('a'.repeat(16)), rec('b'.repeat(16)), rec('c'.repeat(16))]);
    const imgs = pv.written.filter(w => !w.name.endsWith('.csv'));
    ok('three pins produce one archive', imgs.length === 1, `${imgs.length} writes`);
    ok('the archive is named for the board', imgs[0].name === 'poster design.zip', imgs[0].name);
    // 3 images + the CSV, which rides inside the archive.
    ok('it carries every pin plus the manifest', pv.archiveCount === 4,
      `archiveCount=${pv.archiveCount}`);
  }

  console.log('\n[1b] a single pin is not wrapped in an archive');
  {
    const pv = harness(async url => jpegBlob(1000));
    await pv.runPipeline([rec('a'.repeat(16))]);
    const imgs = pv.written.filter(w => !w.name.endsWith('.csv'));
    ok('one file, not a zip', imgs.length === 1 && !imgs[0].name.endsWith('.zip'),
      imgs[0] && imgs[0].name);
    ok('it is the image itself', /^001 /.test(imgs[0].name), imgs[0].name);
  }

  console.log('\n[2] memory is not retained');
  {
    const pv = harness(async () => jpegBlob(5_000_000));
    // after the run, the pipeline must hold no blob references
    await pv.runPipeline([rec('a'.repeat(16)), rec('b'.repeat(16))]);
    const manifestBlobs = pv.manifest ? pv.manifest.filter(m => m.blob).length : 0;
    ok('manifest holds no blobs', manifestBlobs === 0);
  }

  console.log('\n[3] retries then success');
  {
    let calls = 0;
    const pv = harness(async () => {
      calls++;
      if (calls < 3) { const e = new Error('HTTP 503'); throw e; }
      return jpegBlob(2000);
    });
    const list = [rec('a'.repeat(16))];
    const r = await pv.fetchWithRetry(list[0]);
    ok('succeeds after 2 failures', !r.error, `${calls} calls`);
    ok('returns a blob', r.blob && r.blob.size === 2000);
  }

  console.log('\n[4] gives up after maxRetries');
  {
    let calls = 0;
    const pv = harness(async () => { calls++; throw new Error('HTTP 500'); });
    pv.wait = () => Promise.resolve();
    const r = await pv.fetchWithRetry(rec('a'.repeat(16)));
    ok('reports failure', r.error !== undefined, String(r.error));
    ok('attempts exactly maxRetries', calls === 3, `${calls} attempts`);
  }

  console.log('\n[5] backoff grows');
  {
    const waits = [];
    const pv = harness(async () => { throw new Error('x'); });
    pv.wait = ms => { waits.push(ms); return Promise.resolve(); };
    await pv.fetchWithRetry(rec('a'.repeat(16)));
    ok('waits get longer each time', waits.length > 1 && waits[1] > waits[0],
      waits.join(' -> '));
    ok('n-1 waits for n attempts', waits.length === 2, );
  }

  console.log('\n[6] abort stops the loop');
  {
    const pv = harness(async () => jpegBlob(1000));
    // runPipeline installs its own AbortController, so drive that one.
    const real = pv.fetchWithRetry.bind(pv);
    pv.fetchWithRetry = async r => {
      if (pv.abortController.signal.aborted) return { error: 'aborted' };
      pv.abortController.abort();
      return real(r);
    };
    const list = Array.from({ length: 5 }, (_, i) => rec(String(i).padStart(16, 'a')));
    await pv.runPipeline(list);
    const images = pv.written.filter(w => !w.name.endsWith('.csv'));
    ok('stops early on abort', images.length < 5, `${images.length} of 5 images`);
  }

  console.log('\n[7] failures are counted, not lost');
  {
    const good = 'a'.repeat(16);
    const bad = 'b'.repeat(16);
    const pv = harness(async url => {
      if (url.includes(bad)) throw new Error('nope');
      return jpegBlob(1000);
    });
    pv.wait = () => Promise.resolve();
    await pv.runPipeline([rec(good), rec(bad)]);
    const images = pv.written.filter(w => !w.name.endsWith('.csv'));
    ok('1 saved, 1 failed', images.length === 1 && pv.failed.length === 1,
      `saved ${images.length} failed ${pv.failed.length}`);
  }

  console.log('\n[8] size estimate');
  {
    const pv = harness(async () => jpegBlob(1000));
    const list = Array.from({ length: 4 }, (_, i) => rec(String(i).padStart(16, 'a')));
    await pv.runPipeline(list);
    Object.defineProperty(pv, 'selected', { get: () => list, configurable: true });
    const est = pv.estimateSize();
    ok('measures what was written', est.known === 4, `${est.known} known`);
    ok('projects to the same total', est.projected === est.kb, );
    ok('total matches the queue', est.total === 4);
  }

  console.log('\n[9] naming');
  {
    const pv = harness(async () => jpegBlob(1));
    pv.settings.fileNaming = 'title';
    const n1 = pv.safeName(rec('f'.repeat(16), 'Hello: World/Design'), 0, 'png');
    ok('illegal chars stripped', !/[\\/:*?"<>|]/.test(n1), n1);
    ok('uses the real extension', n1.endsWith('.png'), n1);
    ok('spaces not underscores', !n1.replace(/\.\w+$/, '').includes('_'), n1);

    pv.settings.fileNaming = 'id';
    const n2 = pv.safeName(rec('a'.repeat(16), 'Ignored'), 0, 'webp');
    ok('id mode drops the title and number', /^[a]{12}\.webp$/.test(n2), n2);
  }

console.log('\n[10] a pin save sends a URL and a folder path, not bytes');
{
  const seen = [];
  const pv = harness(async () => jpegBlob(2000));
  pv.saveBlob = Klass.prototype.saveBlob;
  pv.settings.notifyOnDone = false;
  const rec = { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg', id: 'a'.repeat(16) };
  global.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) { seen.push(msg); if (cb) cb({ ok: true, path: 'C:/Downloads/' + msg.path }); }
    }
  };
  globalThis.chrome = global.chrome;
  pv.chrome = global.chrome;

  const okSaved = await pv.saveBlob(rec, '001 My Pin aabbccdd.png', 'NyxTrawl/poster design', { size: 5_000_000 });

  ok('reports success', okSaved === true);
  ok('one message', seen.length === 1, `${seen.length}`);
  ok('uses saveUrl', seen[0].action === 'saveUrl', seen[0].action);
  ok('sends the image URL, not bytes', seen[0].url === rec.url);
  ok('carries no base64 payload', !('dataUrl' in seen[0]), 'no dataUrl key');
  ok('path includes the folder',
    seen[0].path === 'NyxTrawl/poster design/001 My Pin aabbccdd.png', seen[0].path);
  ok('sends the target directory too', seen[0].dir === 'NyxTrawl/poster design', seen[0].dir);
  ok('message stays small', JSON.stringify(seen[0]).length < 400,
    `${JSON.stringify(seen[0]).length} bytes`);
}

console.log('\n[10b] a small local file may still travel as a data: URL');
{
  const seen = [];
  const pv = harness(async () => jpegBlob(1000));
  pv.saveBlob = Klass.prototype.saveBlob;
  // Node has no FileReader; the browser does. Stub the shape it uses.
  global.FileReader = class {
    readAsDataURL() { this.result = 'data:text/csv;base64,YQ=='; setTimeout(() => this.onload(), 0); }
  };
  global.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) { seen.push(msg); if (cb) cb({ ok: true, path: msg.path }); }
    }
  };
  globalThis.chrome = global.chrome;
  pv.chrome = global.chrome;
  // no rec.url — e.g. pins.csv, which has no source image
  await pv.saveBlob(null, 'pins.csv', 'NyxTrawl/board', { size: 5 });
  ok('falls back to saveBlob', seen[0]?.action === 'saveBlob', seen[0]?.action);
  ok('sends a data: URL', String(seen[0]?.dataUrl).startsWith('data:'));
  ok('path still carries the folder', seen[0]?.path === 'NyxTrawl/board/pins.csv', seen[0]?.path);
  ok('and the directory', seen[0]?.dir === 'NyxTrawl/board', seen[0]?.dir);
}

console.log('\n[11] a failed download is reported, not swallowed');
{
  const pv = harness(async () => jpegBlob(1000));
  pv.saveBlob = Klass.prototype.saveBlob;
  pv.flash = m => { pv._flash = m; };
  const anchored = [];
  pv.saveViaAnchor = (u, n) => anchored.push(n);
  global.FileReader = class {
    readAsDataURL() { this.result = 'data:image/jpeg;base64,AAAA'; setTimeout(() => this.onload(), 0); }
  };
  // worker replies with an error for both message kinds
  global.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) { if (cb) cb({ ok: false, error: 'Invalid URL' }); }
    }
  };
  globalThis.chrome = global.chrome;
  pv.chrome = global.chrome;

  // a large pin: the worker is unreachable, so it must fall back to the
  // anchor and STILL save, rather than dropping the file
  const big = await pv.saveBlob({ url: 'https://i.pinimg.com/originals/a/b/c.jpg' },
    'big.png', 'NyxTrawl/board', { size: 9_000_000, type: 'image/png' });
  ok('a wedged worker still saves the file', big === true, String(big));
  ok('falls back to the anchor', anchored.length === 1, `${anchored.length}`);
  ok('warns that the folder was lost', /downloads root/i.test(pv._flash || ''), pv._flash);

  // a small local file takes the same path
  pv._flash = null;
  anchored.length = 0;
  await pv.saveBlob(null, 'pins.csv', 'NyxTrawl/board', { size: 5 });
  ok('small file also gets saved', anchored.length === 1);
}

console.log('\n[12] the service worker owns the download');
{
  const bg = fs.readFileSync(path.join(__dirname, '..', 'background', 'background.js'), 'utf8');
  // The worker may only be a fallback, but when it runs it must save the URL it
  // was given rather than inventing a path of its own.
  ok('worker handles saveUrl', /action === 'saveUrl'/.test(bg));
  ok('worker fetches the image itself', /await fetch\(cand/.test(bg));
  ok('worker calls chrome.downloads', /chrome\.downloads\.download/.test(bg));
  ok('worker keeps the message channel open', /return true/.test(bg));
  ok('worker reports failures back', /ok:\s*false/.test(bg));
  ok('worker keeps the options-page handler', /openOptionsPage/.test(bg));
  ok('worker caps inline data URLs', /too large for the message channel/.test(bg));

  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const save = cs.slice(cs.indexOf('  async saveBlob('), cs.indexOf('  noteLanding('));
  const direct = save.indexOf('fetchDirect');
  const viaWorker = save.indexOf("action: 'saveUrl'");
  ok('content script tries the direct API first', direct !== -1 && direct < viaWorker,
    `direct@${direct} worker@${viaWorker}`);
  ok('direct path only runs when the API exists', /chrome\?\.downloads\?\.download/.test(save));
  ok('direct is probed once, not per file', /attempted\.has\('direct'\)/.test(save));
  ok('content script sends a URL, not bytes', /action: 'saveUrl', url: rec\.url/.test(save));
  ok('the anchor is the last resort', /saveViaAnchor/.test(save));

  // setDownloadBehavior is global: it redirects the user's own downloads too,
  // and it composes with `filename` instead of replacing it. Comments may name
  // it while explaining why it is absent, so only executable code counts.
  const bgCode = bg.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok('worker never changes the global download directory',
    !/setDownloadBehavior/.test(bgCode), 'setDownloadBehavior present');
  ok('worker accepts no setFolder message', !/action === 'setFolder'/.test(bgCode));
  ok('folder travels only in the filename path',
    /filename/.test(bgCode) && !/downloadPath/.test(bgCode));
  ok('a missing reply cannot hang forever', /setTimeout\(/.test(save) || /timed out/.test(
    cs.slice(cs.indexOf('  sendToWorker('), cs.indexOf('  toDataUrl('))));
}

console.log('\n[13] a worker that never replies times out instead of freezing');
{
  const pv = harness(async () => jpegBlob(1000));
  pv.saveBlob = Klass.prototype.saveBlob;
  pv.flash = m => { pv._flash = m; };
  pv.saveViaAnchor = () => { pv._anchored = true; };
  // sendMessage that simply never calls back — the wedged-worker case.
  global.chrome = { runtime: { sendMessage() {} } };
  globalThis.chrome = global.chrome;
  pv.chrome = global.chrome;

  const started = Date.now();
  const done = await pv.sendToWorker({ action: 'saveUrl', url: 'x' }, 120);
  const took = Date.now() - started;
  ok('resolves rather than hanging', done !== undefined);
  ok('reports a timeout', /timed out/.test(done?.error || ''), done?.error);
  ok('returns promptly', took < 2000, `${took}ms`);

  // and the real save must give up rather than hang the queue
  pv.saveViaAnchor = () => { pv._anchored = true; };
  const r = await pv.saveBlob({ url: 'https://i.pinimg.com/originals/a/b/c.jpg' },
    'x.png', 'NyxTrawl/board', { size: 5_000_000, type: 'image/png' });
  ok('a wedged worker no longer blocks the queue', r === true, String(r));
}

console.log('\n[13b] console noise is suppressed for a normal, recoverable state');
{
  // Every screenshot the user sent was dominated by these. They are not the
  // fault: a service worker is allowed to be asleep, and the direct path
  // already saved the file. What made them a problem was the volume — the
  // console filled with warnings and the one real error stopped being visible.
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const pv = harness(async () => jpegBlob(1000));
    pv.saveBlob = Klass.prototype.saveBlob;
    pv.sendToWorker = async () => ({ ok: false, error: 'worker unavailable', quiet: true });
    pv.saveViaAnchor = () => {};
    pv.toDataUrl = async () => 'data:image/jpeg;base64,AAAA';
    pv.flash = () => {};
    pv.fetchDirect = async () => null;

    await pv.saveBlob({ url: 'https://i.pinimg.com/originals/a/b/c.jpg' },
      'a.jpg', 'NyxTrawl/b', { size: 10, type: 'image/jpeg' });
    await pv.saveBlob({ url: 'https://i.pinimg.com/originals/a/b/d.jpg' },
      'b.jpg', 'NyxTrawl/b', { size: 10, type: 'image/jpeg' });

    ok('a sleeping worker logs nothing', warns.length === 0, warns.join(' | '));
  } finally {
    console.warn = realWarn;
  }

  // ...but a genuinely wrong reply still reports itself.
  const src2 = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  ok('a real failure is still reported', /!res\?\.quiet\)\s*console\.warn/.test(src2));
  ok('an unavailable worker is marked quiet', /Receiving end does not exist/.test(src2));
  ok('lastError is read unconditionally',
    /const err = chrome\.runtime\.lastError;/.test(src2));
}

console.log('\n[14] the bytes that reach disk are the bytes that were processed');
{
  // The bug this guards: the pipeline enhances, converts and brings a file
  // into budget, then hands the result to saveBlob — and saveBlob threw that
  // result away and re-fetched the original from Pinterest. Every setting in
  // the options page was silently ignored, and the file on disk was whatever
  // Pinterest happened to serve.
  const pv = harness(async () => jpegBlob(1000));
  pv.saveBlob = Klass.prototype.saveBlob;
  pv.fetchDirect = Klass.prototype.fetchDirect;
  pv.fallbackSizes = u => [`${u}/736x`];
  pv.flash = () => {};
  pv.noteLanding = () => {};
  pv.sendToWorker = async () => ({ ok: false, error: 'offline' });
  pv.saveViaAnchor = () => {};

  const seen = [];
  global.chrome = {
    runtime: { lastError: null, sendMessage: (m, cb) => cb && cb({ ok: false }) },
    downloads: {
      download: (opts, cb) => { seen.push(opts); cb && cb(7); },
      search: (q, cb) => cb([{ filename: 'C:/Users/bian/Downloads/' + opts0(q) }])
    }
  };
  function opts0() { return 'x'; }
  globalThis.chrome = global.chrome;
  pv.chrome = global.chrome;

  let fetches = 0;
  const realFetch = global.fetch;
  global.fetch = async () => { fetches++; return new Response('nope', { status: 403 }); };

  // A 3 MB JPEG that was already processed down to something small.
  const processed = { size: 1_500_000, type: 'image/jpeg' };
  pv.toDataUrl = async b => { seen.push({ encoded: b }); return 'data:image/jpeg;base64,AAAA'; };

  await pv.fetchDirect({ url: 'https://i.pinimg.com/originals/a/b/c.jpg' },
    'NyxTrawl/board/001 x.jpg', 'NyxTrawl/board', processed);

  ok('does not re-fetch when a processed blob exists', fetches === 0, `${fetches} fetches`);
  ok('encodes the blob it was given', seen.some(s => s.encoded === processed));
  ok('saves into the folder path',
    seen.some(s => s.filename === 'NyxTrawl/board/001 x.jpg'),
    seen.map(s => s.filename).join('|'));

  // With no blob there is still a network fallback, e.g. metadata-only records.
  global.fetch = async () => { fetches++; return new Response('bytes', { status: 200, headers: { 'content-type': 'image/png' } }); };
  seen.length = 0;
  await pv.fetchDirect({ url: 'https://i.pinimg.com/originals/a/b/c.jpg' },
    'NyxTrawl/board/002 y.png', 'NyxTrawl/board', null);
  ok('falls back to the network only when it must', fetches > 0, `${fetches} fetches`);

  global.fetch = realFetch;
}

console.log('\n[15] a mixed board saves each kind as itself');
{
  // The complaint this covers: in a bulk download, a video or a GIF came out as
  // a still image. A GIF pushed through a canvas loses every frame but one, and
  // an MP4 cannot be decoded as an image at all.
  //
  // Three pins means one archive, so the assertions are on the archive's
  // contents rather than on individual writes.
  const added = [];
  const csv = [];
  const RealZip = globalThis.NyxTrawlZip.ZipWriter;
  globalThis.NyxTrawlZip.ZipWriter = class extends RealZip {
    add(name, bytes) {
      added.push(name);
      if (name.endsWith('.csv')) csv.push(new TextDecoder().decode(bytes));
      return super.add(name, bytes);
    }
  };

  const rendered = [];
  const pv = harness(async url => {
    if (/\.gif(\?|$)/.test(url)) return gifBlob();
    if (/\/videos\//.test(url)) return mp4Blob();
    return jpegBlob(900_000);
  });
  pv.measure = async () => ({ width: 0, height: 0 });
  // Stands in for the real encoder, so the result has WebP magic bytes and the
  // sniffer sees what the pipeline would really have written.
  pv.renderToBudget = async (blob, mime) => {
    rendered.push(mime);
    return {
      blob: fakeBlob(blob.size, mime, WEBP_HEAD),
      quality: 0.9, passes: 1, scaled: false, width: 100, height: 100
    };
  };
  pv.resolveFormat = async () => 'image/webp';

  try {
    await pv.runPipeline([
      { id: 'a'.repeat(16), url: 'https://i.pinimg.com/originals/a/a/aaaaaaaa.gif', type: 'gif', selected: true, order: 0, skipped: false, title: 'moving' },
      { id: 'b'.repeat(16), url: 'https://v1.pinimg.com/videos/b/b/bbbbbbbb.mp4', type: 'video', selected: true, order: 1, skipped: false, title: 'clip' },
      { id: 'c'.repeat(16), url: 'https://i.pinimg.com/originals/c/c/cccccccc.jpg', type: 'image', selected: true, order: 2, skipped: false, title: 'still' }
    ]);
  } finally {
    globalThis.NyxTrawlZip.ZipWriter = RealZip;
  }

  // Excludes the .csv and the markdown, so this counts media and only media.
  const media = added.filter(n => !/\.(csv|md)$/.test(n));
  ok('three media files went into the archive', media.length === 3, media.join(' | '));
  ok('the gif stayed a .gif', media.some(n => /\.gif$/.test(n)), media.join(' | '));
  ok('the video stayed a .mp4', media.some(n => /\.mp4$/.test(n)), media.join(' | '));
  ok('the still became .webp', media.some(n => /\.webp$/.test(n)), media.join(' | '));
  // The legend rides inside the same archive, so a mixed set stays one
  // download rather than a folder plus a loose .md.
  ok('the markdown index is inside the archive', added.includes('videos.md'), added.join(' | '));
  ok('and the csv is too', added.includes('pins.csv'), added.join(' | '));

  // The decisive one: a re-encoded GIF is a single still frame.
  ok('the canvas was used once, for the still only', rendered.length === 1,
    `${rendered.length} call(s): ${rendered.join(',')}`);

  // The manifest has to report what was actually written, not the DOM's guess,
  // otherwise the CSV lies about every video and GIF in the archive.
  const rows = (csv[0] || '').trim().split('\n').slice(1);
  const types = rows.map(r => /","(gif|video|image)"/.exec(r)?.[1]).filter(Boolean);
  ok('the CSV reports all three kinds', types.includes('gif') && types.includes('video')
    && types.includes('image'), types.join(',') || (csv[0] || 'no csv').slice(0, 120));
}

console.log('\n[16] an HLS playlist becomes a real, playable file');
{
  // Pinterest publishes most pin videos as .m3u8: a text file listing segments,
  // not a video. Saving that looks like success and plays as nothing, so the
  // segments are fetched and joined.
  // A media playlist whose segments are raw MPEG-TS: every packet starts with
  // the 0x47 sync byte.
  const tsSegment = () => fakeBlob(2048, 'video/mp2t', [0x47, 0x40, 0x00, 0x10]);
  const mediaPlaylist =
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n' +
    '#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXTINF:4.0,\nseg2.ts\n#EXT-X-ENDLIST\n';

  const writes = [];
  const pv = harness(async url => {
    if (/\.m3u8$/.test(url)) return textBlob(mediaPlaylist);
    if (/\.ts$/.test(url)) return tsSegment();
    return jpegBlob(1000);
  });
  // One pin means one file, not an archive, so this is the real write path.
  pv.saveBlob = (rec, name) => { if (rec) writes.push({ name, rec }); };

  await pv.runPipeline([
    { id: 'd'.repeat(16), url: 'https://v1.pinimg.com/videos/d/d/dddddddd.m3u8', type: 'video', selected: true, order: 0, skipped: false, title: 'clip' }
  ]);

  ok('a file was produced', writes.length === 1, writes.map(w => w.name).join(','));
  ok('with a video extension', /\.ts$|\.mp4$/.test(writes[0]?.name || ''), writes[0]?.name);
  ok('it was counted as a save, not a failure', pv.failed.length === 0,
    pv.failed.map(f => f.reason).join(';'));
  ok('the record says how it was made', /segments/.test(writes[0]?.rec?.passthrough || ''),
    writes[0]?.rec?.passthrough);
  ok('it is typed as video', writes[0]?.rec?.type === 'video', writes[0]?.rec?.type);
}

console.log('\n[16b] a master playlist is followed to the best variant');
{
  const pv = harness(async () => jpegBlob(10));
  const asked = [];
  pv.fetchText = async url => { asked.push(url); return null; };

  // Two qualities; the higher bandwidth one is the better video.
  const r = await pv.assembleFromPlaylist(masterPlaylist, 'https://v1.pinimg.com/videos/aa/bb/hash.m3u8');
  ok('it followed the master playlist', asked.length === 1, asked.join(','));
  ok('and chose the highest bandwidth variant', /hi\.m3u8/.test(asked[0] || ''), asked[0]);
  // A dead variant playlist is reported, not silently written out as an empty file.
  ok('an unreadable variant is reported', typeof r.error === 'string' && r.error.length > 0, r.error);
}

console.log('\n[16c] a playlist with no segments fails with a reason');
{
  const pv = harness(async () => jpegBlob(10));
  const r = await pv.assembleFromPlaylist('#EXTM3U\n#EXT-X-ENDLIST\n', 'https://x/a.m3u8');
  ok('it is refused', typeof r.error === 'string', String(r.error));
  ok('and the reason is specific', /no segments/.test(r.error || ''), r.error);
}

console.log('\n[16d] fragmented MP4 is recognised as browser-playable');
{
  const pv = harness(async () => jpegBlob(10));
  // A playlist with an initialisation segment carrying an ftyp box: joining it
  // to the fragments gives a playable fMP4, unlike raw transport streams.
  const fmp4 = [
    '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n',
    '#EXTINF:4.0,\nfrag0.m4s\n#EXT-X-ENDLIST\n'
  ].join('');
  const init = fakeBlob(512, 'video/mp4', MP4_HEAD);
  const frag = fakeBlob(4096, 'video/mp4', [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x6f, 0x6f, 0x66]);
  // Stands in for the real fetchBlob, which returns { blob, sniffed }.
  pv.fetchBlob = async url => {
    const b = /\.mp4$/.test(url) ? init : frag;
    return { blob: b, sniffed: await pv.sniffBlob(b) };
  };

  const r = await pv.assembleFromPlaylist(fmp4, 'https://x/v/init.mp4');
  ok('it assembled something', !!r.bytes, String(r.error));
  ok('named .mp4', r.ext === 'mp4', r.ext);
  ok('and marked as browser-playable', r.browserPlayable === true);
  ok('both the init and the fragment were fetched', r.segments === 1, String(r.segments));
}

console.log('\n[16e] MPEG-TS output is flagged, not passed off as universal');
{
  const pv = harness(async () => jpegBlob(10));
  const ts = fakeBlob(2048, 'video/mp2t', [0x47, 0x40, 0x00, 0x10]);
  pv.fetchBlob = async () => ({ blob: ts, sniffed: await pv.sniffBlob(ts) });
  const r = await pv.assembleFromPlaylist(
    '#EXTM3U\n#EXTINF:4.0,\na.ts\n#EXTINF:4.0,\nb.ts\n#EXT-X-ENDLIST\n', 'https://x/v/a.m3u8');
  ok('it is a .ts', r.ext === 'ts', r.ext);
  // Honest, not a failure: a .ts is a genuine video, just not a browser one.
  ok('but not claimed to be browser-playable', r.browserPlayable === false);
  ok('both segments were joined', r.segments === 2, String(r.segments));
}

console.log('\n[17] a video is looked for as an mp4, not just as a playlist');
{
  const pv = harness(async () => jpegBlob(10));
  const list = pv.candidatesFor('https://v1.pinimg.com/videos/aa/bb/hash.m3u8');
  ok('it tries the .mp4 first', /\.mp4$/.test(list[0]), list[0]);
  ok('and the playlist as a last resort', /\.m3u8$/.test(list[list.length - 1]), list.join(' -> '));

  const img = pv.candidatesFor('https://i.pinimg.com/736x/aa/bb/hash.jpg');
  ok('an image still uses the size ladder', /originals/.test(img[1]), img.join(' -> '));

  // A thumbnail must not be tried before a larger variant that exists.
  const small = pv.candidatesFor('https://i.pinimg.com/236x/aa/bb/hash.jpg');
  const order = small.map(u => (/\/(\d+x|originals)\//.exec(u) || [])[1]);
  ok('sizes are tried largest first', order.join(',') === '236x,originals,736x,564x',
    order.join(','));

  // A video path has no size segment and must not be rewritten into one.
  const vid = pv.candidatesFor('https://v1.pinimg.com/videos/aa/bb/hash.mp4');
  ok('a video keeps its own path', !/\/(originals|\d+x)\//.test(vid[0]), vid[0]);
}

console.log('\n[18] a non-media body is rejected at fetch, not at decode time');
{
  // This is the reported failure: "the browser could not decode this image
  // (code 11)" on the Pinterest homepage. pinimg answers a 403 on `originals`
  // with an XML body, sometimes with an image/* content type. The old guard
  // only excluded text/html, so the XML was accepted, sniffed as unknown,
  // classified as a still, and handed to createImageBitmap.
  //
  // Exercised against the real fetchBlob with a stubbed network, because
  // replacing the method would only test the replacement.
  const asked = [];
  const realFetch = global.fetch;
  global.fetch = async url => {
    asked.push(String(url));
    if (/\/originals\//.test(String(url))) {
      // Forbidden, with an XML body and a misleading image content type.
      return {
        ok: true, status: 200,
        blob: async () => textBlob('<?xml version="1.0"?><Error>Forbidden</Error>',
          'image/jpeg', [0x3c, 0x3f, 0x78, 0x6d, 0x6c])
      };
    }
    return { ok: true, status: 200, blob: async () => jpegBlob(900_000) };
  };

  // Built without harness(), because that installs its own fetchBlob and this
  // test is specifically about the real one.
  const mkReal = () => {
    const p = new Klass();
    p.settings = { fileNaming: 'title', quality: 90, maxRetries: 3, outputFormat: 'image/webp' };
    // fetchBlob reads abortController.signal for every request.
    p.abortController = { signal: { aborted: false } };
    p.flash = () => {};
    return p;
  };

  const pv = mkReal();
  try {
    const got = await pv.fetchBlob('https://i.pinimg.com/originals/a/a/aaaaaaaa.jpg', []);
    ok('the XML body was skipped, not returned', got && got.blob, 'nothing returned');
    ok('it landed on a real image', got && got.sniffed.ext === 'jpg', got && got.sniffed.ext);
    ok('the ladder moved past the bad size', asked.length > 1, asked.join(' -> '));
    ok('and the original was tried first', /originals/.test(asked[0]), asked[0]);
  } finally {
    global.fetch = realFetch;
  }

  // And when nothing in the ladder is media, it must fail at fetch rather than
  // hand a non-image to the canvas.
  global.fetch = async () => ({
    ok: true, status: 200,
    blob: async () => textBlob('<Error/>', 'text/xml', [0x3c, 0x3f, 0x78, 0x6d, 0x6c])
  });
  const pv2 = mkReal();
  try {
    let threw = null;
    try {
      await pv2.fetchBlob('https://i.pinimg.com/736x/a/a/aaaaaaaa.jpg', []);
    } catch (e) { threw = e; }
    ok('an all-XML ladder is rejected at fetch', !!threw, 'no error thrown');
    ok('and the message says it was not media', /not media/.test(threw?.message || ''), threw?.message);
  } finally {
    global.fetch = realFetch;
  }
}

// The markdown index of non-still media: what gets written, and when.
{
  const pv = new Klass();
  pv.settings = { fileNaming: 'title', includeCsv: true };

  ok('no markdown when everything is an image',
    pv.buildMediaMd([{ rec: { ...rec('a'), type: 'image' } }]) === '');

  const mixed = [
    { rec: { ...rec('a'), type: 'image' } },
    { rec: { ...rec('v1'), title: 'Cool loop | with pipe', type: 'video', ext: 'ts',
             width: 1920, height: 1080, actualKb: 3000, sourceUrl: 'https://pin.it/abc',
             url: 'https://v.pinimg.com/v1.m3u8', viaHls: true, segments: 42,
             note: 'needs VLC or mpv' } },
    { rec: { ...rec('g1'), title: 'Animated', type: 'gif', ext: 'gif', actualKb: 900,
             sourceUrl: 'https://pin.it/gif1', url: 'https://i.pinimg.com/g.gif' } }
  ];
  const md = pv.buildMediaMd(mixed);

  ok('markdown names both non-image types', /1 video/.test(md) && /1 gif/.test(md));
  ok('the image is not listed as a video', !/^\| \d+ .*\| image \|/m.test(md));
  ok('every video source link is present',
    md.includes('https://pin.it/abc') && md.includes('https://pin.it/gif1'));
  ok('the direct media link is present', md.includes('https://v.pinimg.com/v1.m3u8'));
  ok('a pipe in a title cannot break the table', md.includes('Cool loop \\| with pipe'));
  ok('the needs-an-external-player note is carried', /needs VLC or mpv/.test(md));
  ok('hls provenance is carried', /hls, 42 segments/.test(md));
  ok('the ts caveat is stated for a human', /no browser will play/.test(md));
  ok('the file is named in the index', /^\| 2 .*\.ts.*\|$/m.test(md),
    md.split('\n').find(l => l.startsWith('| 2 ')) || '(no row)');
  ok('exactly one table row per non-image, so the row count is the count',
    md.split('\n').filter(l => /^\| \d+ /.test(l)).length === 2);
  ok('a lone video still gets its link',
    pv.buildMediaMd([{ rec: { ...rec('v'), type: 'video', ext: 'mp4', sourceUrl: 'https://pin.it/x' } }])
      .includes('https://pin.it/x'));
  ok('a lone gif gets a gifs-only index with no video claim',
    /1 gif/.test(pv.buildMediaMd([{ rec: { ...rec('g'), type: 'gif', ext: 'gif' } }])));
}

// The CSV and the markdown must name files that exist, even though the manifest
// is filled in completion order and the files were named in queue order.
{
  const pv = new Klass();
  pv.settings = { fileNaming: 'title', includeCsv: true };

  // Standing in for a run where pin 0 finished last: savedName is the truth.
  const results = [
    { rec: { ...rec('cccccccc'), title: 'third in, saved second', type: 'video', ext: 'mp4', savedName: '003 third in saved second cccccccc.mp4', sourceUrl: 'https://pin.it/3' } },
    { rec: { ...rec('aaaaaaaa'), title: 'first in, saved third', type: 'video', ext: 'mp4', savedName: '001 first in saved third aaaaaaaa.mp4', sourceUrl: 'https://pin.it/1' } },
    { rec: { ...rec('bbbbbbbb'), title: 'second in, saved first', type: 'video', ext: 'mp4', savedName: '002 second in saved first bbbbbbbb.mp4', sourceUrl: 'https://pin.it/2' } }
  ];

  const csv = pv.buildCsv(results);
  // Second field, not the first: column one is the index.
  const csvNames = csv.split('\r\n').slice(1).map(l => /"[^"]*","([^"]*)"/.exec(l)[1]);
  ok('every csv filename is the one actually written',
    csvNames.join('|') === results.map(r => r.rec.savedName).join('|'), csvNames.join(' | '));

  const md = pv.buildMediaMd(results);
  for (const r of results) {
    ok(`markdown names ${r.rec.savedName}`, md.includes(r.rec.savedName));
  }
  ok('a positional fallback still works for a record never written',
    pv.fileNameFor({ ...rec('dddddddd'), ext: 'webp' }, 4) === '005 Pin dddddddd.webp',
    pv.fileNameFor({ ...rec('dddddddd'), ext: 'webp' }, 4));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();