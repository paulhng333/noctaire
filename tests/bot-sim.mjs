// Plays the bot (src/bot.ts) against itself or against Stockfish and measures its accuracy.
//   node tests/bot-sim.mjs self 700 6        accuracy of the 700 level over 6 games
//   node tests/bot-sim.mjs 1500 1000 6       1500 level against 1000 level
//   node tests/bot-sim.mjs sf1320 1300 6     Stockfish limited to UCI_Elo 1320 against 1300 level
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Chess } from 'chess.js';
import { pickMove, botSearch } from '../src/bot.ts';

function engine() {
  const p = spawn('node', [new URL('../node_modules/stockfish/bin/stockfish-19-lite-single.js', import.meta.url).pathname]);
  let lines = new Map(), done, white;
  createInterface({ input: p.stdout }).on('line', (l) => {
    const m = /^info .*?depth (\d+).* multipv (\d+) .*score (cp|mate) (-?\d+)(?! (?:upper|lower)bound).* pv (.+)$/.exec(l);
    if (m && !/(upper|lower)bound/.test(l)) {
      const v = +m[4] * (white ? 1 : -1);
      lines.set(+m[2], { multipv: +m[2], depth: +m[1], cp: m[3] === 'cp' ? v : null, mate: m[3] === 'mate' ? v : null, pv: m[5].split(' ') });
    }
    if (l.startsWith('bestmove')) done({ best: l.split(' ')[1], lines: [...lines.values()] });
  });
  const send = (s) => p.stdin.write(s + '\n');
  send('uci');
  return {
    send, kill: () => p.kill(),
    go: (fen, go, mpv) => new Promise((r) => {
      done = r; lines = new Map(); white = fen.split(' ')[1] === 'w';
      send(`setoption name MultiPV value ${mpv}`); send(`position fen ${fen}`); send(`go ${go}`);
    }),
  };
}
const win = (l) => l.mate !== null ? (l.mate > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * l.cp));
const [, , A, B, N = '4'] = process.argv;
const players = A === 'self' ? [B, B] : [A, B];
const play = engine(), judge = engine(), sf = engine();
const stat = {}, score = { [players[0]]: 0, [players[1]]: 0 };
let plies = 0;
for (let g = 0; g < +N; g++) {
  const c = new Chess(), white = g % 2 ? players[1] : players[0], black = g % 2 ? players[0] : players[1];
  for (const e of [play, judge, sf]) e.send('ucinewgame');
  let ref = (await judge.go(c.fen(), 'depth 10', 1)).lines[0];
  while (!c.isGameOver() && c.history().length < 90) {
    const w = c.turn() === 'w', who = w ? white : black, fen = c.fen();
    let uci;
    if (who.startsWith('sf')) {
      sf.send('setoption name UCI_LimitStrength value true'); sf.send(`setoption name UCI_Elo value ${who.slice(2)}`);
      uci = (await sf.go(fen, 'movetime 150', 1)).best;
    } else {
      const s = botSearch(+who);
      uci = pickMove((await play.go(fen, s.go, s.multipv)).lines, +who, w);
    }
    const before = win(ref), top = ref.pv[0];
    c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    let after;
    if (c.isCheckmate()) after = w ? 100 : 0;
    else if (c.isGameOver()) after = 50;
    else { ref = (await judge.go(c.fen(), 'depth 10', 1)).lines[0]; after = win(ref); }
    const loss = Math.max(0, w ? before - after : after - before);
    const st = stat[who] ??= { n: 0, acc: 0, best: 0, good: 0, blunder: 0 };
    st.n++; st.acc += Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
    if (uci === top) st.best++; if (loss < 5) st.good++; if (loss > 20) st.blunder++;
    plies++;
  }
  if (c.isCheckmate()) score[c.turn() === 'w' ? black : white]++;
  else if (!c.isGameOver() && Math.abs(win(ref) - 50) > 20) score[win(ref) > 50 ? white : black]++; // cut off: clearly better side wins
  else { score[white] += 0.5; score[black] += 0.5; }
}
for (const [k, s] of Object.entries(stat)) console.log(`${k.padEnd(7)} score ${A === 'self' ? '-' : score[k]}/${N}  accuracy ${(s.acc / s.n).toFixed(1)}%  best ${(100 * s.best / s.n).toFixed(0)}%  sound ${(100 * s.good / s.n).toFixed(0)}%  blunders ${(100 * s.blunder / s.n).toFixed(1)}%  moves ${s.n}`);
for (const e of [play, judge, sf]) e.kill();
