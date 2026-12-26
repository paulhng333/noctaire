import type { Color, PieceSymbol, Square } from 'chess.js';

export type Piece = { type: PieceSymbol; color: Color };
export type BoardMatrix = (({ square: Square } & Piece) | null)[][];

export interface Arrow {
  from: Square;
  to: Square;
  kind: 'best' | 'alt';
}

export interface BoardHooks {
  /** legal destinations for a piece the user may move right now (empty = not movable) */
  dests(sq: Square): Square[];
  move(from: Square, to: Square): void;
}

const FILES = 'abcdefgh';

function code(p: Piece) {
  return p.color + p.type.toUpperCase();
}

export class Board {
  readonly root: HTMLElement;
  orientation: Color = 'w';
  coords = true;

  private hl: HTMLElement;
  private coordLayer: HTMLElement;
  private pcLayer: HTMLElement;
  private svg: SVGSVGElement;
  private promo: HTMLElement;
  private result: HTMLElement;
  private pieces = new Map<Square, { el: HTMLElement; code: string }>();
  private selected: Square | null = null;
  private dests: Square[] = [];
  private lastMove: [Square, Square] | null = null;
  private lastDetected = false;
  private check: Square | null = null;
  private mated = false;
  private arrows: Arrow[] = [];
  private hover: Square | null = null;
  private drag: {
    from: Square;
    el: HTMLElement;
    x0: number;
    y0: number;
    started: boolean;
    wasSelected: boolean;
    pid: number;
  } | null = null;
  private promoResolve: ((p: PieceSymbol | null) => void) | null = null;

  constructor(root: HTMLElement, private hooks: BoardHooks, private pieceBase: string) {
    this.root = root;
    root.classList.add('board');
    root.innerHTML = `
      <div class="b-squares"></div>
      <div class="b-hl"></div>
      <div class="b-coords" aria-hidden="true"></div>
      <div class="b-pieces"></div>
      <svg class="b-arrows" viewBox="0 0 8 8" aria-hidden="true"></svg>
      <div class="b-promo" hidden></div>
      <div class="b-result" hidden></div>`;
    this.hl = root.querySelector('.b-hl')!;
    this.coordLayer = root.querySelector('.b-coords')!;
    this.pcLayer = root.querySelector('.b-pieces')!;
    this.svg = root.querySelector('.b-arrows')!;
    this.promo = root.querySelector('.b-promo')!;
    this.result = root.querySelector('.b-result')!;
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', () => this.cancelDrag());
    root.addEventListener('contextmenu', (e) => e.preventDefault());
    this.renderCoords();
  }

  // ---------- geometry ----------
  private xy(sq: Square): [number, number] {
    const f = sq.charCodeAt(0) - 97;
    const r = +sq[1] - 1;
    return this.orientation === 'w' ? [f, 7 - r] : [7 - f, r];
  }

  private sqAt(clientX: number, clientY: number): Square | null {
    const r = this.root.getBoundingClientRect();
    const x = Math.floor(((clientX - r.left) / r.width) * 8);
    const y = Math.floor(((clientY - r.top) / r.height) * 8);
    if (x < 0 || x > 7 || y < 0 || y > 7) return null;
    const f = this.orientation === 'w' ? x : 7 - x;
    const rank = this.orientation === 'w' ? 7 - y : y;
    return (FILES[f] + (rank + 1)) as Square;
  }

  private place(el: HTMLElement, sq: Square) {
    const [x, y] = this.xy(sq);
    el.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
  }

  // ---------- public API ----------
  setOrientation(c: Color) {
    if (c === this.orientation) return;
    this.orientation = c;
    this.root.classList.add('no-anim');
    for (const [sq, p] of this.pieces) this.place(p.el, sq);
    this.renderCoords();
    this.renderHl();
    this.renderArrows();
    void this.root.offsetWidth;
    this.root.classList.remove('no-anim');
  }

  setCoords(on: boolean) {
    this.coords = on;
    this.renderCoords();
  }

