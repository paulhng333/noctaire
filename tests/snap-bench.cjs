// The board on the page is not where it was a moment ago: does Noctaire still read the same
// position? For every shift the answer must be identical to the unshifted one, or refused.
//   node tests/snap-bench.cjs            (dev server on :5173)
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
let seed = 5; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const THEMES = [['#ebecd0', '#739552', '#302e2b'], ['#f0d9b5', '#b58863', '#161512'], ['#dee3e6', '#8ca2ad', '#edebe9'], ['#f0f1f0', '#c4c7cc', '#ffffff'], ['#e8ebef', '#7d87a8', '#0b0f1c']];
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const jobs = [];
  for (let i = 0; i < 20; i++) {
    const g = new Chess(); for (let k = 0; k < [0, 14, 30, 60, 110][i % 5] && !g.isGameOver(); k++) { const m = g.moves(); g.move(m[Math.floor(rnd() * m.length)]); }
    const h = g.history({ verbose: true }).pop();
    jobs.push({ b: g.board().flat().map((q) => (q ? q.color + q.type : null)), last: h ? [h.from, h.to] : [], th: THEMES[i % 5], size: 300 + rnd() * 460, X: 120 + rnd() * 40, Y: 90 + rnd() * 30, flip: i % 3 === 1, shifts: Array.from({ length: 14 }, (_, k) => ({ dx: (rnd() - 0.5) * (k < 7 ? 0.4 : 1.6), dy: (rnd() - 0.5) * (k < 7 ? 0.4 : 1.6), ds: (rnd() - 0.5) * (k < 7 ? 0.2 : 0.7) })) });
  }
  const r = await p.evaluate(async (jobs) => {
    const live = window.__noctaire.live; const im = {};
    for (const c of 'wb') for (const t of 'pnbrqk') { const x = new Image(); x.src = `/pieces/cburnett/${c}${t.toUpperCase()}.svg`; await x.decode(); im[c + t] = x; }
    const out = { near: { same: 0, refused: 0, wrong: 0 }, far: { same: 0, refused: 0, wrong: 0 }, ms: 0, n: 0, list: [] };
    for (const [ji, j] of jobs.entries()) {
      const c = document.createElement('canvas'); c.width = 1200; c.height = 950; const g = c.getContext('2d'); g.fillStyle = j.th[2]; g.fillRect(0, 0, 1200, 950); const s = j.size / 8;
      g.fillStyle = '#888'; g.font = '600 15px sans-serif'; g.fillText('Player one (1500)', j.X + 40, j.Y - 18); g.fillRect(j.X, j.Y - 40, 32, 32); g.fillText('Player two (1480)', j.X + 40, j.Y + j.size + 26); g.fillRect(j.X, j.Y + j.size + 8, 32, 32);
      for (let k = 0; k < 64; k++) { const a = j.flip ? 63 - k : k, x = j.X + (k & 7) * s, y = j.Y + (k >> 3) * s; g.fillStyle = j.th[((k & 7) + (k >> 3)) % 2]; g.fillRect(x, y, s + 0.4, s + 0.4); if (j.last.includes('abcdefgh'[a & 7] + (8 - (a >> 3)))) { g.fillStyle = 'rgba(255,255,51,.5)'; g.fillRect(x, y, s, s); } if (j.b[a]) g.drawImage(im[j.b[a]], x, y, s, s); }
      const ref = await live.inspectImage(c); if (ref.error) { out.list.push(`board ${ji}: ${ref.error}`); continue; }
      const want = Array.from({ length: 64 }, (_, k) => { const q = j.b[j.flip ? 63 - k : k]; return q ? q[0] : '.'; }).join('');
      for (const [k, m] of j.shifts.entries()) {
        const rect = { x: j.X + m.dx * s - m.ds * s / 2, y: j.Y + m.dy * s - m.ds * s / 2, size: j.size + m.ds * s };
        const t0 = performance.now(); const q = live.readAt(c, rect); out.ms += performance.now() - t0; out.n++;
        const o = q.obs, res = !o.checker.valid || o.fit < 0.4 ? 'refused' : [...o.chars].every((ch, z) => ch === want[z] || ch === '?') ? 'same' : 'wrong';
        out[k < 7 ? 'near' : 'far'][res]++;
        if (res === 'wrong') out.list.push(`board ${ji} shift ${(m.dx * 100).toFixed(0)}/${(m.dy * 100).toFixed(0)} % size ${(m.ds * 100).toFixed(0)} %: fit ${o.fit.toFixed(2)} ended ${((q.rect.x - j.X) / s * 100).toFixed(0)}/${((q.rect.y - j.Y) / s * 100).toFixed(0)} %`);
      }
    }
    return out;
  }, jobs);
  console.log('up to a fifth of a square off  ', JSON.stringify(r.near)); console.log('up to 80 % of a square off     ', JSON.stringify(r.far));
  console.log(r.list.slice(0, 12).join('\n')); console.log(`${(r.ms / r.n).toFixed(0)} ms per read`);
  await br.close(); process.exit(r.near.wrong || r.near.refused || r.far.wrong ? 1 : 0);
})();
