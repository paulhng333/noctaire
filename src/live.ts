// Live Board Recognition: screen capture -> board detection -> square reading ->
// move inference from legal moves only. Nothing leaves the device; frames live
// only in memory and are dropped as soon as the next one arrives.
import { Chess, type Color, type Move, type PieceSymbol, type Square } from 'chess.js';
import {
  analyzeBoard, classify, detectBoard, silFromAlpha, CROP,
  type BoardObs, type Img, type PType, type Rect, type Ref,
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
  onStatus(): void;
}

export type LiveStatus = 'off' | 'starting' | 'searching' | 'reading' | 'confirm' | 'tracking' | 'uncertain' | 'desync';

const STABLE_TICKS = 3; // frames that must agree before a change is accepted (handles animations)
const TICK_MS = 200;
const START_W = 'b'.repeat(16) + '.'.repeat(32) + 'w'.repeat(16);
const START_B = 'w'.repeat(16) + '.'.repeat(32) + 'b'.repeat(16);
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const REF_SETS = ['cburnett', 'merida', 'chessnut', 'mpchess'];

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
/** every square that the move changes must be clearly seen on screen */
const evidence = (before: string, after: string, obs: string) => {
  for (let i = 0; i < 64; i++) if (before[i] !== after[i] && obs[i] === '?') return false;
  return true;
};
const screenToIdx = (i: number, orient: Color) => (orient === 'w' ? i : 63 - i); // -> a8..h1 index
const idxToSquare = (j: number) => ('abcdefgh'[j & 7] + (8 - (j >> 3))) as Square;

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
  private video: HTMLVideoElement;
  private work = document.createElement('canvas');
  private crop = document.createElement('canvas');
  private timer = 0;
  private refs: Ref[] = [];
  private learned: Ref[] = [];
  private threshold: number | undefined;
  private stable = { key: '', count: 0 };
  private handledKey = '';
  private invalid = 0;
  private lastDetect = 0;
  private lastRefine = 0;
  private turnGuessed = false;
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

  // ------------------------------------------------------------ lifecycle
  async start(): Promise<void> {
    if (this.stream) return;
    this.set('starting', 'Waiting for your permission to share a window or screen…');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 10, max: 15 }, cursor: 'never' } as MediaTrackConstraints,
        audio: false,
        // the user chooses; we recommend a window or tab and never our own tab
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
      } as DisplayMediaStreamOptions);
    } catch (e) {
      const denied = e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');
      this.set('off', denied ? 'Screen sharing was cancelled. Nothing was captured.' : 'Screen sharing could not start: ' + String((e as Error).message || e));
      return;
    }
    this.stream = stream;
    const track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => this.stop('Screen sharing ended.'));
    this.video.srcObject = stream;
    try { await this.video.play(); } catch { /* autoplay with muted video is allowed */ }
    await this.ensureRefs();
    this.resetTracking();
    this.set('searching', 'Looking for a chessboard…');
    this.loop();
  }

  stop(msg = 'Screen sharing stopped. Nothing was recorded or kept.') {
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    // drop every pixel we still hold
    for (const c of [this.work, this.crop]) { c.width = c.width; }
    const pg = this.preview.getContext('2d');
    pg?.clearRect(0, 0, this.preview.width, this.preview.height);
    this.learned = [];
    this.lastObs = null;
    this.rect = null;
    this.manual = null;
    this.set('off', msg);
  }

  /** Forget the board location and look again. */
  redetect() {
    this.rect = null;
    this.manual = null;
    this.lastDetect = 0;
    this.set('searching', 'Looking for a chessboard…');
  }

  /** Read the whole position again from the screen (asks for confirmation). */
  resync() {
    this.established = false;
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
    const rect = found ?? sel;
    const obs = this.read(rect);
    if (!obs.checker.valid) {
      this.message = 'That area doesn’t look like a chessboard. Drag a square around the whole board.';
      this.host.onStatus();
      return;
    }
    this.manual = rect;
    this.rect = rect;
    this.invalid = 0;
    this.resync();
  }

  private resetTracking() {
    this.rect = null;
    this.established = false;
    this.handledKey = '';
    this.stable = { key: '', count: 0 };
    this.detected = [];
    this.threshold = undefined;
    this.invalid = 0;
  }

  private set(s: LiveStatus, msg: string) {
    this.status = s;
    this.message = msg;
    this.host.onStatus();
  }

  // ------------------------------------------------------------ references for piece-type suggestions
  private async ensureRefs() {
    if (this.refs.length) return;
    const size = CROP / 8;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const g = cv.getContext('2d', { willReadFrequently: true })!;
    const jobs: Promise<void>[] = [];
    for (const set of REF_SETS) {
      for (const c of ['w', 'b']) for (const t of ['p', 'n', 'b', 'r', 'q', 'k'] as PType[]) {
        const url = `${this.host.base}pieces/${set === 'cburnett' ? '' : 'ref/'}${set}/${c}${t.toUpperCase()}.svg`;
        jobs.push(
          new Promise<void>((res) => {
            const im = new Image();
            im.onload = () => {
              g.clearRect(0, 0, size, size);
              g.drawImage(im, 0, 0, size, size);
              const sil = silFromAlpha(g.getImageData(0, 0, size, size).data, size);
              if (sil) this.refs.push({ type: t, sil, weight: 1 });
              res();
            };
            im.onerror = () => res();
            im.src = url;
          }),
        );
      }
    }
    await Promise.all(jobs);
  }

  // ------------------------------------------------------------ frame processing
  private loop = () => {
    if (!this.stream) return;
    const t0 = performance.now();
    if (!this.busy && this.video.readyState >= 2 && this.video.videoWidth) {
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

  private read(rect: Rect): BoardObs {
    const g = this.crop.getContext('2d', { willReadFrequently: true })!;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.video, rect.x, rect.y, rect.size, rect.size, 0, 0, CROP, CROP);
    return analyzeBoard(g.getImageData(0, 0, CROP, CROP), this.threshold);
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
    if (!obs.checker.valid) {
      if (++this.invalid >= 3) {
        this.rect = this.manual && this.invalid < 6 ? this.manual : null;
        this.confidence = 0;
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
          if (!pick) {
            this.handledKey = '';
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
    if (mode === 'live') {
      // a) standard starting position: unambiguous from colours alone
      if (key === START_W || key === START_B) {
        this.orientation = key === START_W ? 'w' : 'b';
        this.establish(START_FEN, obs, false, mode);
        return;
      }
      // b) the position already on Noctaire's board
      const g = this.host.game();
      for (const o of ['w', 'b'] as Color[]) {
        if (obs.uncertain <= 2 && fits(keyOf(g, o), key)) {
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

  /** Suggested pieces (a8..h1 order) for an observation, with squares that need a human check. */
  buildCells(obs: BoardObs): { cells: Cell[]; orient: Color; uncertain: number[] } {
    const key = obs.chars;
    let wRows = 0, wN = 0, bRows = 0, bN = 0;
    for (let i = 0; i < 64; i++) {
      if (key[i] === 'w') { wRows += i >> 3; wN++; }
      if (key[i] === 'b') { bRows += i >> 3; bN++; }
    }
    const orient: Color = wN && bN && wRows / wN < bRows / bN ? 'b' : 'w';
    const refs = [...this.learned, ...this.refs];
    const cells: Cell[] = Array(64).fill(null);
    const rank: { j: number; color: Color; ranked: { type: PType; d: number }[] }[] = [];
    const uncertain: number[] = [];
    for (let i = 0; i < 64; i++) {
      const s = obs.squares[i];
      const j = screenToIdx(i, orient);
      if (key[i] === '?') uncertain.push(j);
      if (!s.occ || !s.sil) continue;
      const color: Color = s.lum > obs.threshold ? 'w' : 'b';
      const ranked = classify(s.sil, refs);
      rank.push({ j, color, ranked });
      cells[j] = { type: ranked[0].type, color };
      if (ranked.length > 1 && ranked[0].d > ranked[1].d * 0.88) uncertain.push(j);
    }
    // plausibility: one king per side, no pawns on the first/last rank
    for (const color of ['w', 'b'] as Color[]) {
      const mine = rank.filter((r) => r.color === color);
      if (!mine.length) continue;
      const kd = (r: (typeof mine)[0]) => r.ranked.find((x) => x.type === 'k')?.d ?? 9;
      const king = mine.reduce((a, b) => (kd(a) <= kd(b) ? a : b));
      for (const r of mine) {
        if (r === king) { if (cells[r.j]!.type !== 'k') uncertain.push(r.j); cells[r.j] = { type: 'k', color }; continue; }
        if (cells[r.j]!.type === 'k') {
          cells[r.j] = { type: r.ranked.find((x) => x.type !== 'k')!.type, color };
          uncertain.push(r.j);
        }
      }
    }
    for (const r of rank) {
      const back = r.j < 8 || r.j >= 56;
      if (back && cells[r.j]!.type === 'p') {
        cells[r.j] = { type: r.ranked.find((x) => x.type !== 'p' && x.type !== 'k')!.type, color: r.color };
        uncertain.push(r.j);
      }
    }
    return { cells, orient, uncertain: [...new Set(uncertain)] };
  }

  private establish(fen: string | null, obs: BoardObs, guessedTurn: boolean, mode: 'live' | 'image' = 'live') {
    this.host.startFrom(fen ?? '', this.orientation);
    if (mode === 'image') {
      this.set('off', 'Screenshot read and loaded. Stockfish is analysing it on the board.');
      return;
    }
    this.established = true;
    this.turnGuessed = guessedTurn;
    this.handledKey = obs.chars;
    this.threshold = obs.threshold;
    // learn this piece set's shapes from the confirmed position (kept in memory only)
    const g = this.host.game();
    const b = g.board();
    this.learned = [];
    for (let i = 0; i < 64; i++) {
      const j = screenToIdx(i, this.orientation);
      const p = b[j >> 3][j & 7];
      const s = obs.squares[i];
      if (p && s.occ && s.sil) this.learned.push({ type: p.type as PType, sil: s.sil, weight: 1.25 });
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
    if (typeof r === 'string') return r;
    this.identify(r.obs, 'image');
    return null;
  }

  /** Test/diagnostic helper: full read of a still image without any UI. */
  async inspectImage(source: CanvasImageSource & { width: number; height: number }) {
    const r = await this.locate(source);
    if (typeof r === 'string') return { error: r };
    return { rect: r.rect, chars: r.obs.chars, confidence: r.obs.confidence, uncertainCount: r.obs.uncertain, threshold: r.obs.threshold, sq: r.obs.squares.map((q) => [+q.z.toFixed(2), +q.lum.toFixed(2)]), ...this.buildCells(r.obs) };
  }

  private async locate(source: CanvasImageSource & { width: number; height: number }): Promise<string | { rect: Rect; obs: BoardObs }> {
    await this.ensureRefs();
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
    const cg = this.crop.getContext('2d', { willReadFrequently: true })!;
    cg.imageSmoothingQuality = 'high';
    cg.drawImage(source, rect.x, rect.y, rect.size, rect.size, 0, 0, CROP, CROP);
    const obs = analyzeBoard(cg.getImageData(0, 0, CROP, CROP));
    this.crop.width = this.crop.width; // drop pixels
    if (!obs.checker.valid) return 'The board in that image could not be read reliably.';
    if (obs.uncertain > 6) return `Too many squares in that image are unclear (${obs.uncertain}). Try a sharper screenshot without arrows or menus over the board.`;
    return { rect, obs };
  }
}
