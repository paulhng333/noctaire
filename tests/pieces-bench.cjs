// Piece-type accuracy on many positions, drawn straight onto a canvas (fast): positions from
// real games (tests/positions.txt, engine self-play), random legal ones and the start position.
//   node tests/pieces-bench.cjs [all|old|new] [positions per set] [seen]     BASE=... for another server
// With "seen", Live has recognised the start position first and knows how the set looks.
// Only sets that are NOT shipped as references are used, so this shows how unknown sets do.
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const which = process.argv[2] || 'all', N = +(process.argv[3] || 24), seen = process.argv[4] === 'seen';
const shipped = fs.readdirSync(path.join(__dirname, '../ref-pieces'));
// (pictures with foreignObject can't be read back from a canvas)
const usable = (s) => ['w', 'b'].every((c) => [...'PNBRQK'].every((t) => {
  const f = path.join(__dirname, 'sets', s, `${c}${t}.svg`);
  return fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('foreignObject');
}));
const all = fs.readdirSync(path.join(__dirname, 'sets')).filter((s) => !shipped.includes(s) && usable(s)).sort();
// "new": never looked at while tuning; "old": used for tuning
const FRESH = ['caliente', 'chessboart', 'cooke', 'dubrovny', 'icpieces', 'kiwen-suwi', 'reillycraig', 'riohacha'];
const sets = all.filter((s) => which === 'all' || (which === 'new') === FRESH.includes(s));
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const REAL = fs.readFileSync(path.join(__dirname, 'positions.txt'), 'utf8').split('\n').filter(Boolean);
const THEMES = [['#ebecd0', '#779556'], ['#f0d9b5', '#b58863'], ['#dee3e6', '#8ca2ad'], ['#f0f1f0', '#c4c7cc']];
function position(plies) {
  for (;;) {
    const g = new Chess();
    for (let i = 0; i < plies && !g.isGameOver(); i++) { const m = g.moves(); g.move(m[Math.floor(rnd() * m.length)]); }
    if (!g.isGameOver()) return g;
  }
}
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const tot = {}; const conf = {};
  for (const set of sets) {
    const jobs = [];
    for (let i = 0; i < N; i++) {
      // one start position, then two thirds from real games, one third random moves
      const real = i % 3 && REAL[Math.floor(rnd() * REAL.length)].split(' ');
      const g = !i ? new Chess() : real ? new Chess(`${real[0]} ${real[1]} - - 0 1`) : position([12, 24, 40, 60, 90, 130][(i / 3) % 6 | 0]);
      const b = g.board().flat().map((q) => (q ? q.color + q.type : null));
      const h = g.history({ verbose: true }).pop() || { from: 'e2', to: 'e4' };
      jobs.push({ b, flip: i % 2 === 1, theme: THEMES[i % 4], size: [400, 520, 640, 760][(i >> 1) % 4], last: [h.from, h.to], check: g.inCheck() || i % 4 === 3 ? g.turn() : null, glow: i % 8 === 3, lab: (i >> 2) % 2 });
    }
    const res = await p.evaluate(async ({ set, jobs, seen }) => {
      const live = window.__noctaire.live;
      const im = {};
      await Promise.all(['w', 'b'].flatMap((c) => ['p', 'n', 'b', 'r', 'q', 'k'].map((t) => new Promise((ok, no) => { const x = new Image(); x.onload = ok; x.onerror = no; x.src = `/tests/sets/${set}/${c}${t.toUpperCase()}.svg`; im[c + t] = x; }))));
      const out = [];
      for (const [nr, j] of jobs.entries()) {
        const c = document.createElement('canvas'); c.width = 900; c.height = 860; const g = c.getContext('2d');
        g.fillStyle = '#262522'; g.fillRect(0, 0, 900, 860); const s = j.size / 8, X = 70, Y = 40;
        for (let k = 0; k < 64; k++) {
          const a = j.flip ? 63 - k : k, x = X + (k & 7) * s, y = Y + (k >> 3) * s, sq = 'abcdefgh'[a & 7] + (8 - (a >> 3));
          g.fillStyle = j.theme[((k & 7) + (k >> 3)) % 2]; g.fillRect(x, y, s, s);
          if (j.last.includes(sq)) { g.fillStyle = 'rgba(255,255,51,.5)'; g.fillRect(x, y, s, s); }
          if (j.check && j.b[a] === j.check + 'k') {
            if (j.glow) { const r = g.createRadialGradient(x + s / 2, y + s / 2, 0, x + s / 2, y + s / 2, s * 0.7); r.addColorStop(0, 'rgba(255,0,0,1)'); r.addColorStop(0.25, 'rgba(231,0,0,1)'); r.addColorStop(0.89, 'rgba(169,0,0,0)'); g.fillStyle = r; } else g.fillStyle = 'rgba(235,97,80,.8)';
            g.fillRect(x, y, s, s);
          }
          // coordinates in the corners: ranks top left + files bottom right, or ranks top right + files bottom left
          g.fillStyle = j.theme[1 - (((k & 7) + (k >> 3)) % 2)]; g.font = `600 ${s * 0.2}px sans-serif`;
          if ((k & 7) === (j.lab ? 7 : 0)) g.fillText(sq[1], x + s * (j.lab ? 0.84 : 0.05), y + s * 0.22);
          if (k >> 3 === 7) g.fillText(sq[0], x + s * (j.lab ? 0.05 : 0.83), y + s * 0.94);
          if (j.b[a]) g.drawImage(im[j.b[a]], x, y, s, s);
        }
        const r = await live.inspectImage(c);
        if (r.error) { out.push({ err: r.error, glow: j.glow }); continue; }
        // the start position must be recognised without asking
        let start = null;
        if (!nr && live.identify) { live.identify((await live.locate(c)).obs); start = live.status === 'tracking'; if (!seen) live.stop(); }
        const o = r.orient === (j.flip ? 'b' : 'w'); const un = new Set(r.uncertain); const bad = [];
        let n = 0; for (let k = 0; k < 64; k++) { const e = j.b[k], got = r.cells[o ? k : 63 - k]; if (!e && !got) continue; if (e) n++; const gs = got ? got.color + got.type : null; if (gs !== e) bad.push([e, gs, un.has(o ? k : 63 - k), j.glow]); }
        out.push({ n, bad, un: r.uncertain.length, orient: o, glow: j.glow, start });
      }
      if (live.status !== 'off') live.stop();
      return out;
    }, { set, jobs, seen });
    const t = { boards: 0, perfect: 0, n: 0, bad: 0, silent: 0, kingBad: 0, err: 0, un: 0 };
    for (const r of res) { t.boards++; if (r.err) { t.err++; continue; } t.n += r.n; t.un += r.un; if (!r.bad.length) t.perfect++; for (const [e, g, u] of r.bad) { t.bad++; if (!u) t.silent++; if (/k$/.test(e || '')) t.kingBad++; const key = `${e}>${g}`.replace(/[wb]([pnbrqk])>[wb]/, '$1>'); conf[key] = (conf[key] || 0) + 1; } }
    console.log(set.padEnd(11), `boards all right ${t.perfect}/${t.boards}  unread ${t.err}  wrong ${(100 * t.bad / t.n).toFixed(1)}%  kings wrong ${t.kingBad}  not flagged ${t.silent}  flagged squares ${t.un}  start ${res[0].start === null ? '?' : res[0].start ? 'recognised' : 'NOT recognised'}`);
    for (const k in t) tot[k] = (tot[k] || 0) + t[k];
  }
  console.log('TOTAL', JSON.stringify(tot), `wrong ${(100 * tot.bad / tot.n).toFixed(2)}%`);
  console.log(Object.entries(conf).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => k + ' ' + v).join('  '));
  await br.close();
})();
