// Real end-to-end test of Live Board Recognition: Chromium really captures another
// browser tab (tests/fakesite.html, title "FakeChessSite") through getDisplayMedia,
// and the app must follow the game shown there without any manual input.
// Run under Xvfb:  xvfb-run -a node tests/live-e2e.cjs
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:5173';
const SITE = process.env.SITE || BASE;
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };

(async () => {
  const br = await chromium.launch({ channel: 'chromium', headless: true, args: ['--auto-select-tab-capture-source-by-title=FakeChessSite'] });
  const ctx = await br.newContext({ viewport: { width: 1280, height: 820 } });
  const site = await ctx.newPage();
  await site.goto(`${SITE}/tests/fakesite.html?set=cburnett&size=560`);
  await site.waitForFunction(() => window.ready);
  const app = await ctx.newPage();
  const errors = [];
  app.on('pageerror', (e) => errors.push(String(e)));
  await app.goto(BASE + '/');
  await app.waitForFunction(() => window.__noctaire);

  const st = () => app.evaluate(() => ({ status: window.__noctaire.live.status, msg: window.__noctaire.live.message, line: window.__noctaire.line, det: window.__noctaire.detected, fen: window.__noctaire.fen, conf: window.__noctaire.live.confidence }));
  const waitFor = async (pred, ms = 8000) => {
    const t0 = Date.now(); let s;
    while (Date.now() - t0 < ms) { s = await st(); if (pred(s)) return { s, ms: Date.now() - t0 }; await app.waitForTimeout(100); }
    return { s, ms: -1 };
  };
  const analysed = (fen) => app.waitForFunction((f) => { const a = window.__noctaire.analysis; return a && a.fen === f && a.info && a.info.depth >= 8 && a.info.lines && a.info.lines.length; }, fen, { timeout: 15000 }).then(() => true, () => false);
  const siteMove = async (uci) => site.evaluate((u) => window.site.move(u), uci);
  const confirmDialog = async () => {
    await app.waitForSelector('#dlg-setup[open] #ed-live:not([hidden])', { timeout: 10000 });
    const unc = await app.$eval('#ed-unc-count', (e) => e.textContent);
    await app.click('#ed-apply');
    return unc;
  };

  // 1) start: explicit acknowledgement gates the button, then the real permission flow
  await app.click('[data-mode="live"]');
  check('start button disabled before acknowledgement', await app.$eval('#live-start', (b) => b.disabled));
  await app.check('#live-ack');
  await app.click('#live-start');
  let r = await waitFor((s) => s.status === 'tracking', 15000);
  check('captures the other tab, finds the board and recognises the start position', r.ms >= 0, `${r.ms} ms, status=${r.s.status} "${r.s.msg}"`);

  // 2) single moves, each detected exactly once despite the 220 ms animation
  const seq = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'];
  let okAll = true, times = [];
  for (let i = 0; i < seq.length; i++) {
    await siteMove(seq[i]);
    r = await waitFor((s) => s.line.length === i + 1, 6000);
    if (r.ms < 0) { okAll = false; console.log('      stuck after', seq[i], JSON.stringify(r.s)); break; }
    times.push(r.ms);
  }
  await app.waitForTimeout(1500); // a duplicate would show up here
  let s = await st();
  check('5 moves detected from the screen in order, no duplicates', okAll && s.line.join(' ') === 'e4 e5 Nf3 Nc6 Bb5', `${s.line.join(' ')}; latency ${times.join('/')} ms`);
  check('all detected moves are marked as detected', s.det.every(Boolean));
  check('position equals the site position', s.fen.split(' ')[0] === (await site.evaluate(() => window.site.fen())).split(' ')[0]);
  check('Stockfish analyses the detected position (best move + lines)', await analysed(s.fen));
  const best = await app.evaluate(() => { const a = window.__noctaire.analysis; return a.info.lines.map((l) => l.pv[0]).join(','); });
  console.log('      engine first moves:', best, '| best-move arrow drawn:', await app.$$eval('.arrow, svg polygon', (e) => e.length));

  // 3) two moves faster than the stability window
  await siteMove('a7a6'); await site.waitForTimeout(60); await siteMove('b5a4');
  r = await waitFor((s) => s.line.length === 7, 6000);
  await app.waitForTimeout(1200);
  s = await st();
  check('two quick moves are both detected (2-ply inference)', s.line.slice(5).join(' ') === 'a6 Ba4' && s.line.length === 7, s.line.slice(5).join(' '));

  // 4) takeback on the site
  await site.evaluate(() => window.site.undo());
  r = await waitFor((s) => s.line.length === 6, 6000);
  check('takeback on the screen is followed', r.ms >= 0 && r.s.line[5] === 'a6', `${r.s.line.join(' ')}`);
  await siteMove('b5c6');
  r = await waitFor((s) => s.line.length === 7, 6000);
  check('capture after the takeback detected', r.ms >= 0 && r.s.line[6] === 'Bxc6', r.s.line.slice(-1).join());

  // 5) unrelated position: must NOT invent moves; must ask for a correction
  const before = (await st()).line.length;
  await site.evaluate(() => window.site.load('r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9'));
  r = await waitFor((s) => s.status === 'desync' || s.status === 'confirm', 8000);
  s = await st();
  check('unrelated position → no move invented, correction requested', r.ms >= 0 && s.line.length === before, `status=${s.status} "${s.msg}"`);
  if (s.status === 'desync') await app.click('#live-resync');
  const unc = await confirmDialog();
  r = await waitFor((s) => s.status === 'tracking', 6000);
  s = await st();
  check('manual confirmation of the recognised position resumes tracking', r.ms >= 0 && s.fen.split(' ')[0] === 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R', `uncertain squares shown: ${unc}; fen ${s.fen}`);
  await siteMove('c4d5');
  r = await waitFor((s) => s.line.length >= 1 && s.line[s.line.length - 1] === 'cxd5', 6000);
  check('moves detected after re-synchronisation', r.ms >= 0);

  // 6) board moved and resized on the page
  await site.evaluate(() => window.site.setBoard(420, 140, 440));
  await site.waitForFunction(() => window.ready);
  r = await waitFor((s) => s.status === 'tracking', 12000);
  await siteMove('e6d5');
  r = await waitFor((s) => s.line[s.line.length - 1] === 'exd5', 12000);
  check('board moved & resized → found again, next move detected', r.ms >= 0, `${r.ms} ms, status=${r.s.status}`);

  // 7) promotion
  await site.evaluate(() => window.site.load('8/P5k1/8/8/8/8/5K2/8 w - - 0 1'));
  r = await waitFor((s) => s.status === 'desync' || s.status === 'confirm', 8000);
  if ((await st()).status === 'desync') await app.click('#live-resync');
  await confirmDialog();
  r = await waitFor((s) => s.status === 'tracking', 6000);
  await siteMove('a7a8q');
  const promo = await Promise.race([
    app.waitForSelector('.b-promo-pc', { timeout: 8000 }).then(() => 'asked'),
    waitFor((s) => s.line[s.line.length - 1] === 'a8=Q+' || s.line[s.line.length - 1] === 'a8=Q', 8000).then((x) => (x.ms >= 0 ? 'auto' : 'none')),
  ]);
  if (promo === 'asked') await app.click('.b-promo-pc[data-t="q"]');
  r = await waitFor((s) => /^a8=Q/.test(s.line[s.line.length - 1] || ''), 6000);
  check('promotion detected (piece type ' + (promo === 'asked' ? 'asked from the user' : 'recognised') + ')', r.ms >= 0, r.s.line.slice(-1).join());

  // 8) Stop sharing
  await app.click('#live-stop');
  r = await waitFor((s) => s.status === 'off', 3000);
  const live = await app.evaluate(() => [...document.querySelectorAll('video')].some((v) => v.srcObject && v.srcObject.getTracks().some((t) => t.readyState === 'live')));
  check('Stop sharing ends capture (no live track left)', r.ms >= 0 && !live);

  // 9) capture ends from outside (captured tab closed)
  await app.click('#live-start');
  r = await waitFor((s) => s.status !== 'off' && s.status !== 'starting', 10000);
  await site.close();
  r = await waitFor((s) => s.status === 'off', 6000);
  check('capture ended by the browser → app stops cleanly', r.ms >= 0, r.s.msg);

  // 9b) different set/theme, board flipped (user plays Black), game already in progress
  const site2 = await ctx.newPage();
  await site2.goto(`${SITE}/tests/fakesite.html?set=merida&light=f0d9b5&dark=b58863&flip=1&size=480&left=300&top=110&fen=${encodeURIComponent('r2qkb1r/pp2pppp/2n2n2/3p1b2/3P4/2N2N2/PPP1BPPP/R1BQK2R b KQkq - 3 6')}`);
  await site2.waitForFunction(() => window.ready);
  await app.bringToFront();
  await app.click('#live-start');
  const unc2 = await confirmDialog();
  r = await waitFor((s) => s.status === 'tracking', 6000);
  s = await st();
  const orient = await app.evaluate(() => window.__noctaire.live.orientation);
  check('mid-game position on a flipped merida/brown board recognised, confirmed, tracked', r.ms >= 0 && s.fen.split(' ')[0] === 'r2qkb1r/pp2pppp/2n2n2/3p1b2/3P4/2N2N2/PPP1BPPP/R1BQK2R' && orient === 'b', `orientation ${orient}, uncertain ${unc2}, fen ${s.fen}`);
  await site2.evaluate(() => window.site.move('e7e6'));
  r = await waitFor((s) => s.line[s.line.length - 1] === 'e6', 6000);
  check('move detected on the flipped board', r.ms >= 0);
  await app.click('#live-stop');

  check('no uncaught page errors', errors.length === 0, errors.join(' | '));
  await br.close();

  // 10) permission denied
  const br2 = await chromium.launch();
  const p2 = await br2.newPage();
  await p2.addInitScript(() => { navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')); });
  await p2.goto(BASE + '/'); await p2.waitForFunction(() => window.__noctaire);
  await p2.click('[data-mode="live"]'); await p2.check('#live-ack'); await p2.click('#live-start');
  await p2.waitForTimeout(500);
  const denied = await p2.evaluate(() => ({ status: window.__noctaire.live.status, msg: document.querySelector('#live-off-msg').textContent }));
  check('permission denied → stays off with an explanation', denied.status === 'off' && denied.msg.length > 10, denied.msg);

  // 11) iOS: honest unsupported message, screenshot fallback offered
  const p3 = await br2.newPage({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' });
  await p3.addInitScript(() => { Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined }); });
  await p3.goto(BASE + '/'); await p3.waitForFunction(() => window.__noctaire);
  await p3.click('[data-mode="live"]');
  const ios = await p3.evaluate(() => ({ start: !document.querySelector('#live-start').hidden && getComputedStyle(document.querySelector('#live-start')).display !== 'none', msg: document.querySelector('#live-unsupported').textContent.trim(), file: !!document.querySelector('#live-file') }));
  check('iOS: no live start offered, reason shown, screenshot fallback present', !ios.start && /iOS|iPhone|iPad/i.test(ios.msg) && ios.file, ios.msg.slice(0, 140));
  await br2.close();

  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
