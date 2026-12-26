// Real end-to-end test of Live Board Recognition: Chromium really captures another
// browser tab (tests/fakesite.html, title "FakeChessSite") through getDisplayMedia,
// and the app must follow the game shown there without any manual input.
// Run under Xvfb:  xvfb-run -a node tests/live-e2e.cjs [a|b|c]     (one part each, may run side by side)
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:5173';
const SITE = process.env.SITE || BASE;
const part = process.argv[2] || 'abc';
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

  const share = async (kind) => { await app.check('#live-kind-' + kind); await app.click('#live-start'); };
  // is anything about the position given away?
  const shown = () => app.evaluate(() => ({
    analysis: !!window.__noctaire.analysis, arrows: document.querySelectorAll('.arrow, svg polygon').length,
    best: !!document.querySelector('[data-act="play-best"], [data-act="play-line"], [data-act="reveal"]'), score: document.querySelector('#eval-big').textContent, bar: document.querySelector('#evalbar-label').textContent,
    text: document.querySelector('#bestmove').textContent,
  }));
  const silent = (x) => !x.analysis && !x.arrows && !x.best && x.score === '—' && !x.bar;
  let r, s;
  await app.click('[data-mode="live"]');

  if (part.includes('a')) {
  // 1) start: the question what is being shared gates the button, then the real permission flow
  check('start button disabled until the question is answered', await app.$eval('#live-start', (b) => b.disabled));
  await share('now');
  r = await waitFor((s) => s.status === 'tracking', 15000);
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
  s = await st();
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

  check('the question is asked again for the next sharing', await app.$eval('#live-start', (b) => b.disabled) && !(await app.$('[name="live-kind"]:checked')));

  // 9) capture ends from outside (captured tab closed)
  await share('now');
  r = await waitFor((s) => s.status !== 'off' && s.status !== 'starting', 10000);
  await site.close();
  r = await waitFor((s) => s.status === 'off', 6000);
  check('capture ended by the browser → app stops cleanly', r.ms >= 0, r.s.msg);
  }

  if (part.includes('b')) {
  if (!site.isClosed()) await site.close();

  // 9b) different set/theme, board flipped (user plays Black), game already in progress
  const site2 = await ctx.newPage();
  await site2.goto(`${SITE}/tests/fakesite.html?set=merida&light=f0d9b5&dark=b58863&flip=1&size=480&left=300&top=110&fen=${encodeURIComponent('r2qkb1r/pp2pppp/2n2n2/3p1b2/3P4/2N2N2/PPP1BPPP/R1BQK2R b KQkq - 3 6')}`);
  await site2.waitForFunction(() => window.ready);
  await app.bringToFront();
  await share('now');
  const unc2 = await confirmDialog();
  r = await waitFor((s) => s.status === 'tracking', 6000);
  s = await st();
  const orient = await app.evaluate(() => window.__noctaire.live.orientation);
  check('mid-game position on a flipped merida/brown board recognised, confirmed, tracked', r.ms >= 0 && s.fen.split(' ')[0] === 'r2qkb1r/pp2pppp/2n2n2/3p1b2/3P4/2N2N2/PPP1BPPP/R1BQK2R' && orient === 'b', `orientation ${orient}, uncertain ${unc2}, fen ${s.fen}`);
  await site2.evaluate(() => window.site.move('e7e6'));
  r = await waitFor((s) => s.line[s.line.length - 1] === 'e6', 6000);
  check('move detected on the flipped board', r.ms >= 0);
  await app.click('#live-stop');
  await waitFor((s) => s.status === 'off', 3000);

  // 9c) a game between people: followed without any help until it is over
  await site2.evaluate(() => window.site.load('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
  await share('person');
  r = await waitFor((s) => s.status === 'tracking', 15000);
  const seen = [await shown()];
  const mate = ['f2f3', 'e7e5', 'g2g4'];
  for (let i = 0; i < mate.length; i++) {
    await site2.evaluate((u) => window.site.move(u), mate[i]);
    r = await waitFor((s) => s.line.length === i + 1, 6000);
    await app.waitForTimeout(700);
    seen.push(await shown());
  }
  // the usual ways to ask for analysis don't help either
  for (const b of ['#btn-prev', '[data-depth="24"]', '[data-lines="3"]']) { await app.evaluate((q) => document.querySelector(q).click(), b); await app.waitForTimeout(500); seen.push(await shown()); }
  const off = await app.$$eval('#btn-reanalyze, #btn-deeper', (e) => e.every((b) => b.disabled));
  await app.click('#btn-last');
  check('game between people: moves are followed, nothing about the position is shown', r.ms >= 0 && off && seen.every(silent), seen.find((x) => !silent(x)) ? JSON.stringify(seen.find((x) => !silent(x))) : seen[1].text.trim().slice(0, 110));
  await site2.evaluate(() => window.site.move('d8h4'));
  r = await waitFor((s) => s.line.length === 4 && s.status === 'off', 6000);
  await app.click('#btn-prev');
  check('… after checkmate sharing ends and the analysis is there', r.ms >= 0 && (await analysed((await st()).fen)) && !silent(await shown()), r.s.msg);
  await app.evaluate(() => { const g = window.__noctaire; window.__noctaire.load(g.fen); }); // and other moves can be tried
  await site2.evaluate(() => window.site.load('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
  await share('person');
  await waitFor((s) => s.status === 'tracking', 15000);
  await site2.evaluate(() => window.site.move('e2e4'));
  await waitFor((s) => s.line.length === 1, 6000);
  await app.click('[data-act="game-over"]');
  r = await waitFor((s) => s.status === 'off', 3000);
  check('… and with “Game over: show analysis” (resignation, time)', r.ms >= 0 && (await analysed((await st()).fen)) && !silent(await shown()));

  }

  if (part.includes('c')) {
  if (!site.isClosed()) await site.close();
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const other = await ctx.newPage();
  await other.goto(`${SITE}/tests/fakesite.html?set=cburnett&size=560`);
  await other.waitForFunction(() => window.ready);
  await app.bringToFront();
  const play = async (moves) => { for (const m of moves.split(' ')) { const n = (await st()).line.length; await other.evaluate((u) => window.site.move(u), m); if ((await waitFor((s) => s.line.length === n + 1, 6000)).ms < 0) return false; } return true; };
  const load = (fen) => other.evaluate((f) => window.site.load(f), fen);
  const off = () => app.evaluate(() => { document.querySelector('#dlg-setup').close(); if (window.__noctaire.live.running) window.__noctaire.live.stop(); });
  const follow = async (kind, moves) => { await off(); await load(START); await share(kind); const t = await waitFor((s) => s.status === 'tracking', 15000); return t.ms >= 0 && (await play(moves)); };
  const quiet = async (ms = 1500) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const x = await shown(); if (!silent(x)) return JSON.stringify(x); await app.waitForTimeout(150); } return ''; };
  const over = () => app.click('[data-act="game-over"]', { timeout: 2000 }).catch(() => {});
  const button = () => app.$eval('[data-act="game-over"]', (b) => b.getClientRects().length > 0).catch(() => false);
  let leak, ok;

  // 12) a game between people that isn't over stays without hints, however sharing ends
  ok = await follow('person', 'e2e4 e7e5 g1f3');
  await app.click('#live-stop');
  await waitFor((s) => s.status === 'off', 3000);
  leak = await quiet();
  check('game between people, sharing stopped midway → still no hints, a button says when it is over', ok && !leak && (await button()), leak);
  for (const m of ['analyze', 'play']) {
    await app.click(`[data-mode="${m}"]`);
    leak = await quiet(2500);
    s = await st();
    check(`… also in the ${m} mode, and Stockfish makes no move there`, !leak && s.line.join(' ') === 'e4 e5 Nf3' && (await button()), leak || s.line.join(' '));
  }
  await app.reload();
  await app.waitForFunction(() => window.__noctaire);
  leak = await quiet(2500);
  check('… also after reloading the page', !leak && (await button()) && (await st()).line.length === 3, leak);
  await app.click('[data-mode="live"]');
  await share('now');
  r = await waitFor((s) => s.status === 'tracking', 15000);
  leak = await quiet();
  check('… also when the same game is shared again as something else', r.ms >= 0 && !leak && (await play('b8c6')) && !(await quiet(800)), leak);
  await over();
  check('… the button ends sharing and shows the analysis', (await waitFor((s) => s.status === 'off', 3000)).ms >= 0 && (await analysed((await st()).fen)) && !silent(await shown()));

  // 13) a screenshot can't be slipped in while sharing
  ok = await follow('person', 'd2d4');
  await app.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 480; const g = c.getContext('2d');
    for (let i = 0; i < 64; i++) { g.fillStyle = ((i & 7) + (i >> 3)) % 2 ? '#b58863' : '#f0d9b5'; g.fillRect((i & 7) * 60, (i >> 3) * 60, 60, 60); }
    for (const [n, x, y] of [['wK', 4, 7], ['bK', 4, 0], ['wQ', 3, 7]]) { const im = new Image(); im.src = `./pieces/cburnett/${n}.svg`; await im.decode(); g.drawImage(im, x * 60, y * 60, 60, 60); }
    const f = new File([await new Promise((r) => c.toBlob(r))], 'shot.png', { type: 'image/png' }), d = new DataTransfer(); d.items.add(f);
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true }));
  });
  await app.waitForTimeout(1200);
  s = await st();
  const asked = await app.$('#dlg-setup[open]');
  if (asked) await app.click('#dlg-setup [data-close]');
  leak = await quiet();
  check('screenshot while sharing → refused, sharing and the ban on hints go on', ok && !asked && !leak && (await st()).status === 'tracking' && (await play('d7d5')), leak || `status ${(await st()).status}`);

  // 14) a position that repeats three times doesn't end the game by itself
  ok = await play('g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8');
  await app.waitForTimeout(700);
  await app.click('#btn-prev');
  leak = await quiet();
  await app.click('#btn-last');
  check('threefold repetition in a game between people → the game goes on, no hints', ok && !leak && (await play('b1c3')), leak);

  // 15) the board is looked for again: back to “Tracking” without waiting for a move
  await app.click('#live-redetect');
  r = await waitFor((s) => s.status === 'tracking', 6000);
  check('“Find board again” → back in sync without a move', r.ms >= 0, `${r.s.status} "${r.s.msg}"`);

  // 16) sharing again while an earlier move is shown
  await app.click('#btn-first');
  await off();
  await share('person');
  r = await waitFor((s) => s.status === 'tracking', 15000);
  const at = await app.evaluate(() => [window.__noctaire.ply, window.__noctaire.line.length]);
  check('sharing again → the board shows the current position, not an earlier one', r.ms >= 0 && at[0] === at[1] && at[1] === 11, at.join(' of '));
  await over();

  // 17) shuffled starting positions (Chess960) are not taken for the normal one
  for (const [name, row, set] of [['king and queen swapped', 'rnbkqbnr', 'rhosgfx'], ['rooks and knights swapped', 'nrbqkbrn', 'fantasy']]) {
    await off();
    await other.evaluate((s) => window.site.look(s, '#ebecd0', '#779556'), set);
    await load(`${row}/pppppppp/8/8/8/8/PPPPPPPP/${row.toUpperCase()} w - - 0 1`);
    await share('now');
    r = await waitFor((s) => s.status === 'confirm' || s.status === 'tracking', 15000);
    const cells = await app.evaluate(() => [...document.querySelectorAll('#ed-board [data-i]')].slice(0, 8).map((b) => (b.innerHTML.match(/b([A-Z])\.svg/) || [])[1] || '-').join('').toLowerCase());
    check(`starting position with ${name} → shown for checking, read correctly`, r.s.status === 'confirm' && cells === row, `${r.s.status} ${cells}`);

    // 18) sharing ends while the question is open: the dialog goes, and nothing claims to be tracking
    await app.evaluate(() => window.__noctaire.live.stop());
    await app.waitForTimeout(400);
    const open = !!(await app.$('#dlg-setup[open]'));
    if (open) await app.click('#ed-apply');
    s = await st();
    check('… sharing ends meanwhile → the question is closed, nothing is tracked', !open && s.status === 'off', `dialog open ${open}, status ${s.status}`);
  }

  // 19) other pieces and colours in the middle of a game
  await other.evaluate(() => window.site.look('cburnett', '#ebecd0', '#779556'));
  ok = await follow('now', 'e2e4 c7c5');
  await other.evaluate(() => window.site.look('firi', '#dee3e6', '#8ca2ad'));
  await app.waitForTimeout(1500);
  await app.click('#live-resync');
  await app.waitForSelector('#dlg-setup[open] #ed-live:not([hidden])', { timeout: 6000 }).then(() => app.click('#ed-apply'), () => {});
  r = await waitFor((s) => s.status === 'tracking', 6000);
  check('other pieces and colours midway → “Read position again” reads them', ok && r.ms >= 0 && (await play('g1f3')), `${r.s.status} "${r.s.msg}"`);
  await app.click('#live-stop');

  // 20) a promotion to a piece that hasn't been seen yet is asked for; meanwhile the game goes on, or sharing ends
  for (const stop of [false, true]) {
    await off();
    await load('8/P5k1/8/8/8/8/5K2/8 w - - 0 1');
    await share('now');
    await confirmDialog();
    await waitFor((s) => s.status === 'tracking', 6000);
    await other.evaluate(() => window.site.move('a7a8q'));
    const asked = await app.waitForSelector('.b-promo-pc[data-t="q"]', { timeout: 6000 }).then(() => true, () => false);
    if (stop) {
      await app.click('#live-stop');
      await app.waitForTimeout(500);
      s = await st();
      check('sharing ends while a promotion is asked for → the question is closed, nothing is tracked', asked && !(await app.$('.b-promo-pc')) && s.status === 'off' && !s.line.length, `status ${s.status}, moves ${s.line.join(' ') || 'none'}`);
    } else {
      await other.evaluate(() => window.site.move('g7g6'));
      await app.waitForTimeout(1500);
      if (asked) await app.click('.b-promo-pc[data-t="q"]');
      r = await waitFor((s) => s.line.length === 2, 5000);
      check('reply on screen while a promotion is asked for → both moves are there after the answer', asked && r.ms >= 0, r.s.line.join(' '));
    }
  }
  }

  check('no uncaught page errors', errors.length === 0, errors.join(' | '));
  await br.close();
  if (part.includes('c')) await prompts();
  if (!part.includes('b')) return done();

  // 10) permission denied
  const br2 = await chromium.launch();
  const p2 = await br2.newPage();
  await p2.addInitScript(() => { navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')); });
  await p2.goto(BASE + '/'); await p2.waitForFunction(() => window.__noctaire);
  await p2.click('[data-mode="live"]'); await p2.check('#live-kind-now'); await p2.click('#live-start');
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
  done();
})();

