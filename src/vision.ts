// Classical computer vision for on-screen chessboards. No ML model, no network:
// everything runs on pixels in memory.
//
// 1. detectBoard(): finds an axis-aligned 8x8 grid from long, evenly spaced edge
//    lines (square boundaries) and verifies the light/dark checker pattern.
// 2. analyzeBoard(): for a cropped board image, decides per square whether it is
//    empty or occupied, and the piece colour, each with a confidence value.
// 3. Silhouette features + nearest-neighbour matching give a *suggested* piece
//    type, used only when a position has to be identified from scratch (the
//    user confirms it) or to tell which piece a pawn promoted to.

export type RGB = [number, number, number];
export interface Img { data: Uint8ClampedArray; width: number; height: number }
export interface Rect { x: number; y: number; size: number }

// ------------------------------------------------------------------ helpers
const lum = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;
const cdist = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function medianRGB(list: RGB[]): RGB {
  return [median(list.map((c) => c[0])), median(list.map((c) => c[1])), median(list.map((c) => c[2]))];
}

// ------------------------------------------------------------------ board detection
interface Line { pos: number; a: number; b: number }
interface Group { p0: number; s: number; n: number; matched: number; a: number; b: number }

/** Long straight colour edges, either vertical (between columns) or horizontal. */
function edgeLines(img: Img, vertical: boolean, minLen: number): Line[] {
  const { data, width: W, height: H } = img;
  const T = 22, GAP = 4;
  const outer = vertical ? W : H;
  const inner = vertical ? H : W;
  const runs: { u: number; a: number; b: number }[] = [];
  for (let u = 1; u < outer - 1; u++) {
    let start = -1, last = -100;
    for (let v = 0; v < inner; v++) {
      const i1 = vertical ? (v * W + u - 1) * 4 : ((u - 1) * W + v) * 4;
      const i2 = vertical ? (v * W + u + 1) * 4 : ((u + 1) * W + v) * 4;
      const d = Math.max(
        Math.abs(data[i1] - data[i2]),
        Math.abs(data[i1 + 1] - data[i2 + 1]),
        Math.abs(data[i1 + 2] - data[i2 + 2]),
      );
      if (d > T) {
        if (start < 0 || v - last > GAP) {
          if (start >= 0 && last - start >= minLen) runs.push({ u, a: start, b: last });
          start = v;
        }
        last = v;
      }
    }
    if (start >= 0 && last - start >= minLen) runs.push({ u, a: start, b: last });
  }
  // merge runs on adjacent columns into one line
  runs.sort((p, q) => p.u - q.u || p.a - q.a);
  type Cl = { us: number[]; as: number[]; bs: number[]; lastU: number; a: number; b: number };
  const open: Cl[] = [];
  const done: Cl[] = [];
  for (const r of runs) {
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].lastU < r.u - 1) done.push(...open.splice(i, 1));
    }
    const c = open.find((c) => {
      const ov = Math.min(c.b, r.b) - Math.max(c.a, r.a);
      return c.lastU >= r.u - 1 && ov >= 0.6 * Math.min(c.b - c.a, r.b - r.a);
    });
    if (c) {
      c.us.push(r.u); c.as.push(r.a); c.bs.push(r.b); c.lastU = r.u;
      c.a = Math.min(c.a, r.a); c.b = Math.max(c.b, r.b);
    } else open.push({ us: [r.u], as: [r.a], bs: [r.b], lastU: r.u, a: r.a, b: r.b });
  }
  done.push(...open);
  return done
    .filter((c) => c.us.length <= 6) // real boundaries are 1-3 px wide edges
    .map((c) => ({ pos: c.us.reduce((s, x) => s + x, 0) / c.us.length + 0.5, a: median(c.as), b: median(c.bs) }))
    .sort((p, q) => p.pos - q.pos);
}

function findGroups(lines: Line[], minS: number, maxS: number): Group[] {
  const res: Group[] = [];
  const compatible = (p: Line, q: Line) => {
    const ov = Math.min(p.b, q.b) - Math.max(p.a, q.a);
    return ov >= 0.6 * Math.min(p.b - p.a, q.b - q.a);
  };
  /** The line at `x` that runs along `L0`, at least `len` long. Highlighted squares may break it into pieces. */
  const lineAt = (x: number, tol: number, L0: Line, len: number): Line | null => {
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (lines[m].pos < x - tol) lo = m + 1;
      else hi = m;
    }
    const near: Line[] = [];
    for (; lo < lines.length && lines[lo].pos <= x + tol; lo++) if (lines[lo].a < L0.b && lines[lo].b > L0.a) near.push(lines[lo]);
    near.sort((p, q) => Math.abs(p.pos - x) - Math.abs(q.pos - x));
    const whole = near.find((l) => l.b - l.a >= len && compatible(L0, l));
    if (whole) return whole;
    near.sort((p, q) => p.a - q.a);
    let all = 0, along = 0, pos = 0, end = -Infinity;
    for (const l of near) {
      const a = Math.max(l.a, end);
      if (l.b <= a) continue;
      all += l.b - a;
      along += Math.max(0, Math.min(l.b, L0.b) - Math.max(a, L0.a));
      pos += l.pos * (l.b - a);
      end = l.b;
    }
    return all >= len && along >= 0.6 * Math.min(all, L0.b - L0.a) ? { pos: pos / all, a: near[0].a, b: end } : null;
  };
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const s = lines[j].pos - lines[i].pos;
      if (s < minS) continue;
      if (s > maxS) break;
      const L0 = lines[i];
      if (L0.b - L0.a < 4 * s || !compatible(L0, lines[j])) continue;
      const tol = Math.max(1.6, s * 0.05);
      const hits = new Map<number, Line | null>();
      const hit = (k: number): Line | null => {
        let L = hits.get(k);
        if (L === undefined) hits.set(k, (L = lineAt(L0.pos + k * s, tol, L0, 4 * s)));
        return L;
      };
      let lo = 0, hi = 0, gaps = 0;
      for (;;) {
        if (hi - lo >= 8) break;
        if (hit(lo - 1)) lo--;
        else if (gaps < 1 && hi - lo + 2 <= 8 && hit(lo - 2)) { lo -= 2; gaps++; }
        else break;
      }
      for (;;) {
        if (hi - lo >= 8) break;
        if (hit(hi + 1)) hi++;
        else if (gaps < 1 && hi - lo + 2 <= 8 && hit(hi + 2)) { hi += 2; gaps++; }
        else break;
      }
      const ks: number[] = [], ps: number[] = [], as: number[] = [], bs: number[] = [];
      for (let k = lo; k <= hi; k++) {
        const L = hit(k);
        if (L) { ks.push(k); ps.push(L.pos); as.push(L.a); bs.push(L.b); }
      }
      if (ks.length < 5) continue;
      // least-squares fit pos = c0 + k*s
      const n = ks.length;
      const mk = ks.reduce((a, b) => a + b, 0) / n;
      const mp = ps.reduce((a, b) => a + b, 0) / n;
      let num = 0, den = 0;
      for (let t = 0; t < n; t++) { num += (ks[t] - mk) * (ps[t] - mp); den += (ks[t] - mk) ** 2; }
      const sf = den ? num / den : s;
      const c0 = mp - sf * mk;
      res.push({ p0: c0 + lo * sf, s: sf, n: hi - lo + 1, matched: n, a: median(as), b: median(bs) });
    }
  }
  res.sort((p, q) => q.matched - p.matched || p.s - q.s);
  const out: Group[] = [];
  for (const g of res) {
    if (out.some((o) => Math.abs(o.s - g.s) < 0.08 * g.s && Math.abs(o.p0 - g.p0) < g.s * 0.4 && Math.abs(o.a - g.a) < g.s)) continue;
    out.push(g);
    if (out.length >= 10) break;
  }
  return out;
}

