// The Elo setting and the bot in the real app. Usage: node tests/bot-e2e.cjs [url]
const { chromium } = require('playwright');
const URL_ = process.argv[2] || 'http://localhost:4173/';
let bad = 0;
const ok = (c, n, i = '') => { if (!c) bad++; console.log(c ? 'PASS' : 'FAIL', n, i); };
(async () => {
  const br = await chromium.launch();
  const p = await br.newPage({ viewport: { width: 1280, height: 820 } });
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  await p.addInitScript(() => { if (!localStorage.getItem('noctaire.settings')) localStorage.setItem('noctaire.settings', JSON.stringify({ elo: 3190 })); });
  await p.goto(URL_); await p.waitForFunction(() => window.__noctaire);
  await p.click('[data-mode="play"]');
  ok(await p.inputValue('#opt-elo-num') === '3000', 'old saved strength 3190 becomes 3000');
  await p.fill('#opt-elo-num', '700'); await p.press('#opt-elo-num', 'Tab');
  ok(await p.inputValue('#opt-elo') === '700', 'slider follows the number');
  ok(/75%.*700/.test(await p.textContent('#elo-note')), 'note explains the level', await p.textContent('#elo-note'));
  await p.fill('#opt-elo-num', '99999'); await p.press('#opt-elo-num', 'Tab');
  ok(await p.inputValue('#opt-elo-num') === '3000', 'too high is limited to 3000');
  await p.fill('#opt-elo-num', ''); await p.press('#opt-elo-num', 'Tab');
  ok(await p.inputValue('#opt-elo-num') === '3000', 'empty keeps the last value');
  await p.fill('#opt-elo-num', '820'); await p.press('#opt-elo-num', 'Tab');
  await p.reload(); await p.waitForFunction(() => window.__noctaire);
  ok(await p.inputValue('#opt-elo-num') === '820', 'setting survives a reload');
  const reply = async (elo, fen) => {
    await p.fill('#opt-elo-num', String(elo)); await p.press('#opt-elo-num', 'Tab');
    await p.evaluate((f) => window.__noctaire.load(f), fen); // Black (the bot) to move, user is White
    const t = Date.now();
    await p.waitForFunction(() => window.__noctaire.line.length === 1, null, { timeout: 20000 });
    return { san: await p.evaluate(() => window.__noctaire.line[0]), ms: Date.now() - t };
  };
  const f = 'rnbqkbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2';
  const weak = []; for (let i = 0; i < 8; i++) weak.push(await reply(500, f));
  ok(new Set(weak.map((x) => x.san)).size >= 3, 'a 500 bot varies its moves', weak.map((x) => x.san).join(' '));
  ok(Math.max(...weak.map((x) => x.ms)) < 4000, 'answers quickly', weak.map((x) => x.ms).join('/') + ' ms');
  const mate = '6k1/8/8/8/8/8/r4PPP/1r4K1 b - - 0 1'.replace('/1r4K1', '/6K1');
  const m = await reply(3000, mate); ok(m.san === 'Ra1#', '3000 finds mate in one', m.san);
  ok(!errs.length, 'no page errors', errs.join());
  await p.evaluate(() => window.__noctaire.load('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
  await p.fill('#opt-elo-num', '700'); await p.press('#opt-elo-num', 'Tab'); await p.waitForTimeout(1200);
  if (process.env.SHOT) { await p.screenshot({ path: process.env.SHOT + '-d.png' }); await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(300); await p.locator('#play-card').scrollIntoViewIfNeeded(); await p.screenshot({ path: process.env.SHOT + '-m.png' }); ok(await p.evaluate(() => document.documentElement.scrollWidth) <= 390, 'no overflow on a phone'); }
  await br.close(); console.log(bad ? bad + ' FAILED' : 'ALL PASSED'); process.exit(bad ? 1 : 0);
})();
