// What sites draw onto the board: dots for the legal moves, rings around what can be taken, arrows,
// circles and coloured squares, the last move, a glowing king in check. The position must still be read right, a game that is
// being followed must stay in sync, and whatever is read wrong must at least be marked.
//   node tests/marks-bench.cjs [1/4] [boards per mark]     (1/4 = first quarter of the sets)     BASE=... for another server
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number), N = +(process.argv[3] || 24);
const VERBOSE = !!process.env.VERBOSE, ONLY = process.env.ONLY, SETS = process.env.SETS, SHOTS = process.env.SHOTS; // SHOTS: folder for pictures of what went wrong
const list = (dir) => {
  const d = path.join(__dirname, dir);
  // (pictures with foreignObject can't be read back from a canvas)
  return fs.existsSync(d) ? fs.readdirSync(d).filter((s) => ['wK', 'bK'].every((n) => { const f = path.join(d, s, n + '.svg'); return fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('foreignObject'); })) : [];
};
const shipped = list('../ref-pieces');
const ODD = ['skulls', 'shahi-ivory-brown', 'xkcd', 'horsey', 'eyes', 'cooke']; // hard to read even without marks
const sets = [['/pieces/', 'cburnett'], ...shipped.map((s) => ['/ref-pieces/', s]), ...list('sets').filter((s) => !shipped.includes(s) && !ODD.includes(s)).map((s) => ['/tests/sets/', s])]
  .filter((s) => !SETS || SETS.split(',').includes(s[1])).filter((_, i) => i % parts === part - 1);
