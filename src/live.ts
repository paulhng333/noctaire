// Live Board Recognition: screen capture -> board detection -> square reading ->
// move inference from legal moves only. Nothing leaves the device; frames live
// only in memory and are dropped as soon as the next one arrives.
import { labelPieces, type Item } from './pieces';
import { Chess, type Color, type Move, type PieceSymbol, type Square } from 'chess.js';
import {
  analyzeBoard, snapGrid, classify, detectBoard, silDist, silsFromBase64, splits, splitBetween, isLighter, withSplit, colourGap, CROP,
  type BoardObs, type Img, type PType, type Rect, type Ref, type RGB, type Split,
} from './vision';

export type Cell = { type: PieceSymbol; color: Color } | null;
type MoveLike = { from: Square; to: Square; promotion?: PieceSymbol };

export interface LiveHost {
  base: string;
  game(): Chess; // position at the end of the current line (a fresh copy)
  lastMoveDetected(): boolean;
  applyDetected(moves: MoveLike[]): void;
  undoLast(): void;
  startFrom(fen: string, orientation: Color): void;
  confirm(cells: Cell[], turn: Color, uncertain: number[], done: (r: { fen: string; rotated: boolean } | null) => void): void;
  askPromotion(to: Square, color: Color): Promise<PieceSymbol | null>;
  dismiss(): void; // sharing has ended: close whatever is still being asked
  onStatus(): void;
}

export type LiveStatus = 'off' | 'starting' | 'searching' | 'reading' | 'confirm' | 'tracking' | 'uncertain' | 'desync';

const NO_SHAPES = 'The piece shapes could not be loaded. Check your internet connection and try again.';
const STABLE_TICKS = 3; // frames that must agree before a change is accepted (handles animations)
const TICK_MS = 200;
const FIT_MIN = 0.4; // below this the squares are not where we think they are
const SPLIT_SURE = 0.4; // lead over the next best split into light and dark that counts as sure
const START_W = 'b'.repeat(16) + '.'.repeat(32) + 'w'.repeat(16);
const START_B = 'w'.repeat(16) + '.'.repeat(32) + 'b'.repeat(16);
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export function keyOf(g: Chess, orient: Color): string {
  const b = g.board();
  let s = '';
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const p = orient === 'w' ? b[r][c] : b[7 - r][7 - c];
    s += p ? p.color : '.';
  }
  return s;
}

const fits = (expected: string, obs: string) => {
  for (let i = 0; i < 64; i++) if (obs[i] !== '?' && obs[i] !== expected[i]) return false;
  return true;
};
/**
 * Could the screen show this position? Compares occupied squares and the colours of the pieces;
 * returns what separates the two sides, or null if it can't be this position.
 */
const splitFor = (expected: string, obs: BoardObs, unclear: number): Split | null => {
  const white: RGB[] = [], black: RGB[] = [];
  for (let i = 0; i < 64; i++) {
    const s = obs.squares[i];
    if (s.occConf < 0.3) { if (--unclear < 0) return null; continue; }
    if (s.occ !== (expected[i] !== '.')) return null;
    if (s.body) (expected[i] === 'w' ? white : black).push(s.body);
  }
  return isLighter(white, black) ? splitBetween(white, black) : null;
};
/** Rook, knight, bishop, …, bishop, knight, rook: in the back rows, the outer pieces look most like the one opposite. */
const inPairs = (obs: BoardObs) => {
  const far = (a: number, b: number) => [0, 56].reduce((sum, row) => {
    const p = obs.squares[row + a].sil, q = obs.squares[row + b].sil;
    return sum + (p && q ? silDist(p, q) : Infinity);
  }, 0);
  return [0, 1, 2, 5, 6, 7].every((a) => [0, 1, 2, 3, 4, 5, 6, 7].every((b) => b === a || b === 7 - a || far(a, b) > far(a, 7 - a)));
};
/** every square that the move changes must be clearly seen on screen */
const evidence = (before: string, after: string, obs: string) => {
  for (let i = 0; i < 64; i++) if (before[i] !== after[i] && obs[i] === '?') return false;
  return true;
};
const screenToIdx = (i: number, orient: Color) => (orient === 'w' ? i : 63 - i); // -> a8..h1 index
const idxToSquare = (j: number) => ('abcdefgh'[j & 7] + (8 - (j >> 3))) as Square;
/** Both kings attacked at once: impossible in chess, so the pieces must have been misread. */
const bothInCheck = (cells: Cell[]) => {
  const g = new Chess();
  g.clear();
  cells.forEach((c, j) => { if (c) g.put(c, idxToSquare(j)); });
  return (['w', 'b'] as Color[]).every((color) => {
    const k = cells.findIndex((c) => c?.type === 'k' && c.color === color);
    return k >= 0 && g.isAttacked(idxToSquare(k), color === 'w' ? 'b' : 'w');
  });
};

