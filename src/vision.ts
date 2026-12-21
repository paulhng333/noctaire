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
  const nearest = (x: number) => {
    let lo = 0, hi = lines.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (lines[m].pos < x) lo = m + 1;
      else hi = m;
    }
    let best = lo;
    if (lo > 0 && Math.abs(lines[lo - 1].pos - x) < Math.abs(lines[lo].pos - x)) best = lo - 1;
    return lines[best];
  };
  const compatible = (p: Line, q: Line) => {
    const ov = Math.min(p.b, q.b) - Math.max(p.a, q.a);
    return ov >= 0.6 * Math.min(p.b - p.a, q.b - q.a);
  };
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const s = lines[j].pos - lines[i].pos;
      if (s < minS) continue;
      if (s > maxS) break;
      const L0 = lines[i];
      if (L0.b - L0.a < 4 * s || !compatible(L0, lines[j])) continue;
      const tol = Math.max(1.6, s * 0.05);
      const hits = new Map<number, Line>();
      for (let k = -8; k <= 8; k++) {
        const L = nearest(L0.pos + k * s);
        if (Math.abs(L.pos - (L0.pos + k * s)) <= tol && L.b - L.a >= 4 * s && compatible(L0, L)) hits.set(k, L);
      }
      let lo = 0, hi = 0, gaps = 0;
      for (;;) {
        if (hi - lo >= 8) break;
        if (hits.has(lo - 1)) lo--;
        else if (gaps < 1 && hits.has(lo - 2) && hi - lo + 2 <= 8) { lo -= 2; gaps++; }
        else break;
      }
      for (;;) {
        if (hi - lo >= 8) break;
        if (hits.has(hi + 1)) hi++;
        else if (gaps < 1 && hits.has(hi + 2) && hi - lo + 2 <= 8) { hi += 2; gaps++; }
        else break;
      }
      const ks: number[] = [], ps: number[] = [], as: number[] = [], bs: number[] = [];
      for (let k = lo; k <= hi; k++) {
        const L = hits.get(k);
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
    if (out.length >= 6) break;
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
  const rs: number[] = [], gs: number[] = [], bs: number[] = [];
  const push = (x: number, y: number) => {
    const xi = Math.min(W - 1, Math.max(0, Math.round(x)));
    const yi = Math.min(H - 1, Math.max(0, Math.round(y)));
    const i = (yi * W + xi) * 4;
    rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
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
  return [median(rs), median(gs), median(bs)];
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
  const valid = dAB > 24 && lightFirst && disp < dAB * 0.22;
  return { valid, score: lightFirst ? dAB / (disp + 4) : 0, dAB, disp, bgs };
}

/** Find the most likely chessboard in a frame. Returns the board square in img coordinates. */
export function detectBoard(img: Img): { rect: Rect; check: CheckerResult } | null {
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
  let best: { rect: Rect; check: CheckerResult } | null = null;
  for (const c of cands) {
    if (c.x < -2 || c.y < -2 || c.x + c.size > img.width + 2 || c.y + c.size > img.height + 2) continue;
    const ck = checkerScore(img, c);
    if (ck.valid && (!best || ck.score > best.check.score)) best = { rect: c, check: ck };
  }
  return best;
}

// ------------------------------------------------------------------ square analysis
export const CROP = 512; // board crops are resampled to 512x512 -> 64 px squares
const SQ = CROP / 8;
const IN0 = 6, IN1 = SQ - 6; // inner region excluding square borders / corner labels
const IN = IN1 - IN0;
const G = 24;

export interface Sil { grid: Uint8Array; hr: number; wr: number }

export interface SquareInfo {
  bg: RGB;
  z: number; // occupancy score (>=1 occupied)
  occ: boolean;
  occConf: number;
  lum: number; // piece tone in [-1, 1]: >0 light piece, <0 dark piece
  sil: Sil | null;
}

export interface BoardObs {
  squares: SquareInfo[];
  checker: CheckerResult;
  threshold: number;
  chars: string; // 64 chars, screen order: '.', 'w', 'b' or '?'
  confidence: number; // 0..1
  uncertain: number;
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
  return { grid, hr: bh / IN, wr: bw / IN };
}

/** Remove connected parts smaller than a fifth of the largest one; returns the pixel count left. */
function keepMainBlobs(mask: Uint8Array): number {
  const lab = new Int32Array(IN * IN);
  const sizes: number[] = [0];
  const stack: number[] = [];
  for (let s = 0; s < IN * IN; s++) {
    if (!mask[s] || lab[s]) continue;
    const id = sizes.length; let n = 0;
    lab[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop()!; n++;
      const x = p % IN, y = (p / IN) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const u = x + dx, v = y + dy;
        if (u < 0 || v < 0 || u >= IN || v >= IN) continue;
        const q = v * IN + u;
        if (mask[q] && !lab[q]) { lab[q] = id; stack.push(q); }
      }
    }
    sizes.push(n);
  }
  const big = Math.max(0, ...sizes);
  let count = 0;
  for (let p = 0; p < IN * IN; p++) {
    if (!mask[p]) continue;
    if (sizes[lab[p]] * 5 < big) mask[p] = 0; else count++;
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

export function analyzeBoard(img: Img, fixedThreshold?: number): BoardObs {
  const W = img.width;
  const d = img.data;
  const squares: SquareInfo[] = [];
  const bgs: RGB[] = [];
  for (let i = 0; i < 64; i++) {
    const r = i >> 3, c = i & 7;
    const x0 = c * SQ, y0 = r * SQ;
    const bg = ringColor(img, x0, y0, SQ);
    bgs.push(bg);
    const mask = new Uint8Array(IN * IN);
    let count = 0;
    for (let y = 0; y < IN; y++) {
      const row = (y0 + IN0 + y) * W;
      for (let x = 0; x < IN; x++) {
        const k = (row + x0 + IN0 + x) * 4;
        const dd = Math.max(Math.abs(d[k] - bg[0]), Math.abs(d[k + 1] - bg[1]), Math.abs(d[k + 2] - bg[2]));
        if (dd > 24) { mask[y * IN + x] = 1; count++; }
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
    const z = Math.min(frac / 0.05, vext / 0.45, hext / 0.25);
    const occ = z >= 1;
    const occConf = z === 0 ? 1 : Math.min(1, Math.abs(Math.log2(z)) / 0.9);
    let lumv = 0;
    let sil: Sil | null = null;
    if (occ) {
      // tone: how much of the piece's interior is solidly light vs solidly dark.
      // "Solid" = a whole 3x3 neighbourhood is light (or dark), so thin outlines and
      // engraving lines don't count — only the body colour does, as a person sees it.
      // Interior = outline-enclosed area, so a white piece on a white square still
      // counts as light inside.
      const area = solidArea(mask);
      const L = new Float32Array(IN * IN);
      for (let y = 0; y < IN; y++) for (let x = 0; x < IN; x++) {
        const k = ((y0 + IN0 + y) * W + x0 + IN0 + x) * 4;
        L[y * IN + x] = lum(d[k], d[k + 1], d[k + 2]);
      }
      let bright = 0, dark = 0, coreB = 0, coreD = 0;
      for (let y = 1; y < IN - 1; y++) for (let x = 1; x < IN - 1; x++) {
        const p = y * IN + x;
        if (!area[p]) continue;
        const l = L[p];
        if (l >= 160) bright++;
        else if (l <= 90) dark++;
        let mn = 255, mx = 0;
        for (let dy = -IN; dy <= IN; dy += IN) for (let dx = -1; dx <= 1; dx++) {
          const v = L[p + dy + dx]; if (v < mn) mn = v; if (v > mx) mx = v;
        }
        if (mn >= 150) coreB++;
        else if (mx <= 100) coreD++;
      }
      lumv = coreB + coreD >= 12 ? (coreB - coreD) / (coreB + coreD + 1) : (bright - dark) / (bright + dark + 1);
      sil = normSil(area);
    }
    squares.push({ bg, z, occ, occConf, lum: lumv, sil });
  }
  const checker = checkerScore(img, { x: 0, y: 0, size: CROP }, bgs);

  // colour threshold: 2-means over occupied squares' tone
  const lums = squares.filter((s) => s.occ).map((s) => s.lum);
  let threshold = fixedThreshold ?? 0;
  if (fixedThreshold === undefined && lums.length >= 2) {
    let c1 = Math.min(...lums), c2 = Math.max(...lums);
    for (let it = 0; it < 12; it++) {
      const g1 = lums.filter((l) => Math.abs(l - c1) <= Math.abs(l - c2));
      const g2 = lums.filter((l) => Math.abs(l - c1) > Math.abs(l - c2));
      if (!g1.length || !g2.length) break;
      c1 = g1.reduce((a, b) => a + b, 0) / g1.length;
      c2 = g2.reduce((a, b) => a + b, 0) / g2.length;
    }
    if (c2 - c1 > 0.6) threshold = Math.max(-0.5, Math.min(0.5, (c1 + c2) / 2));
  }
  let chars = '';
  let confSum = 0, uncertain = 0;
  for (const s of squares) {
    let ch: string, conf: number;
    if (!s.occ) { ch = '.'; conf = s.occConf; }
    else {
      const colConf = Math.min(1, Math.abs(s.lum - threshold) / 0.3);
      conf = Math.min(s.occConf, colConf);
      ch = s.lum > threshold ? 'w' : 'b';
    }
    if (conf < 0.3) { ch = '?'; uncertain++; }
    chars += ch;
    confSum += conf;
  }
  const quality = checker.valid ? Math.min(1, checker.score / 6) : 0;
  return { squares, checker, threshold, chars, confidence: (confSum / 64) * (0.6 + 0.4 * quality), uncertain };
}

// ------------------------------------------------------------------ piece type suggestions
export type PType = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export interface Ref { type: PType; sil: Sil; weight: number }

function silDist(a: Sil, b: Sil): number {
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
