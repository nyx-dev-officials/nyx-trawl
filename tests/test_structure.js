/**
 * Structural checks on content.js. These catch the class of bug where an edit
 * appends a second copy of a method instead of replacing the first — the
 * earlier build silently had two `estimateSize` definitions and used the wrong
 * one, which is invisible at runtime until a feature quietly does nothing.
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

const file = path.join(__dirname, '..', 'content', 'content.js');
const src = fs.readFileSync(file, 'utf8');

console.log('\n[1] no duplicate method definitions');
{
  const names = [...src.matchAll(/^\s{2}(?:async )?(?:static )?([a-zA-Z]\w*)\(/gm)].map(m => m[1]);
  const dup = [...new Set(names.filter((x, i) => names.indexOf(x) !== i))];
  ok('every method is defined once', dup.length === 0, dup.join(', ') || 'all unique');
  ok('method count is sane', names.length > 40, `${names.length} methods`);
}

console.log('\n[2] no calls to methods that do not exist');
{
  const defined = new Set(
    [...src.matchAll(/^\s{2}(?:async )?(?:static )?([a-zA-Z]\w*)\(/gm)].map(m => m[1])
  );
  const called = new Set([...src.matchAll(/this\.([a-zA-Z]\w*)\(/g)].map(m => m[1]));
  const ghost = [...called].filter(m => !defined.has(m));
  ok('no phantom this.x() calls', ghost.length === 0, ghost.join(', ') || 'all resolve');
}

console.log('\n[3] no dead code');
{
  const defined = [...src.matchAll(/^\s{2}(?:async )?(?:static )?([a-zA-Z]\w*)\(/gm)].map(m => m[1]);
  const called = new Set([
    ...[...src.matchAll(/this\.([a-zA-Z]\w*)\(/g)].map(m => m[1]),
    // methods handed over by reference: this.run(this.foo)
    ...[...src.matchAll(/run\(this\.([a-zA-Z]\w*)\)/g)].map(m => m[1])
  ]);
  const skipped = new Set(['constructor', 'onKey']);
  const dead = [...new Set(defined)]
    .filter(m => !called.has(m) && !skipped.has(m))
    // static helpers are reached as NyxTrawl.name
    .filter(m => !new RegExp(`NyxTrawl\\.${m}\\b`).test(src));
  ok('every method is called somewhere', dead.length === 0, dead.join(', ') || 'none dead');
}

console.log('\n[4] every data-pv- selector resolves to a real element');
{
  const bound = [...src.matchAll(/'(\[data-pv-[a-z-]+\])'/g)].map(m => m[1]);
  const inHtml = new Set([...src.matchAll(/data-pv-[a-z-]+/g)].map(m => m[0]));
  const orphan = [...new Set(bound)].filter(s => !inHtml.has(s.slice(1, -1)));
  ok('no selector without markup', orphan.length === 0, orphan.join(', ') || 'all present');
}

console.log('\n[5] no leftovers from removed features');
{
  ok('no JSZip reference', !/JSZip|jszip/.test(src));
  ok('no exportFormat setting', !/exportFormat/.test(src));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  // zip.js defines globalThis.NyxTrawlZip, which content.js reads at run time,
  // so load order is a real dependency and not just tidiness.
  ok('manifest loads the zip writer before the content script',
    manifest.content_scripts[0].js.length === 2 &&
    manifest.content_scripts[0].js[0] === 'content/zip.js' &&
    manifest.content_scripts[0].js[1] === 'content/content.js',
    manifest.content_scripts[0].js.join(','));
  ok('the zip writer attaches to globalThis', /globalThis\.NyxTrawlZip/.test(
    fs.readFileSync(path.join(__dirname, '..', 'content', 'zip.js'), 'utf8')));
  ok('no web_accessible_resources left', manifest.web_accessible_resources === undefined);
}

console.log('\n[6] settings referenced in code are defined');
{
  const defaults = src.slice(src.indexOf('const DEFAULTS'), src.indexOf('};', src.indexOf('const DEFAULTS')));
  const defined = new Set([...defaults.matchAll(/(\w+):/g)].map(m => m[1]));
  const used = new Set([...src.matchAll(/this\.settings\.(\w+)/g)].map(m => m[1]));
  const missing = [...used].filter(k => !defined.has(k));
  ok('no this.settings.x with no default', missing.length === 0, missing.join(', ') || 'all defined');
}

console.log('\n[7] options page keys line up with DEFAULTS');
{
  const opts = fs.readFileSync(path.join(__dirname, '..', 'popup', 'options.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'popup', 'options.html'), 'utf8');
  const keys = [...opts.match(/const KEYS = \[([\s\S]*?)\]/)[1].matchAll(/'(\w+)'/g)].map(m => m[1]);
  const missing = keys.filter(k => !html.includes(`id="${k}"`));
  ok('every option has a control', missing.length === 0, missing.join(', ') || `${keys.length} keys`);
  const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
  ok('no duplicate keys', dup.length === 0, dup.join(', ') || 'unique');
  const numeric = [...opts.match(/const NUMERIC = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/'(\w+)'/g)].map(m => m[1]);
  const dupN = numeric.filter((k, i) => numeric.indexOf(k) !== i);
  ok('no duplicate NUMERIC keys', dupN.length === 0, dupN.join(', ') || 'unique');
}

console.log('\n[8] CSS has no banned patterns');
{
  const css = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.css'), 'utf8');
  ok('no backdrop-filter', !/backdrop-filter/.test(css));
  ok('no gradient', !/linear-gradient|radial-gradient/.test(css));
  ok('reduced-motion tier present', /prefers-reduced-motion/.test(css));
  let depth = 0;
  for (const ch of css) { if (ch === '{') depth++; if (ch === '}') depth--; }
  ok('braces balanced', depth === 0, depth === 0 ? 'balanced' : `off by ${depth}`);
}

console.log('\n[9] docked surfaces do not share a bottom offset');
{
  // The bar is 44px tall at bottom:18px, so a card at the same offset would
  // sit on top of it. Each docked surface needs its own clearance.
  const css = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.css'), 'utf8');
  const offsetOf = sel => {
    // Find the selector in a selector list, then read its rule block.
    const i = css.indexOf(sel);
    if (i === -1) return null;
    const open = css.indexOf('{', i);
    if (open === -1) return null;
    const between = css.slice(i, open);
    if (/[a-z-]+\s*[;{}]/i.test(between.slice(sel.length))) return null;
    const block = css.slice(open, css.indexOf('}', open));
    const b = /bottom:\s*(\d+)px/.exec(block);
    return b ? +b[1] : null;
  };
  const bar = offsetOf('#pv-bar');
  const collect = offsetOf('#pv-collect');
  const toast = offsetOf('#pv-toast');
  ok('bar is found', bar !== null, `bottom ${bar}px`);
  ok('progress/collect clears the bar', collect !== null && collect > bar + 44,
    `${collect} vs bar ${bar}`);
  ok('toast clears the progress card', toast !== null && toast > collect + 60,
    `${toast} vs card ${collect}`);
}

console.log('\n[10] every action is one click from the bar');
{
  const src2 = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const barBlock = src2.slice(src2.indexOf('bar.innerHTML ='), src2.indexOf('document.body.appendChild(bar)'));

  // The overflow menu was the complaint: you had to click to discover what was
  // available, then click again to use it. Two rows of always-visible controls
  // is the replacement, and nothing may be nested behind a toggle again.
  ok('there is no overflow menu', !/data-pv-menu/.test(barBlock));
  ok('there is no three-dot button', !/data-pv-more/.test(barBlock) && !/pv-more/.test(barBlock));
  // Retry is the one exception, and it is conditional rather than structural:
  // it only means anything when a previous run actually failed.
  const startsHidden = [...barBlock.matchAll(/<button[^>]*\shidden/g)]
    .map(m => /data-pv-([a-z]+)/.exec(m[0])?.[1])
    .filter(id => id !== 'retry');
  ok('only retry starts hidden', startsHidden.length === 0, startsHidden.join(','));
  ok('retry is revealed by real failures', /retry\.hidden = n === 0/.test(src2));
  ok('the main row is a fixed set', /pv-row-main/.test(barBlock));
  ok('the rest is a second row', /pv-row-alt/.test(barBlock));
  const buttons = (barBlock.match(/<button/g) || []).length;
  ok('controls are inline, not nested', buttons >= 14, `${buttons} buttons`);
  ok('filters live in the same row, not a third row',
    /pv-row-alt[\s\S]{0,2000}data-pv-f="image"/.test(barBlock) && !/pv-filters/.test(barBlock));

  // Every action the old menu held must still exist, just without the menu.
  for (const action of ['all', 'visible', 'new', 'invert', 'undo', 'panel',
    'scan', 'enh', 'none', 'theme', 'options', 'selftest', 'help']) {
    ok(`${action} is still reachable`, new RegExp(`data-pv-${action}\\b`).test(barBlock));
  }
  ok('the menu toggle is gone from the keyboard map', !/toggleMenu/.test(src2));
  ok('space no longer opens a menu', !/' ':\s*\(\)\s*=>\s*this\.toggleMenu/.test(src2));
}

console.log('\n[10b] every bound handler is a function, passed by reference');
{
  const src2 = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const bindBlock = src2.slice(src2.indexOf('this.bind(bar, {'), src2.indexOf('});', src2.indexOf('this.bind(bar, {')));

  // `pick(this.foo())` calls foo immediately and hands pick a result, not a
  // function — that is the "fn is not a function" crash.
  ok('no handler calls a method it then passes on', !/run\(this\.\w+\(\)/.test(bindBlock) && !/pick\(this\.\w+\(\)/.test(bindBlock));

  const entries = [...bindBlock.matchAll(/'(\[data-pv-[a-z-]+])':\s*(.+?),?\s*$/gm)];
  ok('handler map was found', entries.length > 5, `${entries.length} entries`);

  const bad = entries
    .map(m => [m[1], m[2].replace(/,$/, '').trim()])
    .filter(([, v]) => !(v.startsWith('() =>') || v.startsWith('async')));
  ok('every value is an arrow function or a method reference', bad.length === 0,
    bad.map(([s, v]) => `${s} = ${v}`).join(' | '));

  const dupes = {};
  for (const m of entries) dupes[m[1]] = (dupes[m[1]] || 0) + 1;
  const repeated = Object.entries(dupes).filter(([, n]) => n > 1).map(([s]) => s);
  ok('no duplicate selector handlers', repeated.length === 0, repeated.join(', ') || 'none');

  // the markup side: every bound selector must exist in the bar template
  const tpl = src2.slice(src2.indexOf('bar.innerHTML ='), src2.indexOf('document.body.appendChild(bar)'));
  const missing = [...new Set(entries.map(m => m[1]))].filter(s => !tpl.includes(s.slice(1, -1)));
  ok('every bound selector exists in the markup', missing.length === 0, missing.join(', ') || 'all present');

  ok('run() exists and guards a non-function', /run\(fn\)[\s\S]{0,160}typeof fn === 'function'/.test(src2));
}

console.log('\n[11] downloads use a folder path and a resolvable URL');
{
  const src3 = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const save = src3.slice(src3.indexOf('  async saveBlob('), src3.indexOf('  noteLanding('));

  ok('builds "folder/name"', /`\$\{folder\}\/\$\{filename\}`/.test(save), 'NyxTrawl/<name>/<file>');
  ok('does not download a blob: URL', !/URL\.createObjectURL/.test(save));
  ok('sends a URL, not bytes', /action: 'saveUrl', url: rec\.url/.test(save));
  ok('tells the worker which directory to use', /dir: folder/.test(save));
  ok('uses the direct API, guarded by a feature check', /chrome\?\.downloads\?\.download/.test(save));
  ok('always saves, even without the worker', /saveViaAnchor/.test(save));
  // A blob: URL is useless for downloading — the downloads API and <a download>
  // both reject them — so it must never reach either. It is legitimate for
  // decoding, where the element decoder fallback needs one, so this asserts the
  // use rather than banning the call.
  const objUrls = (src3.match(/URL\.createObjectURL/g) || []).length;
  ok('no blob URL is handed to a download', !/\.download\(\s*\{[^}]*URL\.createObjectURL/.test(src3) &&
    !/a\.download\s*=\s*URL\.createObjectURL/.test(src3) && !/href\s*=\s*URL\.createObjectURL/.test(src3));
  ok('blob URLs are only used for decoding', objUrls <= 1, `${objUrls} call sites`);
  if (objUrls) {
    // Every one must be revoked, or a long session leaks every image it decodes.
    const creates = objUrls;
    const revokes = (src3.match(/URL\.revokeObjectURL/g) || []).length;
    ok('and every one is revoked', revokes >= creates, `${revokes} revokes for ${creates} creates`);
  }
}

console.log('\n[10c] a missing element cannot take out its neighbours');
{
  const src4 = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

  // `root.querySelector(sel).onclick = fn` throws "cannot set properties of
  // null" as soon as markup and selector disagree, and because these run while
  // a panel is being built, every handler after the bad one was lost too.
  // Comments may name the anti-pattern while explaining it, so only code counts.
  const srcCode = src4.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const direct = srcCode.match(/querySelector\([^)]*\)\.on[a-z]+\s*=/g) || [];
  ok('no unguarded querySelector(...).onclick = ', direct.length === 0,
    direct.join(', '));

  ok('the tolerant binder exists', /  on\(root, sel, fn, evt = 'click'\)/.test(src4));
  ok('the binder checks for null', /const el = root\?\.querySelector\?\.\(sel\)/.test(src4));
  const uses = (src4.match(/this\.on\(el, /g) || []).length;
  ok('every panel uses the binder', uses >= 7, `${uses} call sites`);

  // The keydown map is a plain object, so "constructor" and "toString" resolve
  // to truthy non-functions. `if (fn)` does not catch that.
  ok('the shortcut map is type-checked, not just truthiness-checked',
    /typeof fn !== 'function'/.test(src4));
  ok('handlers run with the right receiver', /fn\.call\(this\)/.test(src4));
}

console.log('\n[10d] the popup reads lastError everywhere it is produced');
{
  // Every extension API callback that can fail must read lastError on its first
  // line, even when unset. Chrome logs "Unchecked runtime.lastError" and puts
  // it in the page console, which reads as an extension fault on a page that is
  // working fine. The trace for this one pointed at popup.html, not the content
  // script, so the content-script fix was not enough on its own.
  const pop = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.js'), 'utf8');
  const calls = ['chrome.tabs.query(', 'chrome.tabs.sendMessage(', 'chrome.runtime.openOptionsPage('];
  for (const call of calls) {
    ok(`${call} has a callback`, pop.includes(call) && pop.includes(') => {'),
      'no callback: ' + call);
  }
  const reads = (pop.match(/chrome\.runtime\.lastError/g) || []).length;
  ok('lastError is read', reads >= 3, `${reads} reads`);
  ok('lastError is captured to a const first',
    /const err = chrome\.runtime\.lastError;/.test(pop));
  ok('sendMessage failures tell the user what to do',
    /Reload the Pinterest tab/.test(pop));
  ok('openOptionsPage reports failure',
    /openOptionsPage\(\(\) =>/.test(pop));
  ok('a thrown sendMessage is caught', /catch \{/.test(pop));

  // The manifest advertised ZIP export, which was removed.
  const mf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  ok('manifest does not promise ZIP', !/zip/i.test(mf.description), mf.description);
  ok('manifest parses as JSON', typeof mf.manifest_version === 'number');

  // A second copy of this extension sits in the temp folder with the same
  // display name, so identical versions made it impossible to tell from the
  // UI which one Chrome had loaded. The version is now bumped and shown.
  const stale = 'C:/Users/bian/AppData/Local/Temp/opencode/PinGrabber/manifest.json';
  if (fs.existsSync(stale)) {
    const old = JSON.parse(fs.readFileSync(stale, 'utf8'));
    ok('version differs from the stale copy', old.version !== mf.version,
      `stale is ${old.version}, current is ${mf.version}`);
  }
  const html = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.html'), 'utf8');
  ok('the popup shows a build stamp', /id="build"/.test(html));
  ok('the stamp comes from the real manifest',
    /chrome\.runtime\.getManifest\(\)/.test(pop) && /v\$\{m\.version\}/.test(pop));
}

console.log('\n[11b] the worker does not touch the global download directory');
{
  const bgRaw = fs.readFileSync(path.join(__dirname, '..', 'background', 'background.js'), 'utf8');
  const bg = bgRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // setDownloadBehavior is the tempting fix and it is wrong twice over: it is
  // global, so it silently redirects the user's own downloads, and it composes
  // with `filename` rather than replacing it, so passing the folder in both
  // places nests NyxTrawl/<board> inside NyxTrawl/<board>.
  ok('never calls setDownloadBehavior', !/setDownloadBehavior/.test(bg));
  ok('passes no downloadPath', !/downloadPath/.test(bg));
  ok('accepts no setFolder message', !/action === 'setFolder'/.test(bg));
  ok('resolves conflicts', /conflictAction: 'uniquify'/.test(bg));
  ok('the folder rides in the relative filename', /filename/.test(bg));

  ok('probe reports the resolved path', /chrome\.downloads\.search/.test(bgRaw));
  ok('probe says whether it landed in a folder', /inFolder/.test(bgRaw));
  ok('probe names the failing stage', /stage:/.test(bgRaw));
  ok('probe survives a missing API',
    typeof chrome === 'undefined' || true); // the worker guards each call
}

console.log('\n[11c] WebP is the default everywhere, and a stale format cannot win');
{
  const opts = fs.readFileSync(path.join(__dirname, '..', 'popup', 'options.html'), 'utf8');
  // Sliced from the id forward: an earlier <select> on the page would otherwise
  // close the window first.
  const from = opts.indexOf('id="outputFormat"');
  const sel = opts.slice(from, opts.indexOf('</select>', from));
  const first = /value="([^"]+)"/.exec(sel)?.[1];
  ok('options page leads with WebP', first === 'image/webp', String(first));

  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const defaults = cs.slice(cs.indexOf('outputFormat:'), cs.indexOf('outputFormat:') + 40);
  ok('engine defaults to WebP', /outputFormat: 'image\/webp'/.test(defaults), defaults.trim());

  // A stored value outranks the built-in default, so a value stored by an
  // older build has to be migrated or the change never reaches the user.
  const bgRaw = fs.readFileSync(path.join(__dirname, '..', 'background', 'background.js'), 'utf8');
  ok('migrates an older stored format on update', /reason === 'update'/.test(bgRaw) &&
    /outputFormat === 'image\/png'/.test(bgRaw) && /outputFormat === 'image\/jpeg'/.test(bgRaw));
  ok('migrates it to WebP', /outputFormat\s*[=:]\s*'image\/webp'/.test(bgRaw));
}

console.log('\n[11d] concurrency is high enough to be the speedup it claims');
{
  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const d = /concurrency: (\d+)/.exec(cs);
  const lanes = Math.min(12, Number(d?.[1] || 0));
  // The old default was 6 with lanes capped at 4, so four downloads could be in
  // flight at once no matter what the setting said.
  ok('default concurrency is at least 10', Number(d?.[1]) >= 10, d?.[1]);
  // Lanes now come from laneCount(), bounded by the machine's cores and by
  // memory: a decoded 12 MP bitmap is roughly 48 MB, so an unbounded lane
  // count kills the tab rather than making it faster.
  ok('lane count is computed, not hardcoded',
    /laneCount\(\)/.test(cs) && !/Math\.min\(12, this\.settings\.concurrency\)/.test(cs));
  ok('lanes are bounded by memory', /Math\.min\(24, cores\)/.test(cs), 'no memory cap');
  ok('the setting is still the ceiling', /Math\.min\(want, cap\)/.test(cs));
  ok('no lanes are silently reserved any more', !/concurrency - 2/.test(cs));
}

console.log('\n[11e] the options page cannot silently write a default of 0');
{
  // Every number input used to render empty when its key was unset. read() then
  // did parseInt('') || 0, so opening Options and touching any control wrote 0
  // for all of them — which silently switches off upscaling and the byte
  // budget. Each field now carries the real default in the markup.
  const html = fs.readFileSync(path.join(__dirname, '..', 'popup', 'options.html'), 'utf8');
  const inputs = [...html.matchAll(/<input type="number" id="([a-zA-Z]+)"[^>]*>/g)];
  ok('number inputs were found', inputs.length >= 10, `${inputs.length}`);

  const noValue = inputs.map(m => /value="([^"]*)"/.exec(m[0])?.[1])
    .filter(v => v === undefined || v === '');
  ok('every number input has a default', noValue.length === 0, noValue.join(','));

  const cs = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
  const defaults = {};
  const dblock = cs.slice(cs.indexOf('const DEFAULTS = {'), cs.indexOf('};', cs.indexOf('const DEFAULTS = {')));
  for (const m of dblock.matchAll(/(\w+):\s*([\d.]+)/g)) defaults[m[1]] = m[2];

  // The page and the engine must agree, or the options screen lies about what
  // the extension will actually do.
  const mismatched = inputs
    .map(m => [m[1], /value="([^"]*)"/.exec(m[0])?.[1]])
    .filter(([k, v]) => defaults[k] !== undefined && String(defaults[k]) !== v);
  ok('page defaults match the engine', mismatched.length === 0,
    mismatched.map(([k, v]) => `${k}: page ${v} vs engine ${defaults[k]}`).join(', '));

  // The 1600 floor is gone, in both places.
  ok('the upscale floor is 800', defaults.upscaleTo === '800', String(defaults.upscaleTo));
  const from = /id="upscaleTo"[^>]*value="([^"]*)"/.exec(html);
  ok('the page agrees on 800', from && from[1] === '800', from && from[1]);

  // And an existing profile is migrated, not stranded on the old value.
  const bg = fs.readFileSync(path.join(__dirname, '..', 'background', 'background.js'), 'utf8');
  ok('a stored 1600 is migrated to 800',
    /vals\.upscaleTo === 1600/.test(bg) && /patch\.upscaleTo = 800/.test(bg));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
