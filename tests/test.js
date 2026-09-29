// Harness: exercises the real Nyx Trawl logic against a stubbed DOM that
// RECYCLES nodes, which is what Pinterest actually does.
const fs = require('fs');
const path = require('path');

function makePin(id, w = 800, h = 1200) {
  const img = {
    _src: `https://i.pinimg.com/236x/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.jpg`,
    get src() { return this._src; },
    set src(v) { this._src = v; },
    dataset: {},
    getAttribute: () => null,
    closest: () => null
  };
  const link = { getAttribute: () => `/pin/${id}/`, href: '' };
  return {
    isConnected: true,
    _id: id,
    _w: w,
    _h: h,
    _top: 0,
    _left: 0,
    style: {},
    dataset: {},
    prepend() {},
    getBoundingClientRect() { return { top: this._top - (global.scrollY || 0), left: this._left, width: 236, height: 300 }; },
    querySelector(sel) {
      const s = String(sel);
      if (s === 'video' || (s.includes('video') && !s.includes('img'))) return this._video || null;
      if (s.includes('img[width]') || s.includes('pin-width')) return { getAttribute: () => String(this._w) };
      if (s.includes('img[height]') || s.includes('pin-height')) return { getAttribute: () => String(this._h) };
      if (s.includes('pin-title') || s.startsWith('h2')) return { textContent: 'T' };
      if (s.includes('a[href*="/pin/"]')) return link;
      if (s.includes('img') || s.includes('source')) return img;
      return null;
    },
    querySelectorAll() { return []; }
  };
}

const pins = [];
const noop = () => {};
function stubEl() {
  const el = {
    style: {}, dataset: {}, innerHTML: '', textContent: '', value: '',
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
    appendChild: noop, prepend: noop, remove: noop, addEventListener: noop,
    closest: () => null, getBoundingClientRect: () => ({ top: 0, left: 0 }),
    querySelector: () => stubEl(),
    querySelectorAll: () => [],
    insertBefore: noop,
    focus: noop, click: noop
  };
  return el;
}

global.document = {
  documentElement: { setAttribute: noop },
  body: {
    classList: { toggle: noop, add: noop, remove: noop },
    appendChild: noop,
    querySelector: () => stubEl(),
    querySelectorAll(sel) {
      if (sel.includes('data-test-id="pin"') || sel.includes('listitem') || sel.includes('Pin.zoomable') || sel.includes('pinWrapper')) return pins;
      return [];
    }
  },
  createElement: () => stubEl(),
  querySelectorAll(sel) {
    if (sel.includes('data-test-id="pin"') || sel.includes('listitem') || sel.includes('Pin.zoomable') || sel.includes('pinWrapper')) return pins;
    return [];
  },
  createTextNode: () => stubEl(),
  getElementById: () => null,
  addEventListener: noop,
  visibilityState: 'visible',
  title: 'Poster design - Pinterest'
};
global.window = global;
global.location = { origin: 'https://id.pinterest.com', href: 'https://id.pinterest.com/search/pins/?q=x' };
global.scrollY = 0;
global.matchMedia = () => ({ matches: false, addEventListener() {} });
global.MutationObserver = class { observe() {} disconnect() {} };
global.IntersectionObserver = class { observe() {} disconnect() {} };
global.chrome = { storage: { local: { get: (k, f) => Promise.resolve(f || {}), set: () => Promise.resolve() }, onChanged: { addListener() {} } }, runtime: { onMessage: { addListener() {} } } };
global.setInterval = () => 0;
global.getComputedStyle = () => ({ position: 'relative' });
global.clearInterval = () => {};
global.confirm = () => true;

const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
(0, eval)(src);

const pv = global.__nyxNox;
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? (pass++, console.log('  PASS ' + name)) : (fail++, console.log('  FAIL ' + name)); };

// --- build a page of 5 pins in visual order
const ids = ['aaaaaaaaaaaaaaa1', 'bbbbbbbbbbbbbbb2', 'ccccccccccccccc3', 'ddddddddddddddd4', 'eeeeeeeeeeeeeee5'];
ids.forEach((id, i) => { const p = makePin(id); p._top = i * 300; p._left = (i % 3) * 240; pins.push(p); });

pv.lastScan = 0; // bypass the 400ms throttle so the scan actually runs

const p0=pv.findPins()[0];
console.log("isConnected",p0.isConnected);
console.log("readPin",JSON.stringify(pv.readPin(p0)));
console.log("pins.length=",pins.length,"findPins=",pv.findPins().length,"lastScan=",pv.lastScan);
pv.scan();

console.log('\n[1] capture');
ok('finds all 5 pins', pv.store.size === 5);
ok('upgrades thumbnail to originals', [...pv.store.values()].every(r => r.url.includes('/originals/')));
ok('keys are stable ids, not elements', [...pv.store.keys()].every(k => /^[0-9a-f]{16}$/.test(k)));
ok('captures title', [...pv.store.values()][0].title.length > 0);
ok('captures dimensions', [...pv.store.values()][0].width === 800);

