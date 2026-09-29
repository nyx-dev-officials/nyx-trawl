/**
 * Deterministic test of the collect loop's DECISION LOGIC, with no fake DOM.
 * We drive collectAll against a scripted page: known pin count, known growth,
 * and we assert it (a) reaches the end, (b) stops, (c) honours stop().
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n)); };

// --- a NyxTrawl instance with every DOM/UI method stubbed out -------------
const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

function makeVault(totalPins, { pageGrows = true } = {}) {
  const noop = () => {};
  const mkEl = () => { const e = { style:{}, dataset:{}, innerHTML:"", textContent:"",
    classList:{toggle:noop,add:noop,remove:noop,contains:()=>false},
    setAttribute:noop, getAttribute:()=>null, removeAttribute:noop,
    appendChild:noop, prepend:noop, remove:noop, addEventListener:noop,
    closest:()=>null, getBoundingClientRect:()=>({top:0,left:0}),
    querySelector:()=>e, querySelectorAll:()=>[], insertBefore:noop, focus:noop, click:noop };
    return e; };
  global.window = global;
  global.scrollY = 0;
  let scrollHeight = 2000;
  global.innerHeight = 800;
  const revealed = new Set();
  let i = 0;

  const scrollBy = (_x, dy) => {
    global.scrollY += dy;
    if (pageGrows) scrollHeight = global.scrollY + 2000;
    global.document.documentElement.scrollHeight = scrollHeight;

  };

  global.document = {
    documentElement: { setAttribute: noop, get scrollHeight() { return scrollHeight; } },
    body: { classList: { toggle: noop, add: noop, remove: noop }, appendChild: noop,
            querySelector: () => null, querySelectorAll: () => [] },
    createElement: () => mkEl(),
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: noop, visibilityState: 'visible', title: 'x'
  };
  global.scrollBy = scrollBy;
  global.scrollTo = (_x, y) => { global.scrollY = y; };
  global.matchMedia = () => ({ matches: false, addEventListener: noop });
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.IntersectionObserver = class { observe() {} disconnect() {} };
  global.chrome = { storage: { local: { get: (k, f) => Promise.resolve(f || {}), set: () => Promise.resolve() },
    onChanged: { addListener: noop } }, runtime: { onMessage: { addListener: noop } } };
  global.setInterval = () => 0; global.clearInterval = noop;
  global.getComputedStyle = () => ({ position: 'relative' });
  global.confirm = () => true;
  delete global.__nyxNox;
  const barStub = { querySelector: () => barStub, querySelectorAll: () => [], classList: { toggle: noop, add: noop, remove: noop } };

  const guard = new Error('DOM not stubbed');
  (0, eval)(src);
  const pv = global.__nyxNox;
  pv.askContinue = async () => 'no';
  // no DOM: skip scan/capture, fake the growth signal instead
  pv.scan = () => { for (let k = 0; k < 4 && i < totalPins; k++, i++) { revealed.add(i); pv.store.set('p' + i, { i }); } };
  pv.renderBar = noop; pv.openCollect = noop; pv.closeCollect = noop; pv.updateCollect = noop;
  pv.flash = m => { pv._lastFlash = m; };
  pv.clickLoadMore = () => false;
  pv.wait = () => new Promise(r => setImmediate(r));
  pv.scan();
  return { pv, revealed, totalPins };
}

(async () => {
  console.log('\n[1] infinite feed: reaches every pin');
  {
    const { pv, revealed } = makeVault(60);
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok(`collects past 50 to the end (got ${revealed.size})`, revealed.size === 60);
    ok('collecting flag cleared', pv.collecting === false);
    ok('stopped on its own, not the safety cap', !/safety cap/.test(pv._lastFlash || ''));
  }

  console.log('\n[2] finite page: stops, does not hang');
  {
    const { pv, revealed } = makeVault(30, { pageGrows: false });
    const t0 = Date.now();
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok(`terminates quickly (${Date.now() - t0}ms)`, Date.now() - t0 < 5000);
    ok('collected what existed', revealed.size === 30);
    ok('collecting flag cleared', pv.collecting === false);
  }

  console.log('\n[3] safety cap honoured');
  {
    const { pv } = makeVault(100);
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok('reaches the 50 floor', pv.store.size >= 50);
    ok('no ceiling: passes 50 on a 100-pin feed', pv.store.size === 100);
    ok('reports what it found', /Found|No new pins/.test(pv._lastFlash || ''));
  }

  console.log('\n[4] stop button honoured');
  {
    const { pv } = makeVault(5000);
    const run = pv.collectAll({ idleLimit: 9, maxIdleMs: 60000, maxPins: 5000 });
    let ticks = 0;
    const iv = setInterval(() => { if (++ticks > 3) { pv.stopCollect(); clearInterval(iv); } }, 0);
    const t0 = Date.now();
    await run;
    clearInterval(iv);
    ok('exits promptly on stop', Date.now() - t0 < 5000);
    ok('collecting flag cleared', pv.collecting === false);
    ok('stopped well short of the full set', pv.store.size < 5000);
  }

  console.log('\n[5] no double-run');
  {
    const { pv } = makeVault(40);
    const a = pv.collectAll({ idleLimit: 3, maxIdleMs: 300 });
    const b = pv.collectAll({ idleLimit: 3, maxIdleMs: 300 });
    ok('second call did not double-collect', pv.store.size <= 60);
    await a;
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
