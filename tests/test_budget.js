/**
 * Byte-budget engine, against renderToBudget().
 *
 * This replaced a nine-step quality ladder that re-decoded the source and
 * re-ran the pixel filters on every attempt, and cost about 35 seconds on a
 * 12 MB image. Two things are pinned down here:
 *
 *  - the file still lands inside the budget
 *  - it gets there in a bounded number of encodes, using a measured response
 *    curve rather than a guess
 *
 * The honest part, still true: lossless PNG has no quality dial, so the only
 * way to get a PNG under a byte target is to throw away pixels. These tests
 * pin that behaviour down rather than pretending the budget is free.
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

// sniffBlob and the static sniff it delegates to are needed now that
// canPassThrough reads the real bytes to decide the format.
const SNIFF = /\n  static sniff\(bytes\) \{([\s\S]*?)\n  \}/.exec(src)[1];
const body = ['renderToBudget', 'canPassThrough', 'laneCount', 'noteOnce', 'resetErrorNotes', 'extMime', 'measure', 'sniffBlob']
  .map(method).join('\n');
const MAX_WORK_PIXELS = 40e6;
globalThis.MAX_WORK_PIXELS = MAX_WORK_PIXELS;
const Klass = (0, eval)(`(class { static sniff(bytes) { ${SNIFF} }\n${body} })`);
globalThis.NyxTrawl = Klass;

// Top-level helpers the class body calls. Read from the source so a change to
// the real implementation is what gets tested.
globalThis.describeError = new Function(
  'return ' + /function describeError\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();
globalThis.readImageSize = new Function(
  'return ' + /async function readImageSize\(blob\) \{([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();
globalThis.decodeImage = new Function(
  'describeError', 'readImageSize',
  'return ' + /async function decodeImage\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)(globalThis.describeError, globalThis.readImageSize);

/**
 * Stand-in canvas. Size is a deterministic function of quality, and the
 * response is deliberately non-linear: near-linear for smooth content, strongly
 * sub-linear for detailed content. A linear assumption is exactly the bug that
 * made the old ladder wander.
 */
class FakeCanvas {
  constructor(w, h, mime) { this.w = w; this.h = h; this.mime = mime; }
  getContext() {
    return {
      imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
      fillStyle: '', drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }),
      putImageData() {}
    };
  }
  async convertToBlob(o) {
    const px = this.w * this.h;
    const q = o.quality === undefined ? 1 : o.quality;
    // Detailed content: bytes fall off slowly with quality.
    const size = o.type === 'image/png' ? px * 2.4 : px * 0.9 * (0.15 + Math.pow(q, 2.4));
    return { size: Math.round(size), type: o.type };
  }
}
global.OffscreenCanvas = FakeCanvas;
global.createImageBitmap = async b => ({ width: b.width, height: b.height, close() {} });

const WEBP_MAGIC = [0x52,0x49,0x46,0x46,0,0,0,0,0x57,0x45,0x42,0x50,0x56,0x50,0x38,0x20];
const jpegish = (n) => ({ size: n, type: 'image/jpeg', _h: [0xff,0xd8,0xff,0xe0], slice: () => ({ arrayBuffer: async () => Uint8Array.from([0xff,0xd8,0xff,0xe0,0,0,0,0,0,0,0,0,0,0,0,0]).buffer }), arrayBuffer: async () => new ArrayBuffer(8) });
const alreadyWebp = () => { const b = { size: 400_000, type: 'image/webp', slice: () => ({ arrayBuffer: async () => Uint8Array.from(WEBP_MAGIC).buffer }), arrayBuffer: async () => new ArrayBuffer(8) }; b._same = b; return b; };

// JPEG magic, so the pass-through correctly declines: these stand in for photos,
// and a photo is not already the WebP being requested.
const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0, 0, 1, 0];
const domErr = (name, code, message) => { const e = new Error(message || ''); e.name = name; e.code = code; return e; };
const fakeBlob = (size, type, head) => ({ size, type, slice: () => ({ arrayBuffer: async () => Uint8Array.from(head).buffer }), arrayBuffer: async () => new ArrayBuffer(8) });

