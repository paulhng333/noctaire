// Which side is a piece on? The shipped piece sets in their own colours and in 20 other pairs
// (gold against steel, red against black, light against dark grey, …), on several boards.
//   node tests/colors-bench.cjs [1/4]     (1/4 = first quarter of the sets)     BASE=... for another server
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number);
const refs = path.join(__dirname, '../ref-pieces');
const sets = ['cburnett', ...fs.readdirSync(refs).filter((s) => fs.existsSync(path.join(refs, s, 'wK.svg')))].filter((_, i) => i % parts === part - 1);
const PAIRS = {
  'own colours': null,
  'cream-brown': [[240, 217, 181], [100, 60, 30]], 'gold-black': [[215, 170, 30], [35, 32, 30]], 'silver-gold': [[205, 208, 215], [200, 150, 25]],
  'gold-steel': [[220, 175, 40], [105, 110, 118]], 'yellow-grey': [[250, 220, 40], [115, 115, 118]], 'pink-navy': [[255, 156, 174], [0, 23, 60]],
  'ice-blue': [[205, 232, 250], [25, 70, 130]], 'white-red': [[250, 250, 250], [190, 30, 35]], 'red-black': [[205, 45, 45], [30, 30, 32]],
  'orange-green': [[250, 170, 60], [20, 80, 50]], 'tan-walnut': [[222, 184, 135], [110, 70, 45]], 'yellow-purple': [[250, 225, 70], [90, 40, 130]],
  'light-midgrey': [[225, 225, 225], [130, 130, 130]], 'grey-darkgrey': [[165, 165, 165], [60, 60, 60]], 'mint-teal': [[170, 235, 205], [20, 105, 110]],
  'lime-black': [[170, 230, 60], [25, 25, 25]], 'cyan-magenta': [[90, 220, 235], [175, 30, 120]], 'sand-stone': [[205, 185, 150], [120, 118, 115]],
  'white-gold': [[248, 248, 248], [212, 160, 40]], 'copper-black': [[200, 120, 70], [30, 28, 28]],
};
const GOLDEN = ['firi', 'rhosgfx']; // Black isn't dark in these, so they can't take other colours
const REAL = fs.readFileSync(path.join(__dirname, 'positions.txt'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[0]);
const FENS = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', ...[5, 40, 77, 110, 150].map((i) => REAL[i])];
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const total = { right: 0, wrong: 0, notFlagged: 0, unread: 0 };
  for (const set of sets) for (const [name, pair] of Object.entries(PAIRS)) {
    if (pair && GOLDEN.includes(set)) continue;
    const r = await p.evaluate(async ({ set, pair, FENS }) => {
      const im = {}, lum = (d, k) => (0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]) / 255;
      for (const c of 'wb') {
        const seen = Array(20).fill(0), data = [];
        for (const t of 'PNBRQK') {
          const x = new Image(); x.src = `${set === 'cburnett' ? '/pieces' : '/ref-pieces'}/${set}/${c}${t}.svg`; await x.decode();
          const cv = document.createElement('canvas'); cv.width = cv.height = 160; const g = cv.getContext('2d', { willReadFrequently: true }); g.drawImage(x, 0, 0, 160, 160);
          im[c + t.toLowerCase()] = cv;
          const d = g.getImageData(0, 0, 160, 160); data.push([g, d]);
          for (let k = 0; k < d.data.length; k += 4) if (d.data[k + 3] > 250) seen[Math.min(19, Math.floor(lum(d.data, k) * 20))]++;
        }
        if (!pair) continue;
        // the commonest shade is the filling and gets the new colour, lines keep their contrast to it
        const half = seen.map((v, i) => ((c === 'w') === i >= 10 ? v : 0)), body = (half.indexOf(Math.max(...half)) + 0.5) / 20;
        for (const [g, d] of data) {
          for (let k = 0; k < d.data.length; k += 4) {
            const l = lum(d.data, k), dark = Math.min(1, l / body), light = Math.max(0, (l - body) / (1 - body));
            for (let i = 0; i < 3; i++) d.data[k + i] = c === 'w' ? 20 * (1 - dark) + pair[0][i] * dark : pair[1][i] + (255 - pair[1][i]) * 0.65 * light;
          }
          g.putImageData(d, 0, 0);
        }
      }
      const THEMES = [['#ebecd0', '#779556'], ['#f0d9b5', '#b58863'], ['#dee3e6', '#8ca2ad']];
      const out = { right: 0, wrong: 0, notFlagged: 0, unread: 0 };
      for (const [n, fen] of FENS.entries()) {
        const cells = [...fen.replace(/\//g, '')].flatMap((ch) => (/\d/.test(ch) ? Array(+ch).fill(null) : [(ch === ch.toUpperCase() ? 'w' : 'b') + ch.toLowerCase()]));
        const c = document.createElement('canvas'); c.width = 900; c.height = 700; const g = c.getContext('2d');
        g.fillStyle = '#262522'; g.fillRect(0, 0, 900, 700); g.imageSmoothingQuality = 'high';
        const s = [400, 520][n % 2] / 8;
        for (let k = 0; k < 64; k++) {
          const x = 120 + (k & 7) * s, y = 60 + (k >> 3) * s;
          g.fillStyle = THEMES[n % 3][((k & 7) + (k >> 3)) % 2]; g.fillRect(x, y, s, s);
          if (cells[k]) g.drawImage(im[cells[k]], x, y, s, s);
        }
        const r = await window.__noctaire.live.inspectImage(c);
        if (r.error) { out.unread++; continue; }
        const flagged = new Set(r.uncertain);
        cells.forEach((e, k) => {
          if (!e) return;
          const j = r.orient === 'b' ? 63 - k : k;
          if (r.cells[j]?.color === e[0]) out.right++; else { out.wrong++; if (!flagged.has(j)) out.notFlagged++; }
        });
      }
      return out;
    }, { set, pair, FENS });
    for (const k in total) total[k] += r[k];
    if (r.wrong || r.unread) console.log(set.padEnd(9), name.padEnd(14), `wrong side ${r.wrong} of ${r.right + r.wrong}, not flagged ${r.notFlagged}, boards not read ${r.unread}`);
  }
  console.log('TOTAL', JSON.stringify(total));
  await br.close();
})();
