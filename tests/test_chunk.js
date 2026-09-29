/**
 * Tests for the 100-pin chunk prompt and the independent image/video/gif filters.
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n)); };

const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');

function makeVault(totalPins) {
  const noop = () => {};
  const mkEl = () => {
    const e = {
      style: {}, dataset: {}, innerHTML: '', textContent: '',
      classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
      setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
      appendChild: noop, prepend: noop, remove: noop, addEventListener: noop,
      closest: () => null, getBoundingClientRect: () => ({ top: 0, left: 0 }),
      querySelector: () => e, querySelectorAll: () => [], insertBefore: noop, focus: noop, click: noop
    };
    return e;
  };
  global.window = global;
  global.scrollY = 0;
  let scrollHeight = 2000;
  global.innerHeight = 800;
  let i = 0;

  global.document = {
    documentElement: { setAttribute: noop, get scrollHeight() { return scrollHeight; } },
    body: { classList: { toggle: noop, add: noop, remove: noop }, appendChild: noop,
            querySelector: () => null, querySelectorAll: () => [] },
    createElement: () => mkEl(),
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: noop, visibilityState: 'visible', title: 'x'
  };
  global.scrollBy = (_x, dy) => { global.scrollY += dy; scrollHeight = global.scrollY + 2000; };
  global.scrollTo = (_x, y) => { global.scrollY = y; };
  global.matchMedia = () => ({ matches: false, addEventListener: noop });
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.IntersectionObserver = class { observe() {} disconnect() {} };
  global.chrome = { storage: { local: { get: (k, f) => Promise.resolve(f || {}), set: () => Promise.resolve() },
    onChanged: { addListener: noop } }, runtime: { onMessage: { addListener: noop }, getURL: () => 'x', sendMessage: noop } };
  global.setInterval = () => 0; global.clearInterval = noop;
  global.getComputedStyle = () => ({ position: 'relative' });
  global.confirm = () => true;
  delete global.__nyxNox;

  (0, eval)(src);
  const pv = global.__nyxNox;
  pv.scan = () => { for (let k = 0; k < 5 && i < totalPins; k++, i++) pv.store.set('p' + i, { i }); };
  pv.renderBar = noop; pv.openCollect = noop; pv.closeCollect = noop; pv.updateCollect = noop;
  pv.flash = m => { pv._lastFlash = m; };
  pv.clickLoadMore = () => false;
  pv.wait = () => new Promise(r => setImmediate(r));
  pv.scan();
  return { pv };
}

(async () => {
  console.log('\n[1] stops and asks at 100');
  {
    const { pv } = makeVault(1000);
    const asked = [];
    pv.askContinue = async (n) => { asked.push(n); return 'no'; };
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok('asked exactly once', asked.length === 1);
    ok('asked at ~100 pins', asked[0] >= 100 && asked[0] <= 105);
    ok('stopped on "no"', pv.store.size <= 105);
    ok('collecting flag cleared', pv.collecting === false);
  }

  console.log('\n[2] "yes" continues in another 100');
  {
    const { pv } = makeVault(1000);
    const asked = [];
    pv.askContinue = async (n) => { asked.push(n); return asked.length < 3 ? 'yes' : 'no'; };
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok('asked three times', asked.length === 3);
    ok('targets climb: ' + asked.join(', '), asked[0] < asked[1] && asked[1] < asked[2]);
    ok('collected ~300', pv.store.size >= 250 && pv.store.size <= 320);
  }

  console.log('\n[3] "stop" aborts immediately');
  {
    const { pv } = makeVault(1000);
    let calls = 0;
    pv.askContinue = async () => { calls++; return 'stop'; };
    await pv.collectAll({ idleLimit: 4, maxIdleMs: 800, floorPins: 50, chunkSize: 100 });
    ok('asked once then stopped', calls === 1);
    ok('collecting flag cleared', pv.collecting === false);
  }

  console.log('\n[4] short page never asks');
  {
    const { pv } = makeVault(30);
    let calls = 0;
    pv.askContinue = async () => { calls++; return 'yes'; };
    await pv.collectAll({ idleLimit: 3, maxIdleMs: 300, floorPins: 50, chunkSize: 100 });
    ok('no prompt when under 100', calls === 0);
    ok('collected all 30', pv.store.size === 30);
  }

  console.log('\n[5] filters are independent');
  {
    const { pv } = makeVault(0);
    const img = { type: 'image', width: 800, height: 600 };
    const vid = { type: 'video', width: 800, height: 600 };
    const gif = { type: 'gif', width: 800, height: 600 };

    pv.settings.includeImages = false;
    ok('images excluded when off', pv.passesFilters(img) === false);
    ok('videos unaffected', pv.passesFilters(vid) === true);
    ok('gifs unaffected', pv.passesFilters(gif) === true);

    pv.settings.includeImages = true;
    pv.settings.includeVideos = false;
    ok('videos excluded when off', pv.passesFilters(vid) === false);
    ok('images unaffected', pv.passesFilters(img) === true);

    pv.settings.includeVideos = true;
    pv.settings.includeGifs = false;
    ok('gifs excluded when off', pv.passesFilters(gif) === false);
    ok('images still fine', pv.passesFilters(img) === true);

    pv.settings.includeGifs = true;
    ok('all on passes everything', pv.passesFilters(img) && pv.passesFilters(vid) && pv.passesFilters(gif));
  }

  console.log('\n[6] separate settings keys exist');
  {
    const { pv } = makeVault(0);
    ok('includeImages is its own setting', 'includeImages' in pv.settings);
    ok('includeVideos separate', pv.settings.includeVideos !== undefined);
    ok('defaults all true', pv.settings.includeImages === true && pv.settings.includeVideos === true && pv.settings.includeGifs === true);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
