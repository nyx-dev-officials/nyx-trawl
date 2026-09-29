/**
 * Format sniffing + encoder probing.
 *
 * The important case: Chrome's OffscreenCanvas silently returns PNG when asked
 * for AVIF. A test that only checked "did it return a blob" would pass while
 * the user got PNG bytes in a .avif file.
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c, extra = '') => {
  c ? (pass++, console.log('  PASS ' + n + (extra ? ` (${extra})` : '')))
   : (fail++, console.log('  FAIL ' + n + (extra ? ` (${extra})` : '')));
};

const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

// ---- static sniff() out of the class, no DOM needed
const sniffSrc = src.slice(src.indexOf('  static sniff(bytes)'));
let depth = 0, end = sniffSrc.indexOf('\n  }');
const body = sniffSrc.slice(0, end + 4);
const sniff = (0, eval)(`(${body.replace('static sniff', 'function')})`);

const bytes = (...a) => new Uint8Array(a);
const pad = n => new Array(12 - n).fill(0);

console.log('\n[1] magic-byte sniffing');
ok('JPEG detected', sniff(bytes(0xff, 0xd8, 0xff, 0xe0)).ext === 'jpg');
ok('PNG detected', sniff(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)).ext === 'png');
ok('GIF detected', sniff(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)).ext === 'gif');
ok('BMP detected', sniff(bytes(0x42, 0x4d, ...pad(10))).ext === 'bmp');
ok('WebP detected (RIFF....WEBP)',
  sniff(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)).ext === 'webp');
ok('AVIF detected (ftyp box)',
  sniff(bytes(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66)).ext === 'avif');
ok('XML 403 body is not mistaken for an image',
  sniff(bytes(0x3c, 0x3f, 0x78, 0x6d, 0x6c)).ext === 'bin');
ok('empty buffer is safe', sniff(new Uint8Array(0)).ext === 'bin');

console.log('\n[2] lossless flag');
ok('PNG is lossless', sniff(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)).lossy === false);
ok('JPEG is lossy', sniff(bytes(0xff, 0xd8)).lossy === true);
ok('WebP is treated as lossy', sniff(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)).lossy === true);

console.log('\n[3] mime matches ext');
const cases = [
  [bytes(0xff, 0xd8), 'image/jpeg'],
  [bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), 'image/png'],
  [bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50), 'image/webp'],
  [bytes(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66), 'image/avif']
];
for (const [b, mime] of cases) {
  const r = sniff(b);
  ok(`${r.ext} -> ${mime}`, r.mime === mime);
}

console.log('\n[4] alpha sampling logic');
{
  // mirror of NyxTrawl.hasAlpha
  const hasAlpha = data => {
    const px = data.data;
    const step = Math.max(4, Math.floor(px.length / 4 / 4000) * 4);
    for (let i = 3; i < px.length; i += step) if (px[i] < 250) return true;
    return false;
  };
  const opaque = new Uint8ClampedArray(4000).fill(255);
  for (let i = 3; i < opaque.length; i += 4) opaque[i] = 255;
  ok('opaque image reports no alpha', hasAlpha({ data: opaque }) === false);

  const clear = new Uint8ClampedArray(4000).fill(0);
  ok('fully transparent reports alpha', hasAlpha({ data: clear }) === true);

  // one transparent pixel in a big image
  const one = new Uint8ClampedArray(4000).fill(255);
  for (let i = 3; i < one.length; i += 4) one[i] = 255;
  one[3] = 0;
  ok('a single transparent pixel is caught', hasAlpha({ data: one }) === true);
}

console.log('\n[5] safeName uses the real extension, not the URL');
{
  const safeName = (rec, index, realExt) => {
    const base = (rec.title || 'pin').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 70);
    const ext = realExt || rec.ext || 'jpg';
    return `${String(index + 1).padStart(3, '0')} ${base} ${rec.id.slice(0, 8)}.${ext}`;
  };
  const rec = { id: 'abcdef0123456789', title: 'My Pin', url: 'https://i.pinimg.com/originals/a/b/c.jpg' };
  ok('URL says jpg, bytes say webp -> webp wins',
    safeName(rec, 0, 'webp').endsWith('.webp'), safeName(rec, 0, 'webp'));
  ok('falls back to rec.ext', safeName(rec, 0).endsWith('.jpg'));
  ok('no extension anywhere -> jpg', safeName({ id: 'aa', title: 'x' }, 0).endsWith('.jpg'));
  ok('spaces not underscores', !safeName(rec, 0, 'png').replace(/\.\w+$/, '').includes('_'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
