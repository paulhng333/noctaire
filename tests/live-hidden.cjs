// The game is played in one tab while Noctaire is in the background, where the browser slows a page
// down to about one step a second. No move may get lost, not even when they are played quickly.
// Plain Chromium with real tab capture (Playwright switches the slowing down off), so it needs a display:
//   xvfb-run -a node tests/live-hidden.cjs     BASE=... SITE=... for other servers
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:5173', SITE = process.env.SITE || 'http://localhost:5173';
const MOVES = 'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8 h2h3 c6a5'.split(' ');
const LINE = 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Na5';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function follow(gap, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noctaire-'));
  const browser = spawn(chromium.executablePath(), ['--no-sandbox', '--no-first-run', '--no-proxy-server', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
    '--auto-select-tab-capture-source-by-title=FakeChessSite', BASE + '/'], { stdio: 'ignore' });
  const tabs = async (what = '', o) => (await fetch(`http://127.0.0.1:${port}/json${what}`, o)).json();
  const talk = async (tab) => { // run code in a tab
    const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = {};
    let id = 0;
    await new Promise((r) => (ws.onopen = r));
    ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting[d.id]?.(d.result); };
    return async (expression) => (await new Promise((r) => { waiting[++id] = r; ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } })); })).result?.value;
  };
  const front = (tab) => fetch(`http://127.0.0.1:${port}/json/activate/${tab.id}`);
  try {
    let own;
    for (let i = 0; i < 60 && !own; i++) { await wait(250); own = await tabs().then((l) => l.find((t) => t.type === 'page'), () => null); }
    const app = await talk(own), game = await tabs('/new?' + encodeURIComponent(SITE + '/tests/fakesite.html?set=cburnett&size=560'), { method: 'PUT' }), site = await talk(game);
    await wait(2500); await front(own); await wait(800);
    await app(`document.querySelector('[data-mode="live"]').click(); document.querySelector('#live-kind-now').click(); document.querySelector('#live-start').click()`);
    await wait(4000); await front(game); await wait(1500);
    for (const m of MOVES) { await site(`site.move('${m}')`); await wait(gap); }
    await wait(2500);
    const seen = JSON.parse(await app('JSON.stringify([document.visibilityState, __noctaire.live.status, __noctaire.line.join(" ")])'));
    const ok = seen[0] === 'hidden' && seen[1] === 'tracking' && seen[2] === LINE;
    console.log(`${ok ? 'PASS' : 'FAIL'}  in the background, a move every ${gap / 1000} s → none is lost  — ${seen.join(', ')}`);
    return ok;
  } finally { browser.kill(); await wait(500); fs.rmSync(dir, { recursive: true, force: true }); }
}
(async () => {
  const ok = [await follow(1000, 9391), await follow(600, 9392)];
  console.log(`\n${ok.filter(Boolean).length}/${ok.length} passed`);
  process.exit(ok.every(Boolean) ? 0 : 1);
})().catch((e) => { console.log('FAIL', e); process.exit(1); });
