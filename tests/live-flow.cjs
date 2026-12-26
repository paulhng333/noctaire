// Live when things don't go by the book: takebacks, moves tried by hand, a covered board, a game
// between people that is shared again. A canvas stands in for the shared window, so this runs
// without a display (real screen capture: live-e2e.cjs).
//   node tests/live-flow.cjs [words in the name of a scenario]     BASE=... for another server
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const BASE = process.env.BASE || 'http://localhost:5173';
const only = process.argv.slice(2).join(' ');
const results = [];
const check = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };
const START = new Chess().fen();

async function open(br) {
  const ctx = await br.newContext({ viewport: { width: 1280, height: 1000 } });
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.addInitScript((fen) => {
    const c = document.createElement('canvas'), im = {};
    c.width = 1600; c.height = 800;
    window.boards = [{ x: 60, y: 120, size: 560, fen }]; // what the shared window shows
    window.cover = null;
    window.marks = {}; // selected square, dots, arrows, square of a piece that is held in the air
    setInterval(() => {
      const g = c.getContext('2d');
      g.fillStyle = '#302e2b'; g.fillRect(0, 0, c.width, c.height);
      for (const b of window.boards) {
        const s = b.size / 8, cells = [...b.fen.split(' ')[0].replace(/\//g, '')].flatMap((ch) => (+ch ? Array(+ch).fill('') : [ch]));
        cells.forEach((ch, i) => {
          const x = b.x + (i & 7) * s, y = b.y + (i >> 3) * s;
          const at = 'abcdefgh'[i & 7] + (8 - (i >> 3)), { selected, dots = [] } = window.marks;
          g.fillStyle = ((i & 7) + (i >> 3)) % 2 ? '#779556' : '#ebecd0'; g.fillRect(x, y, s, s);
          if (at === selected) { g.fillStyle = 'rgba(255,255,51,.5)'; g.fillRect(x, y, s, s); }
          if (dots.includes(at)) { // where the selected piece may go: a dot, or a ring around what it can take
            g.fillStyle = g.strokeStyle = 'rgba(0,0,0,.14)'; g.lineWidth = s * 0.09; g.beginPath(); g.arc(x + s / 2, y + s / 2, s * (ch ? 0.455 : 1 / 6), 0, 7);
            if (ch) g.stroke(); else g.fill();
          }
          if (!ch || at === window.marks.lifted) return;
          const n = (ch < 'a' ? 'w' : 'b') + ch.toUpperCase();
          im[n] ??= Object.assign(new Image(), { src: `./pieces/cburnett/${n}.svg` });
          if (im[n].complete && im[n].naturalWidth) g.drawImage(im[n], x, y, s, s);
        });
      }
      const { x, y, size } = window.boards[0], s = size / 8, xy = (q) => [x + (q.charCodeAt(0) - 96.5) * s, y + (8.5 - +q[1]) * s];
      for (const [from, to, colour = 'rgba(255,170,0,.8)'] of window.marks.arrows ?? []) {
        const [ax, ay] = xy(from), [bx, by] = xy(to), long = Math.hypot(bx - ax, by - ay), w = s * 0.11, h = s * 0.36, a = s * 0.36;
        if (from === to) { g.strokeStyle = colour; g.lineWidth = s / 16; g.beginPath(); g.arc(ax, ay, s * (0.5 - 1 / 32), 0, 7); g.stroke(); continue; } // a circle
        g.save(); g.translate(ax, ay); g.rotate(Math.atan2(by - ay, bx - ax)); g.fillStyle = colour; g.beginPath();
        for (const [u, v] of [[a, -w], [long - h, -w], [long - h, -s * 0.26], [long, 0], [long - h, s * 0.26], [long - h, w], [a, w]]) g.lineTo(u, v);
        g.fill(); g.restore();
      }
      if (window.cover) { g.fillStyle = '#556'; g.fillRect(...window.cover); }
    }, 80);
    navigator.mediaDevices.getDisplayMedia = async () => c.captureStream(10);
  }, START);
  await p.goto(BASE + '/');
  await p.waitForFunction(() => window.__noctaire);
  await p.click('[data-mode="live"]');
  const game = new Chess();
  const t = {
    p, ctx, errors, game,
    wait: (ms) => p.waitForTimeout(ms),
    st: () => p.evaluate(() => { const n = window.__noctaire; return { status: n.live.status, msg: n.live.message, line: n.line.join(' '), fen: n.fen, dialog: document.querySelector('#dlg-setup').open, promotion: !!document.querySelector('.b-promo-pc') }; }),
    until: (want, ms = 9000) => p.waitForFunction((w) => window.__noctaire.live.status === w, want, { timeout: ms }).then(() => true, () => false),
    line: (want, ms = 5000) => p.waitForFunction((w) => window.__noctaire.line.join(' ') === w, want, { timeout: ms }).then(() => true, () => false),
    // shows the game on the shared board: for so long, or until Live has seen it often enough (on a busy computer that takes longer)
    show: async (ms = 0) => {
      await p.evaluate((f) => { window.boards[0].fen = f; }, game.fen());
      await p.waitForTimeout(ms || 1300);
      if (!ms) await p.waitForFunction(() => { const l = window.__noctaire.live; return !['tracking', 'uncertain', 'desync'].includes(l.status) || l.stable.count > 4; }, null, { timeout: 3000 }).catch(() => {});
    },
    share: async (kind) => { await p.check('#live-kind-' + kind); await p.click('#live-start'); },
    stop: async () => { await p.click('#live-stop'); await p.waitForTimeout(300); },
    play: async (moves) => { for (const m of moves.split(' ')) { game.move(m); await t.show(); } }, // on the shared board
    // a piece is held there for so long before it is put down somewhere else
    hold: async (move, ms) => { const g = new Chess(game.fen()); g.move(move); await p.evaluate((f) => { window.boards[0].fen = f; }, g.fen()); await p.waitForTimeout(ms); },
    back: async (n) => { for (let i = 0; i < n; i++) game.undo(); await t.show(); },
    hand: async (from, to) => { // on Noctaire's own board
      const r = await p.locator('#board').boundingBox(), s = r.width / 8;
      for (const q of [from, to]) { await p.mouse.click(r.x + (q.charCodeAt(0) - 96.5) * s, r.y + (8.5 - +q[1]) * s); await p.waitForTimeout(150); }
    },
    choose: async (x, y, size, by = 10) => { // drag a square around a board in the preview
      const b = await p.locator('#live-canvas').boundingBox(), k = b.width / 1600;
      const at = (u, v) => [b.x + Math.min(1598, u) * k, b.y + Math.min(798, v) * k];
      await p.mouse.move(...at(x - by, y - by)); await p.mouse.down();
      await p.mouse.move(...at(x + size + by, y + size + by), { steps: 4 }); await p.mouse.up();
      await p.waitForTimeout(1800);
    },
    confirm: async () => { if (!(await t.until('confirm', 5000))) return false; await p.click('#ed-apply'); return t.until('tracking', 5000); },
    // does anything give away what Stockfish thinks?
    hints: () => p.evaluate(() => !!window.__noctaire.analysis || !!document.querySelector('.arrow, svg polygon, [data-act="play-best"], [data-act="play-line"], [data-act="reveal"]') || document.querySelector('#eval-big').textContent !== '—' || !!document.querySelector('#evalbar-label').textContent),
    quiet: async (ms = 2000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await p.waitForTimeout(120)) if (await t.hints()) return false; return true; },
    analysed: () => p.waitForFunction(() => { const n = window.__noctaire, a = n.analysis; return a && a.fen === n.fen && a.info.depth >= 6; }, null, { timeout: 15000 }).then(() => true, () => false),
    button: () => p.$eval('[data-act="game-over"]', (b) => b.getClientRects().length > 0).catch(() => false),
  };
  return t;
}

const scenarios = {
  async 'lock: new game pressed while a game between people is shared'(t, name) {
    await t.share('person'); await t.until('tracking');
    await t.p.click('#btn-new');
    await t.play('e4 e5 Nf3');
    await t.stop();
    check(name + ' → its moves lock again', (await t.st()).line === 'e4 e5 Nf3' && (await t.quiet()) && (await t.button()), (await t.st()).line);
  },
  async 'lock: the same game shared again as something else'(t, name) {
    await t.share('person'); await t.until('tracking');
    await t.play('e4 e5');
    await t.stop();
    await t.share('now'); await t.until('tracking');
    await t.p.click('#live-resync');
    const read = await t.confirm();
    check(name + ', read again → no hints', read && (await t.quiet()) && (await t.button()));
    await t.stop();
    await t.play('Nf3');
    await t.share('now');
    const on = await t.confirm();
    check(name + ', one move later → no hints', on && (await t.quiet()) && (await t.button()));
    await t.play('Nc6');
    check('… and none for the moves after that', (await t.st()).line === 'Nc6' && (await t.quiet()));
    await t.p.click('[data-act="game-over"]');
    check('… until the button is pressed', await t.analysed());
  },
  async 'lock: another game after an unfinished one'(t, name) {
    await t.share('person'); await t.until('tracking');
    await t.play('e4 e5');
    await t.stop();
    t.game.reset(); await t.show();
    await t.share('now');
    check(name + ', from the start → hints', (await t.until('tracking')) && (await t.analysed()));
    await t.stop();
    await t.share('person'); await t.until('tracking');
    await t.play('d4 d5 c4 dxc4 e4');
    await t.stop();
    t.game.load('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3'); await t.show();
    await t.share('now');
    check(name + ', one with more pieces → hints', (await t.confirm()) && (await t.analysed()));
  },
  async 'lock: mate tried out by hand'(t, name) {
    await t.share('person'); await t.until('tracking');
    await t.play('f3 e5 g4');
    await t.hand('d8', 'h4');
    let s = await t.st();
    const goesOn = s.line === 'f3 e5 g4 Qh4#' && s.status !== 'off' && (await t.button());
    await t.p.click('#btn-undo');
    s = await t.st();
    check(name + ' → the game goes on, no hints', goesOn && s.line === 'f3 e5 g4' && (await t.quiet()), `${s.status}, ${s.line}`);
    await t.play('Qh4#');
    s = await t.st();
    check('… the same mate on screen ends it', s.status === 'off' && s.line === 'f3 e5 g4 Qh4#', s.msg);
  },
  async 'lock: “Game over” pressed in the play mode'(t, name) {
    await t.share('person'); await t.until('tracking');
    await t.play('e4');
    await t.stop();
    await t.p.click('[data-mode="play"]');
    await t.p.click('[data-act="game-over"]');
    const ok = await t.analysed();
    await t.wait(1500);
    check(name + ' → analysis, no move is added', ok && (await t.hints()) && (await t.st()).line === 'e4', (await t.st()).line);
  },
  async 'flow: two moves taken back at once'(t, name) {
    await t.share('now'); await t.until('tracking');
    await t.play('e4 e5 Nf3 Nf6');
    await t.back(2); await t.line('e4 e5', 3000);
    let s = await t.st();
    check(name + ' → both are gone, none invented', s.line === 'e4 e5' && s.status === 'tracking', s.line);
    await t.play('Nf3 Nc6 Bc4 Bc5 Rg1 Nf6');
    await t.back(2);
    await t.play('O-O');
    s = await t.st();
    check('… also with a rook, castling is still possible', s.line === 'e4 e5 Nf3 Nc6 Bc4 Bc5 O-O' && s.status === 'tracking', `${s.status}, ${s.line}`);
    await t.back(1);
    s = await t.st();
    check('… one move taken back', s.line === 'e4 e5 Nf3 Nc6 Bc4 Bc5' && s.status === 'tracking', s.line);
    await t.p.evaluate((f) => { window.boards[0].fen = f; }, START);
    await t.wait(1500);
    s = await t.st();
    await t.show();
    check('… the site back at the start → the game is kept, and goes on', s.status === 'desync' && s.line === 'e4 e5 Nf3 Nc6 Bc4 Bc5' && (await t.until('tracking', 3000)) && (await t.st()).line === s.line, `${s.status}, ${s.line}`);
  },
  async 'flow: own move tried and undone'(t, name) {
    await t.share('now'); await t.until('tracking');
    await t.play('e4 e5');
    await t.hand('d2', 'd4');
    await t.play('Nf3');
    const out = (await t.st()).status === 'desync';
    await t.p.click('#btn-undo');
    check(name + ' → the move on screen is picked up', out && (await t.line('e4 e5 Nf3', 3000)) && (await t.st()).status === 'tracking', (await t.st()).line);
    await t.p.click('#btn-undo');
    await t.wait(1500);
    check('… a detected move undone by hand stays undone', (await t.st()).line === 'e4 e5', (await t.st()).line);
    await t.play('Nc6');
    check('… until the game goes on', await t.line('e4 e5 Nf3 Nc6', 3000), (await t.st()).line);
  },
  async 'flow: promotion taken back before it is answered'(t, name) {
    t.game.load('8/4P1k1/8/r7/8/8/6K1/8 w - - 0 1'); await t.show();
    await t.share('now'); await t.confirm();
    await t.play('e8=Q');
    const asked = (await t.st()).promotion;
    await t.back(1);
    let s = await t.st();
    check(name + ' → the question is closed', asked && !s.promotion && s.status === 'tracking' && !s.line, `asked ${asked}, ${s.status}, "${s.msg}"`);
    await t.play('e8=Q');
    s = await t.st();
    // the mouse over an empty square, an arrow, …: the picture changes a little while the question is open
    await t.p.evaluate(() => { document.querySelector('.b-promo-pc').dataset.same = '1'; window.seen = new Set(); window.watch = setInterval(() => window.seen.add(window.__noctaire.live.lastObs.chars), 50); });
    for (const cover of [[150, 420, 16, 34], null, [430, 560, 34, 16], null]) { await t.p.evaluate((c) => { window.cover = c; }, cover); await t.wait(1100); }
    const [pictures, same] = await t.p.evaluate(() => { clearInterval(window.watch); return [window.seen.size, document.querySelector('.b-promo-pc')?.dataset.same === '1']; });
    check('… asked again when it is played again, just once', s.promotion && pictures > 1 && same, `${pictures} different pictures, ${same ? 'same question' : 'asked anew'}`);
    await t.p.click('.b-promo-pc[data-t="n"]');
    check('… and the answer counts', await t.line('e8=N+', 3000), (await t.st()).line);
  },
  async 'flow: promotions answered at once'(t, name) {
    t.game.load('8/P3P1kp/8/8/8/8/6K1/8 w - - 0 1'); await t.show();
    await t.share('now'); await t.confirm();
    const quick = async (moves) => { for (const m of moves.split(' ')) { t.game.move(m); await t.show(300); } };
    await quick('e8=N+ Kf7 Nd6+'); // no other piece could have done this
    check(name + ' → how it goes on shows what the pawn has become', await t.line('e8=N+ Kf7 Nd6+', 4000) && !(await t.st()).promotion, (await t.st()).line);
    await t.play('Ke6'); await quick('a8=Q h5');
    await t.p.waitForSelector('.b-promo-pc[data-t="q"]', { timeout: 4000 }).then(() => t.p.click('.b-promo-pc[data-t="q"]'), () => {});
    check('… if it doesn’t, the question comes, and the answer on the board isn’t lost', await t.line('e8=N+ Kf7 Nd6+ Ke6 a8=Q h5', 4000), (await t.st()).line);
  },
  async 'flow: moves in quick succession'(t, name) {
    await t.share('now'); await t.until('tracking');
    const end = async () => { const s = await t.st(); return `${s.status} (${s.msg}), … ${s.line.split(' ').slice(-6).join(' ')}`; };
    const quick = async (moves, ms) => { for (const m of moves.split(' ')) { t.game.move(m); await t.show(ms); } return t.line(t.game.history().join(' '), 6000); };
    check(name + ' → none is lost', await quick('e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6', 650), await end());
    // answers that come at once, castling and taking on the same square among them
    check('… pairs of them', await quick('f3 Be7', 300) && await quick('Qd2 O-O', 300) && await quick('O-O-O Nbd7', 300) && await quick('Nd5 Bxd5', 300) && await quick('exd5 b5', 300), await end());
    // a piece that is held over a square on its way is no move, however quickly the answer comes
    await t.hold('Bd3', 560);
    check('… a piece held on its way for a moment', await quick('Be2 Rc8 Kb1 Nb6', 650), await end());
    await t.hold('Bf2', 1500); // long enough to look like a move
    check('… and for longer, with an answer at once', await quick('Bg5 Nfxd5', 150) && await quick('Bxe7 Qxe7', 700), await end());
    await t.hold('Rhe1', 1500); // from there it could go on to g1, so it may have been a move
    t.game.move('Rhg1'); t.game.move('g6'); await t.show(1500);
    const s = await t.st();
    check('… if that could have been a move, too: Live waits, and the next one tells', s.status === 'uncertain' && /too quick/.test(s.msg) && await quick('g4 f6', 700), `${s.msg.slice(0, 27)}, then ${await end()}`);
    await t.hold('Nc5', 1300); await t.play('Na5 Qe6');
    check('… or if the answer takes its time', (await t.st()).line === t.game.history().join(' '), await end());
    await t.play('Rge1'); await t.wait(4000);
    check('… a piece that really moves twice in a row', await quick('Rf7 Rg1', 150) && await quick('Kg7 h3', 700), await end());
  },
  async 'flow: king held beside its square before castling'(t, name) {
    await t.share('now'); await t.until('tracking');
    const line = async () => { const s = await t.st(); return s.line === t.game.history().join(' ') && s.fen.split(' ')[0] === t.game.fen().split(' ')[0]; };
    const end = async () => { const s = await t.st(); return `${s.status} (${s.msg}), … ${s.line.split(' ').slice(-4).join(' ')}`; };
    await t.play('e4 e5 Nf3 Nc6 Bc4 d6');
    // the colours are the same as after king and rook have moved one after the other
    await t.hold('Kf1', 1500);
    t.game.move('O-O'); t.game.move('Bg4'); await t.show();
    check(name + ', answered at once → no king’s move, then a rook’s', await line(), await end());
    await t.play('h3 Qd7 d3');
    await t.hold('Kd8', 1500);
    t.game.move('O-O-O'); await t.show(150); t.game.move('hxg4'); await t.show();
    check('… the other way, answered a moment later', await line(), await end());
    await t.play('Qxg4 Re1 Kb8');
    check('… and it goes on', await line(), await end());
    // and if they really have moved like that?
    await t.stop(); t.game.reset(); await t.show(); await t.p.click('#btn-new'); await t.share('now'); await t.until('tracking');
    await t.play('e4 e5 Nf3 Nc6 Bc4 Bc5 Kf1');
    t.game.move('Nf6'); t.game.move('Rg1'); await t.show();
    check('… really moved one after the other, the second time at once', await line(), await end());
  },
  async 'flow: marks on the board'(t, name) {
    const mark = async (marks) => { await t.p.evaluate((m) => { window.marks = m; }, marks); await t.wait(1800); };
    const [green, red, blue] = ['rgba(21,120,27,.7)', 'rgba(136,32,32,.7)', 'rgba(0,48,136,.7)'], circles = (...at) => at.map((q, i) => [q, q, [green, red, blue][i % 3]]);
    await mark({ arrows: [['e2', 'e4'], ['g1', 'f3', green], ...circles('d1', 'e8', 'e5')] });
    await t.share('now');
    check(name + ', arrows and circles in the start position → recognised', await t.until('tracking'), (await t.st()).msg);
    await mark({});
    await t.play('e4 d5 exd5 Qxd5 Nc3 Qa5 d4 c6 Bc4 Bf5');
    const seen = [];
    for (const from of ['a5', 'f5', 'b8']) { // the piece is picked up: dots and rings
      await mark({ selected: from, dots: t.game.moves({ square: from, verbose: true }).map((m) => m.to) });
      seen.push((await t.st()).status);
    }
    await mark({ arrows: [['c4', 'f7'], ['g1', 'f3'], ['c1', 'd2', 'rgba(136,32,32,.6)'], ['a5', 'c3', 'rgba(0,48,136,.6)'], ['e1', 'e8']] });
    seen.push((await t.st()).status);
    const before = (await t.st()).line;
    check('… dots, rings and arrows → stays in sync', seen.every((x) => x === 'tracking') && before === t.game.history().join(' '), `${seen.join(' ')}, ${before}`);
    // arrows that point at the very pieces that move
    await mark({ arrows: [['d8', 'f6'], ['e8', 'c8'], ['g2', 'f3']] });
    await t.play('Nf3 Nf6');
    await mark({ arrows: [['f3', 'e5'], ['e2', 'e5'], ['f6', 'd5', 'rgba(21,120,27,.6)']] });
    await t.play('Ne5 e6 Bd2');
    await mark({ arrows: [['b2', 'b4'], ['a5', 'b4', 'rgba(0,48,136,.6)']] });
    await t.play('Bb4 a3');
    const arrows = [['a5', 'c3'], ['d2', 'c3', 'rgba(136,32,32,.6)']];
    await mark({ arrows });
    await t.until('tracking');
    const held = t.game.history().join(' ');
    await mark({ arrows, lifted: 'b4' }); await t.wait(1500);
    const air = await t.st();
    check('… a piece held in the air → no move yet', air.line === held && air.status === 'uncertain', `${air.status}, ${air.msg}`);
    await mark({}); await t.until('tracking');
    await mark({ arrows, lifted: 'b4' }); await t.wait(1500); // the arrows come with it
    check('… not even when the arrows are new', (await t.st()).line === held, (await t.st()).line);
    await mark({ arrows });
    await t.play('Bxc3 Bxc3');
    const s = await t.st();
    check('… moves and captures under an arrow → read', s.line === t.game.history().join(' ') && s.status === 'tracking', `${s.status}, ${s.line}`);
    // out of a circle, into one, and around squares and pieces that stay
    await mark({ arrows: circles('a5', 'c7', 'e1', 'g1', 'h4', 'e8') });
    const calm = await t.st();
    await t.play('Qc7 O-O Nbd7 Re1 Nxe5');
    const c = await t.st();
    check('… circles, and moves out of them and into them → read', calm.status === 'tracking' && calm.line === s.line && c.line === t.game.history().join(' ') && c.status === 'tracking', `${calm.status}, ${c.status}, ${c.line}`);
  },
  async 'flow: another board of the same size'(t, name) {
    await t.p.evaluate(() => { window.boards[0].x = 900; });
    await t.share('now'); await t.until('tracking');
    await t.play('e4 e5');
    const at = () => t.p.evaluate(() => Math.round(window.__noctaire.live.rect?.x ?? -1));
    await t.p.evaluate(() => { window.boards.push({ x: 60, y: 120, size: 560, fen: 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P1B2/2PBPN2/PP1N1PPP/R2QK2R w KQ - 2 8' }); });
    await t.wait(5500); await t.play('Nf3 Nc6'); // (it looks for the board anew every four seconds)
    let s = await t.st();
    check(`${name}: Live stays with the game it follows`, s.status === 'tracking' && s.line === 'e4 e5 Nf3 Nc6' && await at() > 800, `at ${await at()}, ${s.status}, ${s.line}`);
    await t.p.evaluate(() => { window.cover = [860, 80, 660, 660]; });
    await t.wait(3000);
    s = await t.st();
    check('… covered: no move is taken from the other board', s.line === 'e4 e5 Nf3 Nc6', `at ${await at()}, ${s.status}, ${s.line}`);
    await t.p.evaluate(() => { window.cover = null; });
    await t.wait(5500); await t.play('Bb5 a6');
    s = await t.st();
    check('… visible again: back to the game', s.status === 'tracking' && s.line === 'e4 e5 Nf3 Nc6 Bb5 a6' && await at() > 800, `at ${await at()}, ${s.status}, ${s.line}`);
  },
  async 'flow: small board in the corner, chosen by hand'(t, name) {
    await t.p.evaluate((fen) => { window.boards[0].fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R'; window.boards.push({ x: 1296, y: 496, size: 300, fen }); }, START);
    await t.share('now');
    await t.until('confirm', 6000).then((c) => c && t.p.click('#dlg-setup [data-close]'));
    const right = [];
    // drawn a little too large or too small
    for (const by of [-9, 0, 12, 25]) {
      await t.choose(1296, 496, 300, by);
      const r = await t.p.evaluate(() => window.__noctaire.live.rect);
      right.push(!!r && Math.abs(r.x - 1296) < 4 && Math.abs(r.y - 496) < 4 && Math.abs(r.size - 300) < 4 && (await t.st()).status === 'tracking');
      await t.p.click('#live-redetect'); await t.wait(1500);
      if ((await t.st()).dialog) await t.p.click('#dlg-setup [data-close]');
    }
    check(name + ' → found', right.every(Boolean), right.join(' '));
  },
  async 'flow: board chosen by hand'(t, name) {
    const at = () => t.p.evaluate(() => Math.round(window.__noctaire.live.rect?.x ?? -1));
    await t.p.evaluate(() => { window.boards.push({ x: 860, y: 180, size: 520, fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R' }); });
    await t.share('now');
    await t.until('confirm', 6000).then((c) => c && t.p.click('#dlg-setup [data-close]'));
    await t.choose(60, 120, 560);
    const chosen = (await t.st()).status === 'tracking' && Math.abs((await at()) - 60) < 5;
    await t.p.evaluate(() => { window.cover = [0, 100, 700, 650]; });
    await t.wait(3500);
    const covered = await t.st();
    await t.p.evaluate(() => { window.cover = null; });
    check(name + ', covered for a while → tracked again', chosen && covered.status === 'searching' && (await t.until('tracking', 5000)) && Math.abs((await at()) - 60) < 5, `covered: "${covered.msg}", then at ${await at()}`);
    await t.play('e4');
    check('… and its moves are read', (await t.st()).line === 'e4', (await t.st()).line);
    await t.p.evaluate(() => { window.boards[0].x += 90; });
    await t.wait(2500);
    await t.play('e5');
    check('… it moves by a square and a half → followed', (await t.st()).line === 'e4 e5' && Math.abs((await at()) - 150) < 5, `at ${await at()}, ${(await t.st()).line}`);
    await t.p.evaluate(() => { window.boards.shift(); });
    await t.wait(3000);
    const gone = await t.st();
    await t.p.click('#live-redetect');
    await t.wait(2500);
    check('… it is gone for good → “Find board again” takes the other one', gone.status === 'searching' && gone.line === 'e4 e5' && Math.abs((await at()) - 860) < 5, `"${gone.msg}", then at ${await at()}`);
  },
};

(async () => {
  const br = await chromium.launch();
  const queue = Object.entries(scenarios).filter(([n]) => n.includes(only));
  // three at a time
  await Promise.all([0, 1, 2].map(async () => {
    for (let s; (s = queue.shift()); ) {
      const t = await open(br), name = s[0].replace(/^\w+: /, '');
      await s[1](t, name).catch((e) => check(name, false, String(e.message).split('\n')[0]));
      if (t.errors.length) check(name + ' → no page errors', false, t.errors.join(' | '));
      await t.ctx.close();
    }
  }));
  await br.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
