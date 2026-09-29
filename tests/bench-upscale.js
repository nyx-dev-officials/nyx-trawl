/**
 * Upscale floor cost, measured on an image small enough for the floor to apply.
 *
 * The main bench uses 3000x4000 images, where `Math.max(width, upscaleTo)` is
 * a no-op at any floor below 3000 — so it cannot show the effect of changing
 * the floor at all. This one scales a small pin both ways.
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
const METHODS = ['sniffBlob', 'hasTransparency', 'extMime', 'renderToBudget',
  'denoise', 'boxBlurLuma', 'unsharp', 'contrast', 'saturate'];
const SNIFF = /\n  static sniff\(bytes\) \{([\s\S]*?)\n  \}/.exec(src);

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setContent('<!DOCTYPE html><html><body></body></html>');
  await page.evaluate((body, sniffBody) => {
    const K = (0, eval)('(class { static sniff(bytes) {' + sniffBody + '}\n' + body + ' })');
    window.NyxTrawl = K;
    window.pv = new K();
    window.pv.flash = () => {};
  }, METHODS.map(method).join('\n'), SNIFF[1]);

  const out = await page.evaluate(async () => {
    const mk = async (W, H) => {
      const c = new OffscreenCanvas(W, H);
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, '#2b5876'); g.addColorStop(1, '#c98a4b');
      x.fillStyle = g; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 40; i++) {
        x.beginPath();
        x.arc((i * 271) % W, (i * 433) % H, 20 + (i * 29) % 90, 0, 6.28);
        x.fillStyle = `hsla(${(i * 41) % 360} 60% 55% / .5)`;
        x.fill();
      }
      return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    };
    const results = [];
    for (const [w, h] of [[400, 600], [736, 1104]]) {
      const src2 = await mk(w, h);
      for (const floor of [800, 1600]) {
        window.pv.enhanceOn = true;
        window.pv.settings = {
          sizeTarget: 2000, quality: 90, upscaleTo: floor,
          sharpen: 0.6, radius: 1, denoise: 0.3, contrast: 1.06, saturation: 1.08
        };
        const t0 = performance.now();
        const r = await window.pv.renderToBudget(src2, 'image/webp');
        results.push({
          from: `${w}x${h}`, floor,
          to: `${r.width}x${r.height}`,
          ms: Math.round(performance.now() - t0),
          kb: Math.round(r.blob.size / 1024)
        });
      }
    }
    return results;
  });

  console.log('\n  source      floor   result     time      size');
  for (const r of out) {
    console.log(`  ${r.from.padEnd(10)} ${String(r.floor).padEnd(7)} ${r.to.padEnd(10)} ${String(r.ms + ' ms').padStart(6)}   ${r.kb} KB`);
  }
  console.log('');
  await browser.close();
})();
