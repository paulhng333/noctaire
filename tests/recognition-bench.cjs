// Static recognition benchmark: renders a fake chess site with many piece sets / themes,
// screenshots it, and runs Noctaire's recognizer on the screenshot.
const { chromium } = require('playwright');
const { Chess } = require('chess.js');
const BASE = process.env.BASE || 'http://localhost:5173';
const REF = ['cburnett', 'merida', 'chessnut', 'mpchess', 'celtic', 'fantasy', 'spatial'];
const HELD_OUT = ['staunty', 'california', 'cardinal', 'maestro', 'alpha', 'companion', 'leipzig', 'tatiana', 'gioco', 'fresca', 'pirouetti', 'caliente', 'chessboart', 'cooke', 'dubrovny', 'icpieces', 'kiwen-suwi', 'reillycraig', 'riohacha'];
const THEMES = [
  ['ebecd0', '779556'], ['f0d9b5', 'b58863'], ['dee3e6', '8ca2ad'], ['eae9d2', '4b7399'],
  ['e8e9b7', '6f8f72'], ['f0f1f0', 'c4c7cc'], ['ffffdd', '86a666'], ['d9d9d9', '7a7a7a'],
];
const FENS = [
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8',
  '2r3k1/5pp1/p2q3p/1p1Pp3/4P3/1P1Q2P1/P4PKP/2R5 b - - 0 28',
  '8/5k2/3p4/1p1Pp2p/pP2Pp1P/P4P1K/8/8 b - - 99 50',
  'r2qr1k1/1b1nbppp/p2p1n2/1p2p3/3PP3/1BP2N1P/PP1N1PP1/R1BQR1K1 w - - 2 12',
];
// node tests/recognition-bench.cjs [part/parts]: the parts may run side by side; SET=name for a single set
const [part, parts] = (process.argv[2] || '1/1').split('/').map(Number);
const sets = process.env.SET ? [process.env.SET] : [...REF, ...HELD_OUT].filter((_, i) => i % parts === part - 1);
function expected(fen, flip) {
  const b = new Chess(fen).board();
  let key = '';
  const cells = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const p = flip ? b[7 - r][7 - c] : b[r][c];
    key += p ? p.color : '.';
  }
  for (const row of b) for (const p of row) cells.push(p ? p.color + p.type : null);
  return { key, cells };
}
(async () => {
  const br = await chromium.launch();
  const site = await br.newPage({ viewport: { width: 1366, height: 820 } });
  const app = await br.newPage();
  await app.goto(BASE + '/');
  await app.waitForFunction(() => window.__noctaire);
  const rows = [];
  let i = 0;
  for (const set of sets) {
    for (let k = 0; k < 3; k++) {
      const fen = FENS[(i + k) % FENS.length];
      const theme = THEMES[(i * 3 + k) % THEMES.length];
      const flip = (i + k) % 2 === 1;
      const size = [400, 560, 680][(i + 2 * k) % 3];
      const extra = ['', '&border=6', '&coords=none', '&dots=1'][(i + k) % 4];
      const url = `${BASE}/tests/fakesite.html?set=${set}&light=${theme[0]}&dark=${theme[1]}&flip=${flip ? 1 : 0}&size=${size}&left=${180 + (i % 3) * 20}&top=${62 + k * 9}&fen=${encodeURIComponent(fen)}${extra}`;
      await site.goto(url);
      await site.waitForFunction(() => window.ready);
      // make a move so a last-move highlight is visible in some cases
      if (k === 1) {
        const g = new Chess(fen);
        const m = g.moves({ verbose: true })[0];
        await site.evaluate((u) => window.site.move(u), m.from + m.to + (m.promotion || ''));
      }
      await site.waitForTimeout(450);
      const curFen = await site.evaluate(() => window.site.fen());
      const shot = (await site.screenshot()).toString('base64');
      const res = await app.evaluate(async (b64) => {
        const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
        const bmp = await createImageBitmap(blob);
        const r = await window.__noctaire.live.inspectImage(bmp);
        bmp.close();
        return r;
      }, shot);
      const exp = expected(curFen, flip);
      const row = { url, set, ref: REF.includes(set), theme: theme.join('/'), flip, size, extra, fen: curFen };
      if (res.error) { row.detected = false; row.err = res.error; rows.push(row); i++; continue; }
      row.detected = true;
      const bx = 180 + (i % 3) * 20 + (extra.includes('border') ? 6 : 0), by = 62 + k * 9 + (extra.includes('border') ? 6 : 0);
      row.rectErr = Math.max(Math.abs(res.rect.x - bx), Math.abs(res.rect.y - by), Math.abs(res.rect.size - size)).toFixed(1);
      let wrong = 0, unc = 0;
      for (let q = 0; q < 64; q++) { if (res.chars[q] === '?') unc++; else if (res.chars[q] !== exp.key[q]) { wrong++; (row.bad = row.bad || []).push(q + ':' + exp.key[q] + '>' + res.chars[q] + ' z' + res.sq[q][0] + ' t' + res.sq[q][1]); } }
      row.sqWrong = wrong; row.sqUnc = unc;
      row.orientOk = res.orient === (flip ? 'b' : 'w');
      // type accuracy (only meaningful if orientation guessed right)
      let tOk = 0, tN = 0, flagged = 0, silentWrong = 0;
      const unS = new Set(res.uncertain);
      for (let j = 0; j < 64; j++) {
        if (!exp.cells[j]) continue;
        tN++;
        const c = res.cells[j];
        const ok = c && c.color + c.type === exp.cells[j];
        if (ok) tOk++;
        else if (unS.has(j)) flagged++;
        else { silentWrong++; (row.wrongTypes = row.wrongTypes || []).push(`${j}:${exp.cells[j]}>${c ? c.color + c.type : '-'}`); }
      }
      row.typeAcc = tN ? (tOk / tN) : 1; row.typeFlagged = flagged; row.typeSilentWrong = silentWrong;
      row.conf = res.confidence.toFixed(2);
      rows.push(row);
      i++;
    }
  }
  await br.close();
  const det = rows.filter((r) => r.detected);
  const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) + '%' : '-');
  const summarize = (list, name) => {
    const d = list.filter((r) => r.detected);
    const sq = d.reduce((a, r) => a + r.sqWrong, 0), su = d.reduce((a, r) => a + r.sqUnc, 0);
    const exact = d.filter((r) => r.sqWrong === 0).length;
    const tAcc = d.reduce((a, r) => a + r.typeAcc, 0) / (d.length || 1);
    const silent = d.reduce((a, r) => a + r.typeSilentWrong, 0);
    console.log(`${name}: boards detected ${d.length}/${list.length}; squares wrong ${sq}/${d.length * 64} (${pct(sq, d.length * 64)}), unclear ${su}; boards with 0 wrong squares ${exact}/${d.length}; orientation ok ${d.filter((r) => r.orientOk).length}/${d.length}; piece-type accuracy ${(tAcc * 100).toFixed(1)}%; wrong types NOT flagged for review: ${silent}`);
  };
  summarize(rows.filter((r) => r.ref), 'Reference sets');
  summarize(rows.filter((r) => !r.ref), 'Unseen sets   ');
  for (const r of rows) if (!r.detected || r.sqWrong || r.sqUnc > 0 || +r.rectErr > 3 || r.typeSilentWrong) console.log('  ', JSON.stringify(r));
  const perSet = {};
  for (const r of det) { perSet[r.set] = perSet[r.set] || []; perSet[r.set].push((r.typeAcc * 100).toFixed(0)); }
  console.log('type accuracy per set:', JSON.stringify(perSet));
})();
