/**
 * End-to-end check of the export path, using the shipped content.js methods
 * and the real ZIP writer. Writes an actual .zip to disk and reads it back with
 * unzip, so what is verified is the artifact a user would receive.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const path0 = require('path');
const root = path0.join(__dirname, '..');
const OUT = path0.join(require('os').tmpdir(), 'nyx-verify-export');
const src = fs.readFileSync(path0.join(root, 'content', 'content.js'), 'utf8');

function method(name) {
  const m = new RegExp(`\\n  (?:static )?(?:async )?${name}\\(`).exec(src);
  if (!m) throw new Error('no method ' + name);
  let d = 0, s = false, e = m.index;
  for (let k = m.index; k < src.length; k++) {
    if (src[k] === '{') { d++; s = true; }
    else if (src[k] === '}') { d--; if (s && d === 0) { e = k; break; } }
  }
  return src.slice(m.index + 1, e + 1).replace(/^static /, '');
}

// The real writer, loaded from the real file.
(0, eval)(fs.readFileSync(path0.join(root, 'content', 'zip.js'), 'utf8'));

const need = [
  'safeName', 'fileNameFor', 'buildCsv', 'buildMediaMd', 'laneCount', 'noteOnce',
  'resetErrorNotes', 'wait', 'estimateSize', 'folderFor', 'folderName',
  'runPipelineInner', 'saveOne', 'saveBlob', 'describe', 'toDataUrl'
];
// FOLDER is a top-level constant in content.js that folderFor reads. Read it
// from the source rather than hardcoding, so a rename cannot leave this
// verifying a path the product no longer uses.
globalThis.FOLDER = /const FOLDER = '([^']+)'/.exec(src)[1];
const Klass = (0, eval)('(class {' + need.map(method).join('\n') + '})');
const pv = new Klass();

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

// Formatting helpers used only for the on-screen summary. Not the subject of
// this check, so they are defined here rather than extracted.
globalThis.fmtBytes = n => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};
globalThis.fmtClock = s => {
  if (!isFinite(s) || s < 0) return '0:00';
  if (s > 3599) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const added = [];
const realAdd = globalThis.NyxTrawlZip.ZipWriter.prototype.add;
globalThis.NyxTrawlZip.ZipWriter.prototype.add = function (n, d) { added.push(n); return realAdd.call(this, n, d); };

pv.settings = {
  fileNaming: 'title', quality: 90, maxRetries: 2, concurrency: 2,
  outputFormat: 'image/webp', enhanceOn: false, upscaleTo: 0, sharpen: 0,
  denoise: 0, contrast: 1, saturation: 1, includeCsv: true, sizeTarget: 0,
  notifyOnDone: false,
};
Object.assign(pv, {
  failed: [], flash: () => {}, renderBar: () => {}, openProgress: () => {},
  updateProgress: () => {}, closeProgress: () => {}, resetErrorNotes: () => {},
  noteOnce: () => {}, archiveCount: 0, wait: () => Promise.resolve(),
  // Reads the DOM for the board name. The download path is not what this script
  // verifies, so it is stubbed to a fixed name.
  safeBoardName: () => 'ui ux design',
  notify: () => {},
  resolveFormat: async () => 'image/webp',
});

// Captures the finished archive instead of handing it to the downloads API.
const written = [];
pv.saveBlob = async (rec, name, folder, blob) => {
  written.push({ name, bytes: Buffer.from(await blob.arrayBuffer()) });
};

const KB = n => new Uint8Array(n).fill(65);
pv.saveOne = async (rec, i, ctx) => {
  const ext = rec.type === 'video' ? 'mp4' : rec.type === 'gif' ? 'gif' : 'webp';
  rec.ext = ext;
  rec.savedName = pv.safeName(rec, i, ext);
  rec.finalKb = 2048;
  rec.actualKb = 2100;
  if (rec.type === 'image') rec.passthrough = false;
  else { rec.passthrough = true; rec.note = 'video copied without re-encoding'; }
  const size = 64 * 1024;
  ctx.archive.add(rec.savedName, KB(size));
  ctx.manifest.push({ rec });
  ctx.onSaved({ count: 1, bytes: size });
  return { ok: true, bytes: size };
};

const queue = [
  ['Poster layout', 'image', 'a1'],
  ['Brand loop | reel', 'video', 'b2'],
  ['Grid study', 'image', 'c3'],
  ['Explainer cut', 'video', 'd4'],
  ['Loading anim', 'gif', 'e5'],
].map(([title, type, id], k) => ({
  id: id.repeat(16), type, title, selected: true, order: k, skipped: false,
  url: `https://www.pinterest.com/pin/${id.repeat(8)}/`,
  sourceUrl: `https://www.pinterest.com/pin/${id.repeat(8)}/`,
  width: 1200, height: 800,
}));

(async () => {
  await pv.runPipelineInner(queue);

  ok('one archive was written', written.length === 1, written.map(w => w.name).join(' | '));
  const zipPath = path.join(OUT, written[0].name);
  fs.writeFileSync(zipPath, written[0].bytes);

  // Read it back with a real unzip, so the bytes are what a user would get.
  const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split(/\r?\n/).filter(Boolean);

  console.log('\n  archive contents:');
  for (const n of listing) console.log('    ' + n);
  console.log('');

  ok('5 media files', listing.filter(n => /\.(webp|mp4|gif)$/.test(n)).length === 5);
  ok('videos.md is in the archive', listing.includes('videos.md'));
  ok('pins.csv is in the archive', listing.includes('pins.csv'));
  ok('a gif was saved as .gif', listing.some(n => /\.gif$/.test(n)));
  ok('a video was saved as .mp4', listing.some(n => /\.mp4$/.test(n)));
  ok('a still was saved as .webp', listing.some(n => /\.webp$/.test(n)));

  const md = execFileSync('unzip', ['-p', zipPath, 'videos.md'], { encoding: 'utf8', maxBuffer: 1e8 });
  ok('the markdown names both videos', (md.match(/\| video \|/g) || []).length === 2, String((md.match(/\| video \|/g) || []).length));
  ok('the markdown names the gif', (md.match(/\| gif \|/g) || []).length === 1);
  // Only the three non-image pins belong in videos.md. The two stills (a1, c3)
  // must NOT be here, which is what the next assertion checks.
  ok('every non-image source link is present',
    ['b2', 'd4', 'e5'].every(h => md.includes(h.repeat(8))),
    'checking 3 pin ids');
  ok('no image pin is listed', !md.includes('a1a1a1a1') && !md.includes('c3c3c3c3'));
  ok('no image is listed as a video', !/\| image \|/.test(md));
  ok('every named file exists in the archive',
    md.split('\n').filter(l => /^\| \d+ /.test(l))
      .every(l => { const m = /`([^`]+)`/.exec(l); return m && listing.includes(m[1]); }));
  ok('a pipe in a title cannot break the table', md.includes('Brand loop \\| reel'));
  ok('the ts caveat is stated', /no browser will play/.test(md));

  const csv = execFileSync('unzip', ['-p', zipPath, 'pins.csv'], { encoding: 'utf8', maxBuffer: 1e8 });
  const csvFiles = csv.split('\r\n').slice(1).map(l => /"[^"]*","([^"]*)"/.exec(l)[1]);
  ok('every csv filename is really in the archive', csvFiles.every(n => listing.includes(n)),
    csvFiles.filter(n => !listing.includes(n)).join(' | ') || 'all match');

  console.log(`\n  --- videos.md as it lands in the archive ---`);
  console.log(md.split('\n').slice(0, 16).map(l => '  ' + l).join('\n'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
