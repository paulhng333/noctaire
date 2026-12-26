// Which piece is which?
//
// Piece sets are drawn very differently, so a single outline is often ambiguous: a queen
// with a ball on top looks like a king, a slim king like a bishop. People read a strange set
// at once all the same, because they look at the whole board: there is one king per side,
// the many small ones are the pawns, equal shapes are equal pieces, only knights are
// lopsided. labelPieces() does the same. It gives every possible labelling a cost (lower =
// more plausible) and searches for the cheapest one. How much more the next best answer
// would cost says how sure we can be about each piece.
import { silDist, colourGap, IN, type PType, type Ref, type RGB, type Sil } from './vision';

// body: colour on screen, j: square, a8 = 0 .. h1 = 63, veiled: an arrow lies over it, so outline and side are just a guess
export interface Item { sil: Sil; color: 'w' | 'b'; body: RGB | null; j: number; veiled?: boolean }
export interface Labelling { types: PType[]; sure: boolean[]; cost: number }

const TYPES: PType[] = ['p', 'n', 'b', 'r', 'q', 'k'];
const P = 0, N = 1, B = 2, R = 3, Q = 4, K = 5;

// ------------------------------------------------------------------ what one piece looks like
interface Look {
  h: number; w: number; area: number;
  lopsided: number; // 0 = mirror-symmetric (all but knights)
  width: number[]; // at several heights from the top, as a share of the piece's width
  parts: number[]; // separate parts at those heights: the points of a crown, battlements
  top: Uint8Array; // the upper part at its own scale: cross, ball, crown?
}
const HEIGHTS = [0.02, 0.06, 0.1, 0.14, 0.18, 0.22, 0.27, 0.33, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.97];
const TOP = 0.38, TOP_H = 16, TOP_W = 24;
const looks = new WeakMap<Sil, Look>();

function look(sil: Sil): Look {
  const known = looks.get(sil);
  if (known) return known;
  const m = sil.full;
  let x0 = IN, x1 = 0, y0 = IN, y1 = 0, area = 0;
  for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) if (m[y * IN + x]) {
    area++;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const h = y1 - y0 + 1, w = x1 - x0 + 1;
  // compare with the mirror image; the axis may be a little off the middle
  let mirror = 0;
  for (let s = -4; s <= 4; s++) {
    let both = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const q = x0 + x1 - x + s;
      if (m[y * IN + x] && q >= 0 && q < IN && m[y * IN + q]) both++;
    }
    mirror = Math.max(mirror, both / (2 * area - both));
  }
  const width: number[] = [], parts: number[] = [];
  for (const at of HEIGHTS) {
    const row = (y0 + Math.min(h - 1, Math.floor(at * h))) * IN;
    let filled = 0, runs = 0;
    for (let x = x0; x <= x1; x++) if (m[row + x]) { filled++; if (x === x0 || !m[row + x - 1]) runs++; }
    width.push(filled / w);
    parts.push(runs);
  }
  const top = new Uint8Array(TOP_H * TOP_W);
  for (let j = 0; j < TOP_H; j++) for (let i = 0; i < TOP_W; i++) {
    const y = Math.min(IN - 1, Math.floor(y0 + ((j + 0.5) / TOP_H) * TOP * h));
    const x = Math.round((x0 + x1) / 2 + ((i + 0.5) / TOP_W - 0.5) * w);
    top[j * TOP_W + i] = m[y * IN + Math.max(0, Math.min(IN - 1, x))];
  }
  const l: Look = { h, w, area, lopsided: 1 - mirror, width, parts, top };
  looks.set(sil, l);
  return l;
}

interface Biggest { h: number; w: number; area: number }
const biggest = (ls: Look[]): Biggest => ({ h: Math.max(...ls.map((l) => l.h)), w: Math.max(...ls.map((l) => l.w)), area: Math.max(...ls.map((l) => l.area)) });

