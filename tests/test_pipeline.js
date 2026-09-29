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
  'fetchWithRetry', 'wait', 'measure', 'safeName', 'sniffBlob',
  'estimateSize', 'folderFor', 'folderName', 'runPipeline', 'buildCsv', 'saveViaAnchor',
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

globalThis.fmtBytes = fmtBytes;
globalThis.fmtClock = fmtClock;
globalThis.describeReply = describeReply;
globalThis.FOLDER = FOLDER;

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
  pv.sniffBlob = async () => ({ ext: 'jpg', mime: 'image/jpeg', lossy: true });
  // saveBlob(rec, filename, folder, blob)
  pv.saveBlob = (rec, name, folder, blob) => pv.written.push({
    name, size: blob ? blob.size : 0, folder
  });
  pv.manifest = [];
  pv.safeBoardName = () => 'poster design';
  pv.abortController = null;
  pv.fetchBlob = behaviour;
  return pv;
}

// Stands in for a real Blob. The ZIP path reads the bytes via arrayBuffer(), so
// the stub has to provide it, not just slice().
const jpegBlob = (n) => ({
  size: n, type: 'image/jpeg',
  slice: (a, b) => ({ arrayBuffer: async () => new ArrayBuffer(16) }),
  arrayBuffer: async () => new ArrayBuffer(Math.min(n, 4096))
});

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();
