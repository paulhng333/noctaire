// The whole screen is shared: the board of the game, Noctaire's own board next to it, and Noctaire's preview,
// which shows both once more in small. Which board does the search pick? It has to be the game's.
//   node tests/screen-bench.cjs     BASE=... for another server
// Plain boards, and those in tests/boards (see boards-bench.cjs) if there are any.
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const dir = path.join(__dirname, 'boards');
const PLAIN = ['f0d9b5 b58863', 'ebecd0 739552', 'e8e8e4 b9b9b4', 'dee3e6 8ca2ad', 'dfe3ea 6f81a0', 'c8c8c8 8a8a8a'];
const boards = [...PLAIN, ...(fs.existsSync(dir) ? fs.readdirSync(dir) : [])];
// size of the game's board, of our own (0 = scrolled out of view), and width of the preview; all on this screen
const SCREENS = [
  { name: 'laptop, own board out of view', w: 1440, h: 900, game: 480, own: 0, preview: 657 },
  { name: 'laptop, own board in view', w: 1440, h: 900, game: 430, own: 540, preview: 400 },
  { name: 'laptop with a sharp screen', w: 2880, h: 1800, game: 960, own: 1080, preview: 900 },
  { name: 'monitor', w: 1920, h: 1080, game: 700, own: 560, preview: 420 },
  { name: 'wide monitor, small board', w: 3440, h: 1440, game: 520, own: 960, preview: 600 },
];
(async () => {
  const br = await chromium.launch(), p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  let right = 0, all = 0, ms = 0;
  for (const scr of SCREENS) {
    const wrong = [];
    for (const board of boards) {
      const r = await p.evaluate(async ({ board, scr }) => {
        const v = await import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/src\/vision\.ts/.test(n)) ?? '/src/vision.ts');
        const load = async (src) => { const im = new Image(); im.src = src; await im.decode(); return im; };
        const im = {}; for (const c of 'wb') for (const t of 'PNBRQK') im[c + t] = await load(`/pieces/cburnett/${c}${t}.svg`);
        const page = document.createElement('canvas'); page.width = scr.w; page.height = scr.h;
        const g = page.getContext('2d'); g.imageSmoothingQuality = 'high'; g.fillStyle = '#1d1e22'; g.fillRect(0, 0, scr.w, scr.h);
        const photo = /\./.test(board) ? await load('/tests/boards/' + board) : null;
        const rows = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R'.split('/').map((q) => q.replace(/\d/g, (d) => '.'.repeat(+d))).join('');
        const draw = (x, y, size, look, mark = '', plain = !photo) => {
          const s = size / 8;
          if (!plain) g.drawImage(photo, x, y, size, size);
          for (let i = 0; i < 64; i++) {
            const odd = ((i >> 3) + i) & 1, at = [x + (i & 7) * s, y + (i >> 3) * s, s, s];
            if (plain) { g.fillStyle = '#' + look[odd]; g.fillRect(...at); }
            if (mark[i] === '1') { g.fillStyle = `rgba(0,0,0,${odd ? 0.025 : 0.015})`; g.fillRect(...at); }
            if (rows[i] !== '.') g.drawImage(im[(rows[i] < 'a' ? 'w' : 'b') + rows[i].toUpperCase()], ...at);
          }
        };
        const game = { x: 30, y: Math.round(scr.h * 0.17), size: scr.game };
        draw(game.x, game.y, game.size, board.split(' '));
        const x = scr.w / 2 + 20;
        if (scr.own) draw(x, game.y + 10, scr.own, ['dfe3ea', '6f81a0'], v.OWN_MARK, true);
        const pw = scr.preview, px = scr.own && x + scr.own + 20 + pw < scr.w ? x + scr.own + 20 : scr.w - pw - 20, py = scr.own && px < x + scr.own ? game.y + scr.own + 30 : game.y;
        for (let n = 0; n < 3; n++) g.drawImage(page, px, py, pw, pw * scr.h / scr.w); // (a picture in a picture in a picture)
        const c = document.createElement('canvas'), k = Math.min(1, 1280 / scr.w); c.width = Math.round(scr.w * k); c.height = Math.round(scr.h * k);
        const cg = c.getContext('2d', { willReadFrequently: true }); cg.drawImage(page, 0, 0, c.width, c.height);
        const t0 = performance.now(), b = v.detectBoard(cg.getImageData(0, 0, c.width, c.height)), ms = performance.now() - t0;
        if (!b) return { ok: false, what: 'none', ms };
        const q = { x: b.rect.x / k, y: b.rect.y / k, size: b.rect.size / k };
        const ok = Math.max(Math.abs(q.x - game.x), Math.abs(q.y - game.y), Math.abs(q.size - game.size)) < game.size / 40;
        return { ok, ms, what: b.own ? 'our own' : q.x > scr.w / 2 ? 'the preview’s' : `off: ${Math.round(q.x)},${Math.round(q.y)} ${Math.round(q.size)}` };
      }, { board, scr });
      all++; ms += r.ms; if (r.ok) right++; else wrong.push(`${board} (${r.what})`);
    }
    console.log(`${scr.name.padEnd(32)} ${boards.length - wrong.length} of ${boards.length}${wrong.length ? '   wrong: ' + wrong.join(', ') : ''}`);
  }
  console.log(`\n${right} of ${all} screens: the game’s board (${(ms / all).toFixed(0)} ms each)`);
  await br.close();
})();