export function screenCaptureSupport(): { ok: boolean; reason: string } {
  const ua = navigator.userAgent;
  const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function' && !iOS) return { ok: true, reason: '' };
  if (iOS) {
    return {
      ok: false,
      reason:
        'iPhone and iPad browsers cannot share the screen with a website: Safari (and every iOS browser, which all use Safari’s engine) does not provide the screen-capture API. Continuous live recognition is therefore impossible on iOS. Take a screenshot instead and let Noctaire read it.',
    };
  }
  if (/Android/i.test(ua)) {
    return { ok: false, reason: 'This Android browser does not offer screen sharing to websites. Use a screenshot instead, or open Noctaire on a desktop browser (Chrome, Edge, Firefox or Safari on a Mac).' };
  }
  return { ok: false, reason: 'This browser does not support screen sharing for websites. Try a current desktop Chrome, Edge, Firefox or Safari, or use a screenshot.' };
}

export class LiveRecognizer {
  status: LiveStatus = 'off';
  message = '';
  confidence = 0;
  rect: Rect | null = null;
  orientation: Color = 'w';
  detected: { san: string; color: Color; at: number }[] = [];
  lastObs: BoardObs | null = null;
  fps = 0;

  private stream: MediaStream | null = null;
  private run = 0; // counts sharings: an answer that belongs to an earlier one no longer matters
  private video: HTMLVideoElement;
  private work = document.createElement('canvas');
  private crop = document.createElement('canvas');
  private timer = 0;
  private refs: Ref[] = [];
  private learned: Ref[] = []; // this board's own pieces, once we know them
  private learnedForSure = false; // from the starting position, not from a position confirmed by hand
  private split: Split | undefined; // how the two sides differ on this board, once known
  private stable = { key: '', count: 0 };
  private handledKey = '';
  private invalid = 0;
  private lastDetect = 0;
  private lastRefine = 0;
  private turnGuessed = false;
  private reread = false;
  private established = false;
  private busy = false;
  private tickTimes: number[] = [];
  private manual: Rect | null = null;

  constructor(private host: LiveHost, private preview: HTMLCanvasElement) {
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.crop.width = this.crop.height = CROP;
  }

  get running() {
    return !!this.stream;
  }
  /** Sharing, or waiting for the permission to. */
  get active() {
    return this.running || this.status === 'starting';
  }

