// Thin, robust UCI wrapper around the Stockfish WebAssembly worker.
// Every search is a request; a newer request cancels the older one with
// "stop" and waits for its "bestmove" before starting, so the engine never
// gets out of sync with the board.

export interface PvLine {
  multipv: number;
  depth: number;
  /** centipawns from White's point of view (null if mate) */
  cp: number | null;
  /** mate in N from White's point of view: >0 White mates, <0 Black mates */
  mate: number | null;
  pv: string[];
}

export interface SearchInfo {
  depth: number;
  lines: PvLine[];
  nodes: number;
  nps: number;
  time: number;
}

export interface SearchResult extends SearchInfo {
  bestmove: string | null;
}

interface Req {
  fen: string;
  go: string;
  multipv: number;
  options: [string, string][];
  onInfo?: (i: SearchInfo) => void;
  resolve: (r: SearchResult | null) => void;
  cancelled: boolean;
  whiteToMove: boolean;
  lines: Map<number, PvLine>;
  depth: number;
  nodes: number;
  nps: number;
  time: number;
  lastEmit: number;
}

export interface EngineOptions {
  threads?: number;
  hash?: number;
}

export interface SpinOption { min: number; max: number; def: number }

export class Engine {
  readonly threads: number;
  name = 'Stockfish';
  ready: Promise<void>;
  failed = false;
  spin: Record<string, SpinOption> = {};

  private w: Worker;
  private initDone = false;
  private cur: Req | null = null;
  private pending: Req | null = null;
  private mpv = 1;
  private needNewGame = false;
  private optCache = new Map<string, string>();
  private hash: number;
  private resolveReady!: () => void;
  private rejectReady!: (e: unknown) => void;

  constructor(base: string, opts: EngineOptions = {}) {
    this.threads = Math.max(1, opts.threads ?? 1);
    this.hash = opts.hash ?? 32;
    const file = this.threads > 1 ? 'stockfish-19-lite.js' : 'stockfish-19-lite-single.js';
    this.ready = new Promise((res, rej) => {
      this.resolveReady = res;
      this.rejectReady = rej;
    });
    this.ready.catch(() => {});
    this.w = new Worker(base + 'engine/' + file);
    this.w.onmessage = (e: MessageEvent) => {
      const data = String(e.data);
      for (const line of data.split('\n')) if (line) this.onLine(line);
    };
    this.w.onerror = (e) => {
      this.failed = true;
      this.rejectReady(e);
    };
    this.send('uci');
  }

  private send(cmd: string) {
    this.w.postMessage(cmd);
  }

  /** Start a search. Resolves with the final result, or null if superseded. */
  search(
    fen: string,
    go: string,
    multipv: number,
    onInfo?: (i: SearchInfo) => void,
    options: [string, string][] = [],
  ): Promise<SearchResult | null> {
    return new Promise((resolve) => {
      const req: Req = {
        fen, go, multipv, options, onInfo, resolve,
        cancelled: false,
        whiteToMove: fen.split(' ')[1] !== 'b',
        lines: new Map(), depth: 0, nodes: 0, nps: 0, time: 0, lastEmit: 0,
      };
      if (this.pending) this.pending.resolve(null);
      this.pending = req;
      if (!this.initDone) return;
      if (this.cur) {
        if (!this.cur.cancelled) {
          this.cur.cancelled = true;
          this.send('stop');
        }
      } else {
        this.startPending();
      }
    });
  }

  /** Cancel whatever is running or queued. */
  cancel() {
    if (this.pending) {
      this.pending.resolve(null);
      this.pending = null;
    }
    if (this.cur && !this.cur.cancelled) {
      this.cur.cancelled = true;
      this.send('stop');
    }
  }

  /** Clear the hash table before the next search (new game / re-analysis). */
  newGame() {
    this.needNewGame = true;
  }

  terminate() {
    this.cancel();
    this.w.terminate();
  }

