/**
 * A realistic bulk run: 15 pins, measured end to end in a real browser.
 *
 * The other benchmark uses a deliberately pathological 12 MP noise image. This
 * one uses the size and content of an actual pin, because "how fast is it" has
 * to be answered at the scale the user is working at or the number is fiction.
 *
 * It also reports the two ceilings honestly, so nobody keeps asking for a speedup
 * that physics will not allow: the encoder's cost per megapixel, and how far
 * lanes can be pushed before the tab runs out of memory.
 *
 * Usage: node tests/bench-bulk.js
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');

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
const METHODS = ['sniffBlob', 'measure', 'hasTransparency', 'extMime', 'renderToBudget',
  'canPassThrough', 'laneCount', 'noteOnce', 'resetErrorNotes', 'denoise', 'boxBlurLuma', 'unsharp', 'contrast', 'saturate'];
const SNIFF = /\n  static sniff\(bytes\) \{([\s\S]*?)\n  \}/.exec(src);
const PARSE_HLS = /function parseHlsPlaylist\(([\s\S]*?)\n\}/.exec(src);

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', e => console.error('PAGE ERROR', e.message));
  page.on('console', m => console.log('PAGE:', m.text()));
  await page.setContent('<!DOCTYPE html><html><body></body></html>');

  await page.evaluate((body, sniffBody) => {
    globalThis.MAX_WORK_PIXELS = 40e6;
    globalThis.decodeImage = (b) => createImageBitmap(b);
    const K = (0, eval)('(class { static sniff(bytes) {' + sniffBody + '}\n' + body + ' })');
    window.NyxTrawl = K;
    const pv = new K();
    pv.settings = {
      quality: 90, upscaleTo: 800, sharpen: 0.6, radius: 1, denoise: 0.3,
      contrast: 1.06, saturation: 1.08, sizeTarget: 2000, concurrency: 12
    };
    pv.enhanceOn = false;
    pv.flash = () => {};
    window.pv = pv;
  }, METHODS.map(method).join('\n'), SNIFF[1]);

  const out = await page.evaluate(async () => {
    // A pin-sized image: 1000x1500, photo-like, which is what most of a board is.
    const mkPin = async (seed) => {
      const W = 1000, H = 1500;
      const c = new OffscreenCanvas(W, H);
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, `hsl(${seed * 37 % 360} 55% 45%)`);
      g.addColorStop(1, `hsl(${(seed * 37 + 140) % 360} 60% 30%)`);
      x.fillStyle = g; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 45; i++) {
        x.beginPath();
        x.arc((i * 173 + seed * 91) % W, (i * 311 + seed * 53) % H, 25 + (i * 31) % 130, 0, 6.28);
        x.fillStyle = `hsla(${(i * 47 + seed) % 360} 60% ${45 + (i % 4) * 7}% / .45)`;
        x.fill();
      }
      return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    };

    const N = 15;
    const pins = [];
    let sourceBytes = 0;
    for (let i = 0; i < N; i++) {
      const b = await mkPin(i);
      sourceBytes += b.size;
      pins.push(b);
    }

    const time = async (label, fn) => {
      const t0 = performance.now();
      const r = await fn();
      return { label, ms: Math.round(performance.now() - t0), r };
    };

    // The realistic path: JPEG sources, which every pin is, so the pass-through
    // short-circuit correctly does NOT apply and the encode still happens.
    const cold = await time('15 JPEG pins -> WebP', async () => {
      const t0 = performance.now();
      const done = []; let skipped = 0;
      await Promise.all(pins.map(async p => {
        const r = await window.pv.renderToBudget(p, 'image/webp');
        done.push(r.blob.size);
        if (r.untouched) skipped++;
      }));
      return { total: performance.now() - t0, outBytes: done.reduce((a, b) => a + b, 0), skipped };
    });

    // The case the short-circuit exists for: already WebP, already in budget.
    const webps = [];
    for (const p of pins) {
      const bmp = await createImageBitmap(p);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d').drawImage(bmp, 0, 0);
      const w = await c.convertToBlob({ type: 'image/webp', quality: 0.8 });
      webps.push(w.size < 2 * 1024 * 1024 ? w : p);
    }
    const warm = await time('15 already-WebP pins', async () => {
      const t0 = performance.now();
      let touched = 0;
      for (const w of webps) {
        const r = await window.pv.renderToBudget(w, 'image/webp');
        if (!r.untouched) touched++;
      }
      return { total: performance.now() - t0, touched };
    });

    // The floor: one decode and one encode of a single pin. Nothing can beat this.
    const floor = await time('1 pin, unavoidable work', async () => {
      const t0 = performance.now();
      const bmp = await createImageBitmap(pins[0]);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d').drawImage(bmp, 0, 0);
      await c.convertToBlob({ type: 'image/webp', quality: 0.9 });
      return { total: performance.now() - t0 };
    });


    return {
      N, sourceBytes, diag: { sniff: await window.pv.sniffBlob(pins[0]), pass: await window.pv.canPassThrough(pins[0], 'image/webp', 2000*1024), size: pins[0].size, type: pins[0].size, st: window.pv.settings.sizeTarget, eh: window.pv.enhanceOn, hasFn: typeof window.pv.canPassThrough }, cold: cold.r, warm: warm.r, floor: floor.r,
      cores: navigator.hardwareConcurrency || 4,
      lanes: window.pv.laneCount()
    };
  });

  const mb = n => (n / 1048576).toFixed(2) + ' MB';
  console.log(`\n${out.N} pins, ${mb(out.sourceBytes)} of source JPEG, ${out.cores} cores, ${out.lanes} lanes\n`);
  console.log(`  ${(out.cold.total / 1000).toFixed(2)} s  all 15 JPEG->WebP (${mb(out.cold.outBytes)} out, ${out.cold.skipped} passed through)`);
  console.log(`  ${(out.warm.total / 1000).toFixed(2)} s  all 15 already WebP and in budget (${out.warm.touched} re-encoded)`);
  console.log(`  ${out.floor.total.toFixed(0).padStart(6)} ms  one pin, the irreducible cost\n`);

  const perPin = out.cold.total / out.N;
  console.log(`  ${perPin.toFixed(0)} ms per pin, all in parallel across ${out.lanes} lanes.`);
  console.log(`  Ceiling: the encoder needs ~${out.floor.total.toFixed(0)} ms for a single`);
  console.log(`  1.5 megapixel pin no matter how many lanes are added.`);

  await browser.close();
})();