/** The look as numbers, sizes relative to the biggest piece around (sets fill their squares differently). */
function traits(l: Look, big: Biggest): number[] {
  const w = l.w / big.w;
  return [
    (l.h / big.h) * 3, w * 1.5, (l.area / big.area) * 2, Math.min(l.lopsided, 0.25) * 8,
    ...l.width.map((v) => v * w),
    ...[0, 2, 4, 6].map((i) => Math.min(5, Math.max(l.parts[i], l.parts[i + 1], l.parts[i + 2])) * 0.35),
  ];
}
const distance = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0));
function overlap(a: Uint8Array, b: Uint8Array): number {
  let both = 0, any = 0;
  for (let i = 0; i < a.length; i++) { both += a[i] & b[i]; any += a[i] | b[i]; }
  return any ? both / any : 0;
}

// ------------------------------------------------------------------ the whole board
// Where pieces usually stand (a8..h1 seen from White): 0 = usual, 9 = very rare.
// Counted in self-played games. A hint only: too weak to decide anything alone.
const SQUARES = [
  '5544444420155002000000000000000000000000000000000000000099999999',
  '5220023440212112452112535142121567333375550440568870189990757629',
  '5521334442100123122322215133321555344255553124667350073869067096',
  '1000000100012000112222324234423465555556664344666762468701112130',
  '0201101022200011443333435354333556555556745564586742168785702688',
  '5523434452334334435426446544434766555465754344465442144460310204',
];
// weights of the rules, tuned on piece sets that are not among the references
const W = {
  traits: 0.5, outline: 0.3, top: 0.5, // evidence from one piece
  familiar: 0.1, // how quickly badly fitting reference sets lose their say
  alike: 0.08, // outlines closer than this are the same piece
  sameKind: 1.5, kings: 1, twin: 0.65, // one kind = one shape; a king has no twin
  extraQueen: 0.25, extraPiece: 0.8, fewPawns: 0.35, bishops: 0.5, // material
  pawnSize: 0.12, square: 0.027, home: 0.04,
  sure: 0.3, // lead over the next best answer that counts as sure
  royal: 1.7, // ... times this for kings and queens
  odd: 0.55, // a piece this much further from its kind than the others is doubtful anyway
};
const IMPOSSIBLE = 50;

/**
 * Name all pieces of a position together. `legal` may reject a labelling (both kings in check).
 * `refs` are outlines of known piece sets; r.set tells which set an outline belongs to.
 */
