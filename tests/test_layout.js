/**
 * Renders the real bar and measures it.
 *
 * The two-tier bar was visibly broken once: the container was still
 * display:flex in row direction, so the two rows sat side by side, and a stale
 * .pv-i rule forced labelled buttons into a 30px grid cell. Both looked like
 * CSS trivia and neither was catchable by reading the stylesheet.
 *
 * This measures the rendered result, so a repeat of that class of bug fails
 * here instead of in a screenshot.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

const ROOT = path.join(__dirname, '..');
const fixture = path.join(__dirname, 'ui-review.html');

(async () => {
  const browser = await puppeteer.launch({ headless: 'new' });
  const page = await browser.newPage();

  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  await page.setViewport({ width: 1280, height: 800 });
  await page.goto('file:///' + fixture.replace(/\\/g, '/'), { waitUntil: 'load' });
  await page.evaluate(() => { const n = document.getElementById('notes'); if (n) n.remove(); });

  const m = await page.evaluate(() => {
    const bar = document.getElementById('pv-bar');
    const r = bar.getBoundingClientRect();
    const rows = [...bar.querySelectorAll('.pv-row')].map(x => {
      const b = x.getBoundingClientRect();
      return { top: Math.round(b.top), left: Math.round(b.left), w: Math.round(b.width), h: Math.round(b.height) };
    });
    // Anything drawn outside the bar's own box is a layout escape. Hidden
    // controls are skipped: they are supposed to have no box at all, and
    // counting them reported a false failure.
    const br = bar.getBoundingClientRect();
    const escapes = [...bar.querySelectorAll('button, .pv-m-f, .pv-sep')]
      .filter(el => !el.hidden && getComputedStyle(el).display !== 'none')
      .filter(el => {
        const b = el.getBoundingClientRect();
        return b.width === 0 || b.right > br.right + 1 || b.left < br.left - 1;
      }).map(el => el.dataset.pvAll || el.dataset.pvEnh || el.textContent.trim().slice(0, 12));

    // Text that has spilled out of its own button.
    const spills = [...bar.querySelectorAll('.pv-i')].filter(el => {
      const label = el.querySelector('span');
      if (!label) return false;
      return label.scrollWidth > el.clientWidth + 1;
    }).map(el => el.textContent.trim());

    const main = rows[0], alt = rows[1];
    return {
      bar: { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) },
      rows, escapes, spills,
      stacked: !!(main && alt && alt.top > main.top + main.h - 6),
      mainLeft: main && main.left, altLeft: alt && alt.left,
      count: bar.querySelectorAll('button').length,
      labels: bar.querySelectorAll('.pv-i span').length,
      fitsViewport: r.width <= window.innerWidth,
      vw: window.innerWidth
    };
  });

  console.log(`\nbar ${m.bar.w}x${m.bar.h} at y=${m.bar.top}, viewport ${m.vw}`);
  console.log(`rows: ${m.rows.map(r => `${r.w}x${r.h}@${r.top}`).join('  ')}`);
  console.log(`buttons ${m.count}, labelled ${m.labels}`);

  console.log('\n[1] the two rows stack instead of sitting side by side');
  ok('the bar is a column', m.rows.length === 2, `${m.rows.length} rows`);
  ok('row 2 is below row 1', m.stacked,
    `main top ${m.mainLeft && m.rows[0].top}, alt top ${m.rows[1] && m.rows[1].top}`);
  ok('the bar is roughly as tall as two rows', m.bar.h > 60, `${m.bar.h}px`);

  console.log('\n[2] nothing overflows the bar');
  ok('no control escapes the bar box', m.escapes.length === 0, m.escapes.join(', '));
  ok('the bar fits the viewport', m.fitsViewport, `${m.bar.w} vs ${m.vw}`);
  ok('no label spills out of its button', m.spills.length === 0, m.spills.join(', '));

  console.log('\n[3] labels are actually visible');
  // The bug made labelled buttons 30px wide, so the text rendered outside the
  // control. Counting visible labels catches a regression to the icon-only rule.
  const vis = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.pv-i span')];
    return {
      total: els.length,
      shown: els.filter(e => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0).length,
      widest: Math.max(0, ...els.map(e => e.getBoundingClientRect().width))
    };
  });
  ok('labels render at this width', vis.shown >= 8, `${vis.shown}/${vis.total} shown`);
  ok('labels have real width', vis.widest > 12, `${Math.round(vis.widest)}px`);

  console.log('\n[3b] the hidden attribute still hides');
  {
    // .pv-i sets display:inline-flex, which outranks the UA rule for [hidden].
    // Retry was permanently visible with nothing to retry.
    const h = await page.evaluate(() => {
      const r = document.querySelector('[data-pv-retry]');
      const cs = getComputedStyle(r);
      return { hasAttr: r.hasAttribute('hidden'), display: cs.display, w: r.getBoundingClientRect().width };
    });
    ok('retry starts with the attribute', h.hasAttr);
    ok('retry is not displayed', h.display === 'none', h.display);
    ok('retry has no box', h.w === 0, `${h.w}px`);

    // And it comes back when there is something to retry.
    await page.evaluate(() => window.demo.retry());
    const shown = await page.evaluate(() => {
      const r = document.querySelector('[data-pv-retry]');
      return { display: getComputedStyle(r).display, w: r.getBoundingClientRect().width };
    });
    ok('retry appears once it has work', shown.w > 0 && shown.display !== 'none', shown.display);
    await page.evaluate(() => window.demo.retry());
  }

  console.log('\n[3c] the bar is two rows, not three');
  {
    const rows = await page.evaluate(() => {
      const bar = document.getElementById('pv-bar');
      const groups = [...bar.children].filter(el => !el.classList.contains('pv-filters'));
      return { groups: groups.length, h: Math.round(bar.getBoundingClientRect().height) };
    });
    ok('exactly two child rows', rows.groups === 2, `${rows.groups}`);
    // Filters moved into the second row; a third row was the thing the user
    // complained about in the first place.
    ok('under 100px tall at this width', rows.h < 100, `${rows.h}px`);
  }

  console.log('\n[3d] it stays two rows in the worst state');
  {
    // Retry is the widest thing that appears at runtime, so the row has to fit
    // with it showing. The fixture sets button textContent, which wiped the
    // icon and made it wider than the real thing ever gets.
    await page.evaluate(() => window.demo.retry());
    const worst = await page.evaluate(() => {
      const bar = document.getElementById('pv-bar');
      const alt = bar.querySelector('.pv-row-alt');
      const a = alt.getBoundingClientRect();
      return {
        h: Math.round(bar.getBoundingClientRect().height),
        altH: Math.round(a.height),
        iconKept: !!alt.querySelector('[data-pv-retry] svg')
      };
    });
    ok('retry keeps its icon', worst.iconKept);
    // One line is 28px plus the row's 6px borders; a wrap roughly doubles it.
    ok('the second row is a single line', worst.altH < 45, `${worst.altH}px`);
    ok('the bar did not grow a row', worst.h < 100, `${worst.h}px`);
    await page.evaluate(() => window.demo.retry());
  }

  console.log('\n[4] a narrow window still works');
  await page.setViewport({ width: 420, height: 760 });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  const narrow = await page.evaluate(() => {
    const bar = document.getElementById('pv-bar');
    const r = bar.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const escapes = [...bar.querySelectorAll('button, .pv-m-f')]
      .filter(el => !el.hidden && getComputedStyle(el).display !== 'none')
      .filter(el => {
        const b = el.getBoundingClientRect();
        return b.width === 0 || b.right > br.right + 1;
      }).length;
    const rows = bar.querySelectorAll('.pv-row').length;
    return { w: Math.round(r.width), vw: window.innerWidth, escapes, rows, h: Math.round(r.height) };
  });
  console.log(`  narrow bar ${narrow.w}x${narrow.h}, viewport ${narrow.vw}`);
  ok('fits a 420px window', narrow.w <= narrow.vw, `${narrow.w} vs ${narrow.vw}`);
  ok('nothing escapes when narrow', narrow.escapes === 0, `${narrow.escapes} escaped`);
  ok('still two rows', narrow.rows === 2);
  ok('a taller bar is fine when wrapped', narrow.h > 60, `${narrow.h}px`);

  console.log('\n[5] no script errors');
  ok('page threw nothing', errors.length === 0, errors.join(' | '));

  console.log('\n[6] lane count respects the real machine');
  {
    // Checked here rather than in Node because this is the one suite that runs
    // in a browser, so navigator.hardwareConcurrency is the real value and not a
    // read-only stub.
    const cores = await page.evaluate(() => navigator.hardwareConcurrency || 0);
    ok('hardwareConcurrency is visible', cores > 0, String(cores));

    // The cap arithmetic, taken from the real source rather than restated.
    const src = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
    const body = /\n  laneCount\(\) \{([\s\S]*?)\n  \}/.exec(src)[1];
    const at = (cores, want) => page.evaluate((b, cores, want) => {
      // Return the function, then invoke it against an instance that has
      // settings. Calling it immediately would bind `this` to the global object.
      const fn = new Function('navigator', 'return function() {' + b + '};')(
        { hardwareConcurrency: cores });
      return fn.call({ settings: { concurrency: want } });
    }, body, cores, want);

    ok('a 2-core machine gets 2 lanes', await at(2, 24) === 2, String(await at(2, 24)));
    ok('an 8-core machine uses the cores', await at(8, 24) === 8, String(await at(8, 24)));
    ok('a 64-core machine is still capped', await at(64, 500) <= 24, String(await at(64, 500)));
    ok('a low setting is respected on a big machine', await at(64, 3) === 3, String(await at(64, 3)));
    ok('the real machine reports a sane core count', cores >= 1 && cores <= 256, String(cores));
  }

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
