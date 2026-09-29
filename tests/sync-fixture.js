/**
 * Regenerates the bar inside tests/ui-review.html from content.js.
 *
 * The fixture is a copy of the real markup, so it drifts the moment the bar
 * changes. Copying it by hand is how the fixture ended up still showing the
 * three-dot menu long after the menu was deleted.
 *
 * Usage: node tests/sync-fixture.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const cs = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');

// The svg() helper, lifted from the source so the icons match too.
const iconBlock = /const ICON = \{([\s\S]*?)\n\};/.exec(cs);
if (!iconBlock) throw new Error('no ICON table in content.js');
const ICON = (0, eval)('({' + iconBlock[1] + '})');
const svg = (n, s) =>
  `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor"` +
  ` stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${ICON[n] || ''}</svg>`;

const a = cs.indexOf('bar.innerHTML = ');
const b = cs.indexOf('`;', a);
const tpl = cs.slice(a + 'bar.innerHTML = '.length + 1, b);
const barHtml = new Function('svg', 'return `' + tpl + '`;')(svg);

const fixPath = path.join(__dirname, 'ui-review.html');
const lines = fs.readFileSync(fixPath, 'utf8').split('\n');

const start = lines.findIndex(l => l.trim() === '<div id="pv-bar">');
const end = lines.findIndex((l, i) => i > start && l.trim() === '</div>' && lines[i - 1].trim() === '');
if (start === -1) throw new Error('no <div id="pv-bar"> in the fixture');

let close = start + 1;
let depth = 1;
for (let i = start + 1; i < lines.length; i++) {
  depth += (lines[i].match(/<div/g) || []).length - (lines[i].match(/<\/div>/g) || []).length;
  if (depth === 0) { close = i; break; }
}

const out = [
  ...lines.slice(0, start),
  '<div id="pv-bar">',
  ...barHtml.split('\n'),
  '</div>',
  ...lines.slice(close + 1)
];
fs.writeFileSync(fixPath, out.join('\n'));
console.log(`fixture bar synced: ${barHtml.split('\n').length} lines replacing ${close - start - 1}`);