export interface CheckerResult {
  valid: boolean;
  score: number;
  dAB: number;
  disp: number;
  bgs: RGB[];
}

/** Median colour of a thin ring just inside the square's edges (pieces sit in the middle). */
function ringColor(img: Img, x0: number, y0: number, s: number): RGB {
  const { data, width: W, height: H } = img;
  let n = 0;
  count.fill(0); // (this is where the search spends its time: counting is much faster than sorting)
  const push = (x: number, y: number) => {
    const xi = Math.min(W - 1, Math.max(0, Math.round(x)));
    const yi = Math.min(H - 1, Math.max(0, Math.round(y)));
    const i = (yi * W + xi) * 4;
    count[data[i]]++; count[256 + data[i + 1]]++; count[512 + data[i + 2]]++;
    n++;
  };
  const insets = [0.065, 0.09, 0.115];
  for (const ins of insets) {
    for (let t = 0.2; t <= 0.801; t += 0.05) {
      push(x0 + t * s, y0 + ins * s);
      push(x0 + t * s, y0 + (1 - ins) * s);
      push(x0 + ins * s, y0 + t * s);
      push(x0 + (1 - ins) * s, y0 + t * s);
    }
  }
  const middle = (from: number) => {
    let v = 0;
    for (let sum = count[from]; sum <= n >> 1; sum += count[from + v]) v++;
    return v;
  };
  return [middle(0), middle(256), middle(512)];
}
const count = new Uint16Array(768);

/** Colour of a square in its corners (median, so a coordinate or a piece there does no harm). */
function cornerColor(img: Img, x0: number, y0: number): RGB {
  const list: RGB[] = [];
  for (const y of [2, 3, 4, SQ - 5, SQ - 4, SQ - 3]) for (const x of [2, 3, 4, SQ - 5, SQ - 4, SQ - 3]) {
    const k = ((y0 + y) * img.width + x0 + x) * 4;
    list.push([img.data[k], img.data[k + 1], img.data[k + 2]]);
  }
  return medianRGB(list);
}

/** Does the rect contain a light/dark checker pattern with a light top-left square? */
export function checkerScore(img: Img, r: Rect, bgsIn?: RGB[]): CheckerResult {
  const s = r.size / 8;
  const bgs: RGB[] = bgsIn ?? [];
  if (!bgsIn) for (let i = 0; i < 64; i++) bgs.push(ringColor(img, r.x + (i % 8) * s, r.y + Math.floor(i / 8) * s, s));
  const A: RGB[] = [], B: RGB[] = [];
  bgs.forEach((c, i) => ((((i >> 3) + (i & 7)) & 1) === 0 ? A : B).push(c));
  const mA = medianRGB(A), mB = medianRGB(B);
  const dAB = cdist(mA, mB);
  const trimmed = (list: RGB[], m: RGB) => {
    const d = list.map((c) => cdist(c, m)).sort((a, b) => a - b).slice(0, 27); // up to 5 highlighted squares tolerated
    return d.reduce((a, b) => a + b, 0) / d.length;
  };
  const disp = (trimmed(A, mA) + trimmed(B, mB)) / 2;
  const lightFirst = lum(...mA) > lum(...mB) + 4;
  // half an outer row or column in one foreign colour: that is the page next to the board
  const outside = [0, 1, 2, 3].some((side) => {
    const off: RGB[] = [], all: RGB[] = [];
    for (let k = 0; k < 8; k++) {
      const i = side === 0 ? k : side === 1 ? 56 + k : side === 2 ? k * 8 : k * 8 + 7;
      const c = bgs[i];
      all.push(c);
      if (Math.min(cdist(c, mA), cdist(c, mB)) > dAB * 0.3 || cdist(c, ((i >> 3) + i) & 1 ? mB : mA) > dAB * 0.7) off.push(c);
    }
    const m = medianRGB(off), same = (list: RGB[]) => list.filter((c) => cdist(c, m) < 12).length;
    // (where just the four dark ones differ, they are only in a shadow)
    return same(off) >= 4 && same(all) >= 5;
  });
  const valid = dAB > 24 && lightFirst && !outside && disp < dAB * 0.22;
  return { valid, score: lightFirst ? dAB / (disp + 4) : 0, dAB, disp, bgs };
}

/**
 * A pattern on our own boards while Live looks at the screen, too faint to see: '1' = a shade darker.
 * Live knows them by it if the whole screen is shared. It is a different one for every page, so that
 * a game in another Noctaire window can still be followed.
 */
export const OWN_MARK = (() => {
  const mark = Array<string>(64).fill('0');
  for (const shade of [0, 1]) { // half of the light squares and half of the dark ones
    const left = mark.flatMap((_, i) => ((((i >> 3) + i) & 1) === shade ? [i] : []));
    for (let n = 0; n < 16; n++) mark[left.splice(Math.floor(Math.random() * left.length), 1)[0]] = '1';
  }
  return mark.join('');
})();

/** Do these squares carry our pattern? Some may be highlighted, but on the rest it must be exact. */
function isOwn(bgs: RGB[]): boolean {
  let fits = 0;
  for (const shade of [0, 1]) {
    const list = bgs.flatMap((c, i) => ((((i >> 3) + i) & 1) === shade ? [{ v: c[0] + c[1] + c[2], marked: OWN_MARK[i] === '1' }] : []));
    const level = (marked: boolean) => median(list.filter((q) => q.marked === marked).map((q) => q.v));
    const plain = level(false), dark = level(true), step = plain - dark;
    if (step < 1 || step > 24) return false;
    fits += list.filter((q) => Math.abs(q.v - (q.marked ? dark : plain)) < step * 0.4).length;
  }
  return fits >= 50;
}

export interface Board { rect: Rect; check: CheckerResult; own: boolean }
const samePlace = (a: Rect, b: Rect) => Math.hypot(a.x + a.size / 2 - b.x - b.size / 2, a.y + a.size / 2 - b.y - b.size / 2) < Math.max(a.size, b.size) / 2;

/**
 * Find the chessboard in a frame, in img coordinates. Of several the largest counts: a smaller one may just
 * be a picture of it, in a list of games or in our own preview. If they are much the same size, it is the one
 * that has been followed so far, at `last`. Our own is only given if there is no other.
 */
export function detectBoard(img: Img, last?: Rect | null): Board | null {
  const boards = searchBoards(img);
  // wood grain, woven patterns and soft borders hide the edges; at half the size they blur away
  for (const { rect: r, ...b } of searchBoards(halve(img))) {
    const rect = { x: r.x * 2, y: r.y * 2, size: r.size * 2 };
    if (!boards.some((q) => samePlace(q.rect, rect))) boards.push({ ...b, rect });
  }
  const own = Math.max(0, ...boards.filter((b) => b.own).map((b) => b.rect.size));
  // (in the preview our own may be too small for the pattern to be seen)
  const others = boards.filter((b) => !b.own && b.rect.size > own * 0.3);
  const top = Math.max(...others.map((b) => b.check.score)), likely = others.filter((b) => b.check.score >= top * 0.4);
  const size = Math.max(...likely.map((b) => b.rect.size));
  return likely.find((b) => last && samePlace(b.rect, last) && b.rect.size > size * 0.7)
    ?? likely.find((b) => b.rect.size > size * 0.9)
    ?? boards.find((b) => b.own) ?? null;
}

function halve(img: Img): Img {
  const W = img.width, w = W >> 1, h = img.height >> 1, d = img.data;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const from = (y * 2 * W + x * 2) * 4, to = (y * w + x) * 4;
    for (let c = 0; c < 4; c++) data[to + c] = (d[from + c] + d[from + 4 + c] + d[from + W * 4 + c] + d[from + W * 4 + 4 + c]) / 4;
  }
  return { data, width: w, height: h };
}