  // ------------------------------------------------------------ lifecycle
  async start(): Promise<void> {
    if (this.active) return;
    const run = ++this.run;
    this.set('starting', 'Waiting for your permission to share a window or screen…');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 10, max: 15 }, cursor: 'never' } as MediaTrackConstraints,
        audio: false,
        // the user chooses; we recommend a window or tab and never our own tab
        selfBrowserSurface: 'exclude',
        // something else to share is a new start, with the question what it is
        surfaceSwitching: 'exclude',
      } as DisplayMediaStreamOptions);
    } catch (e) {
      if (run !== this.run) return;
      const denied = e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');
      this.set('off', denied ? 'Screen sharing was cancelled. Nothing was captured.' : 'Screen sharing could not start: ' + String((e as Error).message || e));
      return;
    }
    if (run !== this.run) { // stopped before the permission came
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    stream.getVideoTracks()[0].addEventListener('ended', () => { if (run === this.run) this.stop('Screen sharing ended.'); });
    this.set('starting', 'Getting ready to read the board…');
    const picture = this.connect(stream, run);
    const ready = await this.ensureRefs();
    if (run !== this.run) return; // stopped in the meantime
    if (!ready) { this.stop(NO_SHAPES); return; }
    await picture;
    if (run !== this.run) return;
    this.resetTracking();
    this.set('searching', 'Looking for a chessboard…');
    this.loop();
  }

  /**
   * Wait for the first picture. A window in which nothing moves sends only one, and it can come
   * before the video is listening. Connecting again makes the browser send another.
   */
  private async connect(stream: MediaStream, run: number) {
    for (let n = 1; ; n++) {
      this.video.srcObject = null;
      this.video.srcObject = stream;
      this.video.play().catch(() => {}); // (always allowed for muted video; connecting again interrupts it)
      const t0 = performance.now();
      while (performance.now() - t0 < n * 1000) {
        await new Promise((r) => setTimeout(r, 40));
        if (run !== this.run || this.hasPicture) return;
      }
      if (n === 3) this.set('starting', 'No picture from the shared window yet. Make sure it isn’t minimised or hidden.');
    }
  }

  private get hasPicture() {
    return this.video.readyState >= 2 && this.video.videoWidth > 0;
  }

  stop(msg = 'Screen sharing stopped. Nothing was recorded or kept.') {
    this.run++;
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    // drop every pixel we still hold
    for (const c of [this.work, this.crop]) { c.width = c.width; }
    const pg = this.preview.getContext('2d');
    pg?.clearRect(0, 0, this.preview.width, this.preview.height);
    this.learned = [];
    this.learnedForSure = false;
    this.lastObs = null;
    this.rect = null;
    this.manual = null;
    this.host.dismiss();
    this.set('off', msg);
  }

  /** Forget the board location and look again. */
  redetect() {
    this.rect = null;
    this.manual = null;
    this.lastDetect = 0;
    this.handledKey = '';
    this.set('searching', 'Looking for a chessboard…');
  }

  /** Read the whole position again from the screen. With `check`, any doubt is shown to the user. */
  resync(check = true) {
    this.reread = check;
    this.established = false;
    this.split = undefined; // the pieces may look different by now
    if (!this.learnedForSure) this.learned = []; // the last reading may be what's wrong: start from scratch
    this.handledKey = '';
    this.stable = { key: '', count: 0 };
    this.set(this.rect ? 'reading' : 'searching', 'Reading the position on screen…');
  }

  /** Manual board selection in preview coordinates. */
  selectRegion(px: number, py: number, pw: number, ph: number) {
    if (!this.video.videoWidth) return;
    const k = this.video.videoWidth / this.preview.width;
    const size = Math.max(pw, ph) * k;
    const sel: Rect = { x: px * k, y: py * k, size };
    // search inside the selection first (handles several boards on screen)
    const found = this.detectIn(sel, 0.08);
    const { obs, rect } = found ? this.readAt(this.video, found) : this.settle(this.video, sel);
    if (!obs.checker.valid || obs.fit < FIT_MIN) {
      this.message = 'That area doesn’t look like a chessboard. Drag a square around the whole board.';
      this.host.onStatus();
      return;
    }
    this.manual = rect;
    this.rect = rect;
    this.invalid = 0;
    this.resync(false);
  }

  private resetTracking() {
    this.rect = null;
    this.established = false;
    this.handledKey = '';
    this.stable = { key: '', count: 0 };
    this.detected = [];
    this.split = undefined;
    this.invalid = 0;
  }

  private set(s: LiveStatus, msg: string) {
    this.status = s;
    this.message = msg;
    this.host.onStatus();
  }

  // ------------------------------------------------------------ references for piece-type suggestions
  private async ensureRefs(): Promise<boolean> {
    if (this.refs.length) return true;
    try {
      const { REF_SHAPES } = await import('./refs');
      this.refs = Object.entries(REF_SHAPES).flatMap(([set, data]) =>
        silsFromBase64(data).flatMap((sil, n) => (sil ? [{ type: 'pnbrqk'[n % 6] as PType, sil, weight: 1, set }] : [])));
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------ frame processing
  private loop = () => {
    if (!this.stream) return;
    const t0 = performance.now();
    if (!this.busy && this.hasPicture) {
      this.busy = true;
      try {
        this.tick();
      } catch (e) {
        console.error(e);
      }
      this.busy = false;
    }
    this.tickTimes.push(t0);
    while (this.tickTimes.length && t0 - this.tickTimes[0] > 2000) this.tickTimes.shift();
    this.fps = this.tickTimes.length / 2;
    this.timer = window.setTimeout(this.loop, TICK_MS);
  };

  private frame(maxW: number, region?: Rect): Img {
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    const sx = region ? Math.max(0, region.x) : 0;
    const sy = region ? Math.max(0, region.y) : 0;
    const sw = region ? Math.min(vw - sx, region.size) : vw;
    const sh = region ? Math.min(vh - sy, region.size) : vh;
    const scale = Math.min(1, maxW / Math.max(sw, sh));
    this.work.width = Math.max(1, Math.round(sw * scale));
    this.work.height = Math.max(1, Math.round(sh * scale));
    const g = this.work.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(this.video, sx, sy, sw, sh, 0, 0, this.work.width, this.work.height);
    const id = g.getImageData(0, 0, this.work.width, this.work.height);
    return id;
  }

  /** Detect a board within a region of the video (or the whole frame). Returns video coordinates. */
  private detectIn(region: Rect | null, pad = 0): Rect | null {
    const vw = this.video.videoWidth;
    let reg: Rect | undefined;
    if (region) {
      const p = region.size * pad;
      reg = { x: region.x - p, y: region.y - p, size: region.size + 2 * p };
    }
    const img = this.frame(1280, reg);
    const k = (reg ? Math.min(reg.size, vw) : Math.max(this.video.videoWidth, this.video.videoHeight)) / Math.max(img.width, img.height);
    const res = detectBoard(img);
    if (!res) return null;
    const ox = reg ? Math.max(0, reg.x) : 0, oy = reg ? Math.max(0, reg.y) : 0;
    let rect: Rect = { x: ox + res.rect.x * k, y: oy + res.rect.y * k, size: res.rect.size * k };
    // refine at higher resolution around the board
    if (!region && k > 1.05) {
      const p = rect.size * 0.06;
      const zr: Rect = { x: rect.x - p, y: rect.y - p, size: rect.size + 2 * p };
      const zimg = this.frame(1400, zr);
      const zk = Math.min(zr.size, vw) / Math.max(zimg.width, zimg.height);
      const z = detectBoard(zimg);
      if (z && Math.abs(z.rect.size * zk - rect.size) < rect.size * 0.06) {
        rect = { x: Math.max(0, zr.x) + z.rect.x * zk, y: Math.max(0, zr.y) + z.rect.y * zk, size: z.rect.size * zk };
      }
    }
    return rect;
  }

  /** Read the board at roughly this place: sit exactly on its squares first, then look at them. */
  private readAt(src: CanvasImageSource, rough: Rect, split?: Split): { obs: BoardObs; rect: Rect } {
    const g = this.crop.getContext('2d', { willReadFrequently: true })!;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    const draw = (r: Rect) => {
      g.clearRect(0, 0, CROP, CROP);
      g.drawImage(src, r.x, r.y, r.size, r.size, 0, 0, CROP, CROP);
      return g.getImageData(0, 0, CROP, CROP);
    };
    let img = draw(rough);
    let rect = rough;
    const snap = snapGrid(img);
    if (snap.fit >= FIT_MIN) {
      const k = rough.size / CROP, s = snap.rect;
      // ignore changes below a third of a pixel, so the crop doesn't tremble
      if (Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.x + s.size - CROP), Math.abs(s.y + s.size - CROP)) > 0.34) {
        rect = { x: rough.x + s.x * k, y: rough.y + s.y * k, size: s.size * k };
        img = draw(rect);
      }
    }
    const obs = analyzeBoard(img, split);
    obs.fit = snap.fit;
    return { obs, rect };
  }

  /** A square drawn by hand is never exact: try places around it and keep the one that fits best. */
  private settle(src: CanvasImageSource, sel: Rect) {
    let best = this.readAt(src, sel);
    for (const f of [1, 0.92, 1.08]) for (const ox of [0, -0.45, 0.45]) for (const oy of [0, -0.45, 0.45]) {
      if (best.obs.fit > 0.8) return best;
      const size = sel.size * f, q = size / 8, mid = (sel.size - size) / 2;
      const r = this.readAt(src, { x: sel.x + mid + ox * q, y: sel.y + mid + oy * q, size });
      if (r.obs.checker.valid && r.obs.fit > best.obs.fit) best = r;
    }
    return best;
  }

  private read(rect: Rect): BoardObs {
    const r = this.readAt(this.video, rect, this.split);
    if (rect === this.rect) this.rect = r.rect; // the page moved a little: follow it
    return r.obs;
  }

  private tick() {
    const now = performance.now();
    this.drawPreview();
    if (this.status === 'confirm') return;
    if (!this.rect) {
      if (now - this.lastDetect < 500) return;
      this.lastDetect = now;
      const r = this.detectIn(null);
      if (!r) {
        this.set('searching', 'No chessboard found yet. Make sure the whole board is visible, or drag a square around it in the preview.');
        return;
      }
      this.rect = r;
      this.invalid = 0;
      this.lastRefine = now;
      if (!this.established) this.set('reading', 'Board found. Reading the position…');
    }
    const obs = this.read(this.rect);
    this.lastObs = obs;
    if (!obs.checker.valid || obs.fit < FIT_MIN) {
      // it moved further than we can follow: look for it right away
      if (now - this.lastDetect > 400) {
        this.lastDetect = now;
        const r = this.manual ? this.detectIn(this.manual, 0.3) : this.detectIn(null);
        if (r) { this.rect = r; this.stable = { key: '', count: 0 }; if (++this.invalid < 8) return; }
      }
      if (++this.invalid >= 3) {
        this.rect = this.manual && this.invalid < 6 ? this.manual : null;
        this.confidence = 0;
        if (this.established) this.handledKey = ''; // once it is back, say so even if nothing has changed
        this.set('searching', 'Lost the board (it moved, was covered or the screen changed). Searching again…');
      }
      return;
    }
    this.invalid = 0;
    this.confidence = obs.confidence;
    // periodically re-locate the board in case it moved or was resized
    if (!this.manual && now - this.lastRefine > 4000) {
      this.lastRefine = now;
      const r = this.detectIn(null);
      if (r && (Math.abs(r.size - this.rect.size) > this.rect.size * 0.02 || Math.hypot(r.x - this.rect.x, r.y - this.rect.y) > this.rect.size / 40)) {
        this.rect = r;
        return;
      }
    }
    if (obs.chars === this.stable.key) this.stable.count++;
    else this.stable = { key: obs.chars, count: 1 };
    if (this.stable.count < STABLE_TICKS) {
      this.host.onStatus();
      return;
    }
    if (obs.chars === this.handledKey) {
      this.host.onStatus();
      return;
    }
    this.handle(obs);
  }

  // ------------------------------------------------------------ decisions
  private handle(obs: BoardObs) {
    const key = obs.chars;
    if (!this.established) {
      this.identify(obs);
      return;
    }
    if (obs.uncertain > 6) {
      this.handledKey = key;
      this.set('uncertain', `Too many unclear squares (${obs.uncertain}). Waiting for a clearer view — arrows, menus or a dragged piece may be covering the board.`);
      return;
    }
    const g = this.host.game();
    const cur = keyOf(g, this.orientation);
    if (fits(cur, key)) {
      this.handledKey = key;
      this.set('tracking', obs.uncertain ? 'In sync (a few squares are unclear).' : 'In sync with the screen.');
      return;
    }
    // 1) exactly one legal move explains the change
    const one = this.explain(g, key);
    if (one.length === 1) { void this.accept(one[0], obs); return; }
    if (one.length > 1) {
      this.handledKey = key;
      this.set('uncertain', `${one.length} different moves would fit what is visible. Waiting for a clearer view.`);
      return;
    }
    // 2) two moves happened between stable frames (fast replies, premoves)
    const two = this.explain2(g, key);
    if (two.length === 1) { void this.accept(two[0], obs); return; }
    // 3) the last detected move was taken back or corrected
    if (this.host.lastMoveDetected()) {
      const prev = this.host.game();
      prev.undo();
      if (fits(keyOf(prev, this.orientation), key)) {
        this.host.undoLast();
        this.detected.shift();
        this.handledKey = key;
        this.set('tracking', 'The last move was taken back on screen.');
        return;
      }
      const alt = this.explain(prev, key);
      if (alt.length === 1) {
        this.host.undoLast();
        this.detected.shift();
        void this.accept(alt[0], obs);
        return;
      }
    }
    // 4) the side to move was guessed when the position was read; allow one correction
    if (this.turnGuessed) {
      const parts = g.fen().split(' ');
      parts[1] = parts[1] === 'w' ? 'b' : 'w';
      parts[3] = '-';
      try {
        const flipped = new Chess(parts.join(' '));
        const fx = this.explain(flipped, key);
        if (fx.length === 1) {
          this.host.startFrom(flipped.fen(), this.orientation);
          this.turnGuessed = false;
          void this.accept(fx[0], obs, 'Side to move corrected from the screen.');
          return;
        }
      } catch { /* the flipped position is illegal: no correction */ }
    }
    this.handledKey = key;
    this.set('desync', 'What’s on screen is not one legal move away from the analysis board. Nothing was changed. Use “Read position again” to resync.');
  }

  /** legal moves (grouped by from/to) that turn the current position into what is seen */
  private explain(g: Chess, obs: string): MoveLike[][] {
    const before = keyOf(g, this.orientation);
    const groups = new Map<string, MoveLike[]>();
    for (const m of g.moves({ verbose: true })) {
      g.move(m);
      const k = keyOf(g, this.orientation);
      g.undo();
      if (fits(k, obs) && evidence(before, k, obs)) {
        const id = m.from + m.to;
        groups.set(id, [...(groups.get(id) ?? []), { from: m.from, to: m.to, promotion: m.promotion }]);
      }
    }
    // each group is one physical move; promotion variants share it
    return [...groups.values()].map((v) => (v.length === 1 ? [v[0]] : [{ ...v[0], promotion: undefined, _promos: v } as MoveLike]));
  }

  private explain2(g: Chess, obs: string): MoveLike[][] {
    const before = keyOf(g, this.orientation);
    const found = new Map<string, MoveLike[]>();
    for (const m1 of g.moves({ verbose: true })) {
      if (m1.promotion && m1.promotion !== 'q') continue;
      g.move(m1);
      for (const m2 of g.moves({ verbose: true })) {
        if (m2.promotion && m2.promotion !== 'q') continue;
        g.move(m2);
        const k = keyOf(g, this.orientation);
        g.undo();
        if (fits(k, obs) && evidence(before, k, obs)) {
          if (m1.promotion || m2.promotion) continue; // ambiguous piece: don't guess
          found.set(m1.from + m1.to + m2.from + m2.to, [
            { from: m1.from, to: m1.to },
            { from: m2.from, to: m2.to },
          ]);
        }
      }
      g.undo();
    }
    return [...found.values()];
  }

  private async accept(moves: MoveLike[], obs: BoardObs, note = '') {
    const run = this.run;
    this.handledKey = obs.chars;
    const out: MoveLike[] = [];
    const g = this.host.game();
    for (const m of moves) {
      const promos = (m as MoveLike & { _promos?: MoveLike[] })._promos;
      let promotion = m.promotion;
      if (promos) {
        promotion = this.guessPromotion(m.to, g.turn(), obs) ?? undefined;
        if (!promotion) {
          this.set('uncertain', 'A pawn promoted — which piece did it become?');
          const pick = await this.host.askPromotion(m.to, g.turn());
          if (run !== this.run) return; // sharing has ended
          this.handledKey = ''; // the game may have gone on in the meantime
          if (!pick) {
            this.set('uncertain', 'Promotion not confirmed. Nothing was changed.');
            return;
          }
          promotion = pick;
        }
      }
      const mv = g.move({ from: m.from, to: m.to, promotion });
      out.push({ from: mv.from, to: mv.to, promotion: mv.promotion });
      this.detected.unshift({ san: mv.san, color: mv.color, at: Date.now() });
    }
    this.detected = this.detected.slice(0, 12);
    this.turnGuessed = false;
    this.host.applyDetected(out);
    if (run !== this.run) return; // that move ended the game, and with it the sharing
    this.set('tracking', note || `Detected ${this.detected[0].san}.`);
  }

  private guessPromotion(to: Square, color: Color, obs: BoardObs): PieceSymbol | null {
    const j = to.charCodeAt(0) - 97 + (8 - +to[1]) * 8; // a8..h1 index
    const i = screenToIdx(j, this.orientation);
    const sil = obs.squares[i].sil;
    if (!sil) return null;
    const ranked = classify(sil, [...this.learned, ...this.refs]).filter((r) => r.type !== 'p' && r.type !== 'k');
    if (ranked.length < 2) return null;
    void color;
    // only trust it when the learned shapes of this exact piece set make it clear
    const learnedTypes = new Set(this.learned.map((l) => l.type));
    if (learnedTypes.has(ranked[0].type) && ranked[0].d < ranked[1].d * 0.7) return ranked[0].type as PieceSymbol;
    return null;
  }

  // ------------------------------------------------------------ identifying a position
  private identify(obs: BoardObs, mode: 'live' | 'image' = 'live') {
    const key = obs.chars;
    if (mode === 'live' && obs.uncertain > 4) {
      this.handledKey = key;
      this.set('reading', `Board found, but ${obs.uncertain} squares are unclear. Waiting for a clearer view…`);
      return;
    }
    const fresh = this.reread;
    this.reread = false;
    if (mode === 'live') {
      // a) standard starting position: clear from the colours, unless the pieces are
      // shuffled (Chess960)
      const start = new Chess();
      for (const o of ['w', 'b'] as Color[]) {
        const split = splitFor(o === 'w' ? START_W : START_B, obs, 0);
        const other = split && this.typesDiffer(withSplit(obs, split), start, o);
        // (where strange pieces leave doubts, the pairs in the back rows tell)
        if (other && !other.sure && (!other.doubtful || (!fresh && inPairs(obs)))) {
          this.orientation = o;
          this.establish(START_FEN, obs, false, mode);
          return;
        }
      }
      // b) the position already on Noctaire's board
      // (colours alone can't tell a king from a knight, so the piece types must agree too,
      // without a doubt where all games look alike: at the start; and a re-read the user
      // asked for is always shown for checking)
      const g = this.host.game();
      for (const o of ['w', 'b'] as Color[]) {
        const own = keyOf(g, o);
        const split = fresh ? null : splitFor(own, obs, 2);
        const other = split && this.typesDiffer(withSplit(obs, split), g, o);
        if (other && !other.sure && !(other.doubtful && (own === START_W || own === START_B))) {
          this.orientation = o;
          this.establish(null, obs, false, mode);
          return;
        }
      }
    }
    // c) read piece types and ask the user to confirm
    const { cells, orient, uncertain } = this.buildCells(obs);
    this.handledKey = key;
    this.set('confirm', 'Please check the recognised position and confirm it.');
    const snapshot = obs;
    this.host.confirm(cells, orient, uncertain, (res) => {
      if (!res) {
        if (mode === 'image') this.set('off', 'Cancelled. Nothing was changed.');
        else this.set('reading', 'Confirmation cancelled. Waiting for the next change on screen…');
        return;
      }
      this.orientation = res.rotated ? (orient === 'w' ? 'b' : 'w') : orient;
      this.establish(res.fen, snapshot, true, mode);
    });
  }

  /** How many pieces on screen are clearly of another kind than in this position? */
  private typesDiffer(obs: BoardObs, g: Chess, o: Color): { sure: number; doubtful: number } {
    const { cells, uncertain } = this.label(obs, o);
    const b = g.board();
    const un = new Set(uncertain);
    const other = cells.flatMap((c, j) => (c && c.type !== b[j >> 3][j & 7]?.type ? [j] : []));
    const doubtful = other.filter((j) => un.has(j)).length;
    return { sure: other.length - doubtful, doubtful };
  }

  /** Suggested pieces (a8..h1 order) for an observation, with squares that need a human check. */
  buildCells(obs: BoardObs): { cells: Cell[]; orient: Color; uncertain: number[] } {
    // normally one split into light and dark is obvious; otherwise the one that gives the
    // more sensible set of pieces (one king each, equal shapes in both colours) wins
    const tries = splits(obs.squares).map((split) => {
      const seen = withSplit(obs, split), r = this.label(seen);
      return { ...r, cost: r.cost - split.clear, sides: seen.squares.map((s) => (s.body ? (s.lum > split.at ? 'w' : 'b') : '.')) };
    });
    const best = tries.reduce((a, b) => (b.cost < a.cost ? b : a));
    // a piece that would change sides under a split nearly as good needs a human check
    const doubtful = tries.filter((t) => t !== best && t.cost < best.cost + SPLIT_SURE).flatMap((t) =>
      best.cells.flatMap((c, j) => (c && c.color !== t.cells[t.orient === best.orient ? j : 63 - j]?.color ? [j] : [])));
    // ... just like one that is hardly closer in colour to its own side than to the other
    obs.squares.forEach((s, i) => {
      if (!s.body) return;
      const nearest = (same: boolean) => Math.min(...obs.squares.flatMap((o, k) => (o.body && k !== i && (best.sides[k] === best.sides[i]) === same ? [colourGap(s.body!, o.body)] : [])));
      if (nearest(true) < Infinity && nearest(true) > nearest(false) * 0.6) doubtful.push(screenToIdx(i, best.orient));
    });
    // ... and so do all pieces when neither side is clearly the lighter one
    const bodies = (sq: string) => obs.squares.flatMap((s, i) => (s.body && best.sides[i] === sq ? [s.body] : []));
    if (!isLighter(bodies('w'), bodies('b'))) doubtful.push(...best.cells.flatMap((c, j) => (c ? [j] : [])));
    return { cells: best.cells, orient: best.orient, uncertain: [...new Set([...best.uncertain, ...doubtful])] };
  }

  private label(obs: BoardObs, view?: Color): { cells: Cell[]; orient: Color; uncertain: number[]; cost: number } {
    const key = obs.chars;
    let wRows = 0, wN = 0, bRows = 0, bN = 0;
    for (let i = 0; i < 64; i++) {
      if (key[i] === 'w') { wRows += i >> 3; wN++; }
      if (key[i] === 'b') { bRows += i >> 3; bN++; }
    }
    const orient: Color = view ?? (wN && bN && wRows / wN < bRows / bN ? 'b' : 'w');
    const cells: Cell[] = Array(64).fill(null);
    const uncertain: number[] = [];
    const at: number[] = [];
    const items: Item[] = [];
    for (let i = 0; i < 64; i++) {
      const s = obs.squares[i];
      const j = screenToIdx(i, orient);
      if (key[i] === '?') uncertain.push(j);
      if (!s.occ || !s.sil) continue;
      at.push(j);
      items.push({ sil: s.sil, color: s.lum > obs.split.at ? 'w' : 'b', body: s.body, j });
    }
    const place = (types: PType[]) => types.forEach((type, n) => { cells[at[n]] = { type, color: items[n].color }; });
    const { types, sure, cost } = labelPieces(items, [...this.learned, ...this.refs], (t) => { place(t); return !bothInCheck(cells); });
    place(types);
    sure.forEach((ok, n) => { if (!ok) uncertain.push(at[n]); });
    return { cells, orient, uncertain: [...new Set(uncertain)], cost };
  }

  private establish(fen: string | null, obs: BoardObs, guessedTurn: boolean, mode: 'live' | 'image' = 'live') {
    const run = this.run;
    this.host.startFrom(fen ?? '', this.orientation);
    if (run !== this.run) return; // that game is already over, and the sharing with it
    if (mode === 'image') {
      this.set('off', 'Screenshot read and loaded. Stockfish is analysing it on the board.');
      return;
    }
    this.established = true;
    this.turnGuessed = guessedTurn;
    // now that we know the pieces, learn how this board draws them (kept in memory only):
    // what separates light and dark, and the shapes
    const g = this.host.game();
    const b = g.board();
    const bodies = (color: Color) => obs.squares.flatMap((s, i) => {
      const j = screenToIdx(i, this.orientation);
      return s.body && b[j >> 3][j & 7]?.color === color ? [s.body] : [];
    });
    this.split = splitBetween(bodies('w'), bodies('b')) ?? obs.split;
    obs = withSplit(obs, this.split);
    this.handledKey = obs.chars;
    const start = fen === START_FEN;
    if (start || !this.learnedForSure) {
      this.learned = [];
      this.learnedForSure = start;
      for (let i = 0; i < 64; i++) {
        const j = screenToIdx(i, this.orientation);
        const p = b[j >> 3][j & 7];
        const s = obs.squares[i];
        if (p && s.occ && s.sil) this.learned.push({ type: p.type as PType, sil: s.sil, weight: 1.25, set: 'learned' });
      }
    }
    // the screen may show a position that differs from what we set (e.g. if the user edited)
    const k = keyOf(g, this.orientation);
    if (!fits(k, obs.chars)) this.handledKey = '';
    this.set('tracking', fen === START_FEN ? 'Starting position recognised. Tracking moves…' : 'Position confirmed. Tracking moves…');
  }

  // ------------------------------------------------------------ preview
  private drawPreview() {
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    if (!vw) return;
    const pw = this.preview.clientWidth || 320;
    const ph = Math.round((pw * vh) / vw);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (this.preview.width !== Math.round(pw * dpr)) {
      this.preview.width = Math.round(pw * dpr);
      this.preview.height = Math.round(ph * dpr);
    }
    const g = this.preview.getContext('2d')!;
    g.drawImage(this.video, 0, 0, this.preview.width, this.preview.height);
    if (this.rect) {
      const k = this.preview.width / vw;
      g.strokeStyle = this.status === 'tracking' ? '#57d3c7' : '#f2b630';
      g.lineWidth = 2 * dpr;
      g.strokeRect(this.rect.x * k, this.rect.y * k, this.rect.size * k, this.rect.size * k);
      const o = this.lastObs;
      if (o) {
        const s = (this.rect.size * k) / 8;
        g.fillStyle = 'rgba(242,182,48,0.9)';
        for (let i = 0; i < 64; i++) {
          if (o.chars[i] !== '?') continue;
          g.beginPath();
          g.arc(this.rect.x * k + ((i & 7) + 0.5) * s, this.rect.y * k + ((i >> 3) + 0.5) * s, Math.max(2, s * 0.18), 0, 7);
          g.fill();
        }
      }
    }
  }

  // ------------------------------------------------------------ single image (screenshot) mode
  async readImage(source: CanvasImageSource & { width: number; height: number }): Promise<string | null> {
    const r = await this.locate(source);
    if (this.active) return 'Stop sharing first, then load the screenshot.';
    if (typeof r === 'string') return r;
    this.identify(r.obs, 'image');
    return null;
  }

  /** Test/diagnostic helper: full read of a still image without any UI. */
  async inspectImage(source: CanvasImageSource & { width: number; height: number }) {
    const r = await this.locate(source);
    if (typeof r === 'string') return { error: r };
    return { rect: r.rect, chars: r.obs.chars, confidence: r.obs.confidence, fit: r.obs.fit, uncertainCount: r.obs.uncertain, threshold: r.obs.split.at, sq: r.obs.squares.map((q) => [+q.z.toFixed(2), +q.lum.toFixed(2)]), ...this.buildCells(r.obs) };
  }

  private async locate(source: CanvasImageSource & { width: number; height: number }): Promise<string | { rect: Rect; obs: BoardObs }> {
    if (!(await this.ensureRefs())) return NO_SHAPES;
    const W = source.width, H = source.height;
    const c = document.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(W, H));
    c.width = Math.round(W * scale);
    c.height = Math.round(H * scale);
    const g = c.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(source, 0, 0, c.width, c.height);
    const det = detectBoard(g.getImageData(0, 0, c.width, c.height));
    if (!det) return 'No chessboard found in that image. Use a screenshot that shows the whole board, straight on (photos of a physical board are not supported).';
    let rect: Rect = { x: det.rect.x / scale, y: det.rect.y / scale, size: det.rect.size / scale };
    // refine at full resolution
    const p = rect.size * 0.06;
    const zr = { x: Math.max(0, rect.x - p), y: Math.max(0, rect.y - p), size: rect.size + 2 * p };
    const zs = Math.min(1, 1400 / zr.size);
    c.width = Math.round(Math.min(W - zr.x, zr.size) * zs);
    c.height = Math.round(Math.min(H - zr.y, zr.size) * zs);
    g.drawImage(source, zr.x, zr.y, c.width / zs, c.height / zs, 0, 0, c.width, c.height);
    const z = detectBoard(g.getImageData(0, 0, c.width, c.height));
    if (z && Math.abs(z.rect.size / zs - rect.size) < rect.size * 0.06) rect = { x: zr.x + z.rect.x / zs, y: zr.y + z.rect.y / zs, size: z.rect.size / zs };
    const read = this.readAt(source, rect);
    const obs = read.obs;
    rect = read.rect;
    this.crop.width = this.crop.width; // drop pixels
    if (!obs.checker.valid || obs.fit < FIT_MIN) return 'The board in that image could not be read reliably.';
    if (obs.uncertain > 6) return `Too many squares in that image are unclear (${obs.uncertain}). Try a sharper screenshot without arrows or menus over the board.`;
    return { rect, obs };
  }
}
