// The whole screen is shared, not just the game: then Noctaire's own board is in the picture, and Noctaire's
// preview shows everything once more in small. Live must follow the game's board, and nothing else.
// Real screen capture; it needs xvfb-run, which it starts itself, one screen for every part. Two parts run at a
// time: with more engines and screens than cores, every look at the board would take seconds.
//   node tests/live-screen.cjs [wide,laptop,tabs,noctaire]     BASE=... SITE=... for other servers
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:5173', SITE = process.env.SITE || 'http://localhost:5173';
const SCREEN = { wide: [2400, 1100], laptop: [1440, 900], tabs: [1440, 900], noctaire: [2400, 1100] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };

const [part, only] = process.argv.slice(2);
if (part !== 'run') {
  const parts = (part || Object.keys(SCREEN).join()).split(','), ok = [];
  const run = (p) => new Promise((done) => {
    let out = '';
    const c = spawn('xvfb-run', ['-a', '-s', `-screen 0 ${SCREEN[p].join('x')}x24`, process.execPath, __filename, 'run', p]);
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d));
    c.on('close', (code) => { console.log(`== ${p}\n${out.trim()}`); done(code === 0 && !out.includes('FAIL')); });
  });
  const next = async () => { while (parts.length) ok.push(await run(parts.shift())); };
  Promise.all([next(), next()]).then(() => { console.log(ok.every(Boolean) ? '\nALL PASSED' : '\nFAILED'); process.exit(ok.every(Boolean) ? 0 : 1); });
} else main().catch((e) => { console.log('FAIL', e); process.exit(1); });

