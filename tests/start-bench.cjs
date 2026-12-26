// The start position must be recognised without asking, a shuffled one (Chess960) must not be
// taken for it. All shipped piece sets, and those in tests/sets if there are any.
//   node tests/start-bench.cjs [1/4]     (1/4 = first quarter of the sets)     BASE=... for another server
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number);
const list = (dir) => {
  const d = path.join(__dirname, dir);
  // (pictures with foreignObject can't be read back from a canvas)
  return fs.existsSync(d) ? fs.readdirSync(d).filter((s) => ['wK', 'bK'].every((n) => { const f = path.join(d, s, n + '.svg'); return fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('foreignObject'); })) : [];
};
const shipped = list('../ref-pieces');
const sets = [['/pieces/', 'cburnett'], ...shipped.map((s) => ['/ref-pieces/', s]), ...list('sets').filter((s) => !shipped.includes(s)).map((s) => ['/tests/sets/', s])].filter((_, i) => i % parts === part - 1);
// neighbours swapped (easiest to miss), then random ones
const ROWS = ['RNBKQBNR', 'RBNQKNBR', 'NRBQKBRN', 'RNBQNBKR', 'RQBNKBNR', 'RNQBKBNR', 'BNRQKRNB', 'RKBQNBNR', 'NRBKQBRN', 'QNBRKBNR', 'RNKQBBNR', 'RBBQKNNR'];
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
while (ROWS.length < 20) { const a = [...'RNBQKBNR']; for (let k = 7; k; k--) { const j = Math.floor(rnd() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; } if (a.join('') !== 'RNBQKBNR') ROWS.push(a.join('')); }
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const total = { start: 0, asked: 0, shuffled: 0, taken: 0 };
  for (const [dir, set] of sets) {
    const r = await p.evaluate(async ({ dir, set, ROWS }) => {
      const live = window.__noctaire.live, im = {};
      for (const c of 'wb') for (const t of 'PNBRQK') { im[c + t] = new Image(); im[c + t].src = `${dir}${set}/${c}${t}.svg`; await im[c + t].decode(); }
      const THEMES = [['#ebecd0', '#779556'], ['#f0d9b5', '#b58863'], ['#dee3e6', '#8ca2ad'], ['#b8a070', '#7a5a28']];
      const status = async (row, n) => {
        const c = document.createElement('canvas'); c.width = 1000; c.height = 760; const g = c.getContext('2d');
        g.fillStyle = '#262522'; g.fillRect(0, 0, 1000, 760); g.imageSmoothingQuality = 'high';
        const s = [360, 480, 640][n % 3] / 8, flip = n % 2 === 1;
        for (let k = 0; k < 64; k++) { g.fillStyle = THEMES[(n >> 1) % 4][((k & 7) + (k >> 3)) % 2]; g.fillRect(120 + (k & 7) * s, 60 + (k >> 3) * s, s, s); }
        for (let f = 0; f < 8; f++) for (const [rank, name] of [[0, 'b' + row[f]], [1, 'bP'], [6, 'wP'], [7, 'w' + row[f]]]) g.drawImage(im[name], 120 + (flip ? 7 - f : f) * s, 60 + (flip ? 7 - rank : rank) * s, s, s);
        const at = await live.locate(c);
        if (typeof at === 'string') return at;
        live.stop(); live.established = false;
        live.identify(at.obs);
        return live.status;
      };
      const out = { start: 0, asked: 0, shuffled: 0, taken: 0, rows: [] };
      for (let n = 0; n < 12; n++) { out.start++; if ((await status('RNBQKBNR', n)) !== 'tracking') out.asked++; }
      for (const [n, row] of ROWS.entries()) { out.shuffled++; if ((await status(row, n)) === 'tracking') { out.taken++; out.rows.push(row); } }
      live.stop();
      return out;
    }, { dir, set, ROWS });
    for (const k in total) total[k] += r[k];
    if (r.asked || r.taken) console.log(set.padEnd(18), `start position asked about ${r.asked}/${r.start}, shuffled one taken for it ${r.taken}/${r.shuffled}`, r.rows.join(' '));
  }
  console.log('TOTAL', JSON.stringify(total));
  await br.close();
})();
