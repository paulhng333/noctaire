// Live Board Recognition: screen capture -> board detection -> square reading ->
// move inference from legal moves only. Nothing leaves the device; frames live
// only in memory: the current one, and the board as it last matched the game here.
import { labelPieces, type Item } from './pieces';
import { Chess, type Color, type Move, type PieceSymbol, type Square } from 'chess.js';
import {
  analyzeBoard, replaced, snapGrid, classify, detectBoard, OWN_MARK, silDist, silsFromBase64, splits, splitBetween, isLighter, withSplit, colourGap, CROP,
  type BoardObs, type Img, type PType, type Rect, type Ref, type RGB, type Split,
} from './vision';

export type Cell = { type: PieceSymbol; color: Color } | null;
type MoveLike = { from: Square; to: Square; promotion?: PieceSymbol };

export interface LiveHost {
  base: string;
  game(): Chess; // position at the end of the current line (a fresh copy)
  detectedAtEnd(): number; // so many moves at the end of the line were read from the screen
  applyDetected(moves: MoveLike[]): void;
  undoLast(n: number): void;
  startFrom(fen: string, orientation: Color): void;
  confirm(cells: Cell[], turn: Color, uncertain: number[], done: (r: { fen: string; rotated: boolean } | null) => void): void;
  askPromotion(to: Square, color: Color): Promise<PieceSymbol | null>;
  dismiss(): void; // close whatever Live is still asking: sharing has ended, or the question is out of date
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

/** What this position looks like on screen: 'w', 'b' or '.' for each square, from the top left on. */
export function keyOf(fen: string, orient: Color): string {
  const s = fen.split(' ')[0].replace(/./g, (c) => (c === '/' ? '' : c < 'A' ? '.'.repeat(+c) : c < 'a' ? 'w' : 'b'));
  return orient === 'w' ? s : [...s].reverse().join('');
}

/** The pieces of this position as on screen: a letter or '.' for each square, from the top left on. */
const lettersOf = (fen: string, orient: Color) => {
  const s = fen.split(' ')[0].replace(/[/\d]/g, (c) => (c === '/' ? '' : '.'.repeat(+c)));
  return orient === 'w' ? s : [...s].reverse().join('');
};

/** A legal move and the position after it. */
type Step = MoveLike & { fen: string };
/**
 * Moves that lead from one position to another. `against`: what speaks against them, 100 for each look at
 * the screen that they don't explain, and 1 for a look that they explain with a piece in the air.
 * `air`: the next piece was off its square when last looked at; `held`: and that was no legal move.
 * `unsure`: other moves to the same position explain everything just as well.
 * `unseen`: squares that these moves change were hidden; this is what the board looked like before.
 */
type Way = { from: string; to: string; moves: Step[]; against: number; air?: boolean; held?: boolean; unsure?: boolean; unseen?: string };
const known = new Map<string, Step[]>();
/** The legal moves in a position. Listing them takes a few milliseconds, and the same positions come up again and again. */
function movesIn(fen: string): Step[] {
  let steps = known.get(fen);
  if (!steps) {
    steps = new Chess(fen).moves({ verbose: true }).map((m) => ({ from: m.from, to: m.to, promotion: m.promotion, fen: m.after }))
      .sort((a, b) => +(b.promotion === 'q') - +(a.promotion === 'q')); // (a pawn becomes a queen rather than anything else)
    if (known.size >= 200) known.clear();
    known.set(fen, steps);
  }
  return steps;
}

/** Could what is seen be this position? (`obs`: 64 characters as in BoardObs; '*' see LiveRecognizer.seen) */
const fits = (expected: string, obs: string) => {
  for (let i = 0; i < 64; i++) if (obs[i] !== '?' && obs[i] !== '*' && obs[i] !== expected[i]) return false;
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
  for (let i = 0; i < 64; i++) if (before[i] !== after[i] && (obs[i] === '?' || (obs[i] === '*' && after[i] === '.'))) return false;
  return true;
};
/** On so many squares, what is clearly seen isn't what this position shows there. One move changes four at most (castling). */
const differences = (expected: string, obs: string) => {
  let n = 0;
  for (let i = 0; i < 64; i++) if (obs[i] !== '?' && obs[i] !== '*' && obs[i] !== expected[i]) n++;
  return n;
};
/** One side has left a square and is on another instead, or may have: otherwise it hasn't just made a move. */
const moved = (before: string, obs: string, side: string) => {
  let left = false, came = false;
  for (let i = 0; i < 64; i++) {
    if (before[i] === side) left ||= obs[i] === '.' || obs[i] === '?';
    else came ||= obs[i] === side || obs[i] === '?' || obs[i] === '*';
  }
  return left && came;
};
/**
 * Nothing has changed but that one piece of this side has left its square: it is held in the air, or over
 * any other square. Returns the index of the square it has left (that may be hidden just now), or -1.
 */
const inTheAir = (before: string, obs: string, side: string) => {
  let from = -1, over = 0, hidden = -1;
  for (let i = 0; i < 64; i++) {
    if (obs[i] === before[i] || obs[i] === '*') continue;
    if (obs[i] === '?') { if (before[i] === side) hidden = i; }
    else if (from < 0 && before[i] === side && obs[i] === '.') from = i;
    else if (obs[i] === side) over++;
    else return -1;
  }
  return over > 1 ? -1 : from < 0 && over ? hidden : from;
};
const lineOf = (moves: MoveLike[], pieces = false) => moves.map((m) => m.from + m.to + (pieces && m.promotion ? m.promotion : '')).join();
const turnIn = (fen: string) => fen.split(' ')[1] as Color;
/** The same position with the other side to move; null if there can be no such position. */
const otherTurn = (fen: string) => {
  const parts = fen.split(' ');
  parts[1] = parts[1] === 'w' ? 'b' : 'w';
  parts[3] = '-';
  try { return new Chess(parts.join(' ')).fen(); } catch { return null; }
};
const screenToIdx = (i: number, orient: Color) => (orient === 'w' ? i : 63 - i); // -> a8..h1 index
const squareToIdx = (q: Square) => 'abcdefgh'.indexOf(q[0]) + 8 * (8 - +q[1]);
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

/**
 * A worker that answers after the time it is sent. The browser slows down the timers of a page in
 * the background, and there Noctaire is while the game goes on in another tab. Null: none to be had.
 */
function newClock(): Worker | null {
  const url = URL.createObjectURL(new Blob(['onmessage = (e) => setTimeout(() => postMessage(0), e.data)'], { type: 'text/javascript' }));
  try { return new Worker(url); } catch { return null; } finally { URL.revokeObjectURL(url); }
}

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

/** The shaded squares of our own boards, light ones and dark ones: a path on a board of 8 x 8, and how dark. */
const SHADED = [0.015, 0.025].map((alpha, shade) => ({ alpha, path: [...OWN_MARK].map((m, i) => (m === '1' && (((i >> 3) + i) & 1) === shade ? `M${i & 7} ${i >> 3}h1v1h-1z` : '')).join('') }));
/** Give our own boards the faint pattern by which Live can tell them from the game's, or take it off again. */
function markOwn(on: boolean) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">${SHADED.map((q) => `<path d="${q.path}" fill-opacity="${q.alpha}"/>`).join('')}</svg>`;
  document.documentElement.style.setProperty('--own-mark', on ? `url("data:image/svg+xml,${encodeURIComponent(svg)}")` : 'none');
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
  private clock: Worker | null = null;
  private refs: Ref[] = [];
  private learned: Ref[] = []; // this board's own pieces, once we know them
  private learnedForSure = false; // from the starting position, not from a position confirmed by hand
  private split: Split | undefined; // how the two sides differ on this board, once known
  private stable = { key: '', count: 0 };
  private handledKey = '';
  private missed = ''; // the game here when the screen didn't fit it
  private synced: Img | null = null; // the board on screen when it was last the same as here
  private passed: { key: string; look: string; times: number }[] = []; // what it has shown since then
  private asking: { line: string } | null = null; // the promotion that a question is open about: the moves up to it
  private invalid = 0;
  private lastDetect = 0;
  private lastRefine = 0;
  private turnGuessed = false;
  private reread = false;
  private established = false;
  private busy = false;
  private tickTimes: number[] = [];
  private manual: Rect | null = null;
  private home: Rect | null = null; // where the game was to be seen when the screen was last the same as here
  private ownOnly = false; // the last search found no other board than Noctaire's own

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
    this.clock = newClock();
    if (this.clock) {
      this.clock.onmessage = this.loop;
      this.clock.onerror = () => { this.clock = null; this.loop(); }; // not allowed here: the page's own timer has to do
    }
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
    this.clock?.terminate();
    this.clock = null;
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
    this.synced = null;
    this.rect = null;
    this.manual = null;
    this.asking = null;
    this.host.dismiss();
    this.set('off', msg);
  }

  /** Forget the board location and look again. */
  redetect() {
    this.rect = null;
    this.home = null;
    this.manual = null;
    this.lastDetect = 0;
    this.handledKey = '';
    this.set('searching', 'Looking for a chessboard…');
  }

  /** Read the whole position again from the screen. With `check`, any doubt is shown to the user. */
  resync(check = true) {
    this.dropQuestion();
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
    const found = this.detectIn(sel, 0.08, null);
    const { obs, rect } = found ? this.readAt(this.video, found) : this.settle(this.video, sel);
    if (!obs.checker.valid || obs.fit < FIT_MIN || obs.own) {
      this.message = obs.own ? 'That is Noctaire’s own board. Drag a square around the board of the game.'
        : 'That area doesn’t look like a chessboard. Drag a square around the whole board.';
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
    this.home = null;
    this.established = false;
    this.handledKey = '';
    this.missed = '';
    this.synced = null;
    this.passed = [];
    this.stable = { key: '', count: 0 };
    this.detected = [];
    this.split = undefined;
    this.invalid = 0;
  }

  private get notFound() {
    const own = 'Only Noctaire’s own board can be seen on the shared screen.';
    if (this.established) return (this.ownOnly ? own : 'The board can’t be seen right now.') + ' Live goes on as soon as the game is visible again.';
    return this.ownOnly
      ? own + ' Put the game next to it, or share just the window or tab with the game.'
      : 'No chessboard found yet. Make sure the whole board is visible, or drag a square around it in the preview.';
  }

  private set(s: LiveStatus, msg: string) {
    if ((s === 'off') !== (this.status === 'off')) markOwn(s !== 'off');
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
    if (this.clock) this.clock.postMessage(TICK_MS);
    else this.timer = window.setTimeout(this.loop, TICK_MS);
  };

  /** The picture or a part of it, at most `maxW` wide and high; `k` pixels of the picture are one here. */
  private frame(maxW: number, region?: Rect): { img: Img; x: number; y: number; k: number } {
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
    return { img: g.getImageData(0, 0, this.work.width, this.work.height), x: sx, y: sy, k: 1 / scale };
  }

  /** Detect a board within a region of the video (or the whole frame), rather the one at `last` than another. Returns video coordinates. */
  private detectIn(region: Rect | null, pad = 0, last = this.home ?? this.rect): Rect | null {
    const look = (maxW: number, reg?: Rect): { rect: Rect; k: number } | null => {
      const { img, x, y, k } = this.frame(maxW, reg);
      const board = detectBoard(img, last && { x: (last.x - x) / k, y: (last.y - y) / k, size: last.size / k }), r = !board?.own && board?.rect;
      this.ownOnly = !!board?.own;
      return r ? { rect: { x: x + r.x * k, y: y + r.y * k, size: r.size * k }, k } : null;
    };
    const around = (r: Rect, by: number): Rect => ({ x: r.x - r.size * by, y: r.y - r.size * by, size: r.size * (1 + 2 * by) });
    const found = look(1280, region ? around(region, pad) : undefined);
    if (!found) return null;
    // refine at higher resolution around the board
    const finer = !region && found.k > 1.05 && look(1400, around(found.rect, 0.06));
    if (this.ownOnly) return null; // (only now its pattern could be seen)
    return finer && Math.abs(finer.rect.size - found.rect.size) < found.rect.size * 0.06 ? finer.rect : found.rect;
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
        this.set('searching', this.notFound);
        return;
      }
      this.rect = r;
      this.invalid = 0;
      this.lastRefine = now;
      if (!this.established) this.set('reading', 'Board found. Reading the position…');
    }
    const obs = this.read(this.rect);
    this.lastObs = obs;
    if (!obs.checker.valid || obs.fit < FIT_MIN || obs.own) {
      // it moved further than we can follow: look for it right away
      if (now - this.lastDetect > 400) {
        this.lastDetect = now;
        const r = this.manual ? this.detectIn(this.manual, 0.3) : this.detectIn(null);
        if (r) { this.rect = r; this.stable = { key: '', count: 0 }; if (++this.invalid < 8) return; }
      }
      if (++this.invalid >= 3) {
        this.rect = this.manual; // (another board is no substitute for the one chosen by hand)
        this.confidence = 0;
        if (this.established) this.handledKey = ''; // once it is back, say so even if nothing has changed
        this.set('searching', this.manual
          ? 'The board you chose can’t be seen. If it isn’t just covered, drag a square around it again or press “Find board again”.'
          : this.notFound);
      }
      return;
    }
    this.invalid = 0;
    if (this.manual) this.manual = this.rect; // it may scroll a little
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
    const before = this.passed[this.passed.length - 1];
    if (before?.key === obs.chars) before.times++;
    else if (this.established && obs.chars !== this.handledKey && obs.uncertain <= 6 && this.passed.length < 80) this.passed.push({ key: obs.chars, look: this.seen(obs), times: 1 });
    if (this.stable.count < STABLE_TICKS) {
      this.host.onStatus();
      return;
    }
    // (the same picture is looked at again if it didn't fit and the game here has changed since)
    if (obs.chars === this.handledKey && (!this.missed || this.missed === this.host.game().fen())) {
      if (!this.missed && !this.asking) this.passed = []; // a piece was lifted and put back
      this.host.onStatus();
      return;
    }
    this.handle(obs);
  }

  // ------------------------------------------------------------ decisions
  /** The game here has caught up with the screen: with all that was seen, or with the first `looks` of it. */
  private inStep(obs: BoardObs, looks = this.passed.length) {
    this.synced = obs.img;
    this.home = this.rect;
    this.passed = this.passed.slice(looks);
  }

  /**
   * What is on each square, with '*' for a piece under an arrow that wasn't there when the screen was
   * last the same as here. Which side it is on can't be told for sure, but a move must have ended there.
   */
  private seen(obs: BoardObs): string {
    return [...obs.chars].map((ch, i) => (ch === '?' && obs.squares[i].veiled && this.synced && replaced(this.synced, obs, i) ? '*' : ch)).join('');
  }

  private handle(obs: BoardObs) {
    const key = obs.chars;
    this.missed = '';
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
    const fen = g.fen(), cur = keyOf(fen, this.orientation);
    if (fits(cur, key)) {
      this.handledKey = key;
      this.inStep(obs);
      this.dropQuestion(); // the promotion was taken back
      this.set('tracking', obs.uncertain ? 'In sync (a few squares are unclear).' : 'In sync with the screen.');
      return;
    }
    const seen = this.seen(obs);
    // 1) the last detected move was taken back, or the last two (against a bot its reply goes, too).
    // Two pieces that both go straight back within one look are no new moves.
    const undoable = this.host.detectedAtEnd();
    const takeBack = (n: number) => {
      this.dropQuestion();
      this.host.undoLast(n);
      this.detected.splice(0, n);
      this.handledKey = key;
      this.inStep(obs);
    };
    const earlier = this.host.game();
    for (let n = 1; n <= Math.min(2, undoable); n++) {
      earlier.undo();
      const before = keyOf(earlier.fen(), this.orientation);
      if (!fits(before, key) || !evidence(cur, before, seen)) continue;
      takeBack(n);
      this.set('tracking', n === 1 ? 'The last move was taken back on screen.' : 'The last two moves were taken back on screen.');
      return;
    }
    // 2) legal moves explain the change. Maybe the last one here wasn't a move yet, but the piece was only
    // held there before it was put down on another square; and maybe the wrong side was thought to be to move.
    const last = undoable ? this.host.game().undo() : null;
    const flipped = this.turnGuessed ? otherTurn(fen) : null;
    const ways = this.follow(fen, last, flipped, obs, seen);
    const way = ways === 'open' ? null : ways[0];
    if (way && way.moves.length && !way.held && !way.unseen) {
      const lines = (ways as Way[]).map((w) => w.moves);
      if (this.asking && lineOf(lines[0]).startsWith(this.asking.line)) { this.handledKey = key; return; } // already being asked
      this.dropQuestion();
      if (way.from === last?.before) takeBack(1);
      if (way.from === flipped) this.host.startFrom(flipped, this.orientation);
      void this.accept(lines, obs, way.unsure ? 'Caught up. The position is right, but the moves before were too quick to be sure of each one.'
        : way.from === flipped ? 'Side to move corrected from the screen.' : '');
      return;
    }
    this.handledKey = key;
    this.missed = fen;
    if (way?.held) {
      this.set('tracking', 'A piece is on its way.');
      return;
    }
    if (way || ways === 'open') {
      this.set('uncertain', /[?*]/.test(seen)
        ? 'A piece has moved, but an arrow or something else hides where to. Waiting for a clearer view.'
        : 'That was too quick to follow: there is more than one way it could have gone. The next move will tell.');
      return;
    }
    const tried = g.history().length > 0 && !undoable; // moves made here by hand
    this.set('desync', tried
      ? 'What’s on screen doesn’t follow from the moves you tried here. Undo them to go on, or use “Read position again”.'
      : 'What’s on screen is not one legal move away from the analysis board. Nothing was changed. Use “Read position again” to resync.');
  }

  /** The promotion that is being asked about isn't on screen any more. */
  private dropQuestion() {
    if (!this.asking) return;
    this.asking = null;
    this.host.dismiss();
  }

  /** The legal moves that turn this position into one that could be what is seen. */
  private explain(fen: string, obs: string): Step[] {
    const before = keyOf(fen, this.orientation);
    if (differences(before, obs) > 4 || !moved(before, obs, turnIn(fen))) return [];
    return movesIn(fen).filter((m) => fits(keyOf(m.fen, this.orientation), obs));
  }

  /**
   * The same for two moves, one of each side, or for one and a piece that is in the air for the next.
   * `from`: where the second piece comes from.
   */
  private explain2(fen: string, obs: string): { moves: Step[]; from: Square; held: boolean }[] {
    const side = turnIn(fen), other = side === 'w' ? 'b' : 'w';
    const at = (q: Square) => obs[screenToIdx(squareToIdx(q), this.orientation)];
    if (differences(keyOf(fen, this.orientation), obs) > 8) return [];
    return movesIn(fen).flatMap((m1) => {
      // that piece is still there, or it isn't where it would have gone (only a pawn can be taken without a piece in its place)
      if (at(m1.from) === side || (at(m1.to) === '.' && m1.fen.split(' ')[3] === '-')) return [];
      const between = keyOf(m1.fen, this.orientation);
      if (differences(between, obs) > 4) return [];
      const two = !moved(between, obs, other) ? [] : movesIn(m1.fen)
        .filter((m2) => fits(keyOf(m2.fen, this.orientation), obs)).map((m2) => ({ moves: [m1, m2], from: m2.from, held: false }));
      const lifted = inTheAir(between, obs, other);
      return lifted < 0 ? two : [...two, { moves: [m1], from: idxToSquare(screenToIdx(lifted, this.orientation)), held: !two.length }];
    });
  }

  /**
   * The way that leads to what is seen now and agrees best with everything seen since the screen was
   * last the same as here. Positions may be missing in between, and what is seen may be no position,
   * but a piece on its way. If a pawn can have become one of several pieces, there is a way for each.
   * Empty if there is none, 'open' if it could be one of several positions.
   * It goes on from this position, or from the one before the last move or with the other side to move.
   */
  private follow(fen: string, before: Move | null, flipped: string | null, obs: BoardObs, seen: string): Way[] | 'open' {
    const looks = this.passed[this.passed.length - 1]?.key === obs.chars ? this.passed : [...this.passed, { look: seen, times: 1 }];
    const start = (from: string, against: number): Way => ({ from, to: from, moves: [], against });
    let ways = [start(fen, 0)];
    if (flipped) ways.push(start(flipped, 100));
    if (before) {
      // a piece that has been seen there for so long was most likely put down, unless it has left that square since;
      // or unless it is a king that may castle: then the rook may be there now
      const at = screenToIdx(squareToIdx(before.to), this.orientation), file = (q: Square) => q.charCodeAt(0);
      const castles = before.piece === 'k' && movesIn(before.before).some((m) => m.from === before.from && file(m.to) === 2 * file(before.to) - file(m.from));
      ways.push(start(before.before, castles || looks.some(({ look }) => look[at] === '.') ? 0 : 100));
    }
    for (const { look, times } of looks) {
      const next = new Map<string, Way>();
      // (two ways to the same position: a piece that slides past a square looks as if it had stopped there, so fewer moves are likelier)
      const cost = (w: Way) => w.against + 2 * w.moves.length;
      const add = (w: Way) => {
        const place = w.to.split(' ', 2).join(), other = next.get(place);
        const worse = other ? cost(w) - cost(other) || w.moves.length - other.moves.length : -1;
        if (worse < 0) next.set(place, w);
        else if (!worse && lineOf(w.moves, true) !== lineOf(other!.moves, true)) next.set(place, { ...other!, unsure: true });
      };
      for (const way of ways) {
        const key = keyOf(way.to, this.orientation), last = way.moves[way.moves.length - 1], since = way.unseen ?? key;
        const go = (steps: Step[], air = false, held = false, against = 0) => {
          // (from the position before the last move it must have been another one, not that one with another piece for a pawn)
          if (way.from === before?.before && !last && steps[0]?.from === before.from && steps[0].to === before.to) return;
          const to = steps.length ? steps[steps.length - 1].fen : way.to;
          const unseen = evidence(since, keyOf(to, this.orientation), look) ? undefined : since;
          add({ ...way, to, air, held, unseen, moves: [...way.moves, ...steps], against: way.against + against + +air });
        };
        const same = fits(key, look), inAir = !same && inTheAir(key, look, turnIn(way.to)) >= 0;
        const one = same ? [] : this.explain(way.to, look);
        if (same || inAir) go([], inAir, inAir && !one.length);
        else add({ ...way, held: false, against: way.against + times * 100 });
        if (same) continue;
        one.forEach((m) => go([m]));
        // (the same piece again, and nothing seen of the answer in between, not even in the air: it may just have passed that square)
        if (!one.length) this.explain2(way.to, look).forEach(({ moves, from, held }) => go(moves, !moves[1], held, from === last?.to && !way.air ? 100 : 0));
      }
      ways = [...next.values()].sort((p, q) => p.against - q.against).slice(0, 24);
    }
    const left = ways.filter((w) => w.held || fits(keyOf(w.to, this.orientation), seen));
    const best = left.filter((w) => w.against === left[0].against);
    const agree = (ways: Way[]) => ways.every((w) => lineOf(w.moves) === lineOf(ways[0].moves));
    if (agree(best)) return best;
    // The same colours on every square, but other pieces (castling, or a king's move and then a rook's)? Their shapes tell.
    const boards = best.map((w) => lettersOf(w.to, this.orientation)), wrong = new Set<string>();
    [...obs.chars].forEach((side, i) => {
      const could = [...new Set(boards.map((b) => b[i]))].filter((c) => c !== '.' && (c < 'a' ? 'w' : 'b') === side);
      const is = could.length > 1 && this.shapeOn(i, could.map((c) => c.toLowerCase() as PieceSymbol), obs);
      if (is) boards.forEach((b) => { if (could.includes(b[i]) && b[i].toLowerCase() !== is) wrong.add(b); });
    });
    const right = best.filter((_, n) => !wrong.has(boards[n]));
    return right.length && agree(right) ? right : 'open';
  }

  /** `lines`: the moves that were made. More than one line if it isn't known yet what a pawn has become. */
  private async accept(lines: Step[][], obs: BoardObs, note = '') {
    const run = this.run, looks = this.passed.length;
    this.handledKey = obs.chars;
    const out: MoveLike[] = [];
    const g = this.host.game();
    for (const [n, { from, to }] of lines[0].entries()) {
      const could = [...new Set(lines.flatMap((moves) => moves[n].promotion ?? []))];
      let promotion: PieceSymbol | null = could[0];
      if (could.length > 1) {
        promotion = this.guessPromotion(to, g.turn(), obs, could);
        if (!promotion) {
          this.set('uncertain', 'A pawn promoted — which piece did it become?');
          const ask = (this.asking = { line: lineOf(lines[0].slice(0, n + 1)) });
          promotion = await this.host.askPromotion(to, g.turn());
          if (this.asking !== ask) return; // sharing has ended, or the question is out of date
          this.asking = null;
          this.handledKey = ''; // the game may have gone on in the meantime
          if (!promotion) {
            this.set('uncertain', 'Promotion not confirmed. Nothing was changed.');
            return;
          }
        }
        lines = lines.filter((moves) => moves[n].promotion === promotion);
      }
      const mv = g.move({ from, to, promotion: promotion ?? undefined });
      out.push({ from: mv.from, to: mv.to, promotion: mv.promotion });
      this.detected.unshift({ san: mv.san, color: mv.color, at: Date.now() });
      if (!lines.length) break; // with this piece it must have gone on in another way: look again from here
    }
    this.detected = this.detected.slice(0, 12);
    this.turnGuessed = false;
    this.host.applyDetected(out);
    if (run !== this.run) return; // that move ended the game, and with it the sharing
    this.inStep(obs, looks);
    this.set('tracking', note || `Detected ${this.detected[0].san}.`);
  }

  private guessPromotion(to: Square, color: Color, obs: BoardObs, could: PieceSymbol[]): PieceSymbol | null {
    const i = screenToIdx(squareToIdx(to), this.orientation);
    return obs.chars[i] === color ? this.shapeOn(i, could, obs) : null; // (it may have been taken already)
  }

  /** Which of these pieces is on this square of the screen? Null unless the shapes learned from this very set make it clear. */
  private shapeOn(i: number, could: PieceSymbol[], obs: BoardObs): PieceSymbol | null {
    const { sil, body } = obs.squares[i];
    if (!sil || !body) return null;
    const [first, second] = classify(sil, [...this.learned, ...this.refs]).filter((r) => could.includes(r.type as PieceSymbol));
    return second && first.d < second.d * 0.7 && this.learned.some((l) => l.type === first.type) ? first.type as PieceSymbol : null;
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
        const own = keyOf(g.fen(), o);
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
    // (when all pieces of one side are under an arrow, their colour has to be guessed, too)
    const tries = [...splits(obs.squares), ...(obs.squares.some((s) => s.veiled) ? splits(obs.squares, true) : [])].map((split) => {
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
      items.push({ sil: s.sil, color: s.lum > obs.split.at ? 'w' : 'b', body: s.body, j, veiled: !!s.veiled });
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
    this.inStep(obs);
    const start = fen === START_FEN;
    if (start || !this.learnedForSure) {
      this.learned = [];
      this.learnedForSure = start;
      for (let i = 0; i < 64; i++) {
        const j = screenToIdx(i, this.orientation);
        const p = b[j >> 3][j & 7];
        const s = obs.squares[i];
        if (p && s.body && s.sil) this.learned.push({ type: p.type as PType, sil: s.sil, weight: 1.25, set: 'learned' });
      }
    }
    // the screen may show a position that differs from what we set (e.g. if the user edited)
    if (!fits(keyOf(g.fen(), this.orientation), obs.chars)) this.handledKey = '';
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
      // if the whole screen is shared, this small picture of the game's board is on it, too
      g.setTransform(this.rect.size * k / 8, 0, 0, this.rect.size * k / 8, this.rect.x * k, this.rect.y * k);
      for (const { alpha, path } of SHADED) {
        g.fillStyle = `rgba(0,0,0,${alpha})`;
        g.fill(new Path2D(path));
      }
      g.resetTransform();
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
