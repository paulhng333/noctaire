// Human-like opponent. Stockfish finds and scores the candidate moves; this module
// decides which one the bot plays, so that it makes mistakes as often, and as big,
// as fits the chosen Elo. The rating is an approximation, not an official Elo.
import type { PvLine } from './engine';

export const BOT_MIN = 400;
export const BOT_MAX = 3000; // from here on: always Stockfish's best move
export const clampElo = (n: number) => Math.max(BOT_MIN, Math.min(BOT_MAX, Math.round(n) || BOT_MIN));

/** [elo, chance of an inaccurate move, average size of it (win-% lost), biggest slip allowed (centipawns), measured accuracy %] */
const LEVELS: [number, number, number, number, number][] = [
  [400, 0.8, 34, 1500, 62],
  [700, 0.68, 28, 1000, 75],
  [1000, 0.56, 22, 800, 80],
  [1500, 0.45, 16, 500, 86],
  [2000, 0.3, 10, 300, 91],
  [2500, 0.15, 6, 150, 95],
  [3000, 0, 0, 0, 99],
];

export interface BotLevel { err: number; size: number; cap: number; accuracy: number }

export function botLevel(elo: number): BotLevel {
  const e = clampElo(elo);
  let i = 0;
  while (i < LEVELS.length - 2 && e > LEVELS[i + 1][0]) i++;
  const a = LEVELS[i], b = LEVELS[i + 1];
  const t = (e - a[0]) / (b[0] - a[0]);
  const mix = (k: number) => a[k] + (b[k] - a[k]) * t;
  return { err: mix(1), size: mix(2), cap: mix(3), accuracy: Math.round(mix(4)) };
}

/** How the candidate search should run for this strength. */
export function botSearch(elo: number): { go: string; multipv: number } {
  if (clampElo(elo) >= BOT_MAX) return { go: 'movetime 1500', multipv: 1 };
  // weak levels need the bad moves in the list too, strong ones need depth
  return elo < 1800 ? { go: 'depth 8 movetime 700', multipv: 50 } : { go: 'depth 12 movetime 1000', multipv: 10 };
}

const winPct = (cp: number) => 100 / (1 + Math.exp(-0.00368208 * cp));

/** Choose the bot's move (UCI) from the scored candidate lines. */
export function pickMove(lines: PvLine[], elo: number, whiteToMove: boolean, rnd: () => number = Math.random): string | null {
  if (!lines.length) return null;
  const sign = whiteToMove ? 1 : -1;
  const cands = lines
    .map((l) => {
      const mate = l.mate === null ? null : l.mate * sign;
      const cp = mate !== null ? (mate > 0 ? 10000 - mate : -10000 - mate) : (l.cp ?? 0) * sign;
      return { uci: l.pv[0], cp, mate };
    })
    .sort((a, b) => b.cp - a.cp);
  const best = cands[0];
  if (clampElo(elo) >= BOT_MAX || cands.length === 1) return best.uci;

  const lv = botLevel(elo);
  // short mates are what players of every level spot most often
  const short = best.mate !== null && best.mate > 0 && best.mate <= 2;
  if (rnd() >= (short ? lv.err / 3 : lv.err)) {
    // a sound move: usually the best, sometimes one that is practically as good
    const near = cands.filter((c) => c.cp >= best.cp - 15).slice(0, 3);
    return near[Math.min(near.length - 1, Math.floor(rnd() * rnd() * near.length))].uci;
  }

  // a slip: draw how much it costs, then take the candidate that costs about that much
  const want = -Math.log(1 - rnd()) * lv.size;
  const bestWin = winPct(best.cp);
  let pick = best, gap = Infinity;
  for (const c of cands) {
    // a missed mate that still leaves a crushing position is a small slip, not a 90-pawn one
    if (Math.min(best.cp, 1500) - c.cp > lv.cap) continue;
    const d = Math.abs(bestWin - winPct(c.cp) - want);
    if (d < gap) { gap = d; pick = c; }
  }
  return pick.uci;
}
