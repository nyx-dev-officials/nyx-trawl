/**
 * Runs the real HLS assembler against real ffmpeg-generated streams, then
 * probes the result with ffprobe to prove the joined file actually decodes.
 *
 * The stub-based tests prove the playlist parsing and the byte joining. This
 * proves the two things that matter to the user and that a stub cannot: that
 * the output is a decodable video of the right duration, and that the two
 * container shapes are reported honestly.
 *
 * Usage: node tests/verify-hls.js   (needs ffmpeg on PATH)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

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

const has = cmd => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
if (!has('ffmpeg') || !has('ffprobe')) {
  console.log('SKIP ffmpeg or ffprobe not on PATH');
  process.exit(0);
}

const parseHlsPlaylist = new Function(
  'return ' + /function parseHlsPlaylist\(([\s\S]*?)\n\}/.exec(src)[0] + ';'
)();
const HOST = (name, body) => new Function(name, body + '\nreturn ' + name + ';');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-hls-'));
const sh = (bin, args) => execFileSync(bin, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });

console.log('\n[0] generating real HLS streams with ffmpeg');
const gen = (name, extra, len) => {
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
    `testsrc=size=320x240:rate=15:duration=${len}`,
    '-c:v', 'libx264', '-g', '15', '-c:a', 'aac', '-f', 'hls',
    '-hls_time', '1', '-hls_playlist_type', 'vod', ...extra, name],
    { cwd: dir, stdio: 'ignore' });
};
gen('ts.m3u8', ['-hls_segment_filename', 't%03d.ts'], 4);
gen('fmp4.m3u8', ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
  '-hls_segment_filename', 'f%03d.m4s'], 4);
console.log(`  built in ${dir}`);

// Build the assembler with the real body and a host bound to the real files.
const host = Object.create({});
Object.assign(host, {
  abortController: null,
  // fetchBlob returns { blob, sniffed }: it sniffs each candidate to reject
  // non-media bodies, and hands that result on rather than repeating it.
  fetchBlob: async url => {
    const p = path.join(dir, new URL(url).pathname.replace(/^\/+/, ''));
    if (!fs.existsSync(p)) return null;
    const buf = fs.readFileSync(p);
    return {
      blob: {
        size: buf.length, type: '',
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      },
      sniffed: { ext: 'bin', mime: 'application/octet-stream' }
    };
  },
  fetchText: async url => {
    const p = path.join(dir, new URL(url).pathname.replace(/^\/+/, ''));
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  }
});
// The extracted body is a class method, so it needs its name put back. method()
// keeps the original indentation, hence the trim before matching. `this` has to
// be the host at call time, not the Function's own scope.
const assembleBody = method('assembleFromPlaylist')
  .trim()
  .replace(/^async\s+assembleFromPlaylist/, 'async function run');
const assemble = new Function(
  'parseHlsPlaylist', 'HLS_MAX_SEGMENTS', 'HLS_MAX_BYTES',
  assembleBody + '\nreturn run;'
)(parseHlsPlaylist, 2000, 512 * 1024 * 1024);
host.assembleFromPlaylist = (...args) => assemble.apply(host, args);

const probe = file => {
  const out = sh('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration,format_name:stream=codec_type,codec_name,width,height',
    '-of', 'json', file]);
  return JSON.parse(out.toString());
};

(async () => {
  for (const [name, wantBrowser] of [['ts.m3u8', false], ['fmp4.m3u8', true]]) {
    console.log(`\n[${name}]`);
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const r = await host.assembleFromPlaylist(text, 'file:///' + name);

    if (r.error) { ok(`${name} assembled`, false, r.error); continue; }
    ok('assembled without error', true);

    const out = path.join(dir, `joined.${r.ext}`);
    fs.writeFileSync(out, Buffer.from(await r.bytes.arrayBuffer()));

    let info = null;
    try { info = probe(out); } catch (e) { }
    ok('ffprobe decodes the result', !!info, info ? '' : 'ffprobe failed');
    if (info) {
      const v = info.streams?.find(s => s.codec_type === 'video');
      ok('it is a real video stream', !!v && v.codec_name === 'h264', v?.codec_name);
      const dur = Number(info.format?.duration);
      // The source was 4 seconds; anything near that means no frames were lost
      // or duplicated by the join.
      ok('duration matches the source', Math.abs(dur - 4) < 0.6, `${dur}s`);
    }
    ok('browser-playability is reported honestly', r.browserPlayable === wantBrowser,
      `claimed ${r.browserPlayable}, expected ${wantBrowser}`);
    ok('named with the right container', r.ext === (wantBrowser ? 'mp4' : 'ts'), r.ext);
    ok('all segments were joined', r.segments >= 3, `${r.segments}`);
    console.log(`     -> ${path.basename(out)}, ${(fs.statSync(out).size / 1024).toFixed(0)} KB, ${r.segments} segments`);
  }

  console.log('\n[broken] a playlist that lies about its segments is reported');
  {
    const text = '#EXTM3U\n#EXTINF:4.0,\nmissing.ts\n#EXT-X-ENDLIST\n';
    const r = await host.assembleFromPlaylist(text, 'file:///broken.m3u8');
    ok('it fails rather than writing a broken file', typeof r.error === 'string', String(r.error));
    ok('with a specific reason', /segment/.test(r.error || ''), r.error);
  }

  console.log('\n[partial] one missing segment does not silently truncate the video');
  {
    const real = fs.readFileSync(path.join(dir, 'ts.m3u8'), 'utf8')
      .replace(/t000\.ts/, 'gone.ts');
    const r = await host.assembleFromPlaylist(real, 'file:///ts.m3u8');
    // Failing is the honest outcome: a truncated video looks like it played.
    ok('it refuses rather than saving a fragment', typeof r.error === 'string', String(r.error));
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
