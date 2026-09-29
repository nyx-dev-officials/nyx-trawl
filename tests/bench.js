/**
 * Where does the save time actually go?
 *
 * The complaint was "15 files, 7 MB, one minute, on good wifi". 7 MB over a
 * normal connection is a few seconds, so the cost is CPU, not network. This
 * runs the real pipeline methods on a realistically awkward image and reports
 * the cost of each stage, so the fix targets the thing that is actually slow
 * instead of the thing that looks slow.
 *
 * Usage: node tests/bench.js
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');

const METHODS = [
  'sniffBlob', 'measure', 'hasTransparency', 'extMime', 'probeEncoders',
  'resolveFormat', 'renderToBudget', 'folderFor',
  'denoise', 'boxBlurLuma', 'unsharp', 'contrast', 'saturate'
];

// sniffBlob delegates to the static NyxTrawl.sniff, which lives outside the
// class body, so it has to be supplied alongside.
const SNIFF = /\n  static sniff\(bytes\) \{([\s\S]*?)\n  \}/.exec(src);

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

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', e => console.error('PAGE ERROR', e.message));

  await page.setContent('<!DOCTYPE html><html><body></body></html>');
  await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'content', 'zip.js'), 'utf8') });
  await page.evaluate((body, sniffBody) => {
    // The static sniff lives outside the class body, so it is grafted on.
    const Klass = (0, eval)(
      '(class { static sniff(bytes) {' + sniffBody + '}\n' + body + ' })'
    );
    window.NyxTrawl = Klass;
    const pv = new Klass();
    pv.settings = {
      fileNaming: 'title', quality: 90, maxRetries: 3, concurrency: 12,
      outputFormat: 'image/webp', enhanceOn: false, upscaleTo: 800,
      sharpen: 0.6, radius: 1, denoise: 0.3, contrast: 1.06, saturation: 1.08,
      sizeTarget: 2000
    };
    pv.flash = () => {};
    window.pv = pv;
  }, METHODS.map(method).join('\n'), SNIFF[1]);

  const { noise, photo } = await page.evaluate(async () => {
  // Two shapes of image, because they behave completely differently:
  //  - noisy: worst case for an encoder, and the reason the old chain crawled
  //  - photo: smooth gradients, which is what most actual pins are
  const mkImage = async (kind) => {
    const W = 3000, H = 4000;
    const c = new OffscreenCanvas(W, H);
    const x = c.getContext('2d');
    if (kind === 'photo') {
      const g = x.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, '#2b5876'); g.addColorStop(0.5, '#c98a4b'); g.addColorStop(1, '#1a1a2e');
      x.fillStyle = g; x.fillRect(0, 0, W, H);
      for (let i = 0; i < 60; i++) {
        const r = 60 + (i * 37) % 260;
        x.beginPath();
        x.arc((i * 311) % W, (i * 517) % H, r, 0, Math.PI * 2);
        x.fillStyle = `hsla(${(i * 37) % 360} 60% ${40 + (i % 5) * 8}% / 0.5)`;
        x.fill();
      }
    } else {
      const img = x.createImageData(W, H);
      let s = 12345;
      for (let i = 0; i < img.data.length; i += 4) {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        const v = (s >> 16) & 0xff;
        img.data[i] = v; img.data[i + 1] = (v * 7) & 0xff; img.data[i + 2] = (v * 13) & 0xff;
        img.data[i + 3] = 255;
      }
      x.putImageData(img, 0, 0);
    }
    return c.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
  };

  const run = async (kind) => {
    const source = await mkImage(kind);
    const stages = [];
    const t = (label, fn) => async () => {
      const t0 = performance.now();
      const r = await fn();
      return { label, ms: Math.round(performance.now() - t0), r };
    };
    stages.push(await t('decode', async () => {
      const b = await createImageBitmap(source); const d = [b.width, b.height]; b.close(); return d;
    })());
    stages.push(await t('decode + draw + encode (floor)', async () => {
      const b = await createImageBitmap(source);
      const c = new OffscreenCanvas(3000, 4000);
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(b, 0, 0);
      b.close();
      return { size: (await c.convertToBlob({ type: 'image/webp', quality: 0.5 })).size };
    })());
    stages.push(await t('renderToBudget (enhance OFF)', async () => {
      window.pv.enhanceOn = false;
      window.pv.settings.sizeTarget = 2000;
      const f = await window.pv.renderToBudget(source, 'image/webp');
      return { size: f.blob.size, passes: f.passes, quality: f.quality };
    })());
    stages.push(await t('renderToBudget (enhance ON)', async () => {
      window.pv.enhanceOn = true;
      const f = await window.pv.renderToBudget(source, 'image/webp');
      return { size: f.blob.size, passes: f.passes, quality: f.quality };
    })());
    return { sourceSize: source.size, stages };
  };

  const noise = await run('noise');
  const photo = await run('photo');
  return { noise, photo };
  });

  const mb = n => (n / 1048576).toFixed(2) + ' MB';
  for (const [name, r] of [['NOISY (worst case)', noise], ['PHOTO (typical pin)', photo]]) {
    console.log(`\n${name} — 3000x4000, ${mb(r.sourceSize)} JPEG source, 2 MB WebP target`);
    for (const s of r.stages) {
      const extra = s.r && s.r.size ? ` -> ${mb(s.r.size)}` : '';
      const detail = s.r && s.r.passes ? ` (${s.r.passes} encode${s.r.passes > 1 ? 's' : ''}, q=${s.r.quality && s.r.quality.toFixed(2)})` : '';
      console.log(`  ${String(s.ms).padStart(6)} ms  ${s.label}${extra}${detail}`);
    }
    const off = r.stages.find(s => s.label.includes('enhance OFF'));
    console.log(`  => ${off.ms} ms/image; 15 images on 12 lanes ~ ${((off.ms * Math.ceil(15 / 12)) / 1000).toFixed(1)} s`);
  }

  await browser.close();
})();
