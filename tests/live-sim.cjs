// Live's move reading without a picture: made-up games with every pace from bullet to long thinking,
// pieces that slide over the board, and pieces that are dragged and held over other squares first.
// Counted: games followed to the end, games lost on the way (Live says so), and wrong moves written down
// that Live still believes in at the end. "Behind": 1.5 s after a move, Live is still not in the same position.
//   node tests/live-sim.cjs [games per pace] [seed] [pace: thinking, blitz, bullet, promotions or hidden]
//   VERBOSE=1 shows the first games that went wrong, GAME=n plays only that one, BASE=... for another server
const { chromium } = require('playwright');
const N = +(process.argv[2] || 60), SEED = +(process.argv[3] || 1);
// time between two moves in s (from, to, share), share of moves made by dragging
const PACES = {
  'thinking, bot answers at once': { own: [[1, 8, 1]], other: [[0.1, 0.6, 0.6], [0.6, 2, 0.4]], drag: 0.7 },
  'blitz': { own: [[0.3, 1, 0.4], [1, 4, 0.6]], other: [[0.3, 1, 0.4], [1, 4, 0.6]], drag: 0.4 },
  'bullet': { own: [[0.2, 0.6, 0.5], [0.6, 1.5, 0.5]], other: [[0.1, 0.6, 0.5], [0.6, 1.5, 0.5]], drag: 0.3 },
  'promotions': { own: [[1, 8, 1]], other: [[0.1, 0.6, 0.6], [0.6, 2, 0.4]], drag: 0.5, fen: '1r2k2r/P2P2P1/8/8/8/8/1p2p2p/R2K3R w k - 0 1', plies: 14 },
  'hidden squares now and then': { own: [[1, 5, 1]], other: [[0.3, 1, 0.5], [1, 4, 0.5]], drag: 0.5, hide: 0.4 },
};
(async () => {
  const br = await chromium.launch(), p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire);
  let wrong = 0;
  for (const [name, pace] of Object.entries(PACES)) {
    if (process.argv[4] && !name.startsWith(process.argv[4])) continue;
    const r = await p.evaluate(async ({ N, SEED, GAME, pace }) => {
      const { LiveRecognizer } = await import('/src/live.ts');
      const Chess = window.__noctaire.live.host.game().constructor;
      const copy = (g) => Object.assign(Object.create(Chess.prototype), structuredClone({ ...g })); // (quicker than playing the game again)
      let seed = 0; const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }, pick = (a) => a[Math.floor(rnd() * a.length)];
      const span = (list) => { let u = rnd(); for (const [a, b, share] of list) { if ((u -= share) <= 0) return a + (b - a) * rnd(); } return list[0][0]; };
      const at = (sq) => 'abcdefgh'.indexOf(sq[0]) + (8 - sq[1]) * 8;
      const look = (g) => g.board().flat().map((q) => (q ? q.color : '.'));
      const out = { followed: 0, shorter: 0, lost: 0, wrong: 0, quiet: 0, behind: 0, plies: 0, slowest: 0, bad: [] };
      const now = Date.now; let clock = 1e6; Date.now = () => clock;
      for (let n = GAME ?? 0; n < (GAME == null ? N : GAME + 1); n++) {
        seed = SEED * 7919 + n * 104729;
        // 1) the game, and what the screen shows from when on
        const g = new Chess(pace.fen), places = [g.fen()], show = [[0, look(g).join(''), 0]]; // (when, what, after how many moves: only when everything is put down)
        let t = 3000;
        for (let i = 0; i < (pace.plies ?? 40) && !g.isGameOver(); i++) {
          const moves = g.moves({ verbose: true }).filter((m) => (m.promotion ?? 'q') === 'q' || rnd() < 0.05), takes = moves.filter((m) => m.captured || (m.promotion && (m.promotion === 'q' || rnd() < 0.02)));
          const m = takes.length && rnd() < 0.35 ? pick(takes) : pick(moves), before = look(g), own = i % 2 === 0;
          const air = [...before]; air[at(m.from)] = '.';
          const over = (sq) => { const s = [...air]; s[at(sq)] = m.color; return s.join(''); };
          t += span(own ? pace.own : pace.other) * 1000;
          if (own && rnd() < pace.drag) { // held in the air and over other squares, legal ones or not, then put down
            const others = moves.filter((o) => o.from === m.from && o.to !== m.to).map((o) => o.to);
            for (let k = Math.floor(rnd() * 4); k > 0; k--) {
              const u = rnd();
              show.push([t, u < 0.5 && others.length ? over(pick(others)) : u < 0.7 ? over('abcdefgh'[Math.floor(rnd() * 8)] + (1 + Math.floor(rnd() * 8))) : air.join('')]);
              t += 100 + rnd() * (rnd() < 0.3 ? 2500 : 700);
            }
            show.push([t, air.join('')]); t += 60;
          } else { // it slides there
            const [x, y, u, v] = [at(m.from) & 7, at(m.from) >> 3, at(m.to) & 7, at(m.to) >> 3], steps = Math.max(Math.abs(u - x), Math.abs(v - y));
            show.push([t, air.join('')]); t += 70;
            if (steps > 1 && m.piece !== 'n') { const s = 1 + Math.floor(rnd() * (steps - 1)), mid = 'abcdefgh'[x + Math.round(((u - x) / steps) * s)] + (8 - (y + Math.round(((v - y) / steps) * s))); show.push([t, over(mid)]); }
            t += 130;
          }
          g.move(m); places.push(g.fen()); show.push([t, look(g).join(''), i + 1]);
        }
        // 2) Live looks at it four times a second
        const mine = new Chess(pace.fen), detected = [];
        let told = false, question = null; // which piece a pawn has become: answered truthfully after a while
        const live = new LiveRecognizer({
          base: './', game: () => copy(mine),
          detectedAtEnd: () => detected.length, lastMoveDetected: () => detected.length > 0, // (the second: older versions)
          applyDetected: (ms) => { for (const m of ms) { mine.move(m); detected.push(1); } }, undoLast: (k = 1) => { for (; k > 0; k--) { mine.undo(); detected.pop(); } },
          startFrom() {}, confirm() {}, 
          askPromotion: (to, color) => new Promise((answer) => { question = { answer, at: clock + 300 + rnd() * 3000, piece: g.history({ verbose: true }).slice(mine.history().length).find((m) => m.promotion && m.to === to && m.color === color)?.promotion ?? null }; }),
          dismiss() { question?.answer(null); question = null; }, onStatus() {},
        }, document.createElement('canvas'));
        live.established = true; live.rect = live.manual = { x: 0, y: 0, size: 512 };
        const img = { data: new Uint8ClampedArray(512 * 512 * 4), width: 512, height: 512 };
        let i = 0, hidden = [], until = 0;
        const start = clock;
        for (let q = 0; q < t + 8000; q += 220 + rnd() * 60) {
          while (i + 1 < show.length && show[i + 1][0] <= q) i++;
          clock = start + q;
          if (question && clock >= question.at) { question.answer(question.piece); question = null; }
          await null; await null;
          if (pace.hide && q > until) { // arrows and the like, for a while
            hidden = rnd() < pace.hide && q > 2000 && q < t ? Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => Math.floor(rnd() * 64)) : [];
            until = q + 500 + rnd() * 4000;
          }
          if (q >= t) hidden = [];
          const chars = hidden.length ? [...show[i][1]].map((c, k) => (hidden.includes(k) ? '?' : c)).join('') : show[i][1];
          live.read = () => ({ chars, uncertain: hidden.length, confidence: 1, fit: 1, checker: { valid: true, score: 9 }, split: { dir: [1, 1, 1], at: 0 }, img, squares: [...chars].map((c) => ({ occ: c !== '.', occConf: c === '?' ? 0 : 1, veiled: null, arrow: [], body: c === '.' ? null : [0, 0, 0], sil: null, lum: 0 })) });
          const t0 = performance.now(); live.tick(); out.slowest = Math.max(out.slowest, performance.now() - t0);
          told ||= live.message.startsWith('Caught up');
          if (show[i][2] != null && q - show[i][0] > 1500 && !hidden.length && !question) { out.quiet++; if (mine.fen() !== places[show[i][2]]) out.behind++; }
        }
        clock = start + t + 10000;
        const a = g.history().join(' '), b = mine.history().join(' '), place = (c) => c.fen().split(' ', 2).join();
        out.plies += g.history().length;
        const taken = (moves) => moves.replace(/=[QRBN][+#]?/g, '='); // (what a pawn became can't be told if it was taken at once: Live says so)
        if (a === b || (told && taken(a) === taken(b) && place(g) === place(mine))) out.followed++;
        else if (place(g) === place(mine) && live.status === 'tracking' && b.length < a.length) out.shorter++; // back and forth so quickly that it looks as if nothing had happened
        else {
          out[live.status === 'tracking' || !a.startsWith(b) ? 'wrong' : 'lost']++;
          if (out.bad.length < 5) out.bad.push(`game ${n}: ${live.status} (${live.message})\n      played  ${a}\n      written ${b}`);
        }
      }
      Date.now = now;
      return out;
    }, { N, SEED, GAME: process.env.GAME ? +process.env.GAME : null, pace });
    wrong += r.wrong;
    console.log(`${name.padEnd(30)} followed ${r.followed + r.shorter}/${r.followed + r.shorter + r.lost + r.wrong}${r.shorter ? ` (${r.shorter} without a repetition)` : ''}   lost ${r.lost}   wrong moves in ${r.wrong}   behind in ${((r.behind / r.quiet) * 100).toFixed(1)} % of the quiet looks   longest look ${r.slowest.toFixed(0)} ms`);
    if (process.env.VERBOSE) for (const b of r.bad) console.log('    ', b);
  }
  await br.close();
  process.exit(wrong ? 1 : 0);
})();