/** All boards in the picture, the likeliest first. */
function searchBoards(img: Img): Board[] {
  const minDim = Math.min(img.width, img.height);
  const minS = 10;
  const maxS = minDim / 7.5;
  const minLen = Math.max(40, minS * 4);
  const V = findGroups(edgeLines(img, true, minLen), minS, maxS);
  const Hz = findGroups(edgeLines(img, false, minLen), minS, maxS);
  const cands: Rect[] = [];
  const offs = (g: Group) => {
    const out: number[] = [];
    for (let j = 0; j <= Math.max(0, 9 - g.n); j++) out.push(g.p0 - j * g.s);
    return out;
  };
  for (const g of V) {
    const xs = offs(g);
    const ys = [g.a, g.b - 8 * g.s];
    for (const h of Hz) {
      if (Math.abs(h.s - g.s) < 0.06 * g.s && h.p0 < g.b + g.s && h.p0 + (h.n - 1) * h.s > g.a - g.s) ys.push(...offs(h));
    }
    for (const x of xs) for (const y of ys) cands.push({ x, y, size: 8 * g.s });
  }
  for (const h of Hz) {
    const ys = offs(h);
    const xs = [h.a, h.b - 8 * h.s];
    for (const x of xs) for (const y of ys) cands.push({ x, y, size: 8 * h.s });
  }
  const valid: { rect: Rect; check: CheckerResult }[] = [];
  for (const c of cands) {
    if (c.x < -2 || c.y < -2 || c.x + c.size > img.width + 2 || c.y + c.size > img.height + 2) continue;
    const check = checkerScore(img, c);
    if (check.valid) valid.push({ rect: c, check });
  }
  valid.sort((p, q) => q.check.score - p.check.score);
  const boards: Board[] = [];
  for (const { rect: r, check } of valid) { // each was found more than once
    if (!boards.some((b) => samePlace(b.rect, r))) boards.push({ rect: r, check, own: isOwn(check.bgs) });
  }
  return boards;
}

// ------------------------------------------------------------------ exact alignment
/** Rough place of the checker pattern: where do light and dark squares stand out most? */
function coarseGrid(img: Img): Rect {
  const W = img.width, d = img.data, H = W >> 1, N = H + 1;
  // summed-area tables at half resolution, one per colour channel
  const I = [new Float64Array(N * N), new Float64Array(N * N), new Float64Array(N * N)];
  for (let c = 0; c < 3; c++) {
    const T = I[c];
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < H; x++) {
        row += d[(y * 2 * W + x * 2) * 4 + c];
        T[(y + 1) * N + x + 1] = T[y * N + x + 1] + row;
      }
    }
  }
  const clip = (v: number) => (v < 0 ? 0 : v > H ? H : Math.round(v));
  let best: Rect = { x: 0, y: 0, size: W }, top = -Infinity;
  for (const f of [1, 0.95, 1.05]) {
    const s = (H / 8) * f, mid = (H - 8 * s) / 2;
    for (let oy = -6; oy < 6; oy++) for (let ox = -6; ox < 6; ox++) {
      const sum = [0, 0, 0, 0, 0, 0], n = [0, 0];
      for (let r = 0; r < 8; r++) for (let q = 0; q < 8; q++) {
        const x = mid + (q + ox / 12) * s, y = mid + (r + oy / 12) * s;
        // a frame just inside the square: the piece in the middle is left out
        const x0 = clip(x + 0.05 * s), x1 = clip(x + 0.95 * s), y0 = clip(y + 0.05 * s), y1 = clip(y + 0.95 * s);
        if ((x1 - x0) * (y1 - y0) < 0.5 * s * s) continue;
        const u0 = clip(x + 0.2 * s), u1 = clip(x + 0.8 * s), v0 = clip(y + 0.2 * s), v1 = clip(y + 0.8 * s);
        const k = (r + q) & 1;
        n[k] += (x1 - x0) * (y1 - y0) - (u1 - u0) * (v1 - v0);
        for (let c = 0; c < 3; c++) {
          const T = I[c];
          sum[k * 3 + c] += T[y1 * N + x1] - T[y0 * N + x1] - T[y1 * N + x0] + T[y0 * N + x0]
            - (T[v1 * N + u1] - T[v0 * N + u1] - T[v1 * N + u0] + T[v0 * N + u0]);
        }
      }
      if (!n[0] || !n[1]) continue;
      const A: RGB = [sum[0] / n[0], sum[1] / n[0], sum[2] / n[0]], B: RGB = [sum[3] / n[1], sum[4] / n[1], sum[5] / n[1]];
      const v = lum(...A) > lum(...B) ? cdist(A, B) : -1;
      if (v > top) { top = v; best = { x: (mid + (ox / 12) * s) * 2, y: (mid + (oy / 12) * s) * 2, size: 16 * s }; }
    }
  }
  return best;
}

/**
 * Exact place of the 8x8 grid near `at`. Only the light/dark change at the borders between
 * squares counts, with the sign a checkerboard must have there, so pieces, arrows and
 * highlights don't disturb it. fit: 1 = every border is where it should be, 0 = no grid here.
 */
function fineGrid(img: Img, at: Rect): { rect: Rect; fit: number } {
  const W = img.width, d = img.data;
  const bgs = checkerScore(img, at).bgs;
  const light = medianRGB(bgs.filter((_, i) => (((i >> 3) + i) & 1) === 0));
  const dark = medianRGB(bgs.filter((_, i) => (((i >> 3) + i) & 1) === 1));
  const ax = light.map((v, k) => v - dark[k]);
  const n2 = ax[0] ** 2 + ax[1] ** 2 + ax[2] ** 2;
  if (n2 < 24 * 24 || lum(...light) <= lum(...dark)) return { rect: at, fit: 0 };
  // t = 1 on light squares, 0 on dark squares, whatever the board's colours are
  const t = new Float32Array(W * W);
  for (let p = 0, k = 0; p < t.length; p++, k += 4) {
    const v = ((d[k] - dark[0]) * ax[0] + (d[k + 1] - dark[1]) * ax[1] + (d[k + 2] - dark[2]) * ax[2]) / n2;
    t[p] = v < -0.25 ? -0.25 : v > 1.25 ? 1.25 : v;
  }
  // change across every possible border position, added up over the 8 rows (or columns)
  const profile = (vertical: boolean, o: number, s: number): Float32Array => {
    const P = new Float32Array(W + 1);
    const e = vertical ? 1 : W;
    for (let r = 0; r < 8; r++) {
      const a = Math.max(0, Math.round(o + (r + 0.25) * s)), b = Math.min(W - 1, Math.round(o + (r + 0.75) * s));
      if (b < a) continue;
      const w = (r & 1 ? -1 : 1) / (16 * (Math.floor((b - a) / 2) + 1));
      for (let v = a; v <= b; v += 2) for (let u = 2; u <= W - 2; u++) {
        const q = vertical ? v * W + u : u * W + v;
        P[u] += w * (t[q] + t[q + e] - t[q - e] - t[q - 2 * e]);
      }
    }
    return P;
  };
  const score = (P: Float32Array, o: number, sq: number) => {
    let sum = 0;
    for (let k = 1; k < 8; k++) {
      const u = o + k * sq, i = Math.floor(u);
      if (i < 0 || i >= W) return -9;
      const v = P[i] + (P[i + 1] - P[i]) * (u - i);
      sum += k & 1 ? -v : v;
    }
    return sum / 7;
  };
  let { x, y, size } = at, fit = 0;
  for (const [range, ds, step] of [[0.16, 0.036, 1], [0.05, 0.01, 0.5], [0.02, 0.003, 0.25]]) {
    const s = size / 8;
    const PX = profile(true, y, s), PY = profile(false, x, s);
    const best = { x, y, s, f: -9, fit: 0 };
    for (let sq = s * (1 - ds); sq <= s * (1 + ds) + 1e-6; sq += step / 6) {
      const mid = 4 * (s - sq); // keep the centre while the size changes
      let bx = 0, by = 0, fx = -9, fy = -9;
      for (let o = -range * s; o <= range * s + 1e-6; o += step) {
        const a = score(PX, x + mid + o, sq), b = score(PY, y + mid + o, sq);
        if (a > fx) { fx = a; bx = x + mid + o; }
        if (b > fy) { fy = b; by = y + mid + o; }
      }
      if (fx + fy > best.f) { best.f = fx + fy; best.x = bx; best.y = by; best.s = sq; best.fit = Math.min(fx, fy); }
    }
    x = best.x; y = best.y; size = best.s * 8; fit = best.fit;
  }
  return { rect: { x, y, size }, fit: Math.max(0, fit > 1 ? 2 - fit : fit) };
}

