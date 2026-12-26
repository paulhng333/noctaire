// Reading boards that are not plain: wood grain, marble veins, woven or brushed patterns.
//   node tests/boards-bench.cjs [part/parts] [set,set,...]     BASE=... for another server
// Needs square pictures of empty boards in tests/boards (light square top left). They are not
// part of this repository; lichess has a good selection in public/images/board.
// Every picture is read at three sizes, with a last-move highlight and once with a red king.
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number);
const sets = (process.argv[3] || 'cburnett,alpha,staunty').split(',');
const dir = path.join(__dirname, 'boards');
const boards = fs.existsSync(dir) ? fs.readdirSync(dir).filter((_, i) => i % parts === part - 1) : [];
if (!boards.length) { console.log('no pictures in tests/boards, nothing to check'); process.exit(0); }
const REAL = fs.readFileSync(path.join(__dirname, 'positions.txt'), 'utf8').split('\n').filter(Boolean);
let seed = 11; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

(async () => {
  const br = await chromium.launch(); const p = await br.newPage();
  await p.goto(process.env.BASE || 'http://localhost:5173/'); await p.waitForFunction(() => window.__noctaire); await p.waitForTimeout(800);
  const sum = { boards: 0, right: 0, unread: 0, pieces: 0, missed: 0, phantom: 0, colour: 0, type: 0, unmarked: 0 };
  for (const board of boards) {
    const jobs = [420, 560, 680].map((size, i) => ({ size, fen: REAL[Math.floor(rnd() * REAL.length)].split(' ')[0], last: Math.floor(rnd() * 64), glow: i === 1 }));
    for (const set of sets) {
      const res = await p.evaluate(async ({ board, set, jobs }) => {
        const live = window.__noctaire.live;
        const load = async (src) => { const im = new Image(); im.src = src; await im.decode(); return im; };
        const empty = await load(`/tests/boards/${board}`), im = {};
        for (const c of 'wb') for (const t of 'PNBRQK') im[c + t.toLowerCase()] = await load(`${set === 'cburnett' ? '/pieces' : '/tests/sets'}/${set}/${c}${t}.svg`);
        const out = [];
        for (const job of jobs) {
          const want = [...job.fen.replace(/\//g, '')].flatMap((ch) => (/\d/.test(ch) ? Array(+ch).fill(null) : [(ch === ch.toUpperCase() ? 'w' : 'b') + ch.toLowerCase()]));
          const c = document.createElement('canvas'); c.width = 1000; c.height = 850;
          const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
          g.fillStyle = '#262522'; g.fillRect(0, 0, 1000, 850);
          g.drawImage(empty, 120, 60, job.size, job.size);
          const s = job.size / 8;
          want.forEach((piece, k) => {
            const x = 120 + (k & 7) * s, y = 60 + (k >> 3) * s;
            if (k === job.last) { g.fillStyle = 'rgba(155,199,0,.41)'; g.fillRect(x, y, s, s); }
            if (job.glow && piece === 'wk') {
              const red = g.createRadialGradient(x + s / 2, y + s / 2, 0, x + s / 2, y + s / 2, s * 0.7);
              red.addColorStop(0, 'rgba(255,0,0,1)'); red.addColorStop(0.25, 'rgba(231,0,0,1)'); red.addColorStop(0.89, 'rgba(169,0,0,0)');
              g.fillStyle = red; g.fillRect(x, y, s, s);
            }
            if (piece) g.drawImage(im[piece], x, y, s, s);
          });
          const got = await live.inspectImage(c);
          if (got.error) { out.push({ unread: true, pieces: want.filter(Boolean).length, wrong: [] }); continue; }
          const at = (k) => (got.orient === 'b' ? 63 - k : k);
          const wrong = want.flatMap((e, k) => {
            const q = got.cells[at(k)], name = q ? q.color + q.type : null;
            return name === e ? [] : [{ want: e, got: name, marked: got.uncertain.includes(at(k)) }];
          });
          out.push({ pieces: want.filter(Boolean).length, wrong });
        }
        return out;
      }, { board, set, jobs });
      const notes = [];
      for (const r of res) {
        sum.boards++; sum.pieces += r.pieces;
        if (r.unread) { sum.unread++; notes.push('not found'); continue; }
        if (!r.wrong.length) sum.right++;
        for (const w of r.wrong) {
          sum[!w.got ? 'missed' : !w.want ? 'phantom' : w.want[0] !== w.got[0] ? 'colour' : 'type']++;
          if (!w.marked) sum.unmarked++;
          notes.push(`${w.want || 'empty'}>${w.got || 'empty'}${w.marked ? '' : ' (not marked!)'}`);
        }
      }
      if (notes.length) console.log(`${board} ${set}: ${notes.join(', ').slice(0, 200)}`);
    }
  }
  console.log('TOTAL', JSON.stringify(sum));
  await br.close();
})();