// The permission prompt can be answered late, twice or not at all. A page can't click it, so
// here a stand-in for getDisplayMedia hands out a canvas with two boards.
async function prompts() {
  const br = await chromium.launch();
  const p = await br.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await p.addInitScript(() => {
    window.asked = []; window.streams = [];
    const c = document.createElement('canvas');
    c.width = 1600; c.height = 800;
    const boards = [[60, 120, 560], [860, 180, 520]], im = {};
    const draw = () => {
      const g = c.getContext('2d');
      g.fillStyle = '#302e2b'; g.fillRect(0, 0, c.width, c.height);
      for (const [x0, y0, size] of boards) for (let i = 0; i < 64; i++) {
        const x = i & 7, y = i >> 3, s = size / 8, t = 'rnbqkbnr'[x].toUpperCase();
        g.fillStyle = (x + y) % 2 ? '#779556' : '#ebecd0'; g.fillRect(x0 + x * s, y0 + y * s, s, s);
        const n = y === 0 ? 'b' + t : y === 1 ? 'bP' : y === 6 ? 'wP' : y === 7 ? 'w' + t : '';
        if (!n) continue;
        im[n] ??= Object.assign(new Image(), { src: `./pieces/cburnett/${n}.svg` });
        if (im[n].complete && im[n].naturalWidth) g.drawImage(im[n], x0 + x * s, y0 + y * s, s, s);
      }
    };
    setInterval(draw, 100);
    // still = n: a window in which nothing moves; no picture gets through before the n-th connection
    let connected = 0;
    window.still = 0;
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { ...src, set(s) { src.set.call(this, s && ++connected < window.still ? new MediaStream() : s); } });
    navigator.mediaDevices.getDisplayMedia = () => new Promise((ok, no) => window.asked.push({
      yes() { const s = c.captureStream(10); connected = 0; window.streams.push(s); ok(s); },
      no() { no(new DOMException('Permission denied', 'NotAllowedError')); },
    }));
  });
  // the outlines arrive late, as on a slow connection
  let slow = 2500;
  await p.route(/\/refs[.-]/, async (r) => { await new Promise((ok) => setTimeout(ok, slow)); await r.continue(); });
  await p.goto(BASE + '/'); await p.waitForFunction(() => window.__noctaire);
  const status = () => p.evaluate(() => window.__noctaire.live.status);
  const until = (want, ms = 8000) => p.waitForFunction((w) => window.__noctaire.live.status === w, want, { timeout: ms }).then(() => true, () => false);
  const answer = (how) => p.evaluate((h) => window.asked.splice(0).forEach((a) => a[h]()), how);
  const running = () => p.evaluate(() => window.streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length);
  const start = async (kind) => { await p.check('#live-kind-' + kind); await p.click('#live-start'); };
  await p.click('[data-mode="live"]');

  await start('now');
  await answer('no');
  await p.waitForTimeout(300);
  check('prompt cancelled → the answer and the keyboard focus stay', await p.evaluate(() => document.activeElement.id === 'live-start' && document.querySelector('#live-kind-now').checked) && (await status()) === 'off');

  await start('now');
  await answer('yes');
  const stop = await p.waitForSelector('#live-stop', { state: 'visible', timeout: 1500 }).then(() => true, () => false);
  if (stop) await p.click('#live-stop');
  await p.waitForTimeout(slow);
  check('sharing can be stopped while the outlines are still loading', stop && (await status()) === 'off' && !(await running()), `status ${await status()}, ${await running()} running`);
  if ((await status()) !== 'off') { await p.evaluate(() => window.__noctaire.live.stop()); }
  slow = 0;

  await p.check('#live-kind-now');
  await p.dblclick('#live-start');
  const times = await p.evaluate(() => window.asked.length);
  await answer('yes');
  await until('tracking');
  const at = await p.evaluate(() => window.__noctaire.live.rect);
  await p.click('#live-stop');
  await p.waitForTimeout(500);
  check('double click on Start → one prompt, and Stop ends everything', times === 1 && (await status()) === 'off' && !(await running()), `${times} prompts, ${await running()} still running`);

  await start('person');
  await p.click('[data-mode="analyze"]');
  await answer('yes');
  await p.waitForTimeout(600);
  check('mode changed while the prompt is open → a late permission starts nothing', (await status()) === 'off' && !(await running()), `status ${await status()}, ${await running()} running`);
  await p.evaluate(() => window.__noctaire.live.stop());

  await p.click('[data-mode="live"]');
  for (const [n, name] of [[2, 'picture of a still window lost on the way → fetched again'], [4, '… lost three times → Live says that no picture is coming, then goes on']]) {
    await p.evaluate((n) => { window.still = n; }, n);
    await start('now');
    await answer('yes');
    const told = n < 4 || (await p.waitForFunction(() => /No picture/.test(window.__noctaire.live.message), null, { timeout: 9000 }).then(() => true, () => false));
    check(name, told && (await until('tracking', 9000)), await p.evaluate(() => window.__noctaire.live.message));
    await p.evaluate(() => { window.__noctaire.live.stop(); window.still = 0; });
  }

  // the other board, chosen by hand on a screen with two pixels per point
  await p.click('[data-mode="live"]');
  await start('now');
  await answer('yes');
  await until('tracking');
  const [x0, y0, size] = at && at.x > 700 ? [60, 120, 560] : [860, 180, 520];
  const box = await p.locator('#live-canvas').boundingBox(), k = box.width / 1600;
  await p.mouse.move(box.x + (x0 - 12) * k, box.y + (y0 - 12) * k);
  await p.mouse.down();
  await p.mouse.move(box.x + (x0 + size + 12) * k, box.y + (y0 + size + 12) * k, { steps: 4 });
  await p.mouse.up();
  await p.waitForTimeout(800);
  const got = await p.evaluate(() => window.__noctaire.live.rect);
  check('board chosen by hand on a high-density screen', !!got && Math.hypot(got.x - x0, got.y - y0) < 6 && Math.abs(got.size - size) < 8, got ? `${Math.round(got.x)},${Math.round(got.y)} size ${Math.round(got.size)}, wanted ${x0},${y0} size ${size}` : 'no board');
  check('… and tracked without another question', (await until('tracking', 4000)));
  await br.close();
}

function done() {
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