/** Exact place of the grid inside a square crop that is up to half a square off. */
export function snapGrid(img: Img): { rect: Rect; fit: number } {
  const near = fineGrid(img, { x: 0, y: 0, size: img.width });
  if (near.fit > 0.8) return near;
  const far = fineGrid(img, coarseGrid(img));
  return far.fit > near.fit ? far : near;
}

// ------------------------------------------------------------------ square analysis
export const CROP = 512; // board crops are resampled to 512x512 -> 64 px squares
const SQ = CROP / 8;
const IN0 = 6, IN1 = SQ - 6; // inner region excluding square borders / corner labels
export const IN = IN1 - IN0; // side of the inner region that is looked at
const shade = (i: number) => ((i & 7) + (i >> 3)) % 2; // light or dark square
const far = (a: RGB, b: RGB) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
/** How much two colours differ in hue: 0 when one is just a darker or lighter shade (wood, a shadow). */
const tint = (a: RGB, b: RGB) => { const d = a.map((v, k) => v - b[k]); return Math.max(...d) - Math.min(...d); };
const G = 24;

export interface Sil { grid: Uint8Array; hr: number; wr: number; full: Uint8Array }

/**
 * How to tell the two sides apart: the direction in colour space that leads to the lighter side,
 * and the limit between them. Mostly it is just brightness, but it can also be silver against gold.
 */
export interface Split { dir: RGB; at: number }

export interface SquareInfo {
  bg: RGB;
  z: number; // occupancy score (>=1 occupied)
  occ: boolean;
  occConf: number;
  dot: boolean; // empty, but a dot shows that a piece may go there
  body: RGB | null; // colour of the piece itself, without its lines
  veiled: RGB | null; // ... of a piece that an arrow covers in part (body is null then): just a guess
  arrow: number[]; // where that arrow lies over the bare square (offsets into the picture)
  lum: number; // where that colour lies along the split: above its limit = light piece
  sil: Sil | null;
}

export interface BoardObs {
  squares: SquareInfo[];
  checker: CheckerResult;
  split: Split;
  chars: string; // 64 chars, screen order: '.', 'w', 'b' or '?'
  confidence: number; // 0..1
  uncertain: number; // so many squares are unclear (pieces under an arrow don't count)
  fit: number; // how exactly the crop sits on the squares (see snapGrid)
  own: boolean; // it is Noctaire's own board, not that of a game
  img: Img; // the crop itself
}

function normSil(fill: Uint8Array): Sil | null {
  let minx = IN, maxx = -1, miny = IN, maxy = -1;
  for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) if (fill[y * IN + x]) {
    if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
  }
  if (maxx < 0) return null;
  const bw = maxx - minx + 1, bh = maxy - miny + 1;
  const scale = G / Math.max(bw, bh);
  const offx = (G - bw * scale) / 2, offy = (G - bh * scale) / 2;
  const grid = new Uint8Array(G * G);
  for (let gy = 0; gy < G; gy++) for (let gx = 0; gx < G; gx++) {
    const sx = Math.floor(minx + (gx + 0.5 - offx) / scale);
    const sy = Math.floor(miny + (gy + 0.5 - offy) / scale);
    if (sx >= minx && sx <= maxx && sy >= miny && sy <= maxy && fill[sy * IN + sx]) grid[gy * G + gx] = 1;
  }
  return { grid, hr: bh / IN, wr: bw / IN, full: fill };
}

/**
 * Keep the piece and drop what else lies on the square (coordinates in the corners, dots).
 * Some pieces are drawn in separate parts, like a cross floating above the king's crown:
 * parts right above or below the middle of the piece belong to it. Returns the pixels left.
 */
function keepMainBlobs(mask: Uint8Array): number {
  const lab = new Int32Array(IN * IN);
  const parts: { n: number; sx: number; x0: number; x1: number; y0: number; y1: number }[] = [];
  const stack: number[] = [];
  for (let s = 0; s < IN * IN; s++) {
    if (!mask[s] || lab[s]) continue;
    const part = { n: 0, sx: 0, x0: IN, x1: 0, y0: IN, y1: 0 };
    const id = parts.push(part);
    lab[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % IN, y = (p / IN) | 0;
      part.n++; part.sx += x;
      part.x0 = Math.min(part.x0, x); part.x1 = Math.max(part.x1, x);
      part.y0 = Math.min(part.y0, y); part.y1 = Math.max(part.y1, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= IN || ny >= IN) continue;
        const q = ny * IN + nx;
        if (mask[q] && !lab[q]) { lab[q] = id; stack.push(q); }
      }
    }
  }
  if (!parts.length) return 0;
  const main = parts.reduce((a, b) => (b.n > a.n ? b : a));
  const keep = new Set(parts.filter((p) => p.n * 5 >= main.n));
  const margin = (main.x1 - main.x0) * 0.2;
  let { y0, y1 } = main;
  for (let more = true; more;) {
    more = false;
    for (const p of parts) {
      const mid = p.sx / p.n;
      if (keep.has(p) || p.n < 8 || mid < main.x0 + margin || mid > main.x1 - margin || p.y0 > y1 + 8 || p.y1 < y0 - 8) continue;
      keep.add(p);
      y0 = Math.min(y0, p.y0); y1 = Math.max(y1, p.y1);
      more = true;
    }
  }
  let count = 0;
  for (let p = 0; p < mask.length; p++) if (lab[p]) {
    if (keep.has(parts[lab[p] - 1])) count++; else mask[p] = 0;
  }
  return count;
}

/** The piece area: mask pixels plus everything they enclose (holes inside an outline). */
function solidArea(mask: Uint8Array): Uint8Array {
  const outside = new Uint8Array(IN * IN);
  const stack: number[] = [];
  for (let i = 0; i < IN; i++) for (const p of [i, (IN - 1) * IN + i, i * IN, i * IN + IN - 1]) {
    if (!mask[p] && !outside[p]) { outside[p] = 1; stack.push(p); }
  }
  while (stack.length) {
    const p = stack.pop()!;
    const x = p % IN, y = (p / IN) | 0;
    const nb = [x > 0 ? p - 1 : -1, x < IN - 1 ? p + 1 : -1, y > 0 ? p - IN : -1, y < IN - 1 ? p + IN : -1];
    for (const q of nb) if (q >= 0 && !mask[q] && !outside[q]) { outside[q] = 1; stack.push(q); }
  }
  const area = new Uint8Array(IN * IN);
  for (let i = 0; i < area.length; i++) area[i] = outside[i] ? 0 : 1;
  return area;
}

/** Fill each row between its outermost mask pixels: a robust solid silhouette. */
function rowFill(mask: Uint8Array): Uint8Array {
  const fill = new Uint8Array(IN * IN);
  for (let y = 0; y < IN; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < IN; x++) if (mask[y * IN + x]) { if (l < 0) l = x; r = x; }
    if (l >= 0) for (let x = l; x <= r; x++) fill[y * IN + x] = 1;
  }
  return fill;
}

export function silFromAlpha(alpha: Uint8ClampedArray, size: number): Sil | null {
  // alpha of a piece image drawn on a SQ x SQ canvas
  const mask = new Uint8Array(IN * IN);
  for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
    const i = ((y + IN0) * size + x + IN0) * 4 + 3;
    if (alpha[i] > 110) mask[y * IN + x] = 1;
  }
  return normSil(solidArea(mask));
}

