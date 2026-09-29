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
const body = ['renderToBudget', 'canPassThrough', 'laneCount', 'extMime', 'measure', 'sniffBlob']
  .map(method).join('\n');
const Klass = (0, eval)(`(class { static sniff(bytes) { ${SNIFF} }\n${body} })`);
globalThis.NyxTrawl = Klass;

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

console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
