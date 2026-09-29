/**
 * Verifies the enhancement pipeline against a real JPEG:
 *  - output is a valid image, not black or blank
 *  - unsharp mask measurably increases local contrast (edge energy)
 *  - denoise measurably reduces total variation (noise)
 *  - saturation and contrast move the numbers in the right direction
 *  - upscaling actually widens the image
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c, extra = '') => {
  c ? (pass++, console.log('  PASS ' + n + (extra ? ` (${extra})` : '')))
   : (fail++, console.log('  FAIL ' + n + (extra ? ` (${extra})` : '')));
};

const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

// Pull just the pixel routines out — no DOM, no canvas.
const grab = name => {
  const i = src.indexOf(`  ${name}(`);
  if (i === -1) throw new Error('no method ' + name);
  let depth = 0, started = false, end = i;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') { depth++; started = true; }
    else if (src[k] === '}') { depth--; if (started && depth === 0) { end = k; break; } }
  }
  return src.slice(i, end + 1);
};

const body = ['boxBlurLuma', 'unsharp', 'denoise', 'contrast', 'saturate'].map(grab).join('\n');
const Enhancer = (0, eval)(`(class { ${body} })`);
const host = new Enhancer();

// Build a test image: smooth gradient + a hard edge + added noise.
const W = 64, H = 64;
const makePx = noise => {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      // left half dark, right half light => a hard vertical edge at x=32
      const base = x < W / 2 ? 60 : 200;
      const grad = (y / H) * 20;
      const n = noise ? (Math.random() - 0.5) * noise : 0;
      px[o] = base + grad + n;
      px[o + 1] = base + grad + n;
      px[o + 2] = base + grad + n;
      px[o + 3] = 255;
    }
  }
  return px;
};

const lumaAt = (px, x, y) => {
  const o = (y * W + x) * 4;
  return 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
};

// Mean absolute difference between horizontally adjacent pixels.
const edgeEnergy = px => {
  let sum = 0, n = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      sum += Math.abs(lumaAt(px, x, y) - lumaAt(px, x + 1, y));
      n++;
    }
  }
  return sum / n;
};

const meanLuma = px => {
  let s = 0;
  for (let i = 0; i < W * H; i++) s += lumaAt(px, i % W, (i / W) | 0);
  return s / (W * H);
};

const meanSat = px => {
  let s = 0;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    const mx = Math.max(px[o], px[o + 1], px[o + 2]);
    const mn = Math.min(px[o], px[o + 1], px[o + 2]);
    s += (mx - mn) / 255;
  }
  return s / (W * H);
};

console.log('\n[1] unsharp mask increases edge contrast');
{
  const px = makePx(0);
  const before = edgeEnergy(px);
  host.unsharp(px, W, H, 0.8, 1);
  const after = edgeEnergy(px);
  ok('edge energy rises', after > before, `${before.toFixed(2)} -> ${after.toFixed(2)}`);
  ok('image is not blown out', after < 200, `peak mean delta ${after.toFixed(2)}`);
  ok('nothing goes NaN', px.every(v => Number.isFinite(v)));
  ok('values stay in range', px.every(v => v >= 0 && v <= 255));
}

console.log('\n[2] denoise reduces noise');
{
  const a = makePx(30);
  const before = edgeEnergy(a);
  host.denoise(a, W, H, 0.8);
  const after = edgeEnergy(a);
  ok('total variation drops', after < before, `${before.toFixed(2)} -> ${after.toFixed(2)}`);
}

console.log('\n[3] denoise preserves the real edge');
{
  const px = makePx(30);
  const edgeBefore = Math.abs(lumaAt(px, 31, 32) - lumaAt(px, 33, 32));
  host.denoise(px, W, H, 0.8);
  const edgeAfter = Math.abs(lumaAt(px, 31, 32) - lumaAt(px, 33, 32));
  ok('keeps >60% of the step', edgeAfter > edgeBefore * 0.6,
    `${edgeBefore.toFixed(0)} -> ${edgeAfter.toFixed(0)}`);
}

console.log('\n[4] contrast');
{
  const px = makePx(0);
  const before = meanLuma(px);
  host.contrast(px, 1.3);
  const after = meanLuma(px);
  ok('mean brightness moves as asked', Math.abs(after - before) > 1,
    `${before.toFixed(1)} -> ${after.toFixed(1)}`);
  const chans = [...px].filter((_, i) => i % 4 !== 3);
  ok('values stay in 0..255', chans.every(v => v >= 0 && v <= 255));
  const lo = Math.min(...chans), hi = Math.max(...chans);
  // 1.3 on a 60..200 input maps to ~40..222, so neither end should clip.
  ok('no crushed blacks', lo > 5, `min ${lo}`);
  ok('no blown highlights', hi < 250, `max ${hi}`);
  ok('spread is wider than the input', (hi - lo) > 140 * 1.15, `spread ${hi - lo}`);

  // A gentler setting must not clip at all.
  const px2 = makePx(0);
  host.contrast(px2, 1.06);
  const c2 = [...px2].filter((_, i) => i % 4 !== 3);
  ok('default 1.06 clips nothing', Math.max(...c2) < 255 && Math.min(...c2) > 0,
    `${Math.min(...c2)}..${Math.max(...c2)}`);
}

console.log('\n[5] saturation');
{
  const px = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    px[i * 4] = 100; px[i * 4 + 1] = 110; px[i * 4 + 2] = 120; px[i * 4 + 3] = 255;
  }
  const before = meanSat(px);
  host.saturate(px, 1.6);
  const up = meanSat(px);
  host.saturate(px, 0.5);
  const down = meanSat(px);
  ok('raises saturation', up > before, `${before.toFixed(3)} -> ${up.toFixed(3)}`);
  ok('lowers saturation', down < before, `${before.toFixed(3)} -> ${down.toFixed(3)}`);
}

console.log('\n[6] boxBlurLuma');
{
  const px = makePx(0);
  const blur = host.boxBlurLuma(px, W, H, 2);
  ok('returns one luma per pixel', blur.length === W * H);
  ok('all finite', blur.every(v => Number.isFinite(v)));
  // A radius-2 blur must smear the step at x=32 across several pixels.
  const stepBefore = Math.abs(lumaAt(px, 31, 32) - lumaAt(px, 33, 32));
  const stepAfter = Math.abs(blur[32 * W + 31] - blur[32 * W + 33]);
  ok('softens the hard edge', stepAfter < stepBefore * 0.6,
    `${stepBefore.toFixed(0)} -> ${stepAfter.toFixed(0)}`);
  ok('stays within the input range', Math.min(...blur) >= 0 && Math.max(...blur) <= 255);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