/** Unpack the pieces of a reference set (see scripts/make-refs.cjs). */
export function silsFromBase64(data: string): (Sil | null)[] {
  const bytes = atob(data);
  const each = (IN * IN) / 8;
  return Array.from({ length: bytes.length / each }, (_, n) => {
    const full = new Uint8Array(IN * IN);
    for (let i = 0; i < full.length; i++) full[i] = (bytes.charCodeAt(n * each + (i >> 3)) >> (i & 7)) & 1;
    return normSil(full);
  });
}

const DIFF = 24, DIFF_MAX = 84; // a pixel this far from the square's colour belongs to a piece (further on wood, marble, ...)
const PLAIN = 3; // squares that vary no more than this have one single colour (no wood, marble, ...)
const GLOW = 16; // a square whose edges differ this much from its corners glows
const FAINT = 9; // this far is enough on boards whose empty squares are perfectly plain
const DOT = 0.42; // sites show legal moves with dots in the middle of empty squares; none is wider than this
const outOf = (r: number) => Uint8Array.from({ length: IN * IN }, (_, p) => +(Math.hypot((p % IN) + 0.5 - IN / 2, Math.floor(p / IN) + 0.5 - IN / 2) >= r * SQ));
const AROUND_DOT = outOf(DOT / 2);
const AROUND_PIECE = outOf(0.38); // ... and with rings around pieces that can be taken

/** What the board itself looks like. For light and dark squares: the usual colour, how much they vary, and the limit that follows. */
interface Ground { usual: RGB[]; grain: number[]; diff: number[]; veils: Veil[][] } // (veils: for every square)

/** An arrow, or another mark to see through: this share of what is below still shows, with a colour on top. */
interface Veil { share: number; top: RGB }

/**
 * An arrow runs on across the border between two squares, and there the change from the one
 * colour to the other still shows through it. That tells how dense it is and what it is made
 * of, and which squares it crosses.
 */
function findVeils(img: Img, bgs: RGB[], usual: RGB[], diff: number[]): Veil[][] {
  const d = img.data, W = img.width;
  const over = (v: Veil, c: RGB) => c.map((x, k) => v.top[k] + v.share * x) as RGB;
  const off = (k: number, c: RGB) => Math.max(Math.abs(d[k] - c[0]), Math.abs(d[k + 1] - c[1]), Math.abs(d[k + 2] - c[2]));
  // the colours on both sides of every border between two squares, where neither is that of the bare square
  const borders = bgs.flatMap((_, i) => [[1, 0], [0, 1]].flatMap(([dx, dy]) => {
    const c = i & 7, r = i >> 3, j = i + dx + 8 * dy;
    if (c + dx > 7 || r + dy > 7) return [];
    const spots: ([RGB, RGB] | null)[] = [];
    for (let t = 1; t < SQ - 1; t++) {
      const x = dx ? (c + 1) * SQ : c * SQ + t, y = dy ? (r + 1) * SQ : r * SQ + t;
      const p = ((y - 3 * dy) * W + x - 3 * dx) * 4, q = ((y + 2 * dy) * W + x + 2 * dx) * 4;
      spots.push(off(p, bgs[i]) > diff[shade(i)] / 2 && off(q, bgs[j]) > diff[shade(j)] / 2 ? [[d[p], d[p + 1], d[p + 2]], [d[q], d[q + 1], d[q + 2]]] : null);
    }
    return spots.some(Boolean) ? [{ i, j, spots }] : [];
  }));
  const runs: (Veil & { n: number })[] = [];
  for (const { i, j, spots } of borders) {
    const step = minus(bgs[i], bgs[j]), size = step.reduce((n, v) => n + v * v, 0);
    if (size < 400) continue;
    let run: Veil[] = [];
    const end = (t: number) => {
      // (a slanting arrow only just cuts the corners)
      if (run.length >= (t - run.length < 4 || t > spots.length - 4 ? 2 : 3)) runs.push({ share: median(run.map((v) => v.share)), top: medianRGB(run.map((v) => v.top)), n: run.length });
      run = [];
    };
    spots.forEach((spot, t) => {
      if (!spot) return end(t);
      const [p, q] = spot, change = minus(p, q), share = change.reduce((n, v, k) => n + v * step[k], 0) / size;
      const v: Veil = { share, top: bgs[i].map((b, k) => p[k] - share * b) as RGB };
      // it has a colour of its own: the dark outlines of two pieces that nearly touch are no arrow
      const fits = share > 0.08 && share < 0.85 && tint(v.top, [0, 0, 0]) >= 16 &&
        far(change, step.map((s) => s * share) as RGB) <= diff[0] / 3 && v.top.every((o) => o >= -8 && o <= 255 * (1 - share) + 8);
      if (!fits || (run.length && far(over(v, bgs[i]), over(run[run.length - 1], bgs[i])) > 10)) end(t);
      if (fits) run.push(v);
    });
    end(spots.length);
  }
  // the same all along the arrow
  const veils: Veil[] = [];
  const alike = (a: Veil, b: Veil) => usual.every((c) => far(over(a, c), over(b, c)) <= 12);
  for (const v of runs.sort((a, b) => b.n - a.n)) {
    if (!veils.some((o) => alike(o, v)) && runs.reduce((n, o) => n + (alike(o, v) ? o.n : 0), 0) >= 8) veils.push(v);
  }
  const crossings = veils.map((v) => {
    const n = bgs.map(() => 0);
    for (const { i, j, spots } of borders) {
      const a = over(v, bgs[i]), b = over(v, bgs[j]);
      for (const s of spots) if (s && far(s[0], a) <= 12 && far(s[1], b) <= 12) { n[i]++; n[j]++; }
    }
    return n;
  });
  return bgs.map((_, i) => veils.filter((_v, k) => crossings[k][i] >= 3));
}

function readGround(img: Img, bgs: RGB[]): Ground {
  const d = img.data;
  const grains = bgs.map((bg, i) => {
    const x0 = (i & 7) * SQ + IN0, y0 = (i >> 3) * SQ + IN0;
    const count = new Uint16Array(256);
    let all = 0;
    for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
      if (!AROUND_DOT[y * IN + x]) continue; // there may be a dot
      const k = ((y0 + y) * img.width + x0 + x) * 4;
      count[Math.max(Math.abs(d[k] - bg[0]), Math.abs(d[k + 1] - bg[1]), Math.abs(d[k + 2] - bg[2]))]++;
      all++;
    }
    let v = 255; // all but 5 % of the square are closer to its colour than this
    for (let n = count[v]; n < all * 0.05; n += count[v]) v--;
    return v;
  });
  // with 32 pieces at most, the 12 calmest light and the 12 calmest dark squares are empty ones
  // (an arrow may cross some of them, but on a plain board the others are calm for sure)
  const grain = [0, 1].map((side) => {
    const calm = grains.filter((_, i) => shade(i) === side).sort((a, b) => a - b);
    return calm[7] <= PLAIN ? calm[7] : calm[11];
  });
  const usual = [0, 1].map((side) => medianRGB(bgs.filter((_, i) => shade(i) === side)));
  const diff = grain.map((v) => Math.min(DIFF_MAX, Math.max(DIFF, v * 1.5)));
  return { usual, grain, diff, veils: findVeils(img, bgs, usual, diff) };
}

/**
 * The colour of the piece itself. As a person sees it, the filling counts and not the lines:
 * white pieces have dark outlines, black ones light engravings. So the spots are split into
 * light and dark ones, and a spot counts the more, the thicker its patch is.
 */
