// The shared page moves a little after the board was found (scrolling, a banner, zoom).
// Noctaire must still read every piece right. Run: xvfb-run -a node tests/live-shift.cjs
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:5173';
const SITE = process.env.SITE || BASE;
const SET = process.env.SET || 'cburnett';
const POS = 'r1b2rk1/pp1p1ppp/5n2/qP2b1N1/4P3/n7/P3KPPP/RN1Q3R';
let failed = 0;
const check = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };
const flat = (fen) => [...fen.split(' ')[0].replace(/\//g, '')].flatMap((c) => (/\d/.test(c) ? Array(+c).fill('.') : [c]));
const sq = (j) => 'abcdefgh'[j & 7] + (8 - (j >> 3));

(async () => {
  // name, what happens on the site after the board was found
  const cases = [
    ['page scrolled by 14 % of a square', { dy: 0.14 }],
    ['page scrolled the other way by 18 %', { dy: -0.18 }],
    ['page moved sideways by 10 %', { dx: 0.1 }],
    ['page zoomed by 1.5 %', { zoom: 1.015 }],
    ['page moved by a third of a square', { dy: 0.33, dx: 0.05 }],
  ];
  const one = async ([name, mv]) => {
    // a browser of its own: the captured tab is chosen by title
    const br = await chromium.launch({ channel: 'chromium', headless: true, args: ['--auto-select-tab-capture-source-by-title=FakeChessSite'] });
    const ctx = await br.newContext({ viewport: { width: 1280, height: 820 } });
    const site = await ctx.newPage();
    await site.goto(`${SITE}/tests/fakesite.html?set=${SET}&size=560&fen=${encodeURIComponent(POS + ' w - - 0 1')}`);
    await site.waitForFunction(() => window.ready);
    const app = await ctx.newPage();
    await app.goto(BASE + '/');
    await app.waitForFunction(() => window.__noctaire);
    const dialog = () => app.waitForSelector('#dlg-setup[open] #ed-live:not([hidden])', { timeout: 12000 });
    await app.click('[data-mode="live"]');
    if (await app.$('#live-ack')) await app.check('#live-ack'); else await app.check('#live-kind-now'); // (older versions had a checkbox)
    await app.click('#live-start');
    await dialog();
    // what the user sees in the "check position" dialog
    const cells = () => app.$$eval('#ed-board [data-i]', (els) => els.map((e) => { const m = /([wb])([PNBRQK])\.svg/.exec(e.innerHTML); return !m ? '.' : m[1] === 'w' ? m[2] : m[2].toLowerCase(); }).join(''));
    const want = flat(POS).join('');
    const first = await cells();
    await app.click('#dlg-setup [data-close]');
    await site.evaluate(({ dx = 0, dy = 0, zoom = 1 }) => { const b = document.getElementById('board'); const s = b.offsetWidth / 8; b.style.left = b.offsetLeft + dx * s + 'px'; b.style.top = b.offsetTop + dy * s + 'px'; b.style.transformOrigin = '0 0'; b.style.transform = `scale(${zoom})`; }, mv);
    await app.waitForTimeout(900);
    if (!(await app.$('#dlg-setup[open]'))) await app.click('#live-resync');
    await dialog();
    const got = await cells();
    const bad = [...want].map((c, j) => (c === got[j] ? '' : `${sq(j)}:${c}>${got[j]}`)).filter(Boolean);
    check(name, first === want && !bad.length, `first read ${first === want ? 'right' : 'WRONG'}, after the move ${bad.length ? 'wrong: ' + bad.join(' ') : 'right'}`);
    await br.close();
  };
  // two browsers at a time: more would starve each other
  const queue = [...cases];
  await Promise.all([0, 1].map(async () => { for (let c; (c = queue.shift()); ) await one(c).catch((e) => check(c[0], false, String(e.message).split('\n')[0])); }));
  process.exit(failed ? 1 : 0);
})();
