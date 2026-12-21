const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const BASE = 'http://localhost:5173';
const cases = JSON.parse(process.argv[2]);
(async () => {
  const br = await chromium.launch();
  const site = await br.newPage({ viewport: { width: 1366, height: 820 } });
  const app = await br.newPage(); await app.goto(BASE + '/'); await app.waitForFunction(() => window.__noctaire);
  for (const c of cases) {
    await site.goto(`${BASE}/tests/fakesite.html?set=${c.set}&light=${c.theme.split('/')[0]}&dark=${c.theme.split('/')[1]}&flip=${c.flip ? 1 : 0}&size=${c.size}&fen=${encodeURIComponent(c.fen)}${c.extra || ''}`);
    await site.waitForFunction(() => window.ready); await site.waitForTimeout(400);
    const shot = (await site.screenshot()).toString('base64');
    const r = await app.evaluate(async (b64) => { const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob()); return window.__noctaire.live.inspectImage(bmp); }, shot);
    const b = new Chess(c.fen).board();
    const out = [];
    for (let i = 0; i < 64; i++) {
      const rr = i >> 3, cc = i & 7; const p = c.flip ? b[7 - rr][7 - cc] : b[rr][cc];
      const e = p ? p.color : '.';
      if (r.chars[i] !== e) out.push(`${p ? p.square : 'sq' + i}: exp ${e}${p ? p.type : ''} got ${r.chars[i]} z=${r.sq[i][0]} lum=${r.sq[i][1]}`);
    }
    console.log(c.set, c.size, 'thr', Math.round(r.threshold), out.join(' | '));
  }
  await br.close();
})();