function bodyColour(img: Img, x0: number, y0: number, area: Uint8Array, mask: Uint8Array, square: number): RGB | null {
  const d = img.data, N = IN * IN;
  const v = new Uint8Array(N), use = new Uint8Array(N);
  const at = (p: number) => ((y0 + ((p / IN) | 0)) * img.width + x0 + (p % IN)) * 4;
  let all = 0, inside = 0, holes = 0;
  for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
    const p = y * IN + x;
    if (!area[p]) continue;
    all++;
    const k = at(p);
    v[p] = lum(d[k], d[k + 1], d[k + 2]);
    // without the rim, which is outline
    if (x && y && x < IN - 1 && y < IN - 1 && area[p - 1] && area[p + 1] && area[p - IN] && area[p + IN]) {
      use[p] = 1; inside++;
      if (!mask[p]) holes++;
    }
  }
  // a dark square seen through a hole in the piece says nothing about the piece
  const skip = square < 128 && holes <= inside / 2;
  if (skip) inside -= holes;
  const rim = inside < Math.max(30, all * 0.12); // too thin to do without
  const hist = new Uint16Array(256);
  let n = 0;
  for (let p = 0; p < N; p++) {
    use[p] = area[p] && (use[p] || rim) && !(skip && !mask[p]) ? 1 : 0;
    if (use[p]) { hist[v[p]]++; n++; }
  }
  if (!n) return null;
  const quantile = (q: number) => { let i = 0; for (let sum = hist[0]; sum <= q * n && i < 255; sum += hist[++i]); return i; };
  const lo = quantile(0.05), hi = quantile(0.95);
  const cut = hi - lo < 50 ? -1 : (lo + hi) / 2;
  for (let p = 0; p < N; p++) if (use[p] && v[p] > cut) use[p] = 2;
  // distance of every spot to the edge of its light or dark patch
  const thick = new Float32Array(N);
  const from = (p: number, x: number, y: number, c: number) => (x < 0 || y < 0 || x >= IN || y >= IN || use[p] !== c ? 0 : thick[p]);
  for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
    const p = y * IN + x, c = use[p];
    if (c) thick[p] = Math.min(from(p - 1, x - 1, y, c) + 1, from(p - IN, x, y - 1, c) + 1, from(p - IN - 1, x - 1, y - 1, c) + 1.4, from(p - IN + 1, x + 1, y - 1, c) + 1.4);
  }
  const weight = new Float64Array(256), sums = [0, 1, 2].map(() => new Float64Array(256));
  let total = 0;
  for (let y = IN - 1; y >= 0; y--) for (let x = IN - 1; x >= 0; x--) {
    const p = y * IN + x, c = use[p];
    if (!c) continue;
    thick[p] = Math.min(thick[p], from(p + 1, x + 1, y, c) + 1, from(p + IN, x, y + 1, c) + 1, from(p + IN + 1, x + 1, y + 1, c) + 1.4, from(p + IN - 1, x - 1, y + 1, c) + 1.4);
    const w = (thick[p] - 0.5) ** 3, k = at(p);
    weight[v[p]] += w; total += w;
    for (let ch = 0; ch < 3; ch++) sums[ch][v[p]] += w * d[k + ch];
  }
  // mean of the lighter middle part (55 % to 85 %): changes gradually when light and dark are close
  const out: RGB = [0, 0, 0];
  let seen = 0;
  for (let i = 0; i < 256; i++) {
    if (!weight[i]) continue;
    const a = seen / total;
    seen += weight[i];
    const part = Math.max(0, Math.min(seen / total, 0.85) - Math.max(a, 0.55)) / 0.3;
    for (let ch = 0; ch < 3; ch++) out[ch] += (part * sums[ch][i]) / weight[i];
  }
  return out;
}

/** Is everything within `r` of this point of one colour? */
function plain(img: Img, x: number, y: number, r: number, limit: number): boolean {
  const at = (u: number, v: number): RGB => { const k = (Math.round(v) * img.width + Math.round(u)) * 4; return [img.data[k], img.data[k + 1], img.data[k + 2]]; };
  const mid = at(x, y);
  for (let v = -r; v <= r; v++) for (let u = -r; u <= r; u++) if (u * u + v * v <= r * r && far(at(x + u, y + v), mid) > limit) return false;
  return true;
}

/**
 * Sites draw a ring around a piece that can be taken, and people around one they want to point at.
 * It has one colour, most of it can be seen, and wherever the bare square shows inside of it, it does.
 * Outside of it the square is bare again (else it is a glow).
 * Returns how it differs from the bare square, or null if there is none.
 */
function ringAround(img: Img, x0: number, y0: number, bare: RGB, close: number): RGB | null {
  const round = (r: number) => Array.from({ length: 64 }, (_, n) => ((n + 0.5) * Math.PI) / 32).flatMap((a) => {
    const x = Math.floor(SQ / 2 + r * Math.cos(a)), y = Math.floor(SQ / 2 + r * Math.sin(a)), k = ((y0 + y) * img.width + x0 + x) * 4;
    return Math.min(x, y) < 0 || Math.max(x, y) >= SQ ? [] : [[img.data[k] - bare[0], img.data[k + 1] - bare[1], img.data[k + 2] - bare[2]] as RGB];
  });
  const isBare = (c: RGB) => far(c, [0, 0, 0]) <= close;
  const outside = round(35), open = round(22).flatMap((c, n) => (isBare(c) ? [n] : []));
  if (open.length < 8 || outside.filter(isBare).length < outside.length * 0.4) return null;
  let ring: RGB | null = null;
  for (let r = 27; r <= 31; r++) {
    const all = round(r), other = all.filter((c) => !isBare(c));
    if (other.length < 32) continue;
    const c = medianRGB(other);
    // how strong is that colour there? (where the ring is thin or its edge is soft, the bare square shows through)
    const strength = all.map((o) => {
      const u = (o[0] * c[0] + o[1] * c[1] + o[2] * c[2]) / (c[0] ** 2 + c[1] ** 2 + c[2] ** 2);
      return u > 0.5 && u < 1.6 && far(o, times(c, u)) <= close ? u : 0;
    });
    const seen = strength.filter(Boolean).sort((p, q) => p - q);
    if (seen.length < 32 || open.filter((n) => strength[n]).length < open.length * 0.8) continue;
    const full = times(c, seen[Math.floor(seen.length * 0.9)]);
    if (far(full, [0, 0, 0]) > Math.max(2 * close, ring ? far(ring, [0, 0, 0]) : 0)) ring = full;
  }
  return ring;
}

/**
 * One square: is there a piece, what colour is it, what is its outline?
 * `faint` also counts small differences: all of them, or only parts that are still lighter
 * than a light square (or darker than a dark one). A shadow is the other way round.
 */