async function main() {
  const br = await chromium.launch({ headless: false, args: ['--auto-select-desktop-capture-source=Entire screen', '--window-position=0,0'] });
  try { await PARTS[only](br); } finally { await br.close(); }
  console.log(`${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.length && results.every(Boolean) ? 0 : 1);
}

/** A page in a window of its own, from `x` on `width` wide. */
async function windowAt(br, url, x, width) {
  const p = await (await br.newContext({ viewport: null })).newPage();
  const cdp = await p.context().newCDPSession(p), { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: x, top: 0, width, height: SCREEN[only][1] } });
  if (url) await p.goto(url);
  return p;
}
const board = (look) => `${SITE}/tests/fakesite.html?set=cburnett&${look}`;

/** Live in the page `app`. The game's board has to be at `left`, `size` wide. */
async function live(app, left, size) {
  await app.waitForFunction(() => window.__noctaire);
  const L = {
    st: () => app.evaluate(() => { const l = window.__noctaire.live; return { status: l.status, msg: l.message, x: Math.round(l.rect?.x ?? -1), size: Math.round(l.rect?.size ?? 0), line: window.__noctaire.line.join(' '), dialog: document.querySelector('#dlg-setup').open }; }),
    until: (f, ms, arg) => app.waitForFunction(f, arg, { timeout: ms }).then(() => true, () => false),
    line: (want, ms = 15000) => L.until((w) => window.__noctaire.line.join(' ') === w, ms, want),
    async start() { await app.click('[data-mode="live"]'); await app.check('#live-kind-now'); await app.click('#live-start'); },
    async at(name, line) { // following the game's board, with this line
      const ok = line === undefined ? await L.until(() => window.__noctaire.live.status === 'tracking', 20000) : await L.line(line), s = await L.st();
      check(name, ok && s.status === 'tracking' && Math.abs(s.x - left) < size / 40 && Math.abs(s.size - size) < size / 40, `${s.status}, at ${s.x}, ${s.size} wide${s.line ? ', ' + s.line : ''}`);
    },
    async nothing(name, line) { // no board there, and it says why
      const s = await L.st();
      check(name, s.status === 'searching' && s.line === line && !s.dialog, `${s.status}, at ${s.x}: ${s.msg.slice(0, 48)}…`);
    },
  };
  return L;
}
const play = async (site, moves) => { for (const m of moves.split(' ')) { await site.evaluate((u) => window.site.move(u), m); await wait(1300); } };
const cover = (site) => site.evaluate(() => { const d = document.body.appendChild(document.createElement('div')); d.id = 'cover'; d.style.cssText = 'position:fixed;inset:0;background:#456;z-index:9'; });
const uncover = (site) => site.evaluate(() => document.getElementById('cover').remove());

const PARTS = {
  // side by side on a big screen, all of Noctaire in view
  async wide(br) {
    for (const [name, look, size, theme] of [['green board', 'size=620', 620, 'midnight'], ['pale board, smaller than Noctaire’s', 'size=440&light=e8e8e4&dark=b9b9b4', 440, 'walnut']]) {
      const site = await windowAt(br, board(look), 0, 1150), app = await windowAt(br, BASE + '/', 1200, 1200), L = await live(app, 180, size);
      await app.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await L.start();
      await L.at(`${name}: the game’s board is found, not Noctaire’s own`);
      await play(site, 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6');
      let line = 'e4 e5 Nf3 Nc6 Bc4 Nf6';
      await L.at('… and followed for longer', line);
      for (const [b, dlg] of [['#btn-setup', 'dlg-setup'], ['#btn-settings', 'dlg-settings']]) {
        await app.click(b); await wait(5000);
        await L.at(`… with Noctaire’s ${dlg.slice(4)} dialog open`, line);
        await app.evaluate((d) => document.getElementById(d).close(), dlg);
      }
      await cover(site); await wait(5500);
      await L.nothing('… covered: Noctaire’s own board is no substitute', line);
      await uncover(site); await wait(1500); await play(site, 'd2d3 f8c5');
      await L.at('… and visible again: it goes on', line += ' d3 Bc5');
      await site.context().close(); await app.context().close();
    }
  },
  // side by side on a small screen: Noctaire scrolled down to Live, whose preview shows the game half as large
  async laptop(br) {
    const site = await windowAt(br, board('size=480&left=20'), 0, 720), app = await windowAt(br, BASE + '/', 720, 720), L = await live(app, 20, 480);
    await L.start(); await wait(1200);
    const wide = await app.evaluate(() => { const p = document.querySelector('.live-preview'); p.scrollIntoView({ block: 'center' }); return p.clientWidth; });
    await L.at('the game’s board is found, not the small one in the preview');
    check('… though that is large enough to be read', 480 * wide / 1440 > 160, `${Math.round(480 * wide / 1440)} wide`);
    await wait(9000);
    await L.at('… also after looking for it again', '');
    await play(site, 'e2e4 e7e5 g1f3 b8c6');
    await L.at('… and followed', 'e4 e5 Nf3 Nc6');
    await cover(site); await wait(5000);
    await L.nothing('… covered', 'e4 e5 Nf3 Nc6');
    await uncover(site); await wait(1500); await play(site, 'f1c4 g8f6');
    await L.at('… and visible again', 'e4 e5 Nf3 Nc6 Bc4 Nf6');
  },
  // the game and Noctaire in two tabs of one window: always only one of them can be seen
  async tabs(br) {
    const app = await windowAt(br, BASE + '/', 0, 1440), site = await app.context().newPage();
    await site.goto(board('size=620')); await app.bringToFront();
    const L = await live(app, 180, 620);
    await L.start(); await wait(4500);
    await L.nothing('Noctaire in front, no game in sight yet', '');
    await site.bringToFront(); await wait(3000);
    await L.at('the game’s tab in front: found');
    await play(site, 'e2e4 e7e5 g1f3');
    await L.at('… and followed', 'e4 e5 Nf3');
    let trail = [];
    await app.evaluate(() => { window.at = new Set(); setInterval(() => { const r = window.__noctaire.live.rect; if (r && document.visibilityState === 'visible') window.at.add(Math.round(r.size)); }, 50); });
    await app.bringToFront(); await wait(6000);
    await L.nothing('Noctaire in front again: it waits', 'e4 e5 Nf3');
    trail = await app.evaluate(() => [...window.at]);
    check('… and never took the picture of the game in the preview for it', trail.every((s) => Math.abs(s - 620) < 16), `${trail.join(', ')} wide`);
    await site.bringToFront(); await wait(1500); await play(site, 'b8c6 f1c4 g8f6');
    await L.at('the game’s tab again: nothing was lost', 'e4 e5 Nf3 Nc6 Bc4 Nf6');
  },
  // the game is played on Noctaire, too, in another window: that is not our own board
  async noctaire(br) {
    const other = await windowAt(br, BASE + '/', 0, 1190), app = await windowAt(br, BASE + '/', 1200, 1200);
    await other.waitForFunction(() => window.__noctaire);
    const b = await other.evaluate(() => { const r = document.querySelector('.board').getBoundingClientRect(); return { x: r.x, y: r.y, size: r.width }; });
    const L = await live(app, b.x, b.size);
    const tap = async (sq) => { await other.mouse.click(b.x + ('abcdefgh'.indexOf(sq[0]) + 0.5) * b.size / 8, b.y + (8 - sq[1] + 0.5) * b.size / 8); };
    await L.start();
    await L.at('a second Noctaire as the board of the game: found');
    for (const m of 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6'.split(' ')) { await tap(m.slice(0, 2)); await wait(300); await tap(m.slice(2)); await wait(2200); }
    check('… moves made there', (await other.evaluate(() => window.__noctaire.line.join(' '))) === 'e4 e5 Nf3 Nc6 Bc4 Nf6');
    await L.at('… and followed here', 'e4 e5 Nf3 Nc6 Bc4 Nf6');
  },
};
