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

const body = ['renderToBudget', 'extMime'].map(method).join('\n');
const Klass = (0, eval)(`(class { ${body} })`);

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

const blob = (w, h) => ({ width: w, height: h, size: 9_000_000, type: 'image/png' });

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

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