let seed = +(process.env.SEED || 5); const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff), pick = (a) => a[Math.floor(rnd() * a.length)];
const REAL = fs.readFileSync(path.join(__dirname, 'positions.txt'), 'utf8').split('\n').filter(Boolean);
const SMALL = ['8/8/4k3/7Q/8/3Q2K1/8/8 w', '8/5k2/8/8/3B4/2K5/6N1/8 w', '4r1k1/5ppp/8/8/8/8/5PPP/3Q2K1 w', '8/2p2k2/1p6/p7/P1P5/1P3K2/8/8 w', '6k1/8/8/3b4/8/2R5/8/4K3 w', '8/k7/8/2n5/8/4R3/1P4K1/8 w'];
const MARKS = ['none', 'dots', 'arrow', 'arrow across', 'check'], DRAWN = 'circles';
// the boards of 'none' again, with a right click on three pieces and two empty squares: chess.com colours the square, lichess draws a circle
const drawn = (j, n) => {
  const at = (full) => j.b.flatMap((q, a) => (!!q === full ? [a] : [])), some = (list, k) => Array.from({ length: k }, (_, i) => list[(n * 7 + i * 5) % list.length]);
  return { ...j, mark: DRAWN, drawn: [...some(at(true), 3), ...some(at(false), 2)] };
};
function job(mark, n) {
  for (;;) {
    const [fen, turn] = (n % 4 ? pick(REAL) : pick(SMALL)).split(' '), g = new Chess(`${fen} ${turn} - - 0 1`);
    const moves = g.moves({ verbose: true });
    if (!moves.length || g.inCheck()) continue;
    let mv = pick(moves);
    if (mark === 'dots') { // the piece with the most moves, or any
      const from = n % 2 ? mv.from : moves.map((m) => m.from).sort((a, b) => moves.filter((m) => m.from === b).length - moves.filter((m) => m.from === a).length)[0];
      mv = moves.find((m) => m.from === from);
    }
    const men = g.board().flat().filter(Boolean).map((p) => p.square);
    if (mark === 'arrow across') { const a = pick(men), b = 'abcdefgh'[Math.floor(rnd() * 8)] + (1 + Math.floor(rnd() * 8)); if (a === b) continue; mv = { from: a, to: b }; } // drawn by hand
    return {
      mark, b: g.board().flat().map((q) => (q ? q.color + q.type : null)), from: mv.from, to: mv.to,
      dots: moves.filter((m) => m.from === mv.from).map((m) => m.to), king: turn + 'k', flip: rnd() < 0.5, cc: n % 2 === 0,
      size: pick([304, 360, 400, 480, 560, 640, 720, 880]), labels: rnd() < 0.7, arrow: pick([['21,120,27', 0.6, 0.156], ['136,32,32', 0.6, 0.156], ['0,48,136', 0.6, 0.156], ['230,143,0', 0.6, 0.156], ['0,48,136', 0.24, 0.234]]),
      theme: n % 2 === 0 ? pick([['#ebecd0', '#779556'], ['#ebecd0', '#779556'], ['#ececd7', '#4d6d92']]) : pick([['#f0d9b5', '#b58863'], ['#dee3e6', '#8ca2ad'], ['#ffffff', '#86a666']]),
    };
  }
}
(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const total = {};
  for (const [dir, set] of sets) {
    const jobs = MARKS.filter((m) => !ONLY || m === ONLY || (m === 'none' && ONLY === DRAWN)).flatMap((m) => Array.from({ length: N }, (_, n) => job(m, n)));
    if (!ONLY || ONLY === DRAWN) jobs.push(...jobs.filter((j) => j.mark === 'none').map(drawn));
    const res = await p.evaluate(async ({ dir, set, jobs, shots }) => {
      const live = window.__noctaire.live, im = {};
      for (const c of 'wb') for (const t of 'pnbrqk') { im[c + t] = new Image(); im[c + t].src = `${dir}${set}/${c}${t.toUpperCase()}.svg`; await im[c + t].decode(); }
      const draw = (j) => {
        const c = document.createElement('canvas'); c.width = j.size + 260; c.height = j.size + 100;
        const g = c.getContext('2d'), s = j.size / 8, X = 60, Y = 40; g.imageSmoothingQuality = 'high';
        g.fillStyle = j.cc ? '#302e2b' : '#edebe9'; g.fillRect(0, 0, c.width, c.height);
        const xy = (sq) => { const f = 'abcdefgh'.indexOf(sq[0]), r = 8 - sq[1]; return j.flip ? [X + (7 - f) * s, Y + (7 - r) * s] : [X + f * s, Y + r * s]; };
        for (let a = 0; a < 64; a++) {
          const sq = 'abcdefgh'[a & 7] + (8 - (a >> 3)), [x, y] = xy(sq), row = Math.round((y - Y) / s), col = Math.round((x - X) / s);
          g.fillStyle = j.theme[((a & 7) + (a >> 3)) % 2]; g.fillRect(x, y, s, s);
          if (j.mark === 'dots' && sq === j.from) { g.fillStyle = j.cc ? 'rgba(255,255,51,.5)' : 'rgba(20,85,30,.5)'; g.fillRect(x, y, s, s); }
          const click = j.drawn ? j.drawn.indexOf(a) : -1; // drawn by hand
          if (click >= 0 && j.cc) { g.fillStyle = ['rgba(235,97,80,.8)', 'rgba(255,170,0,.8)', 'rgba(172,206,89,.8)', 'rgba(82,176,220,.8)'][click % 4]; g.fillRect(x, y, s, s); }
          else if (['none', 'circles'].includes(j.mark) && [j.from, j.to].includes(sq)) { g.fillStyle = j.cc ? 'rgba(255,255,51,.5)' : 'rgba(155,199,0,.41)'; g.fillRect(x, y, s, s); }
          if (j.mark === 'check' && j.b[a] === j.king) {
            if (j.cc) g.fillStyle = 'rgba(235,97,80,.8)';
            else { const r = g.createRadialGradient(x + s / 2, y + s / 2, 0, x + s / 2, y + s / 2, s * 0.7071); r.addColorStop(0, 'rgba(255,0,0,1)'); r.addColorStop(0.25, 'rgba(231,0,0,1)'); r.addColorStop(0.89, 'rgba(169,0,0,0)'); g.fillStyle = r; }
            g.fillRect(x, y, s, s);
          }
          if (j.labels) {
            g.font = `600 ${s * 0.2}px sans-serif`; g.fillStyle = j.theme[1 - (((a & 7) + (a >> 3)) % 2)];
            if (col === (j.cc ? 0 : 7)) g.fillText(sq[1], x + s * (j.cc ? 0.05 : 0.84), y + s * 0.22);
            if (row === 7) g.fillText(sq[0], x + s * (j.cc ? 0.83 : 0.05), y + s * 0.94);
          }
          if (j.mark === 'dots' && j.dots.includes(sq)) {
            const mid = [x + s / 2, y + s / 2]; g.beginPath();
            if (j.cc) { // chess.com: a grey dot, or a ring
              g.fillStyle = g.strokeStyle = 'rgba(0,0,0,.14)';
              if (!j.b[a]) { g.arc(...mid, s / 6, 0, 7); g.fill(); } else { g.lineWidth = s * 0.09; g.arc(...mid, s * 0.455, 0, 7); g.stroke(); }
            } else if (!j.b[a]) { g.fillStyle = 'rgba(20,85,30,.5)'; g.arc(...mid, s * 0.1344, 0, 7); g.fill(); } // lichess: a green dot, or green corners
            else { g.save(); g.rect(x, y, s, s); g.moveTo(mid[0] + s * 0.5586, mid[1]); g.arc(...mid, s * 0.5586, 0, 7, true); g.clip(); g.fillStyle = 'rgba(20,85,0,.3)'; g.fillRect(x, y, s, s); g.restore(); }
          }
          if (j.b[a]) g.drawImage(im[j.b[a]], x, y, s, s);
          if (click >= 0 && !j.cc) { g.strokeStyle = `rgba(${['21,120,27', '136,32,32', '0,48,136', '230,143,0'][click % 4]},.7)`; g.lineWidth = s / 16; g.beginPath(); g.arc(x + s / 2, y + s / 2, s * (0.5 - 1 / 32), 0, 7); g.stroke(); }
        }
        if (j.mark.startsWith('arrow')) {
          const [x0, y0] = xy(j.from).map((v) => v + s / 2), [x1, y1] = xy(j.to).map((v) => v + s / 2);
          const [rgb, alpha, w] = j.cc ? ['255,170,0', 0.8, 0.22] : j.arrow, headL = j.cc ? 0.36 : 3 * w, headW = j.cc ? 0.52 : 4 * w, from = j.cc ? 0.36 : 0, short = j.cc ? 0 : 0.156;
          const shaft = (ax, ay, bx, by, a, b) => { const L = Math.hypot(bx - ax, by - ay); g.save(); g.translate(ax, ay); g.rotate(Math.atan2(by - ay, bx - ax)); g.beginPath(); g.moveTo(a * s, -w * s / 2);
            const e = L - (b ? short * s : 0); if (b) { g.lineTo(e - headL * s, -w * s / 2); g.lineTo(e - headL * s, -headW * s / 2); g.lineTo(e, 0); g.lineTo(e - headL * s, headW * s / 2); g.lineTo(e - headL * s, w * s / 2); } else { g.lineTo(e + w * s / 2, -w * s / 2); g.lineTo(e + w * s / 2, w * s / 2); }
            g.lineTo(a * s, w * s / 2); g.closePath(); g.fill(); g.restore(); };
          g.fillStyle = `rgba(${rgb},${alpha})`;
          const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
          if (j.cc && Math.min(dx, dy) > s * 0.9 && Math.max(dx, dy) < s * 2.1 && Math.abs(dx - dy) > s / 2) { // chess.com bends the arrow of a knight
            const mid = dx > dy ? [x1, y0] : [x0, y1]; shaft(x0, y0, ...mid, from, false); shaft(...mid, x1, y1, w / 2, true);
          } else shaft(x0, y0, x1, y1, from, true);
        }
        return c;
      };
      const out = [];
      for (const j of jobs) {
        const c = draw(j), at = await live.locate(c);
        const key = Array.from({ length: 64 }, (_, k) => j.b[j.flip ? 63 - k : k]?.[0] ?? '.').join('');
        const chars = typeof at === 'string' ? '' : at.obs.chars;
        const r = await live.inspectImage(c), bad = [];
        if (!r.error) for (let k = 0; k < 64; k++) { // k: place on screen, from the top left
          const i = r.orient === 'b' ? 63 - k : k, e = j.b[j.flip ? 63 - k : k], got = r.cells[i], s = got ? got.color + got.type : null;
          if (s !== e) bad.push([e, s, r.uncertain.includes(i)]);
        }
        const sync = !!chars && [...chars].every((ch, k) => ch === '?' || ch === key[k]) && at.obs.uncertain <= 6;
        out.push({ error: r.error, bad, marked: r.error ? 0 : r.uncertain.length, sync, shot: shots && (r.error || bad.some((b) => !b[2]) || !sync) ? c.toDataURL() : null });
      }
      return out;
    }, { dir, set, jobs, shots: !!SHOTS });
    if (SHOTS) res.forEach((r, i) => { if (r.shot) fs.writeFileSync(path.join(SHOTS, `${set}-${jobs[i].mark.replace(' ', '-')}-${i}.png`), Buffer.from(r.shot.split(',')[1], 'base64')); });
    const mine = {};
    res.forEach((r, i) => {
      const j = jobs[i];
      for (const t of [(total[j.mark] ??= { boards: 0, right: 0, refused: 0, phantoms: 0, wrong: 0, silent: 0, marked: 0, outOfSync: 0 }), (mine[j.mark] ??= { boards: 0, right: 0, silent: 0, outOfSync: 0 })]) {
        const silent = r.bad.filter((b) => !b[2]);
        t.boards++; if (r.error) t.refused = (t.refused || 0) + 1; else if (!r.bad.length) t.right++;
        t.silent += silent.length; if (!r.sync) t.outOfSync++;
        if (t.marked !== undefined) { t.marked += r.marked; t.phantoms += r.bad.filter((b) => !b[0]).length; t.wrong += r.bad.filter((b) => b[0]).length; }
      }
      if (VERBOSE && (r.error || r.bad.some((b) => !b[2]) || !r.sync)) console.log('  ', set, j.mark, j.cc ? 'cc' : 'li', j.size, j.flip ? 'flip' : '', j.from + j.to, r.error ? r.error.slice(0, 60) : r.bad.map((b) => `${b[0]}>${b[1]}${b[2] ? '?' : '!'}`).join(' '), r.sync ? '' : 'OUT OF SYNC');
    });
    console.log(set.padEnd(18), Object.entries(mine).map(([m, t]) => `${m}: ${t.right}/${t.boards}${t.silent ? ` (${t.silent} unmarked)` : ''}`).join('   '));
  }
  console.log('TOTAL ' + JSON.stringify(total));
  await br.close();
})();