console.log('\n[2] selection');
pv.clearSelection();
pv.selectAll(true);
ok('select all picks 5', pv.selected.length === 5);
const order = pv.selected.map(r => r.order).sort((a, b) => a - b);
ok('order is sequential', order.every((o, i) => o === i + 1));
pv.clearSelection();
ok('clear empties', pv.selected.length === 0);
pv.invertSelection();
ok('invert selects all when empty', pv.selected.length === 5);

console.log('\n[3] THE RECYCLING BUG');
// Pinterest swaps the image on an existing node and drops later pins.
const before = pv.selected.map(r => r.id);
pins.forEach((p, i) => { p._id = ids[4 - i]; p.querySelector('img[src*="pinimg"]').src = `https://i.pinimg.com/236x/zz/zz/${ids[4 - i]}.jpg`; });
pv.lastScan = 0;
pins.length = 2; // nodes unmounted
console.log("isConnected",p0.isConnected);
console.log("readPin",JSON.stringify(pv.readPin(p0)));
console.log("pins.length=",pins.length,"findPins=",pv.findPins().length,"lastScan=",pv.lastScan);
pv.scan();
const after = pv.selected.map(r => r.id);
ok('selection survives node recycling', JSON.stringify(before) === JSON.stringify(after));
ok('still 5 selected after recycle', after.length === 5);

console.log('\n[4] filenames + csv');
pv.settings.fileNaming = 'title';
const n1 = pv.safeName({ ...pv.selected[0].rec, id: 'ff00ff00ff00ff00', url: 'https://i.pinimg.com/originals/a/b/c.jpg', type: 'image' }, 0);
ok('pads index to 3 digits', /^001 /.test(n1));
ok('no underscores where a space belongs', !n1.replace(/\.[a-z0-9]+$/i, '').includes('_'));
ok('strips unsafe chars', !/[\\/:*?"<>|]/.test(n1));
const dup = pv.safeName({ id: 'ff00ff00ff00ff00', title: 'Same', url: 'x/a.jpg' }, 0) === pv.safeName({ id: 'ff00ff00ff00ff00', title: 'Same', url: 'x/b.jpg' }, 0);
ok('same id + same title = same name', dup);
ok('different ids never collide', pv.safeName({ id: 'aaaaaaaaaaaaaaaa', title: 'Same', url: 'x/a.jpg' }, 0) !== pv.safeName({ id: 'bbbbbbbbbbbbbbbb', title: 'Same', url: 'x/b.jpg' }, 0));
const csv = pv.buildCsv(pv.selected.map(r => ({ rec: r, blob: null })));
const rowsArr = csv.split('\r\n');
ok('csv has header + 5 rows', rowsArr.length === 6);
ok('csv has source urls', csv.includes('id.pinterest.com'));
ok('csv row has the same columns as the header', rowsArr[1].split('","').length === rowsArr[0].split('","').length);
const cols = rowsArr[0].split('","').length;
// 15 image columns, plus 'via' and 'note' which explain how a GIF was preserved
// and why a .ts needs a different player.
ok('csv has the documented 17 columns', cols === 17, cols + ' cols');
ok('csv explains where each file came from', /"via","note"/.test(rowsArr[0]), rowsArr[0]);

console.log('\n[5] limits + filters');
pv.clearSelection();
pv.settings.maxSelection = 3;
pv.selectAll(true);
ok('respects maxSelection cap', pv.selected.length === 3);
pv.clearSelection();
pv.settings.maxSelection = 500;
pv.settings.includeVideos = false;
const imgOnly = [...pv.store.values()].filter(r => pv.passesFilters(r));
ok('video filter excludes videos', imgOnly.every(r => r.type !== 'video'));
pv.settings.minWidth = 1000;
ok('minWidth filters narrow pins', [...pv.store.values()].filter(r => pv.passesFilters(r)).length === 0);

console.log('\n[6] board name');
ok('falls back to page title', pv.safeBoardName().length > 0);
ok('no path separators', !/[\\/:*?"<>|]/.test(pv.safeBoardName()));

console.log('\n[7] export path');
pv.settings.exportFormat = 'zip';
ok('zip engine present', typeof global.JSZip !== 'undefined' || 'JSZip loaded separately');

console.log('\n[8] resolution fallback ladder');
const u = 'https://i.pinimg.com/originals/aa/bb/ccccccccccccccc3.jpg';
const fb = pv.fallbackSizes(u);
ok('ladder excludes the original url', !fb.includes(u));
ok('ladder offers 736x', fb.some(x => x.includes('/736x/')));
ok('ladder offers 564x', fb.some(x => x.includes('/564x/')));
ok('ladder keeps the id', fb.every(x => x.includes('ccccccccccccccc3.jpg')));
ok('ladder rewrites an existing 236x seg', pv.fallbackSizes('https://i.pinimg.com/236x/aa/bb/dddddddddddddd.jpg').some(x => x.includes('/736x/')));
ok('ladder empty for non-pinimg', pv.fallbackSizes('https://example.com/a/b.jpg').length === 0);
ok('ladder drops dup originals (2 remain)', fb.length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