function lookAt(img: Img, i: number, bg: RGB, ground: Ground, faint?: 'all' | 'beyond'): SquareInfo {
  const W = img.width;
  const d = img.data;
  const x0 = (i & 7) * SQ, y0 = (i >> 3) * SQ;
  const mask = new Uint8Array(IN * IN);
  const diff = ground.diff[shade(i)];
  // a ring around the piece is not part of it. Where it touches the edges, only the corners show the bare square
  const corner = cornerColor(img, x0, y0), ring = ringAround(img, x0, y0, corner, Math.max(diff / 2.4, ground.grain[shade(i)]));
  if (ring && far(bg, corner) > FAINT) bg = corner;
  const tone = lum(bg[0], bg[1], bg[2]);
  const beyond = tone > 170 ? 1 : tone < 85 ? -1 : 0;
  // an arrow over the bare square, from its soft edge to its full colour, is no piece either
  const paths = ground.veils[i].map((v) => bg.map((b, k) => v.top[k] + v.share * b - b) as RGB);
  const along = (k: number, [x, y, z]: RGB): number => { // how far this spot is on the way to that colour (0: it is another one)
    const r = d[k] - bg[0], g = d[k + 1] - bg[1], b = d[k + 2] - bg[2];
    const u = Math.min(1, (r * x + g * y + b * z) / (x * x + y * y + z * z));
    return Math.max(Math.abs(r - u * x), Math.abs(g - u * y), Math.abs(b - u * z)) <= diff / 2.4 ? Math.max(0, u) : 0;
  };
  const veil = (k: number): number => {
    let most = 0;
    for (const path of paths) most = Math.max(most, along(k, path));
    return most;
  };
  let count = 0;
  for (let y = 0; y < IN; y++) {
    const row = (y0 + IN0 + y) * W;
    for (let x = 0; x < IN; x++) {
      const k = (row + x0 + IN0 + x) * 4;
      const dd = Math.max(Math.abs(d[k] - bg[0]), Math.abs(d[k + 1] - bg[1]), Math.abs(d[k + 2] - bg[2]));
      if (paths.length && dd > FAINT && veil(k)) continue;
      if (ring && dd > FAINT && AROUND_PIECE[y * IN + x] && along(k, ring) > 0) continue;
      if (dd > diff || (faint && dd > FAINT && (faint === 'all' || (lum(d[k], d[k + 1], d[k + 2]) - tone) * beyond > 0))) { mask[y * IN + x] = 1; count++; }
    }
  }
  // A glow (e.g. red behind a king in check) covers the whole square but fades out in the
  // corners. It only shifts the colour of the square one way: the piece is what differs otherwise,
  // or not at all where the glow is strong.
  const usual = ground.usual[shade(i)];
  const way = [bg[0] - usual[0], bg[1] - usual[1], bg[2] - usual[2]];
  if (Math.min(tint(bg, usual), far(bg, usual)) > GLOW && far(corner, usual) < GLOW) {
    const that = (c: number[]) => (c[0] * way[0] + c[1] * way[1] + c[2] * way[2]) / (Math.hypot(...c) * Math.hypot(...way) || 1);
    const limit = Math.max(0.9, (1 + that(usual.map((v) => -v))) / 2); // half-way to black on light squares
    for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
      const k = ((y0 + IN0 + y) * W + x0 + IN0 + x) * 4;
      const c = [d[k] - usual[0], d[k + 1] - usual[1], d[k + 2] - usual[2]];
      const plain = Math.max(...c.map(Math.abs)) <= diff;
      mask[y * IN + x] = (plain ? Math.hypot(x - IN / 2, y - IN / 2) < IN / 2 : that(c) < limit) ? 1 : 0;
    }
  }
  // coordinate labels, move dots in a corner etc. are separate blobs: keep the piece only
  count = keepMainBlobs(mask);
  // extents: rows / cols holding at least 2 mask pixels
  let y1 = -1, y2 = -1, x1 = -1, x2 = -1;
  for (let y = 0; y < IN; y++) {
    let n = 0;
    for (let x = 0; x < IN; x++) n += mask[y * IN + x];
    if (n >= 2) { if (y1 < 0) y1 = y; y2 = y; }
  }
  for (let x = 0; x < IN; x++) {
    let n = 0;
    for (let y = 0; y < IN; y++) n += mask[y * IN + x];
    if (n >= 2) { if (x1 < 0) x1 = x; x2 = x; }
  }
  const frac = count / (IN * IN);
  const vext = y1 < 0 ? 0 : (y2 - y1 + 1) / IN;
  const hext = x1 < 0 ? 0 : (x2 - x1 + 1) / IN;
  // a small round spot of one colour in the very middle shows where a piece may go
  const w = x2 - x1 + 1, h = y2 - y1 + 1;
  const dot = count > 0 && Math.max(w, h) <= SQ * DOT && Math.abs(w - h) <= 3 && Math.abs(x1 + x2 + 1 - IN) <= 5 && Math.abs(y1 + y2 + 1 - IN) <= 5 &&
    Math.abs(count / (w * h) - Math.PI / 4) < 0.1 && plain(img, x0 + IN / 2 + IN0, y0 + IN / 2 + IN0, Math.min(w, h) * 0.3, diff / 2);
  const z = dot ? 0 : Math.min(frac / 0.05, vext / 0.45, hext / 0.25);
  const occ = z >= 1;
  const occConf = z === 0 ? 1 : Math.min(1, Math.abs(Math.log2(z)) / 0.9);
  let body: RGB | null = null;
  let veiled: RGB | null = null;
  const arrow: number[] = [];
  let sil: Sil | null = null;
  if (occ) {
    const area = solidArea(mask);
    body = bodyColour(img, x0 + IN0, y0 + IN0, area, mask, tone);
    sil = normSil(area);
    // does an arrow cover it? (one that just touches a corner of the square doesn't)
    if (paths.length) for (let y = 0; y < SQ; y++) for (let x = 0; x < SQ; x++) {
      const k = ((y0 + y) * W + x0 + x) * 4;
      if (Math.min(x, SQ - 1 - x) + Math.min(y, SQ - 1 - y) >= 14 && veil(k) > 0.7) arrow.push(k);
    }
    if (arrow.length >= 30) [body, veiled] = [null, body];
  }
  return { bg, z, occ, occConf, dot, body, veiled, arrow, lum: 0, sil };
}

/**
 * Is there another piece under an arrow than in an earlier picture of the board, or one where there was none?
 * Only sure if the arrow was there before: a new one changes how the square looks, too.
 */
export function replaced(before: Img, obs: BoardObs, i: number): boolean {
  const a = before.data, b = obs.img.data, W = obs.img.width, { arrow } = obs.squares[i];
  const same = arrow.filter((k) => Math.max(Math.abs(a[k] - b[k]), Math.abs(a[k + 1] - b[k + 1]), Math.abs(a[k + 2] - b[k + 2])) < 24).length;
  if (same < arrow.length / 2) return false;
  // (looked at in blocks, so that a shift of less than a pixel doesn't show)
  const x0 = (i & 7) * SQ + IN0, y0 = (i >> 3) * SQ + IN0, step = 4;
  let other = 0, all = 0;
  for (let y = 0; y < IN; y += step) for (let x = 0; x < IN; x += step, all++) {
    const by = [0, 0, 0];
    for (let v = 0; v < step; v++) for (let u = 0; u < step; u++) for (let c = 0; c < 3; c++) {
      const k = ((y0 + y + v) * W + x0 + x + u) * 4 + c;
      by[c] += a[k] - b[k];
    }
    if (Math.max(...by.map(Math.abs)) > 24 * step * step) other++;
  }
  return other > all * 0.15;
}

/** White pieces on nearly white squares: look closer where the board is plain enough for that. */
function findFaint(img: Img, squares: SquareInfo[], ground: Ground) {
  if (Math.max(...ground.grain) > PLAIN) return; // wood, marble and the like show such faint differences everywhere
  const d = img.data;
  const empty = squares.flatMap((s, i) => (s.occ ? [] : [i]));
  const faint = empty.map((i) => {
    const { bg } = squares[i];
    const x0 = (i & 7) * SQ + IN0, y0 = (i >> 3) * SQ + IN0;
    let inside = 0, edge = 0;
    for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
      const k = ((y0 + y) * img.width + x0 + x) * 4;
      if (Math.max(Math.abs(d[k] - bg[0]), Math.abs(d[k + 1] - bg[1]), Math.abs(d[k + 2] - bg[2])) <= FAINT) continue;
      inside++;
      if (x < 2 || y < 2 || x >= IN - 2) edge++; // (pieces may stand on the lower edge)
    }
    return { i, inside: inside / (IN * IN), edge: edge / (IN * 6) };
  });
  const uneven = faint.filter((f) => f.inside >= 0.01 && !lookAt(img, f.i, squares[f.i].bg, ground, 'all').dot);
  if (uneven.length > empty.length * 0.4) return;
  for (const f of faint) {
    if (f.inside < 0.05 || f.edge > 0.1) continue;
    const s = lookAt(img, f.i, squares[f.i].bg, ground, 'all');
    if (s.occ) squares[f.i] = s;
  }
  const looked = new Set(empty);
  squares.forEach((s, i) => { if (s.occ && !looked.has(i)) squares[i] = lookAt(img, i, s.bg, ground, 'beyond'); });
}