  private startPending() {
    const req = this.pending;
    if (!req) return;
    this.pending = null;
    this.cur = req;
    if (this.needNewGame) {
      this.send('ucinewgame');
      this.needNewGame = false;
    }
    if (req.multipv !== this.mpv) {
      this.send(`setoption name MultiPV value ${req.multipv}`);
      this.mpv = req.multipv;
    }
    for (const [k, v] of req.options) {
      if (this.optCache.get(k) !== v) {
        this.send(`setoption name ${k} value ${v}`);
        this.optCache.set(k, v);
      }
    }
    this.send(`position fen ${req.fen}`);
    this.send(`go ${req.go}`);
  }

  private onLine(line: string) {
    if (line.startsWith('info ')) {
      if (this.cur) this.parseInfo(this.cur, line);
      return;
    }
    if (line.startsWith('bestmove')) {
      const req = this.cur;
      this.cur = null;
      if (req) {
        if (req.cancelled) req.resolve(null);
        else {
          const bm = line.split(/\s+/)[1];
          const res = this.snapshot(req) as SearchResult;
          res.bestmove = bm && bm !== '(none)' ? bm : null;
          req.resolve(res);
        }
      }
      this.startPending();
      return;
    }
    if (line.startsWith('id name ')) {
      this.name = line.slice(8).trim();
      return;
    }
    if (line.startsWith('option name ')) {
      const m = /^option name (.+?) type spin default (-?\d+) min (-?\d+) max (-?\d+)/.exec(line);
      if (m) this.spin[m[1]] = { def: +m[2], min: +m[3], max: +m[4] };
      return;
    }
    if (line === 'uciok') {
      if (this.threads > 1) this.send(`setoption name Threads value ${this.threads}`);
      this.send(`setoption name Hash value ${this.hash}`);
      this.send('isready');
      return;
    }
    if (line === 'readyok' && !this.initDone) {
      this.initDone = true;
      this.resolveReady();
      this.startPending();
    }
  }

  private parseInfo(req: Req, line: string) {
    const t = line.split(' ');
    const pvAt = t.indexOf('pv');
    if (pvAt < 0) return;
    if (t.includes('lowerbound') || t.includes('upperbound')) return;
    let depth = 0, multipv = 1, cp: number | null = null, mate: number | null = null;
    for (let i = 1; i < pvAt; i++) {
      switch (t[i]) {
        case 'depth': depth = +t[++i]; break;
        case 'multipv': multipv = +t[++i]; break;
        case 'nodes': req.nodes = +t[++i]; break;
        case 'nps': req.nps = +t[++i]; break;
        case 'time': req.time = +t[++i]; break;
        case 'score':
          if (t[i + 1] === 'cp') cp = +t[i + 2];
          else if (t[i + 1] === 'mate') mate = +t[i + 2];
          i += 2;
          break;
      }
    }
    const pv = t.slice(pvAt + 1).filter(Boolean);
    if (!pv.length) return;
    const sign = req.whiteToMove ? 1 : -1;
    if (cp !== null) cp *= sign;
    if (mate !== null) mate *= sign;
    req.lines.set(multipv, { multipv, depth, cp, mate, pv });
    // drop stale lower lines if MultiPV shrank
    for (const k of req.lines.keys()) if (k > req.multipv) req.lines.delete(k);
    const newDepth = multipv === 1 && depth > req.depth;
    if (multipv === 1) req.depth = Math.max(req.depth, depth);
    const now = performance.now();
    if (req.onInfo && !req.cancelled && (newDepth || now - req.lastEmit > 120)) {
      req.lastEmit = now;
      req.onInfo(this.snapshot(req));
    }
  }

  private snapshot(req: Req): SearchInfo {
    // While a new depth is being searched, lower MultiPV slots can still hold the
    // previous iteration's moves; never show the same first move twice.
    const seen = new Set<string>();
    const lines = [...req.lines.values()]
      .sort((a, b) => a.multipv - b.multipv)
      .filter((l) => !seen.has(l.pv[0]) && !!seen.add(l.pv[0]));
    return { depth: req.depth, lines, nodes: req.nodes, nps: req.nps, time: req.time };
  }
}