  setPosition(board: BoardMatrix, animate = true) {
    const next = new Map<Square, string>();
    for (const row of board) for (const p of row) if (p) next.set(p.square, code(p));

    const removed: { sq: Square; el: HTMLElement; code: string }[] = [];
    for (const [sq, p] of this.pieces) {
      if (next.get(sq) !== p.code) {
        removed.push({ sq, ...p });
        this.pieces.delete(sq);
      }
    }
    const added: [Square, string][] = [];
    for (const [sq, c] of next) if (!this.pieces.has(sq)) added.push([sq, c]);

    if (!animate) this.root.classList.add('no-anim');
    for (const [sq, c] of added) {
      // reuse the nearest piece of the same kind that left its square: this is the move animation
      let best = -1, bestD = 99;
      const [tx, ty] = this.xy(sq);
      removed.forEach((r, i) => {
        if (r.code !== c) return;
        const [fx, fy] = this.xy(r.sq);
        const d = Math.abs(fx - tx) + Math.abs(fy - ty);
        if (d < bestD) { bestD = d; best = i; }
      });
      let el: HTMLElement;
      if (best >= 0) {
        el = removed.splice(best, 1)[0].el;
      } else {
        el = document.createElement('div');
        el.className = 'pc' + (animate ? ' enter' : '');
        el.style.backgroundImage = `url(${this.pieceBase}${c}.svg)`;
        this.place(el, sq);
        this.pcLayer.appendChild(el);
        if (animate) requestAnimationFrame(() => el.classList.remove('enter'));
      }
      el.dataset.code = c;
      el.classList.remove('drag');
      this.place(el, sq);
      this.pieces.set(sq, { el, code: c });
    }
    for (const r of removed) {
      if (animate) {
        r.el.classList.add('leave');
        setTimeout(() => r.el.remove(), 220);
      } else r.el.remove();
    }
    if (!animate) {
      void this.root.offsetWidth;
      this.root.classList.remove('no-anim');
    }
    this.deselect();
  }

  setLastMove(m: [Square, Square] | null, detected = false) {
    this.lastMove = m;
    this.lastDetected = detected;
    this.renderHl();
  }

  setCheck(sq: Square | null, mated = false) {
    this.check = sq;
    this.mated = mated;
    this.renderHl();
  }

  setArrows(a: Arrow[]) {
    const key = (x: Arrow[]) => x.map((v) => v.from + v.to + v.kind).join();
    if (key(a) === key(this.arrows)) return;
    this.arrows = a;
    this.renderArrows();
  }

  showResult(title: string, sub: string) {
    this.result.innerHTML = `<div class="b-result-card"><div class="b-result-title">${title}</div><div class="b-result-sub">${sub}</div></div>`;
    this.result.hidden = false;
    requestAnimationFrame(() => this.result.classList.add('show'));
  }

  hideResult() {
    this.result.classList.remove('show');
    this.result.hidden = true;
  }

  askPromotion(to: Square, color: Color): Promise<PieceSymbol | null> {
    this.cancelPromotion(); // one question at a time
    const [x, y] = this.xy(to);
    const dir = y === 0 ? 1 : -1;
    const types: PieceSymbol[] = ['q', 'n', 'r', 'b'];
    this.promo.innerHTML =
      '<div class="b-promo-bg"></div>' +
      types
        .map(
          (t, i) =>
            `<button class="b-promo-pc" data-t="${t}" aria-label="Promote to ${{ q: 'queen', n: 'knight', r: 'rook', b: 'bishop' }[t as 'q']}" style="transform:translate(${x * 100}%,${(y + i * dir) * 100}%);background-image:url(${this.pieceBase}${color}${t.toUpperCase()}.svg)"></button>`,
        )
        .join('');
    this.promo.hidden = false;
    return new Promise((resolve) => {
      this.promoResolve = resolve;
      const done = (v: PieceSymbol | null) => {
        this.promo.hidden = true;
        this.promo.innerHTML = '';
        this.promoResolve = null;
        resolve(v);
      };
      this.promo.onpointerdown = (e) => {
        e.stopPropagation();
        e.preventDefault();
        const b = (e.target as HTMLElement).closest('.b-promo-pc') as HTMLElement | null;
        done(b ? (b.dataset.t as PieceSymbol) : null);
      };
    });
  }

  cancelPromotion() {
    if (this.promoResolve) {
      const r = this.promoResolve;
      this.promo.hidden = true;
      this.promo.innerHTML = '';
      this.promoResolve = null;
      r(null);
    }
  }

  deselect() {
    if (!this.selected && !this.dests.length) return;
    this.selected = null;
    this.dests = [];
    this.renderHl();
  }

  // ---------- input ----------
  private select(sq: Square) {
    this.selected = sq;
    this.dests = this.hooks.dests(sq);
    this.renderHl();
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0 || this.promoResolve) return;
    e.preventDefault();
    const sq = this.sqAt(e.clientX, e.clientY);
    if (!sq) return;
    if (this.selected && this.dests.includes(sq)) {
      const from = this.selected;
      this.deselect();
      this.hooks.move(from, sq);
      return;
    }
    const p = this.pieces.get(sq);
    const dests = p ? this.hooks.dests(sq) : [];
    if (!p || !dests.length) {
      this.deselect();
      return;
    }
    const wasSelected = this.selected === sq;
    this.select(sq);
    this.drag = { from: sq, el: p.el, x0: e.clientX, y0: e.clientY, started: false, wasSelected, pid: e.pointerId };
    try { this.root.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }

  private onMove(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pid) return;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
      d.started = true;
      d.el.classList.add('drag');
    }
    const r = this.root.getBoundingClientRect();
    const s = r.width / 8;
    d.el.style.transform = `translate(${e.clientX - r.left - s / 2}px, ${e.clientY - r.top - s / 2}px) scale(1.12)`;
    const over = this.sqAt(e.clientX, e.clientY);
    const h = over && this.dests.includes(over) ? over : null;
    if (h !== this.hover) {
      this.hover = h;
      this.renderHl();
    }
  }

  private onUp(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pid) return;
    this.drag = null;
    this.hover = null;
    if (!d.started) {
      if (d.wasSelected) this.deselect();
      return;
    }
    d.el.classList.remove('drag');
    const to = this.sqAt(e.clientX, e.clientY);
    if (to && to !== d.from && this.dests.includes(to)) {
      // land the piece on its target instantly, the app then confirms the position
      this.root.classList.add('no-anim');
      this.place(d.el, to);
      void this.root.offsetWidth;
      this.root.classList.remove('no-anim');
      this.deselect();
      this.hooks.move(d.from, to);
    } else {
      this.place(d.el, d.from);
      if (to !== d.from) this.deselect();
      else this.renderHl();
    }
  }

  private cancelDrag() {
    if (!this.drag) return;
    this.drag.el.classList.remove('drag');
    this.place(this.drag.el, this.drag.from);
    this.drag = null;
    this.hover = null;
    this.deselect();
  }

  // ---------- rendering ----------
  private sqDiv(sq: Square, cls: string) {
    const [x, y] = this.xy(sq);
    return `<div class="${cls}" style="transform:translate(${x * 100}%,${y * 100}%)"></div>`;
  }

  private renderHl() {
    let h = '';
    if (this.lastMove) { const c = this.lastDetected ? 'hl-last det' : 'hl-last'; h += this.sqDiv(this.lastMove[0], c) + this.sqDiv(this.lastMove[1], c); }
    if (this.check) h += this.sqDiv(this.check, this.mated ? 'hl-check mate' : 'hl-check');
    if (this.selected) h += this.sqDiv(this.selected, 'hl-sel');
    for (const d of this.dests) h += this.sqDiv(d, this.pieces.has(d) ? 'hl-cap' : 'hl-dot');
    if (this.hover) h += this.sqDiv(this.hover, 'hl-hover');
    this.hl.innerHTML = h;
  }

  private renderCoords() {
    if (!this.coords) {
      this.coordLayer.innerHTML = '';
      return;
    }
    let h = '';
    for (let i = 0; i < 8; i++) {
      const file = this.orientation === 'w' ? FILES[i] : FILES[7 - i];
      const rank = this.orientation === 'w' ? 8 - i : i + 1;
      // bottom row squares: light/dark alternate starting with dark on the left
      h += `<span class="cf ${i % 2 ? 'on-light' : 'on-dark'}" style="left:${i * 12.5}%">${file}</span>`;
      h += `<span class="cr ${i % 2 ? 'on-dark' : 'on-light'}" style="top:${i * 12.5}%">${rank}</span>`;
    }
    this.coordLayer.innerHTML = h;
  }

  private renderArrows() {
    let h = '';
    const list = [...this.arrows].reverse(); // best arrow on top
    for (const a of list) {
      const [fx, fy] = this.xy(a.from);
      const [tx, ty] = this.xy(a.to);
      const x1 = fx + 0.5, y1 = fy + 0.5, x2 = tx + 0.5, y2 = ty + 0.5;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (!len) continue;
      const ux = dx / len, uy = dy / len;
      const px = -uy, py = ux;
      const best = a.kind === 'best';
      const sw = best ? 0.1 : 0.075; // half shaft width
      const hw = best ? 0.27 : 0.21; // half head width
      const hlen = best ? 0.42 : 0.34;
      const start = 0.18;
      const sx = x1 + ux * start, sy = y1 + uy * start;
      const ex = x2 - ux * 0.06, ey = y2 - uy * 0.06;
      const bx = ex - ux * hlen, by = ey - uy * hlen;
      const pts = [
        [sx + px * sw, sy + py * sw],
        [bx + px * sw, by + py * sw],
        [bx + px * hw, by + py * hw],
        [ex, ey],
        [bx - px * hw, by - py * hw],
        [bx - px * sw, by - py * sw],
        [sx - px * sw, sy - py * sw],
      ]
        .map((p) => p[0].toFixed(3) + ',' + p[1].toFixed(3))
        .join(' ');
      h += `<polygon class="arrow ${a.kind}" points="${pts}"/>`;
      if (best) h += `<circle class="arrow-origin" cx="${x1}" cy="${y1}" r="0.13"/>`;
    }
    this.svg.innerHTML = h;
  }
}