export function analyzeBoard(img: Img, known?: Split): BoardObs {
  const bgs = Array.from({ length: 64 }, (_, i) => ringColor(img, (i & 7) * SQ, (i >> 3) * SQ, SQ));
  const own = isOwn(bgs), ground = readGround(img, bgs);
  // a very wide piece covers the rim, where the colour of a square is measured: then the corners show it
  if (Math.max(...ground.grain) <= PLAIN) bgs.forEach((bg, i) => {
    const usual = ground.usual[shade(i)];
    if (tint(bg, usual) <= GLOW && far(cornerColor(img, (i & 7) * SQ, (i >> 3) * SQ), usual) <= PLAIN) bgs[i] = usual;
  });
  const squares = bgs.map((bg, i) => lookAt(img, i, bg, ground));
  findFaint(img, squares, ground);
  const checker = checkerScore(img, { x: 0, y: 0, size: CROP }, bgs);

  const split = known ?? splits(squares)[0];
  return withSplit({ squares, checker, split, chars: '', confidence: 0, uncertain: 0, fit: 1, own, img }, split);
}

// ------------------------------------------------------------------ which side is a piece on?
const unit = (c: RGB): RGB => { const n = Math.hypot(...c) || 1; return [c[0] / n, c[1] / n, c[2] / n]; };
const minus = (a: RGB, b: RGB): RGB => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const times = (a: RGB, n: number): RGB => [a[0] * n, a[1] * n, a[2] * n];
const mean = (list: RGB[]): RGB => [0, 1, 2].map((k) => list.reduce((s, c) => s + c[k], 0) / (list.length || 1)) as RGB;
const lightness = (list: RGB[]) => lum(...mean(list));
const SCALE = 128 * Math.sqrt(3); // so that greys go from -1 (black) to 1 (white)
/** Difference between two colours, on the same scale. */
export const colourGap = (a: RGB, b: RGB) => Math.hypot(...minus(a, b)) / SCALE;
const level = (c: RGB, dir: RGB) => ((c[0] - 128) * dir[0] + (c[1] - 128) * dir[1] + (c[2] - 128) * dir[2]) / SCALE;
const DIRS = ([[1, 1, 1], [1, 0, -1], [-1, 2, -1]] as RGB[]).map(unit); // brightness, warm against cold, green against purple

/** The direction from one to the other of the two groups that the colours fall into. */
function towards(list: RGB[]): RGB {
  let a = list[0], b = list[0];
  for (const p of list) for (const q of list) if (colourGap(p, q) > colourGap(a, b)) { a = p; b = q; }
  for (let round = 0; round < 4; round++) {
    const nearA = list.filter((c) => colourGap(c, a) <= colourGap(c, b)), nearB = list.filter((c) => colourGap(c, a) > colourGap(c, b));
    if (!nearA.length || !nearB.length) break;
    a = mean(nearA); b = mean(nearB);
  }
  return unit(minus(b, a));
}

/**
 * Possible ways to split the pieces into a light and a dark side, likeliest first: gaps between
 * their colours. `clear`: how big the gap is, on its own and as a share of all differences. The
 * clearest is nearly always right, but a white queen drawn with thick black lines can stand alone
 * between the two groups. `veiled`: count pieces under an arrow, too.
 */
export function splits(squares: SquareInfo[], veiled = false): (Split & { clear: number })[] {
  const bodies = squares.flatMap((s) => { const c = s.body ?? (veiled ? s.veiled : null); return c ? [c] : []; });
  const found: (Split & { clear: number; gap: number; sides: string })[] = [];
  if (bodies.length) [...DIRS, towards(bodies)].forEach((dir, n) => {
    const levels = bodies.map((c) => level(c, dir)), sorted = [...levels].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i] - sorted[i - 1];
      if (gap < 0.12) continue;
      const at = (sorted[i] + sorted[i - 1]) / 2;
      const down = lightness(bodies.filter((_, k) => levels[k] > at)) < lightness(bodies.filter((_, k) => levels[k] <= at));
      const sides = levels.map((l) => ((l > at) !== down ? 'w' : 'b')).join('');
      const clear = (gap / (sorted[sorted.length - 1] - sorted[0])) * Math.min(1, gap / 0.5) * (n ? 0.8 : 1);
      const split = { dir: down ? (dir.map((v) => -v) as RGB) : dir, at: down ? -at : at };
      const same = found.find((f) => f.sides === sides);
      if (!same) found.push({ ...split, clear, gap, sides });
      else {
        same.clear = Math.max(same.clear, clear);
        if (gap > same.gap) Object.assign(same, split, { gap });
      }
    }
  });
  return found.length ? found.sort((a, b) => b.clear - a.clear).slice(0, 4) : [{ dir: DIRS[0], at: 0, clear: 0 }];
}

/** The split that keeps these two groups furthest apart, or null when their colours don't differ enough. */
export function splitBetween(light: RGB[], dark: RGB[]): Split | null {
  if (!light.length || !dark.length) return null;
  let best: Split | null = null, most = 0.2;
  for (const dir of [unit(minus(mean(light), mean(dark))), ...DIRS, ...DIRS.map((d) => d.map((v) => -v) as RGB)]) {
    const low = Math.min(...light.map((c) => level(c, dir))), high = Math.max(...dark.map((c) => level(c, dir)));
    if (low - high >= most) { most = low - high; best = { dir, at: (low + high) / 2 }; }
  }
  return best;
}
/** Clearly lighter, so that nobody could mix up which side is White. */
export const isLighter = (a: RGB[], b: RGB[]) => lightness(a) > lightness(b) + 10;

/** The same observation with another split into light and dark pieces. */
export function withSplit(obs: BoardObs, split: Split): BoardObs {
  let chars = '';
  let confSum = 0, uncertain = 0;
  const squares = obs.squares.map((s) => (s.occ ? { ...s, lum: level(s.body ?? s.veiled ?? [128, 128, 128], split.dir) } : s));
  for (const s of squares) {
    let ch: string, conf: number;
    if (!s.occ) { ch = '.'; conf = s.occConf; }
    else {
      const colConf = Math.min(1, Math.abs(s.lum - split.at) / 0.3);
      conf = s.veiled ? 0 : Math.min(s.occConf, colConf);
      ch = s.lum > split.at ? 'w' : 'b';
    }
    if (conf < 0.3) { ch = '?'; if (!s.veiled) uncertain++; }
    chars += ch;
    confSum += conf;
  }
  const quality = obs.checker.valid ? Math.min(1, obs.checker.score / 6) : 0;
  return { ...obs, squares, split, chars, uncertain, confidence: (confSum / 64) * (0.6 + 0.4 * quality) };
}

// ------------------------------------------------------------------ piece type suggestions
export type PType = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export interface Ref { type: PType; sil: Sil; weight: number; set: string }

export function silDist(a: Sil, b: Sil): number {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.grid.length; i++) {
    const x = a.grid[i], y = b.grid[i];
    inter += x & y;
    uni += x | y;
  }
  const iou = uni ? inter / uni : 0;
  return 1 - iou + 0.6 * Math.abs(a.hr - b.hr) + 0.3 * Math.abs(a.wr - b.wr);
}

/** Ranked piece-type suggestions with distances (lower = better). */
export function classify(sil: Sil, refs: Ref[]): { type: PType; d: number }[] {
  const best = new Map<PType, number>();
  for (const r of refs) {
    const dd = silDist(sil, r.sil) / r.weight;
    if (dd < (best.get(r.type) ?? Infinity)) best.set(r.type, dd);
  }
  return [...best.entries()].map(([type, d]) => ({ type, d })).sort((a, b) => a.d - b.d);
}
