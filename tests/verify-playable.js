/**
 * Does Chrome actually play the files the assembler produces?
 *
 * verify-hls.js proves ffprobe can decode them. That is not the same claim as
 * "opens in a browser", which is what the extension tells the user, so it is
 * worth testing directly instead of inferring it from the container name.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');

const has = c => { try { execFileSync(c, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
if (!has('ffmpeg')) { console.log('SKIP ffmpeg not on PATH'); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-play-'));
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
  'testsrc=size=320x240:rate=15:duration=4', '-c:v', 'libx264', '-g', '15',
  '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
  '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
  '-hls_segment_filename', 'f%03d.m4s', 'v.m3u8'], { cwd: dir, stdio: 'ignore' });

// Join init + fragments the same way the extension does.
const parts = ['init.mp4'];
for (const f of fs.readdirSync(dir).filter(n => /^f\d+\.m4s$/.test(n)).sort()) parts.push(f);
const joined = path.join(dir, 'joined.mp4');
fs.writeFileSync(joined, Buffer.concat(parts.map(p => fs.readFileSync(path.join(dir, p)))));
const tsJoined = path.join(dir, 'joined.ts');
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
  'testsrc=size=320x240:rate=15:duration=4', '-c:v', 'libx264', '-g', '15',
  '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod',
  '-hls_segment_filename', 's%03d.ts', 'vts.m3u8'], { cwd: dir, stdio: 'ignore' });
const tsParts = fs.readdirSync(dir).filter(n => /^s\d+\.ts$/.test(n)).sort();
fs.writeFileSync(tsJoined, Buffer.concat(tsParts.map(n => fs.readFileSync(path.join(dir, n)))));

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  await page.goto('file:///' + path.join(dir, 'index.html').replace(/\\/g, '/').replace('index.html', ''), { waitUntil: 'domcontentloaded' }).catch(() => {});

  for (const [label, file, expectPlayable] of [['joined.mp4', joined, true], ['joined.ts', tsJoined, false]]) {
    const result = await page.evaluate(async (src) => {
      return await new Promise(resolve => {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.src = src;
        const done = ok => resolve({ ok, error: v.error ? `${v.error.code}: ${v.error.message || 'unknown'}` : '' });
        v.addEventListener('loadeddata', () => done(true), { once: true });
        v.addEventListener('error', () => done(false), { once: true });
        setTimeout(() => done(!!v.readyState), 5000);
        v.load();
      });
    }, 'file:///' + file.replace(/\\/g, '/'));

    const agrees = result.ok === expectPlayable;
    console.log(`  ${agrees ? 'PASS' : 'FAIL'}  Chrome ${result.ok ? 'plays' : 'cannot play'} ${label}` +
      `${result.error ? ` (${result.error})` : ''} — extension claims ${expectPlayable ? 'playable' : 'not playable'}`);
  }

  await browser.close();
  fs.rmSync(dir, { recursive: true, force: true });
})();