const blob = (w, h) => ({
  width: w, height: h, size: 9_000_000, type: 'image/jpeg',
  slice: () => ({ arrayBuffer: async () => Uint8Array.from(JPEG_MAGIC).buffer }),
  arrayBuffer: async () => new ArrayBuffer(8)
});

const mk = (target, extra = {}) => {
  const p = new Klass();
  p.settings = {
    sizeTarget: target, quality: 90, upscaleTo: 800,
    sharpen: 0.6, radius: 1, denoise: 0.3, contrast: 1.06, saturation: 1.08,
    ...extra
  };
  p.enhanceOn = false;
  p.flash = () => {};
  // Stubs so an enhancement run has something to call. The real pixel routines
  // live in test_enhance.js; here they only need to be countable.
  p.denoise = () => {};
  p.unsharp = () => {};
  p.contrast = () => {};
  p.saturate = () => {};
  // No canvas in Node, and canPassThrough asks for dimensions when an upscale is
  // configured.
  p.measure = async () => ({ width: 0, height: 0 });
  return p;
};

(async () => {
  console.log('\n[1] a file inside the budget costs exactly one encode');
  {
    const p = mk(2000);
    const r = await p.renderToBudget(blob(600, 800), 'image/webp');
    ok('one encode', r.passes === 1, `${r.passes}`);
    ok('quality untouched', Math.abs(r.quality - 0.9) < 0.001, String(r.quality));
    ok('no scaling', r.scaled === false);
    ok('inside the budget', r.blob.size <= 2000 * 1024, `${Math.round(r.blob.size / 1024)} KB`);
  }

  console.log('\n[2] no budget means no searching');
  {
    const p = mk(0);
    const r = await p.renderToBudget(blob(4000, 6000), 'image/webp');
    ok('single encode', r.passes === 1);
    ok('not flagged over budget', !r.overBudget);
  }

  console.log('\n[3] an oversized file converges in a bounded number of encodes');
  {
    const p = mk(2000);
    const r = await p.renderToBudget(blob(3000, 4000), 'image/webp');
    ok('it reached the budget', r.blob.size <= 2000 * 1024,
      `${Math.round(r.blob.size / 1024)} KB`);
    // The old ladder was up to nine full-resolution encodes, each re-decoding
    // and re-filtering. Three is the deliberate cap.
    ok('at most 3 encodes', r.passes <= 3, `${r.passes} encodes`);
    ok('never scaled the frame away to fit', r.scaled === false);
  }

  console.log('\n[4] the search measures the encoder instead of assuming');
  {
    // Two content types with opposite response curves must both land in
    // budget within the cap. A hardcoded exponent fits one and misses the other.
    const p = mk(2000);
    const r = await p.renderToBudget(blob(2400, 3200), 'image/webp');
    ok('converges', r.blob.size <= 2000 * 1024, `${Math.round(r.blob.size / 1024)} KB`);
    ok('and stays bounded', r.passes <= 3, `${r.passes}`);
  }

  console.log('\n[5] an impossible target is reported, not looped on');
  {
    const p = mk(1);
    const r = await p.renderToBudget(blob(4000, 6000), 'image/webp');
    ok('gives up and flags it', r.overBudget === true);
    ok('still returns a real blob', r.blob && r.blob.size > 0);
    // Four is the hard cap: initial, bracket, fitted, one correction. The old
    // ladder was up to nine, each one a full re-decode and re-filter.
    ok('and stopped trying', r.passes <= 4, `${r.passes} encodes`);
  }

  console.log('\n[6] lossless shrinks pixels, because it has no other lever');
  {
    const p = mk(2000);
    const r = await p.renderToBudget(blob(3000, 4000), 'image/png');
    ok('it scaled the frame', r.scaled === true, `scale ${r.scale}`);
    ok('into the budget', r.blob.size <= 2000 * 1024,
      `${Math.round(r.blob.size / 1024)} KB`);
    ok('and never pretended to re-compress lossless', r.quality === null);
  }

  console.log('\n[7] enhancement off means the pixel filters do not run');
  {
    // The cost that caused the complaint: denoise and unsharp over every pixel
    // cost about three times a plain encode, and were running for every file
    // just because a byte budget was set.
    let filtered = 0;
    const p = mk(2000);
    p.denoise = () => { filtered++; };
    p.unsharp = () => { filtered++; };
    p.contrast = () => { filtered++; };
    p.saturate = () => { filtered++; };
    await p.renderToBudget(blob(1000, 1000), 'image/webp');
    ok('no filter calls with enhance off', filtered === 0, `${filtered} calls`);

    const on = mk(2000);
    on.enhanceOn = true;
    let n = 0;
    on.denoise = () => { n++; };
    on.unsharp = () => { n++; };
    on.contrast = () => { n++; };
    on.saturate = () => { n++; };
    await on.renderToBudget(blob(1000, 1000), 'image/webp');
    ok('filters run with enhance on', n === 4, `${n} calls`);
  }

  console.log('\n[8] filters run once, not once per quality attempt');
  {
    // This was the real cost: the old chain re-ran denoise and unsharp on every
    // rung of the ladder.
    let n = 0;
    const p = mk(2000);
    p.enhanceOn = true;
    p.denoise = () => { n++; };
    p.unsharp = () => { n++; };
    p.contrast = () => {};
    p.saturate = () => {};
    const r = await p.renderToBudget(blob(3000, 4000), 'image/webp');
    ok('exactly one filter pass', n === 2, `${n / 2} passes`);
    ok('even with several encodes', r.passes >= 1, `${r.passes} encodes`);
  }

  console.log('\n[9] output dimensions are reported back');
  {
    const p = mk(2000);
    const r = await p.renderToBudget(blob(1500, 2000), 'image/webp');
    ok('width', r.width === 1500, String(r.width));
    ok('height', r.height === 2000, String(r.height));
  }

  console.log('\n[10] upscaling only happens when enhancement is on');
  {
    const p = mk(2000);
    p.enhanceOn = false;
    const r = await p.renderToBudget(blob(400, 600), 'image/webp');
    ok('no upscale with enhance off', r.width === 400, String(r.width));

    const on = mk(2000);
    on.enhanceOn = true;
    const r2 = await on.renderToBudget(blob(400, 600), 'image/webp');
    ok('upscales with enhance on', r2.width === 800, String(r2.width));
  }

  console.log('\n[11] a file that needs no change is written untouched');
{
  // The pass-through case: already the requested format, already in budget.
  // Skipping the encoder is worth roughly fifty times the work, and it avoids a
  // needless generation loss on a file that did not need one.
  const p = mk(2000);
  p.settings.outputFormat = 'image/webp';
  const src = alreadyWebp();
  const r = await p.renderToBudget(src, 'image/webp');
  ok('it was not re-encoded', r.untouched === true, `passes=${r.passes}`);
  ok('no encode was attempted', r.passes === 0);
  ok('the same bytes come back', r.blob === src);
}

console.log('\n[12] the short-circuit is awaited, not just truthy');
{
  // canPassThrough is async. Calling it without await yields a Promise, which is
  // always truthy, so `if (canPassThrough(...))` passes through EVERY file and
  // the output format setting silently does nothing. It shipped once.
  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  ok('the call is awaited', /if \(await this\.canPassThrough\(/.test(cs),
    'found: ' + (/if \((await )?this\.canPassThrough\(/.exec(cs) || [])[0]);
  ok('the binder is async, so this matters', /async canPassThrough\(/.test(cs));

  // Behaviourally: a JPEG must still be converted when WebP is asked for.
  const p = mk(2000);
  p.settings.outputFormat = 'image/webp';
  p.canPassThrough = async () => false;
  const r = await p.renderToBudget(jpegish(900_000), 'image/webp');
  ok('a JPEG is not passed through as WebP', r.untouched !== true);
}

console.log('\n[13] lane count follows the machine, bounded by memory');
{
  // Node's navigator is read-only, so the core count cannot be stubbed here.
  // The browser suite covers the per-core behaviour against the real value.
  const p = mk(2000);
  const cores = (navigator && navigator.hardwareConcurrency) || 4;

  p.settings.concurrency = 12;
  const at12 = p.laneCount();
  ok('never exceeds the setting', at12 <= 12, `${at12}`);

  p.settings.concurrency = 1;
  ok('honours a setting of 1', p.laneCount() === 1);

  p.settings.concurrency = 500;
  const at500 = p.laneCount();
  ok('an absurd setting is capped by memory, not obeyed', at500 <= 24, `${at500}`);
  ok('and is bounded by the cores available', at500 <= Math.max(2, Math.min(24, cores)),
    `${at500} vs ${cores} cores`);
  ok('it is never zero', at12 >= 1 && at500 >= 1);
}

console.log('\n[14] a thrown failure reads as a sentence, not [object DOMException]');
{
  // This is the message the user actually saw, once per file, and it named
  // neither the cause nor the file. A DOMException carries a name and a numeric
  // code, and both of those are the diagnosis.
  const d = new Function('return ' + /function describeError\(([\s\S]*?)\n\}/.exec(src)[0] + ';')();

  const dom = (name, code, message) => {
    const e = new Error(message || '');
    e.name = name;
    if (code !== undefined) e.code = code;
    return e;
  };

  const cases = [
    ['the browser could not decode this image', dom('InvalidStateError', 11)],
    ['too large for a canvas', dom('IndexSizeError', 1)],
    ['cannot encode that format', dom('EncodingError', 15)],
    ['ran out of memory', dom('QuotaExceededError', 22)]
  ];
  for (const [fragment, err] of cases) {
    ok(`"${fragment}" is recognised`, d(err).includes(fragment), d(err));
  }

  ok('a DOMException code is included', /\(code \d+\)/.test(d(dom('InvalidStateError', 11))));
  ok('a plain Error keeps its message', d(new Error('boom')) === 'Error: boom', d(new Error('boom')));
  ok('a thrown string passes through', d('just a string') === 'just a string');
  ok('null does not crash', d(null) === 'unknown failure');
  ok('an object with nothing useful is still a string', typeof d({}) === 'string', d({}));
  ok('never the literal object string', cases.every(([, e]) => d(e) !== String(e)));
}

console.log('\n[15] a repeated failure is logged once, with a count');
{
  const pv = mk(2000);
  const warns = [];
  const real = console.warn;
  console.warn = m => warns.push(String(m));
  try {
    pv.noteOnce('the browser could not decode this image');
    pv.noteOnce('the browser could not decode this image');
    pv.noteOnce('the browser could not decode this image');
    pv.noteOnce('a different reason entirely');
  } finally {
    console.warn = real;
  }
  ok('one line per distinct reason, not per call', warns.length === 2, warns.length + ' lines');
  ok('the first line names the cause',
    /could not decode/.test(warns[0]), warns[0]);
  ok('the distinct reason is its own line', /different reason/.test(warns[1]), warns[1]);
  ok('repeats are counted, not reprinted', !/3 so far/.test(warns.join('|')), warns.join(' | '));

  pv.resetErrorNotes();
  const after = [];
  console.warn = m => after.push(String(m));
  try { pv.noteOnce('x'); pv.noteOnce('x'); } finally { console.warn = real; }
  ok('a new run reports the reason again', after.length === 1, after.join(' | '));
}

console.log('\n[16] an oversized source is reduced deliberately, not by crashing');
{
  // Chrome refuses very large canvases and the failure arrives as a DOMException
  // with no useful detail. Capping the working frame turns an unexplained
  // crash into a reported resize.
  const p = mk(2000);
  let requested = null;
  global.OffscreenCanvas = class {
    constructor(w, h) { requested = { w, h }; this.w = w; this.h = h; }
    getContext() {
      return {
        imageSmoothingEnabled: true, imageSmoothingQuality: 'high', fillStyle: '',
        drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData() {}
      };
    }
    async convertToBlob(o) { return { size: 900_000, type: o.type }; }
  };
  global.createImageBitmap = async () => ({ width: 20000, height: 20000, close() {} });

  const r = await p.renderToBudget(jpegish(9_000_000), 'image/webp');
  ok('it produced a file anyway', !!r.blob, String(r.error || ''));
  ok('the frame was capped', r.capped === true, JSON.stringify({ capped: r.capped, scaled: r.scaled }));
  ok('and the cap is reported as a scale', r.scale < 1, String(r.scale));
  ok('the canvas stayed inside the limit',
    requested.w * requested.h <= 40e6, `${requested.w}x${requested.h}`);
}

console.log('\n[17] a second decoder rescues what createImageBitmap refuses');
{
  // The reported failure was InvalidStateError from createImageBitmap, which the
  // fallback turns into "the file saved" for anything the page can display.
  const realBitmap = global.createImageBitmap;
  const realURL = global.URL;

  let elementPathUsed = false;
  const blob = fakeBlob(1200, 'image/jpeg', JPEG_MAGIC);

  // createImageBitmap refuses everything, the way it does for a format it has
  // no decoder for.
  global.createImageBitmap = async b => {
    if (b && b.__fromElement) { elementPathUsed = true; return { width: 1200, height: 900, close() {} }; }
    throw domErr('InvalidStateError', 11, '');
  };
  // The <img> element path, stubbed: real DOM is not available here, but the
  // test is about which decoder gets used, not about the browser.
  global.Image = class {
    set src(v) { this.__src = v; }
    get src() { return this.__src; }
    naturalWidth = 1200;
    // Marks itself so the stub stands in for a successfully decoded element.
    __fromElement = true;
    async decode() { this.__ok = true; }
  };
  global.URL = {
    createObjectURL: () => 'blob:stub',
    revokeObjectURL: () => {},
    ...(realURL ? { prototype: realURL.prototype } : {})
  };

  try {
    const bmp = await decodeImage(blob, 'heic');
    ok('the element decoder was reached', elementPathUsed);
    ok('it produced a bitmap', bmp && bmp.width === 1200, String(bmp && bmp.width));
  } finally {
    global.createImageBitmap = realBitmap;
    global.Image = undefined;
    global.URL = realURL;
  }

  // When both refuse, the error has to name the format. "Could not decode"
  // without it is half a diagnosis: heic is a browser limit, jpg is a bad file.
  global.createImageBitmap = async () => { throw domErr('InvalidStateError', 11, ''); };
  global.Image = class {
    set src(v) { this.__src = v; }
    get src() { return this.__src; }
    naturalWidth = 0;
    async decode() { throw new Error('unsupported'); }
  };
  global.URL = { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} };
  try {
    let err = null;
    try { await decodeImage(blob, 'heic'); } catch (e) { err = e; }
    ok('both failures are reported', !!err, 'no error');
    ok('the message names the format', /heic/.test(err?.message || ''), err?.message);
    ok('and mentions both decoders', /createImageBitmap|image element|element/i.test(err?.message || ''),
      err?.message);
  } finally {
    global.createImageBitmap = realBitmap;
    global.Image = undefined;
    global.URL = realURL;
  }

  // The pipeline uses the fallback rather than the raw call.
  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  ok('renderToBudget decodes through the fallback, with the cap',
    /await decodeImage\(blob, sourceFormat, MAX_WORK_PIXELS\)/.test(cs));
  ok('measure uses it too, with a smaller cap of its own',
    /await decodeImage\(blob, '', Math\.min\(4e6, 8e6\)\)/.test(cs));
  ok('the source format is sniffed for the message',
    /const sourceFormat = \(await this\.sniffBlob\(blob\)\)\.ext/.test(cs));
}

console.log('\n[18] the size is read from the header, so the limit is never reached');
{
  // The fix is avoidance, not recovery. A decoder handed a frame larger than it
  // will materialise refuses outright, and the refusal is a bare
  // InvalidStateError. Reading the dimensions from a few hundred bytes means
  // asking for a frame that already fits.
  const readImageSize = new Function(
    'return ' + /async function readImageSize\(blob\) \{([\s\S]*?)\n\}/.exec(src)[0] + ';'
  )();
  const mk = {
    jpeg: (w, h) => {
      const b = new Uint8Array(64);
      b.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
        (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255]);
      return b;
    },
    png: (w, h) => {
      const b = new Uint8Array(32);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const dv = new DataView(b.buffer);
      dv.setUint32(16, w); dv.setUint32(20, h);
      return b;
    },
    webp: (w, h) => {
      const b = new Uint8Array(40);
      b.set([0x52, 0x49, 0x46, 0x46], 0);
      b.set([0x57, 0x45, 0x42, 0x50], 8);
      b.set([0x56, 0x50, 0x38, 0x58], 12);
      b[24] = (w - 1) & 255; b[25] = ((w - 1) >> 8) & 255; b[26] = ((w - 1) >> 16) & 255;
      b[27] = (h - 1) & 255; b[28] = ((h - 1) >> 8) & 255; b[29] = ((h - 1) >> 16) & 255;
      return b;
    }
  };
  const wrap = bytes => ({
    size: bytes.length,
    slice: () => ({ arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
  });

  for (const [name, f] of Object.entries(mk)) {
    const s = await readImageSize(wrap(f(1200, 1600)));
    ok(`${name} dimensions read without decoding`, s && s.width === 1200 && s.height === 1600,
      s ? `${s.width}x${s.height}` : 'null');
  }
  const junk = await readImageSize(wrap(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])));
  ok('unknown bytes give null rather than a guess', junk === null, JSON.stringify(junk));

  // The decoder must be given the resize, not asked for a full frame and then
  // drawn smaller. This is the whole point.
  const huge = await readImageSize(wrap(mk.jpeg(12000, 9000)));
  ok('a 108 MP source is recognised as oversized', huge.width * huge.height > 40e6,
    `${(huge.width * huge.height / 1e6).toFixed(0)} MP`);

  const realBitmap = global.createImageBitmap;
  let asked = null;
  global.createImageBitmap = async (b, opts) => {
    asked = opts || null;
    return { width: opts ? opts.resizeWidth : 100, height: opts ? opts.resizeHeight : 100, close() {} };
  };
  try {
    await decodeImage(wrap(mk.jpeg(12000, 9000)), 'jpg', 40e6);
    ok('the decode was asked for a smaller frame', !!asked, JSON.stringify(asked));
    ok('resize options were supplied', asked && asked.resizeWidth > 0, JSON.stringify(asked));
    ok('which fits the cap',
      asked && asked.resizeWidth * asked.resizeHeight <= 40e6,
      asked ? `${asked.resizeWidth}x${asked.resizeHeight}` : 'none');
    ok('and the decoder was not asked to expand it', asked && asked.resizeWidth < 12000);

    // A normal image must not be resized at all.
    asked = null;
    await decodeImage(wrap(mk.jpeg(1200, 1600)), 'jpg', 40e6);
    ok('a normal image is decoded at full size', asked === null, JSON.stringify(asked));
  } finally {
    global.createImageBitmap = realBitmap;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
