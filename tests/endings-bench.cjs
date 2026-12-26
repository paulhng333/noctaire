// Positions with only a few pieces: there is little to compare a piece with, so a bishop is easily
// taken for a pawn. Wrong pieces must at least be marked for checking, king and queen above all.
//   node tests/endings-bench.cjs [1/4] [positions per ending]     (1/4 = first quarter of the sets)     BASE=... for another server
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number), N = +(process.argv[3] || 6);
const list = (dir) => {
  const d = path.join(__dirname, dir);
  // (pictures with foreignObject can't be read back from a canvas)
  return fs.existsSync(d) ? fs.readdirSync(d).filter((s) => ['wK', 'bK'].every((n) => { const f = path.join(d, s, n + '.svg'); return fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('foreignObject'); })) : [];
};
const shipped = list('../ref-pieces');
const ODD = ['skulls', 'shahi-ivory-brown', 'xkcd', 'horsey', 'eyes', 'cooke']; // hard to read with all pieces, too
const sets = [['/pieces/', 'cburnett'], ...shipped.map((s) => ['/ref-pieces/', s]), ...list('sets').filter((s) => !shipped.includes(s) && !ODD.includes(s)).map((s) => ['/tests/sets/', s])]
  .filter((s) => !process.env.SETS || process.env.SETS.split(',').includes(s[1])).filter((_, i) => i % parts === part - 1);
const ENDINGS = (process.env.M || 'KPk KPkp KQk KRk KBNk KBBk KNNk KQkq KRkr KQkr KBkn KRkb KRPkr KQPkq KBPkb KNPkn KBPPkbp KRBkr KBNkbn KRRkq KPPkpp KQQk').split(' ');
let seed = +(process.env.SEED || 9); const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
function position(men) {
  for (;;) {
    const b = Array(64).fill(null);
    for (const m of men) { let k; do k = Math.floor(rnd() * 64); while (b[k] || (/p/i.test(m) && (k < 8 || k > 55))); b[k] = m; }
    const fen = Array.from({ length: 8 }, (_, r) => b.slice(r * 8, r * 8 + 8).map((m) => m ?? '.').join('').replace(/\.+/g, (e) => e.length)).join('/');
    try { if (new Chess(`${fen} w - - 0 1`).isGameOver() || new Chess(`${fen} b - - 0 1`).inCheck()) continue; } catch { continue; }
    return b.map((m) => m && (m < 'a' ? 'w' : 'b') + m.toLowerCase());
  }
}
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const total = { boards: 0, right: 0, pieces: 0, wrong: 0, unmarked: 0, royal: 0, marked: 0 }, kinds = {};
  for (const [dir, set] of sets) {
    const jobs = ENDINGS.flatMap((men) => Array.from({ length: N }, (_, n) => ({ men, b: position(men), flip: n % 2 === 1, size: [360, 480, 640, 800][n % 4], theme: [['#ebecd0', '#779556'], ['#f0d9b5', '#b58863'], ['#dee3e6', '#8ca2ad']][n % 3] })));
    const res = await p.evaluate(async ({ dir, set, jobs }) => {
      const live = window.__noctaire.live, im = {}, out = [];
      for (const c of 'wb') for (const t of 'pnbrqk') { im[c + t] = new Image(); im[c + t].src = `${dir}${set}/${c}${t.toUpperCase()}.svg`; await im[c + t].decode(); }
      for (const j of jobs) {
        const c = document.createElement('canvas'); c.width = j.size + 200; c.height = j.size + 80;
        const g = c.getContext('2d'), s = j.size / 8; g.fillStyle = '#302e2b'; g.fillRect(0, 0, c.width, c.height);
        for (let k = 0; k < 64; k++) { const x = 60 + (k & 7) * s, y = 40 + (k >> 3) * s, a = j.flip ? 63 - k : k; g.fillStyle = j.theme[((k & 7) + (k >> 3)) % 2]; g.fillRect(x, y, s, s); if (j.b[a]) g.drawImage(im[j.b[a]], x, y, s, s); }
        const r = await live.inspectImage(c);
        // (which way up the board is can't always be told from so few pieces)
        out.push(r.error ? { bad: [['?', r.error, false]], marked: 0 } : { marked: r.uncertain.length, bad: j.b.flatMap((e, a) => { const i = r.orient === (j.flip ? 'b' : 'w') ? a : 63 - a, got = r.cells[i], s = got ? got.color + got.type : null; return s === e ? [] : [[e, s, r.uncertain.includes(i)]]; }) });
      }
      return out;
    }, { dir, set, jobs });
    const mine = { right: 0, wrong: 0, unmarked: 0 };
    res.forEach((r, i) => {
      const open = r.bad.filter((b) => !b[2]);
      total.boards++; total.pieces += jobs[i].men.length; total.marked += r.marked; total.wrong += r.bad.length; total.unmarked += open.length;
      total.royal += open.filter((b) => /[kq]/.test(b[0] + b[1])).length;
      if (!r.bad.length) { total.right++; mine.right++; }
      mine.wrong += r.bad.length; mine.unmarked += open.length;
      for (const b of open) { const k = `${jobs[i].men} ${b[0]}>${b[1]}`; kinds[k] = (kinds[k] || 0) + 1; }
    });
    console.log(set.padEnd(18), `all right ${mine.right}/${res.length}   wrong pieces ${mine.wrong}, unmarked ${mine.unmarked}`);
  }
  console.log('unmarked: ' + (Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, n]) => `${k} ${n}`).join('   ') || 'none'));
  console.log('TOTAL ' + JSON.stringify(total));
  await br.close();
})();