export function labelPieces(items: Item[], refs: Ref[], legal: (types: PType[]) => boolean = () => true): Labelling {
  const n = items.length;
  if (!n) return { types: [], sure: [], cost: 0 };
  const L = items.map((it) => look(it.sil));
  const big = biggest(L);
  const T = L.map((l) => traits(l, big));

  // 1) evidence: how far is every piece from every kind, in each reference set?
  const sets = [...new Set(refs.map((r) => r.set))].map((set) => {
    const mine = refs.filter((r) => r.set === set);
    const size = biggest(mine.map((r) => look(r.sil)));
    const known = mine.map((r) => ({ kind: TYPES.indexOf(r.type), sil: r.sil, look: look(r.sil), traits: traits(look(r.sil), size) }));
    const d = items.map((it, i) => TYPES.map((_, kind) => {
      let best = Infinity; // stays so when the set has no such piece
      for (const r of known) if (r.kind === kind) {
        best = Math.min(best, W.traits * distance(T[i], r.traits) + W.outline * (1 - overlap(it.sil.grid, r.sil.grid)) + W.top * (1 - overlap(L[i].top, r.look.top)));
      }
      return best;
    }));
    return { d, avg: d.reduce((s, row) => s + Math.min(...row), 0) / n };
  });
  // a board shows one piece set: the reference that fits all pieces best counts most
  const fit = Math.min(...sets.map((s) => s.avg));
  // once we know this very set the shapes speak for themselves, and habits count less
  const habits = Math.max(0.2, Math.min(1, fit / 0.3));
  const raw = items.map((_, i) => TYPES.map((_t, kind) => {
    let sum = 0, weight = 0, best = 2;
    for (const s of sets) {
      if (s.d[i][kind] === Infinity) continue;
      const w = Math.exp(-(s.avg - fit) / W.familiar);
      sum += w * s.d[i][kind]; weight += w;
      best = Math.min(best, s.d[i][kind] + s.avg - fit);
    }
    return weight ? 0.25 * (sum / weight) + 0.75 * best : 2;
  }));

  // 2) pieces that look the same share their evidence, White's and Black's included
  const apart = items.map((a) => items.map((b) => silDist(a.sil, b.sil)));
  const alike = apart.map((row) => row.map((v) => Math.exp(-((v / W.alike) ** 2))));
  const cost = items.map((it, i) => {
    const mirrored = it.color === 'w' ? it.j : it.j ^ 56; // as if the piece were White's
    const rank = 8 - (mirrored >> 3);
    const home = (rank === 1 ? ((mirrored & 7) === 3 ? 0.5 : 1) : rank === 2 ? 0.6 : 0) * Math.min(1, n / 20);
    return TYPES.map((_, kind) => {
      let sum = 0, weight = 0;
      for (let k = 0; k < n; k++) { sum += alike[i][k] * raw[k][kind]; weight += alike[i][k]; }
      return sum / weight + habits * (W.square * +SQUARES[kind][mirrored] - (kind === K ? W.home * home : 0))
        + (kind === P && (rank === 1 || rank === 8) ? IMPOSSIBLE : 0);
    });
  });
  // equal shapes in clearly different colours are a white and a black piece, in the same colour
  // they are of one side: tells a good split into light and dark pieces from a bad one
  const mixedUp = items.reduce((sum, a, i) => {
    let off = 0, weight = 0;
    items.forEach((b, k) => {
      if (i === k) return;
      const far = a.body && b.body ? colourGap(a.body, b.body) : 0.3;
      off += alike[i][k] * Math.max(0, a.color === b.color ? far - 0.4 : 0.25 - far);
      weight += alike[i][k];
    });
    return sum + off / Math.max(1, weight);
  }, 0);
  const twin = items.map((a, i) => Math.max(0, ...items.map((b, k) => (i !== k && a.color === b.color ? alike[i][k] : 0))));
  const sides = (['w', 'b'] as const).map((c) => items.flatMap((it, i) => (it.color === c ? [i] : [])));

  // 3) the cost of a complete labelling (`strict`: without the looks of pieces under an arrow)
  const total = (kinds: number[], strict = false): number => {
    const seen = (i: number) => !strict || !items[i].veiled;
    let e = 0;
    for (let i = 0; i < n; i++) if (seen(i)) e += cost[i][kinds[i]] + (kinds[i] === K ? W.twin * twin[i] : 0);
    for (const side of sides) {
      const count = [0, 0, 0, 0, 0, 0], onColour = [0, 0];
      for (const i of side) {
        count[kinds[i]]++;
        if (kinds[i] === B) onColour[((items[i].j >> 3) + items[i].j) & 1]++;
      }
      // more than the starting material needs promotions, and every promotion costs a pawn
      const pieces = Math.max(0, count[N] - 2) + Math.max(0, count[B] - 2) + Math.max(0, count[R] - 2), queens = Math.max(0, count[Q] - 1);
      e += 20 * Math.max(0, count[P] - 8) + 10 * Math.max(0, pieces + queens - Math.max(0, 8 - count[P]));
      // (the fewer pieces are left, the more often there are no pawns)
      e += habits * (W.extraPiece * pieces + W.extraQueen * queens + W.fewPawns * Math.min(1, n / 24) * Math.max(0, 0.35 * side.length - count[P])
        + W.bishops * (Math.max(0, onColour[0] - 1) + Math.max(0, onColour[1] - 1)));
    }
    for (let kind = 0; kind < 6; kind++) { // one kind, one shape
      const mine = kinds.flatMap((k, i) => (k === kind && seen(i) ? [i] : []));
      let s = 0;
      for (let a = 0; a < mine.length; a++) for (let b = a + 1; b < mine.length; b++) s += Math.max(0, apart[mine[a]][mine[b]] - 0.1);
      if (mine.length > 1) e += ((kind === K ? W.kings : W.sameKind) * s * 2) / mine.length;
    }
    let bigger = 0; // pawns are the smallest pieces
    for (let i = 0; i < n; i++) if (kinds[i] === P && seen(i)) for (let k = 0; k < n; k++) if (kinds[k] !== P && seen(k)) bigger += Math.max(0, L[i].area - L[k].area);
    return e + (habits * W.pawnSize * bigger) / big.area;
  };

  // 4) search: for the likeliest pairs of kings, improve the other pieces step by step
  const next = (i: number) => Math.min(...cost[i].slice(0, K));
  const asKing = (i: number) => cost[i][K] - next(i) + W.twin * twin[i];
  const pairs = sides[0].length && sides[1].length
    ? sides[0].flatMap((a) => sides[1].map((b) => ({ kings: [a, b], c: asKing(a) + asKing(b) + W.kings * apart[a][b] })))
    : items.map((_, i) => ({ kings: [i], c: asKing(i) }));
  pairs.sort((a, b) => a.c - b.c);
  const groups: number[][] = []; // look-alikes, to be renamed together
  const grouped = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (grouped.has(i)) continue;
    const g = [i];
    grouped.add(i);
    for (const a of g) for (let b = 0; b < n; b++) if (!grouped.has(b) && apart[a][b] < 0.1) { grouped.add(b); g.push(b); }
    if (g.length > 1) groups.push(g);
  }
  const neighbours = (kinds: number[], kings: number[], visit: (k: number[]) => void) => {
    const free = (i: number) => !kings.includes(i);
    for (let kind = 0; kind < K; kind++) {
      for (let i = 0; i < n; i++) if (free(i) && kinds[i] !== kind) visit(kinds.map((k, x) => (x === i ? kind : k)));
      for (const g of groups) if (g.filter((i) => free(i) && kinds[i] !== kind).length > 1) visit(kinds.map((k, x) => (g.includes(x) && free(x) ? kind : k)));
      for (let other = kind + 1; other < K; other++) visit(kinds.map((k) => (k === kind ? other : k === other ? kind : k)));
    }
  };
  const answers = pairs.slice(0, 8).map(({ kings }) => {
    let kinds = items.map((_, i) => (kings.includes(i) ? K : cost[i].indexOf(next(i))));
    let c = total(kinds);
    for (let round = 0; round < 20; round++) {
      let better: number[] | null = null;
      neighbours(kinds, kings, (k) => { const v = total(k); if (v < c - 1e-9) { c = v; better = k; } });
      if (!better) break;
      kinds = better;
    }
    return { kinds, kings, c };
  }).sort((a, b) => a.c - b.c);
  const names = (kinds: number[]) => kinds.map((k) => TYPES[k]);
  const best = answers.find((a) => legal(names(a.kinds))) ?? answers[0];

  // 5) how much worse is the best answer that names this piece differently?
  const lead = Array<number>(n).fill(Infinity);
  const compare = (kinds: number[], c: number) => {
    const other = kinds.flatMap((k, i) => (k !== best.kinds[i] ? [i] : []));
    // king and queen are the easiest to confuse and the worst to get wrong
    const royal = other.some((i) => kinds[i] >= Q || best.kinds[i] >= Q);
    for (const i of other) lead[i] = Math.min(lead[i], (c - best.c) / (royal ? W.royal : 1));
  };
  for (const a of answers) if (a !== best) compare(a.kinds, a.c);
  neighbours(best.kinds, best.kings, (k) => compare(k, total(k)));
  const known = items.some((it) => it.veiled) ? total(best.kinds, true) : best.c;
  for (const king of best.kings) for (let i = 0; i < n; i++) { // could another piece be the king?
    const veiled = items[i].veiled || items[king].veiled;
    if (i === king || (items[i].color !== items[king].color && !veiled)) continue;
    for (const was of new Set([best.kinds[i], cost[king].indexOf(next(king))])) {
      const kinds = best.kinds.map((k, x) => (x === i ? K : x === king ? was : k));
      compare(kinds, veiled ? best.c + total(kinds, true) - known : total(kinds));
    }
  }
  // the stranger the piece set, the more doubts we show
  const limit = W.sure * (1 + 1.5 * Math.max(0, Math.min(1, (fit - 0.52) / 0.12)));
  // ... and so does a single piece that looks like nothing we know
  const odd = (i: number) => raw[i][best.kinds[i]] - fit > W.odd;
  return { types: names(best.kinds), sure: lead.map((v, i) => v >= limit && !odd(i)), cost: best.c + mixedUp };
}
