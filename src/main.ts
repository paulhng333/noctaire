import { BOT_MAX, BOT_MIN, botLevel, botSearch, clampElo, pickMove } from './bot';
import '@fontsource-variable/inter';
import '@fontsource/instrument-serif';
import './style.css';
import { Chess, validateFen, type Color, type Move, type PieceSymbol, type Square } from 'chess.js';
import { Board, type Arrow } from './board';
import { Engine, type PvLine, type SearchInfo } from './engine';
import { icons } from './icons';
import { LiveRecognizer, screenCaptureSupport, type Cell } from './live';

// ---------------------------------------------------------------- constants
const BASE = import.meta.env.BASE_URL;
const PIECES = BASE + 'pieces/cburnett/';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEPTHS = [12, 16, 20, 24, 30];
const NAMES: Record<PieceSymbol, string> = { p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' };
const SIDE = { w: 'White', b: 'Black' } as const;

export const THEMES = [
  { id: 'midnight', name: 'Midnight' },
  { id: 'walnut', name: 'Walnut' },
  { id: 'sage', name: 'Sage' },
  { id: 'marble', name: 'Marble' },
  { id: 'ocean', name: 'Ocean' },
  { id: 'rosewood', name: 'Rosewood' },
];

type Mode = 'analyze' | 'play' | 'live';
interface Settings {
  theme: string;
  depth: number;
  lines: number;
  arrows: boolean;
  coords: boolean;
  evalbar: boolean;
  mode: Mode;
  side: Color;
  elo: number;
  hints: boolean;
}
const DEFAULTS: Settings = {
  theme: 'midnight', depth: 20, lines: 3, arrows: true, coords: true, evalbar: true,
  mode: 'analyze', side: 'w', elo: 1000, hints: true,
};

// ---------------------------------------------------------------- storage
const store = {
  get<T>(k: string): T | null {
    try {
      const v = localStorage.getItem('noctaire.' + k);
      return v ? (JSON.parse(v) as T) : null;
    } catch {
      return null;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem('noctaire.' + k, JSON.stringify(v));
    } catch { /* private mode / quota: settings simply won't persist */ }
  },
};

const settings: Settings = { ...DEFAULTS, ...(store.get<Partial<Settings>>('settings') ?? {}) };
if (!DEPTHS.includes(settings.depth)) settings.depth = DEFAULTS.depth;
if (!['analyze', 'play', 'live'].includes(settings.mode)) settings.mode = 'analyze';
settings.elo = clampElo(settings.elo);
const saveSettings = () => store.set('settings', settings);

// ---------------------------------------------------------------- dom helpers
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

document.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
  el.insertAdjacentHTML('afterbegin', icons[el.dataset.icon as keyof typeof icons] ?? '');
});

let toastTimer = 0;
function toast(msg: string) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('show'), 1800);
}

// ---------------------------------------------------------------- game state
let startFen = START;
let line: Move[] = [];
let ply = 0;
let game = new Chess();
// Live, a game between people: Noctaire only follows along. No engine runs and nothing about the
// position is shown until that game is over, also when sharing ends or the page is reloaded before.
let sharingPerson = false; // such a game is being shared right now
let followed = false; // the game on the board was read from there and isn't over
const watching = () => sharingPerson || followed;

function replay(upTo: number) {
  const g = new Chess(startFen);
  for (let i = 0; i < upTo; i++) g.move({ from: line[i].from, to: line[i].to, promotion: line[i].promotion });
  return g;
}

function persistGame() {
  store.set('game', { startFen, moves: line.map((m) => m.lan), ply, followed });
}

function restoreGame() {
  const s = store.get<{ startFen: string; moves: string[]; ply: number; followed?: boolean }>('game');
  if (!s) return;
  try {
    const g = new Chess(s.startFen);
    const moves: Move[] = [];
    for (const u of s.moves) moves.push(g.move(uciToObj(u)));
    startFen = s.startFen;
    line = moves;
    ply = Math.min(Math.max(0, s.ply | 0), moves.length);
    followed = !!s.followed;
  } catch {
    startFen = START;
    line = [];
    ply = 0;
  }
}

function uciToObj(u: string) {
  return { from: u.slice(0, 2) as Square, to: u.slice(2, 4) as Square, promotion: (u[4] as PieceSymbol) || undefined };
}

function kingSquare(g: Chess, c: Color): Square | null {
  for (const row of g.board()) for (const p of row) if (p && p.type === 'k' && p.color === c) return p.square;
  return null;
}

function gameOver(g: Chess): { title: string; sub: string; score: number } | null {
  if (g.isCheckmate()) {
    const winner = g.turn() === 'w' ? 'b' : 'w';
    return { title: 'Checkmate', sub: `${SIDE[winner]} wins`, score: winner === 'w' ? 100 : 0 };
  }
  if (g.isStalemate()) return { title: 'Stalemate', sub: 'Draw', score: 50 };
  if (g.isInsufficientMaterial()) return { title: 'Draw', sub: 'Insufficient material', score: 50 };
  if (watching()) return null; // the other draws only count once a player claims them
  if (g.isThreefoldRepetition()) return { title: 'Draw', sub: 'Threefold repetition', score: 50 };
  if (g.isDrawByFiftyMoves()) return { title: 'Draw', sub: 'Fifty-move rule', score: 50 };
  return null;
}

// ---------------------------------------------------------------- engines
const threads =
  self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined' && (navigator.hardwareConcurrency || 1) > 2
    ? Math.min(4, (navigator.hardwareConcurrency || 2) - 1)
    : 1;
const engine = new Engine(BASE, { threads, hash: threads > 1 ? 64 : 32 });
let engineState: 'loading' | 'ready' | 'error' = 'loading';
engine.ready.then(
  () => {
    engineState = 'ready';
    renderEngineInfo();
    renderAnalysis();
  },
  () => {
    engineState = 'error';
    renderAnalysis();
  },
);

let opponent: Engine | null = null;
const getOpponent = () => (opponent ??= new Engine(BASE, { threads: 1, hash: 16 }));

let analysis: { fen: string; info: SearchInfo; target: number; done: boolean } | null = null;
let analysisToken = 0;
let extraDepth = 0; // "Go deeper" adds to the selected depth for the current position
let opponentThinking = false;

// ---------------------------------------------------------------- board
const board = new Board($('#board'), {
  dests(sq) {
    if (!userCanMove()) return [];
    const p = game.get(sq);
    if (!p || p.color !== game.turn()) return [];
    return [...new Set(game.moves({ square: sq, verbose: true }).map((m) => m.to))];
  },
  move(from, to) {
    void userMove(from, to);
  },
}, PIECES);

function userCanMove() {
  if (opponentThinking) return false;
  if (gameOver(game)) return false;
  if (settings.mode === 'play' && game.turn() !== settings.side) return false;
  return true;
}

async function userMove(from: Square, to: Square) {
  const cands = game.moves({ square: from, verbose: true }).filter((m) => m.to === to);
  if (!cands.length) return;
  let promotion: PieceSymbol | undefined;
  if (cands.some((m) => m.promotion)) {
    const pick = await board.askPromotion(to, game.turn());
    if (!pick) {
      board.setPosition(game.board(), false);
      return;
    }
    promotion = pick;
  }
  applyMove({ from, to, promotion });
}

const detectedMoves = new WeakSet<Move>();

function applyMove(m: { from: Square; to: Square; promotion?: PieceSymbol }, detected = false): Move | null {
  let mv: Move;
  try {
    mv = game.move(m);
  } catch {
    return null;
  }
  if (ply < line.length && line[ply].lan === mv.lan) {
    mv = line[ply];
    ply++;
  } else {
    line = line.slice(0, ply);
    line.push(mv);
    ply++;
  }
  if (detected) detectedMoves.add(mv);
  extraDepth = 0;
  persistGame();
  refresh(true);
  return mv;
}

// ---------------------------------------------------------------- main refresh
function refresh(animate = true) {
  // (a mate tried out by hand doesn't end the real game)
  if (followed && (!line.length || detectedMoves.has(line[line.length - 1])) && gameOver(replay(line.length))) {
    endFollowing('The game is over, so sharing has stopped. The analysis is running.');
    return;
  }
  board.cancelPromotion();
  board.setOrientation(settings.side);
  board.setPosition(game.board(), animate);
  const last = ply > 0 ? line[ply - 1] : null;
  board.setLastMove(last ? [last.from, last.to] : null, !!last && detectedMoves.has(last));
  board.setCheck(game.inCheck() ? kingSquare(game, game.turn()) : null, game.isCheckmate());
  board.setArrows([]);
  renderHistory();
  renderNav();

  const over = gameOver(game);
  analysis = null;
  const token = ++analysisToken;
  opponentThinking = false;
  if (over) {
    engine.cancel();
    board.showResult(over.title, over.sub);
    renderAnalysis();
    return;
  }
  board.hideResult();

  if (!watching() && settings.mode === 'play' && game.turn() !== settings.side && ply === line.length) {
    engine.cancel();
    void opponentMove(token);
    renderAnalysis();
    return;
  }
  startAnalysis(token);
}

/** Can the game on the board have gone on to this position? (Not every such position can be reached,
 *  but one that can't is surely from another game.) A start position is always a new game. */
function goesOnTo(fen: string): boolean {
  const men = (f: string) => [...f.split(' ')[0].replace(/\//g, '').replace(/\d/g, (d) => '.'.repeat(+d))]
    .flatMap((ch, i) => (ch === '.' ? [] : [{ type: ch.toLowerCase(), white: ch < 'a', x: i & 7, y: i >> 3 }]));
  if (fen.split(' ')[0] === START.split(' ')[0]) return false;
  const now = men(fen);
  // (the last moves may have been taken back)
  for (let back = 0; back <= Math.min(4, line.length); back++) {
    const before = men(replay(line.length - back).fen());
    if ([true, false].every((white) => {
      const a = before.filter((m) => m.white === white), b = now.filter((m) => m.white === white);
      const count = (l: typeof a, type: string) => l.filter((m) => m.type === type).length;
      const promoted = [...'nbrq'].reduce((n, type) => n + Math.max(0, count(b, type) - count(a, type)), 0);
      return b.length <= a.length && promoted <= count(a, 'p') - count(b, 'p') &&
        b.every((m) => m.type !== 'p' || a.some((o) => o.type === 'p' && Math.abs(o.x - m.x) <= (white ? o.y - m.y : m.y - o.y)));
    })) return true;
  }
  return false;
}

/** A game between people is over: from now on it may be analysed. */
function endFollowing(msg: string) {
  sharingPerson = followed = false;
  if (live.active) live.stop(msg);
  if (settings.mode === 'play') { // it is there to be looked at, not to be played on against Stockfish
    settings.mode = 'analyze';
    saveSettings();
    renderSettingsUi();
  }
  persistGame();
  refresh(false);
}

function startAnalysis(token: number) {
  if (watching()) {
    engine.cancel();
    renderAnalysis();
    return;
  }
  const fen = game.fen();
  const target = Math.min(40, settings.depth + extraDepth);
  renderAnalysis();
  engine
    .search(fen, `depth ${target}`, settings.lines, (info) => {
      if (token !== analysisToken) return;
      analysis = { fen, info, target, done: false };
      scheduleRender();
    })
    .then((res) => {
      if (!res || token !== analysisToken) return;
      analysis = { fen, info: res, target, done: true };
      scheduleRender();
    });
}

async function opponentMove(token: number) {
  opponentThinking = true;
  renderAnalysis();
  const opp = getOpponent();
  const fen = game.fen();
  const t0 = performance.now();
  try {
    await opp.ready;
  } catch {
    opponentThinking = false;
    engineState = 'error';
    renderAnalysis();
    return;
  }
  const elo = settings.elo;
  const how = botSearch(elo);
  const res = await opp.search(fen, how.go, how.multipv);
  const wait = 450 - (performance.now() - t0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (token !== analysisToken) return;
  opponentThinking = false;
  const uci = res && (elo >= BOT_MAX ? res.bestmove : pickMove(res.lines, elo, game.turn() === 'w') ?? res.bestmove);
  if (!uci) {
    renderAnalysis();
    return;
  }
  applyMove(uciToObj(uci));
}

// ---------------------------------------------------------------- formatting
function winPct(l: PvLine | null): number {
  if (!l) return 50;
  if (l.mate !== null) return l.mate > 0 ? 100 : 0;
  const cp = l.cp ?? 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function fmtScore(l: PvLine): string {
  if (l.mate !== null) return (l.mate > 0 ? '+' : '−') + 'M' + Math.abs(l.mate);
  const v = (l.cp ?? 0) / 100;
  if (Math.abs(v) < 0.005) return '0.00';
  return (v > 0 ? '+' : '−') + Math.abs(v).toFixed(2);
}

function verdict(l: PvLine): string {
  if (l.mate !== null) {
    const side = l.mate > 0 ? 'White' : 'Black';
    return `${side} mates in ${Math.abs(l.mate)}`;
  }
  const cp = l.cp ?? 0;
  const a = Math.abs(cp);
  const side = cp > 0 ? 'White' : 'Black';
  if (a < 35) return 'Equal position';
  if (a < 90) return `Slight edge for ${side}`;
  if (a < 200) return `${side} is better`;
  if (a < 450) return `${side} is clearly better`;
  return `${side} is winning`;
}

function pvMoves(fen: string, pv: string[], max = 14): Move[] {
  const g = new Chess(fen);
  const out: Move[] = [];
  for (const u of pv.slice(0, max)) {
    try {
      out.push(g.move(uciToObj(u)));
    } catch {
      break;
    }
  }
  return out;
}

function numbered(fen: string, moves: Move[]): string {
  const parts = fen.split(' ');
  let n = +parts[5] || 1;
  let white = parts[1] === 'w';
  const out: string[] = [];
  moves.forEach((m, i) => {
    if (white) out.push(`<span class="mn">${n}.</span>`);
    else if (i === 0) out.push(`<span class="mn">${n}…</span>`);
    out.push(`<span class="mv">${esc(m.san)}</span>`);
    if (!white) n++;
    white = !white;
  });
  return out.join(' ');
}

function describe(m: Move): string {
  if (m.flags.includes('k')) return 'Castle kingside';
  if (m.flags.includes('q')) return 'Castle queenside';
  let s = `${NAMES[m.piece]} ${m.from} → ${m.to}`;
  if (m.captured) s += `, takes ${NAMES[m.captured].toLowerCase()}`;
  if (m.promotion) s += `, promotes to ${NAMES[m.promotion].toLowerCase()}`;
  if (m.san.endsWith('#')) s += ' — checkmate';
  else if (m.san.endsWith('+')) s += ' — check';
  return s;
}

const fmtNodes = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));

// ---------------------------------------------------------------- rendering
let rafPending = false;
function scheduleRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    renderAnalysis();
  });
}

const gameOverButton = `<button class="btn bm-play" data-act="game-over">${icons.eye}<span>Game over: show analysis</span></button>`;
const hintsVisible = () => !watching() && (settings.mode !== 'play' || settings.hints);

function renderAnalysis() {
  const strip = $('#bestmove');
  const over = gameOver(game);
  const a = analysis && analysis.fen === game.fen() ? analysis : null;
  const top = a?.info.lines[0] ?? null;
  const turn = game.turn();

  // ---- eval bar
  const bar = $('#evalbar');
  bar.hidden = !settings.evalbar;
  bar.classList.toggle('flipped', settings.side === 'b');
  let pct = 50, label = '';
  if (over) {
    pct = over.score;
    label = over.score === 100 ? '1-0' : over.score === 0 ? '0-1' : '½-½';
  } else if (top) {
    pct = winPct(top);
    label = top.mate !== null ? 'M' + Math.abs(top.mate) : Math.abs((top.cp ?? 0) / 100).toFixed(1);
  }
  $('#evalbar-fill').style.height = pct + '%';
  const lab = $('#evalbar-label');
  lab.textContent = label;
  lab.classList.toggle('white-side', pct >= 50);

  // ---- arrows
  const arrows: Arrow[] = [];
  if (settings.arrows && a && !over && hintsVisible() && !opponentThinking) {
    a.info.lines.forEach((l, i) => {
      if (!l.pv[0]) return;
      if (i > 0 && !(l.multipv > 1 && closeTo(top!, l))) return;
      arrows.push({ from: l.pv[0].slice(0, 2) as Square, to: l.pv[0].slice(2, 4) as Square, kind: i === 0 ? 'best' : 'alt' });
    });
  }
  board.setArrows(arrows);

  // ---- best move strip (below the board)
  const progress = a ? Math.min(100, (a.info.depth / a.target) * 100) : 0;
  $('#depth-progress').style.width = (a ? (a.done ? 100 : progress) : 0) + '%';
  $('#depth-progress').parentElement!.classList.toggle('active', !!a && !a.done);

  let stripState = '';
  if (over) {
    strip.dataset.state = 'over';
    stripState = `<div class="bm-label">Game over</div><div class="bm-main"><div class="bm-san serif">${over.title}</div><div class="bm-words">${over.sub}</div></div>
      ${watching() ? gameOverButton : `<button class="btn btn-accent bm-play" data-act="new">${icons.restart}<span>New game</span></button>`}`;
  } else if (watching()) {
    strip.dataset.state = 'hidden';
    stripState = `<div class="bm-label">${sharingPerson ? 'Following the game' : 'Game against a person'} · ${SIDE[turn]} to move</div><div class="bm-main"><div class="bm-words">No hints yet.</div></div>
      ${gameOverButton}`;
  } else if (engineState === 'error') {
    strip.dataset.state = 'error';
    stripState = `<div class="bm-label">Engine unavailable</div><div class="bm-main"><div class="bm-words">Stockfish could not start in this browser. Please update your browser and reload.</div></div>`;
  } else if (opponentThinking) {
    strip.dataset.state = 'thinking';
    stripState = `<div class="bm-label">Stockfish is playing ${SIDE[turn]}</div><div class="bm-main"><div class="bm-san serif shimmer">Thinking…</div><div class="bm-words">Your move comes next</div></div>`;
  } else if (!hintsVisible()) {
    strip.dataset.state = 'hidden';
    stripState = `<div class="bm-label">Your move · ${SIDE[turn]}</div><div class="bm-main"><div class="bm-words">Hints are hidden.</div></div>
      <button class="btn bm-play" data-act="reveal">${icons.eye}<span>Show best move</span></button>`;
  } else if (!top) {
    strip.dataset.state = 'loading';
    stripState = `<div class="bm-label">Best move for ${SIDE[turn]}</div><div class="bm-main"><div class="bm-san serif shimmer">${engineState === 'loading' ? 'Starting Stockfish…' : 'Calculating…'}</div><div class="bm-words">&nbsp;</div></div>`;
  } else {
    strip.dataset.state = 'ready';
    const mv = pvMoves(a!.fen, top.pv, 1)[0];
    const canPlay = userCanMove();
    stripState = `<div class="bm-label">Best move for ${SIDE[turn]} <span class="bm-depth">· depth ${a!.info.depth}${a!.done ? '' : '/' + a!.target}</span></div>
      <div class="bm-main">
        <div class="bm-san serif"><span class="bm-piece" style="background-image:url(${PIECES}${turn}${(mv?.piece ?? 'p').toUpperCase()}.svg)"></span>${mv ? esc(mv.san) : '—'}<span class="chip ${chipClass(top)}">${fmtScore(top)}</span></div>
        <div class="bm-words">${mv ? describe(mv) : ''}</div>
      </div>
      <button class="btn btn-accent bm-play" data-act="play-best" ${canPlay ? '' : 'disabled'}>${icons.play}<span>Play move</span></button>`;
  }
  if (strip.dataset.html !== stripState) {
    strip.innerHTML = stripState;
    strip.dataset.html = stripState;
  }

  // ---- side panel analysis
  document.body.classList.toggle('live-watch', watching());
  for (const id of ['#btn-reanalyze', '#btn-deeper']) $<HTMLButtonElement>(id).disabled = watching();
  const evalEl = $('#eval-big');
  const verdictEl = $('#eval-verdict');
  const statsEl = $('#eval-stats');
  if (over) {
    evalEl.textContent = over.score === 100 ? '1–0' : over.score === 0 ? '0–1' : '½–½';
    verdictEl.textContent = `${over.title} · ${over.sub}`;
    statsEl.textContent = '';
  } else if (top && hintsVisible()) {
    evalEl.textContent = fmtScore(top);
    verdictEl.textContent = verdict(top);
    statsEl.textContent = `Depth ${a!.info.depth}${a!.done ? '' : ' / ' + a!.target} · ${fmtNodes(a!.info.nodes)} nodes · ${fmtNodes(a!.info.nps)}/s`;
  } else {
    evalEl.textContent = '—';
    verdictEl.textContent = watching() ? 'Analysis after the game' : opponentThinking ? 'Stockfish is thinking' : engineState === 'loading' ? 'Starting engine…' : hintsVisible() ? 'Calculating…' : 'Hints hidden';
    statsEl.textContent = '';
  }

  const linesEl = $('#lines');
  let lh = '';
  if (a && !over && hintsVisible() && !opponentThinking) {
    a.info.lines.forEach((l, i) => {
      const moves = pvMoves(a.fen, l.pv, i === 0 ? 14 : 8);
      if (!moves.length) return;
      lh += `<li class="ln ${i === 0 ? 'best' : ''}">
        <button class="ln-head" data-act="play-line" data-uci="${l.pv[0]}" ${userCanMove() ? '' : 'disabled'} title="Play ${esc(moves[0].san)}">
          <span class="ln-rank">${i === 0 ? 'Best' : '#' + (i + 1)}</span>
          <span class="ln-san">${esc(moves[0].san)}</span>
          <span class="chip ${chipClass(l)}">${fmtScore(l)}</span>
        </button>
        <div class="ln-pv">${numbered(a.fen, moves)}</div>
      </li>`;
    });
  }
  if (linesEl.dataset.html !== lh) {
    linesEl.innerHTML = lh || `<li class="ln-empty">${over ? 'No analysis — the game is over.' : opponentThinking ? 'Waiting for Stockfish’s move…' : watching() ? 'Every move is noted. The lines appear when the game is over.' : !hintsVisible() ? 'Hints are hidden in play mode.' : 'Lines appear here as Stockfish calculates.'}</li>`;
    linesEl.dataset.html = lh;
  }
  renderStatus();
}

function closeTo(top: PvLine, l: PvLine) {
  // show secondary arrows only for genuinely comparable alternatives
  if (top.mate !== null || l.mate !== null) return false;
  return Math.abs((top.cp ?? 0) - (l.cp ?? 0)) <= 40;
}

function chipClass(l: PvLine) {
  const w = winPct(l);
  return w > 55 ? 'chip-w' : w < 45 ? 'chip-b' : 'chip-eq';
}

function renderStatus() {
  const over = gameOver(game);
  let s: string;
  if (over) s = `${over.title} — ${over.sub}`;
  else {
    s = `${SIDE[game.turn()]} to move`;
    if (game.inCheck()) s += ' · Check';
    if (ply < line.length) s += ` · Viewing move ${ply} of ${line.length}`;
  }
  $('#status').textContent = s;
}

function renderHistory() {
  const el = $('#history');
  if (!line.length) {
    el.innerHTML = `<div class="hist-empty">Make a move on the board to begin.<br/>The best reply is calculated automatically.</div>`;
    return;
  }
  const parts = startFen.split(' ');
  let n = +parts[5] || 1;
  let h = '';
  let i = 0;
  if (parts[1] === 'b') {
    h += `<span class="hn">${n}</span><span class="hm empty">…</span>`;
  }
  let white = parts[1] === 'w';
  for (; i < line.length; i++) {
    if (white) h += `<span class="hn">${n}</span>`;
    const det = detectedMoves.has(line[i]);
    h += `<button class="hm ${i + 1 === ply ? 'cur' : ''} ${i + 1 > ply ? 'future' : ''} ${det ? 'det' : ''}" data-ply="${i + 1}" ${det ? 'title="Detected from your screen"' : ''}>${esc(line[i].san)}</button>`;
    if (!white) n++;
    white = !white;
  }
  el.innerHTML = h;
  const cur = el.querySelector('.cur') as HTMLElement | null;
  if (cur) {
    const top = cur.offsetTop - el.offsetTop;
    if (top < el.scrollTop || top > el.scrollTop + el.clientHeight - 32) el.scrollTop = top - el.clientHeight / 2;
  } else if (ply === 0) el.scrollTop = 0;
}

function renderNav() {
  $<HTMLButtonElement>('#btn-first').disabled = ply === 0;
  $<HTMLButtonElement>('#btn-prev').disabled = ply === 0;
  $<HTMLButtonElement>('#btn-next').disabled = ply >= line.length;
  $<HTMLButtonElement>('#btn-last').disabled = ply >= line.length;
  $<HTMLButtonElement>('#btn-undo').disabled = line.length === 0;
}

function renderEngineInfo() {
  $('#engine-info').textContent = `${engine.name} · NNUE lite · ${threads > 1 ? threads + ' threads' : 'single thread'} · runs on your device`;
}

function renderSettingsUi() {
  document.documentElement.dataset.theme = settings.theme;
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === settings.mode)));
  document.querySelectorAll<HTMLButtonElement>('[data-depth]').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.depth! === settings.depth)));
  document.querySelectorAll<HTMLButtonElement>('[data-lines]').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.lines! === settings.lines)));
  document.querySelectorAll<HTMLButtonElement>('[data-side]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.side === settings.side)));
  document.querySelectorAll<HTMLButtonElement>('[data-theme-id]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeId === settings.theme)));
  for (const k of ['arrows', 'coords', 'evalbar', 'hints'] as const) {
    const el = document.getElementById('opt-' + k) as HTMLInputElement | null;
    if (el) el.checked = settings[k];
  }
  $('#play-card').hidden = settings.mode !== 'play';
  $('#live-card').hidden = settings.mode !== 'live';
  renderElo();
  $('#side-label').textContent = settings.mode === 'play' ? 'You play' : 'Board side';
  board.setCoords(settings.coords);
  document.body.classList.toggle('mode-play', settings.mode === 'play');
}

// ---------------------------------------------------------------- actions
function goTo(p: number) {
  p = Math.max(0, Math.min(line.length, p));
  if (p === ply && !opponentThinking) return;
  ply = p;
  game = replay(ply);
  extraDepth = 0;
  persistGame();
  refresh(true);
}

function undo() {
  if (!line.length) return;
  if (ply < line.length) {
    line = line.slice(0, ply);
  }
  let target = Math.max(0, line.length - 1);
  if (settings.mode === 'play') {
    // take back to the user's turn
    while (target > 0 && replayTurn(target) !== settings.side) target--;
  }
  line = line.slice(0, target);
  ply = target;
  game = replay(ply);
  extraDepth = 0;
  persistGame();
  refresh(true);
}

function replayTurn(p: number): Color {
  const t = startFen.split(' ')[1] as Color;
  return p % 2 === 0 ? t : t === 'w' ? 'b' : 'w';
}

function newGame(fen = START, moves: Move[] = [], follow = false) {
  followed = follow;
  startFen = fen;
  line = moves;
  ply = moves.length;
  game = replay(ply);
  extraDepth = 0;
  engine.newGame();
  opponent?.newGame();
  persistGame();
  refresh(false);
}

function setSide(c: Color) {
  settings.side = c;
  saveSettings();
  renderSettingsUi();
  refresh(false);
}

function setMode(m: Mode) {
  if (settings.mode === m) return;
  if (live.active) live.stop();
  settings.mode = m;
  saveSettings();
  renderSettingsUi();
  refresh(false);
}

function fullPgn() {
  const g = replay(line.length);
  g.setHeader('Site', 'Noctaire');
  g.setHeader('Date', new Date().toISOString().slice(0, 10).replace(/-/g, '.'));
  return g.pgn();
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast(`${what} copied`);
    } catch {
      toast('Copy not available');
    }
    ta.remove();
  }
}

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  const act = t.closest<HTMLElement>('[data-act]');
  if (act && !(act as HTMLButtonElement).disabled) {
    switch (act.dataset.act) {
      case 'play-best': {
        const top = analysis?.info.lines[0];
        if (top?.pv[0] && userCanMove()) applyMove(uciToObj(top.pv[0]));
        break;
      }
      case 'play-line':
        if (userCanMove()) applyMove(uciToObj(act.dataset.uci!));
        break;
      case 'reveal':
        settings.hints = true;
        saveSettings();
        renderSettingsUi();
        refresh(false);
        break;
      case 'new':
        newGame();
        break;
      case 'game-over':
        endFollowing('Good game! The analysis is running. Step through the moves to see where it turned.');
        break;
    }
    return;
  }
  const hm = t.closest<HTMLElement>('[data-ply]');
  if (hm) goTo(+hm.dataset.ply!);
  const mode = t.closest<HTMLElement>('[data-mode]');
  if (mode) setMode(mode.dataset.mode as Mode);
  const d = t.closest<HTMLElement>('[data-depth]');
  if (d) {
    settings.depth = +d.dataset.depth!;
    saveSettings();
    renderSettingsUi();
    extraDepth = 0;
    refresh(false);
  }
  const ln = t.closest<HTMLElement>('[data-lines]');
  if (ln) {
    settings.lines = +ln.dataset.lines!;
    saveSettings();
    renderSettingsUi();
    refresh(false);
  }
  const sd = t.closest<HTMLElement>('[data-side]');
  if (sd) setSide(sd.dataset.side as Color);
  const th = t.closest<HTMLElement>('[data-theme-id]');
  if (th) {
    settings.theme = th.dataset.themeId!;
    saveSettings();
    renderSettingsUi();
  }
});

$('#btn-new').onclick = () => newGame();
$('#btn-undo').onclick = undo;
$('#btn-first').onclick = () => goTo(0);
$('#btn-prev').onclick = () => goTo(ply - 1);
$('#btn-next').onclick = () => goTo(ply + 1);
$('#btn-last').onclick = () => goTo(line.length);
$('#btn-flip').onclick = () => setSide(settings.side === 'w' ? 'b' : 'w');
$('#btn-reanalyze').onclick = () => {
  engine.newGame();
  extraDepth = 0;
  refresh(false);
  toast('Analysing again from scratch');
};
$('#btn-deeper').onclick = () => {
  extraDepth = Math.min(20, extraDepth + 4);
  refresh(false);
  toast(`Searching to depth ${Math.min(40, settings.depth + extraDepth)}`);
};
$('#btn-copy-pgn').onclick = () => copy(fullPgn(), 'PGN');
$('#btn-copy-fen').onclick = () => copy(game.fen(), 'FEN');

for (const k of ['arrows', 'coords', 'evalbar', 'hints'] as const) {
  const el = document.getElementById('opt-' + k) as HTMLInputElement | null;
  el?.addEventListener('change', () => {
    settings[k] = el.checked;
    saveSettings();
    renderSettingsUi();
    renderAnalysis();
    if (k === 'hints') refresh(false);
  });
}
const eloInput = $<HTMLInputElement>('#opt-elo');
const eloNum = $<HTMLInputElement>('#opt-elo-num');
function renderElo() {
  const e = settings.elo;
  $<HTMLInputElement>('#opt-elo').value = String(e);
  const num = $<HTMLInputElement>('#opt-elo-num');
  if (document.activeElement !== num) num.value = String(e);
  $('#elo-note').textContent = e >= BOT_MAX
    ? 'Full strength: always plays the best move Stockfish finds.'
    : `Plays with about ${botLevel(e).accuracy}% accuracy and makes mistakes like a player around ${e}. Applies from its next move.`;
}
eloInput.addEventListener('input', () => {
  settings.elo = clampElo(+eloInput.value);
  renderElo();
});
eloNum.addEventListener('input', () => {
  // follow while typing, but only once it is a valid rating ("7" on the way to "700" is not)
  const v = +eloNum.value;
  if (v < BOT_MIN || v > BOT_MAX) return;
  settings.elo = clampElo(v);
  renderElo();
  saveSettings();
});
eloNum.addEventListener('change', () => {
  if (eloNum.value.trim()) settings.elo = clampElo(+eloNum.value);
  eloNum.value = String(settings.elo);
  renderElo();
  saveSettings();
});
eloInput.addEventListener('change', () => saveSettings());

document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).closest('input, textarea, dialog[open]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowLeft') goTo(ply - 1);
  else if (e.key === 'ArrowRight') goTo(ply + 1);
  else if (e.key === 'Home') goTo(0);
  else if (e.key === 'End') goTo(line.length);
  else if (e.key === 'f') setSide(settings.side === 'w' ? 'b' : 'w');
  else if (e.key === 'Escape') board.deselect();
  else return;
  e.preventDefault();
});

// ---------------------------------------------------------------- dialogs
function openDialog(id: string) {
  const d = document.getElementById(id) as HTMLDialogElement;
  if (typeof d.showModal === 'function') d.showModal();
  else d.setAttribute('open', '');
}
document.querySelectorAll<HTMLDialogElement>('dialog').forEach((d) => {
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close();
  });
});
document.querySelectorAll<HTMLElement>('[data-close]').forEach((b) =>
  b.addEventListener('click', () => (b.closest('dialog') as HTMLDialogElement).close()),
);
$('#btn-settings').onclick = () => openDialog('dlg-settings');
$('#btn-about').onclick = () => openDialog('dlg-about');
$('#link-about').onclick = (e) => {
  e.preventDefault();
  openDialog('dlg-about');
};

// theme swatches
$('#themes').innerHTML = THEMES.map(
  (t) => `<button class="swatch" data-theme-id="${t.id}" aria-label="${t.name} board"><span class="sw-board sw-${t.id}"></span><span>${t.name}</span></button>`,
).join('');

// ---------------------------------------------------------------- position setup
type EdPiece = { type: PieceSymbol; color: Color } | null;
const ed = {
  cells: [] as EdPiece[], // index 0 = a8 ... 63 = h1
  brush: 'wP' as string,
  turn: 'w' as Color,
  live: null as null | { done: (r: { fen: string; rotated: boolean } | null) => void; uncertain: Set<number>; rotated: boolean },
};
const PAL = ['wK', 'wQ', 'wR', 'wB', 'wN', 'wP', 'bK', 'bQ', 'bR', 'bB', 'bN', 'bP', 'x'];

function edLoad(fen: string) {
  const g = new Chess(fen);
  ed.cells = g.board().flat().map((p) => (p ? { type: p.type, color: p.color } : null));
  ed.turn = g.turn();
}

function edFen(): string {
  let rows: string[] = [];
  for (let r = 0; r < 8; r++) {
    let s = '', empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = ed.cells[r * 8 + f];
      if (!p) { empty++; continue; }
      if (empty) { s += empty; empty = 0; }
      s += p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    if (empty) s += empty;
    rows.push(s);
  }
  const at = (sq: string) => ed.cells[(8 - +sq[1]) * 8 + (sq.charCodeAt(0) - 97)];
  const is = (sq: string, c: Color, t: PieceSymbol) => { const p = at(sq); return !!p && p.color === c && p.type === t; };
  let castle = '';
  if (is('e1', 'w', 'k')) { if (is('h1', 'w', 'r')) castle += 'K'; if (is('a1', 'w', 'r')) castle += 'Q'; }
  if (is('e8', 'b', 'k')) { if (is('h8', 'b', 'r')) castle += 'k'; if (is('a8', 'b', 'r')) castle += 'q'; }
  return `${rows.join('/')} ${ed.turn} ${castle || '-'} - 0 1`;
}

function edCheck(): string | null {
  const count = (c: Color, t: PieceSymbol) => ed.cells.filter((p) => p && p.color === c && p.type === t).length;
  if (count('w', 'k') !== 1 || count('b', 'k') !== 1) return 'Each side needs exactly one king.';
  for (let f = 0; f < 8; f++) {
    if (ed.cells[f]?.type === 'p' || ed.cells[56 + f]?.type === 'p') return 'Pawns cannot stand on the first or last rank.';
  }
  const fen = edFen();
  const v = validateFen(fen);
  if (!v.ok) return v.error ?? 'Invalid position.';
  // the side NOT to move must not be in check
  const flipped = fen.replace(/ [wb] /, ed.turn === 'w' ? ' b ' : ' w ');
  try {
    if (new Chess(flipped).inCheck()) return `${SIDE[ed.turn === 'w' ? 'b' : 'w']} is in check but it is ${SIDE[ed.turn]}’s move.`;
  } catch {
    /* ignore */
  }
  return null;
}

function edRender() {
  const grid = $('#ed-board');
  let h = '';
  for (let i = 0; i < 64; i++) {
    const r = Math.floor(i / 8), f = i % 8;
    const p = ed.cells[i];
    const light = (r + f) % 2 === 0;
    h += `<button class="ed-sq ${light ? 'l' : 'd'} ${ed.live?.uncertain.has(i) ? 'unc' : ''}" data-i="${i}" aria-label="${'abcdefgh'[f]}${8 - r}">${p ? `<span style="background-image:url(${PIECES}${p.color}${p.type.toUpperCase()}.svg)"></span>` : ''}</button>`;
  }
  grid.innerHTML = h;
  $('#ed-palette').innerHTML = PAL.map(
    (c) => `<button class="ed-pal ${ed.brush === c ? 'on' : ''}" data-brush="${c}" aria-label="${c === 'x' ? 'Eraser' : (c[0] === 'w' ? 'White ' : 'Black ') + NAMES[c[1].toLowerCase() as PieceSymbol].toLowerCase()}">${c === 'x' ? icons.eraser : `<span style="background-image:url(${PIECES}${c}.svg)"></span>`}</button>`,
  ).join('');
  document.querySelectorAll<HTMLButtonElement>('[data-ed-turn]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.edTurn === ed.turn)));
  const err = edCheck();
  $('#ed-error').textContent = err ?? '';
  $<HTMLButtonElement>('#ed-apply').disabled = !!err;
  $('#ed-live').hidden = !ed.live;
  $('#ed-apply').textContent = ed.live ? 'Confirm position & track' : 'Analyze this position';
  $('#ed-unc-count').textContent = ed.live ? String(ed.live.uncertain.size) : '';
}

$('#ed-board').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
  if (!b) return;
  const i = +b.dataset.i!;
  const cur = ed.cells[i];
  ed.live?.uncertain.delete(i);
  if (ed.brush === 'x') ed.cells[i] = null;
  else {
    const want = { color: ed.brush[0] as Color, type: ed.brush[1].toLowerCase() as PieceSymbol };
    ed.cells[i] = cur && cur.color === want.color && cur.type === want.type ? null : want;
  }
  edRender();
});
$('#ed-palette').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-brush]');
  if (!b) return;
  ed.brush = b.dataset.brush!;
  edRender();
});
document.querySelectorAll<HTMLElement>('[data-ed-turn]').forEach((b) =>
  b.addEventListener('click', () => {
    ed.turn = b.dataset.edTurn as Color;
    edRender();
  }),
);
$('#ed-start').onclick = () => { edLoad(START); edRender(); };
$('#ed-clear').onclick = () => { ed.cells = Array(64).fill(null); edRender(); };
$('#ed-apply').onclick = () => {
  if (edCheck()) return;
  if (ed.live) {
    const l = ed.live;
    ed.live = null;
    ($('#dlg-setup') as HTMLDialogElement).close();
    l.done({ fen: edFen(), rotated: l.rotated });
    return;
  }
  newGame(edFen());
  ($('#dlg-setup') as HTMLDialogElement).close();
  toast('Position loaded');
};
$('#ed-rotate').onclick = () => {
  if (!ed.live) return;
  ed.cells.reverse();
  ed.live.uncertain = new Set([...ed.live.uncertain].map((j) => 63 - j));
  ed.live.rotated = !ed.live.rotated;
  edRender();
};
($('#dlg-setup') as HTMLDialogElement).addEventListener('close', () => {
  if (ed.live) {
    const l = ed.live;
    ed.live = null;
    l.done(null);
  }
});
$('#btn-setup').onclick = () => {
  ed.live = null;
  edLoad(game.fen());
  edRender();
  $<HTMLTextAreaElement>('#import-text').value = '';
  $('#import-error').textContent = '';
  openDialog('dlg-setup');
};
$('#import-apply').onclick = () => {
  const text = $<HTMLTextAreaElement>('#import-text').value.trim();
  const errEl = $('#import-error');
  if (!text) { errEl.textContent = 'Paste a FEN or PGN first.'; return; }
  if (validateFen(text).ok) {
    try {
      new Chess(text);
      newGame(text);
      ($('#dlg-setup') as HTMLDialogElement).close();
      toast('Position loaded');
      return;
    } catch { /* fall through to PGN */ }
  }
  try {
    const g = new Chess();
    g.loadPgn(text);
    const hdr = g.getHeaders();
    const fen = hdr.FEN && validateFen(hdr.FEN).ok ? hdr.FEN : START;
    newGame(fen, g.history({ verbose: true }));
    ($('#dlg-setup') as HTMLDialogElement).close();
    toast(`Game loaded · ${line.length} moves`);
  } catch {
    errEl.textContent = 'That doesn’t look like a valid FEN or PGN.';
  }
};
document.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) =>
  b.addEventListener('click', () => {
    const id = b.dataset.tab!;
    document.querySelectorAll<HTMLElement>('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    document.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== id));
  }),
);

// ---------------------------------------------------------------- live board recognition
function openTab(id: string) {
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.tab === id)));
  document.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== id));
}

const live = new LiveRecognizer(
  {
    base: BASE,
    game: () => replay(line.length),
    detectedAtEnd() {
      let n = 0;
      while (n < line.length && detectedMoves.has(line[line.length - 1 - n])) n++;
      return n;
    },
    applyDetected(moves) {
      followed ||= sharingPerson; // also after “New game” or another position in between
      if (ply !== line.length) {
        ply = line.length;
        game = replay(ply);
      }
      for (const m of moves) applyMove(m, true);
    },
    undoLast(n) {
      line = line.slice(0, Math.max(0, line.length - n));
      ply = Math.min(ply, line.length);
      game = replay(ply);
      persistGame();
      refresh(true);
    },
    startFrom(fen, orientation) {
      settings.side = orientation;
      saveSettings();
      renderSettingsUi();
      if (fen) {
        newGame(fen, [], sharingPerson || (followed && goesOnTo(fen)));
        return;
      }
      // the position that is already here, so also the same game
      followed ||= sharingPerson;
      ply = line.length;
      game = replay(ply);
      persistGame();
      refresh(false);
    },
    confirm(cells: Cell[], turn, uncertain, done) {
      ed.cells = cells.map((c) => (c ? { ...c } : null));
      ed.turn = turn;
      ed.live = { done, uncertain: new Set(uncertain), rotated: false };
      edRender();
      openTab('editor');
      const d = $('#dlg-setup') as HTMLDialogElement;
      if (!d.open) openDialog('dlg-setup');
    },
    askPromotion: (to, color) => board.askPromotion(to, color),
    dismiss() {
      board.cancelPromotion();
      if (!ed.live) return;
      ed.live = null;
      ($('#dlg-setup') as HTMLDialogElement).close();
    },
    onStatus: () => renderLive(),
  },
  $('#live-canvas') as HTMLCanvasElement,
);

const LIVE_LABEL: Record<string, string> = {
  off: 'Off', starting: 'Starting', searching: 'Searching', reading: 'Reading', confirm: 'Check position',
  tracking: 'Tracking', uncertain: 'Uncertain', desync: 'Out of sync',
};
let liveRenderKey = '';
function renderLive() {
  const st = live.status;
  const on = live.running;
  const inside = $(on ? '#live-off' : '#live-on').contains(document.activeElement);
  $('#live-off').hidden = on;
  $('#live-on').hidden = !on;
  if (inside) $(on ? '#live-stop' : '#live-kind-now').focus(); // keep the keyboard's place
  const pill = $('#live-pill');
  pill.dataset.s = st;
  pill.textContent = LIVE_LABEL[st] ?? st;
  $('#live-msg').textContent = live.message;
  $('#live-off-msg').textContent = !on ? live.message : '';
  const pct = Math.round(live.confidence * 100);
  $('#live-conf-bar').style.width = (on && live.rect ? pct : 0) + '%';
  $('#live-conf-val').textContent = on && live.rect ? pct + '%' : '—';
  $('#live-conf-bar').dataset.level = pct >= 85 ? 'hi' : pct >= 65 ? 'mid' : 'lo';
  $('#live-fps').textContent = on ? `${live.fps.toFixed(1)} fps` : '';
  const mk = live.detected.map((d) => d.san + d.at).join();
  if (mk !== liveRenderKey) {
    liveRenderKey = mk;
    $('#live-moves').innerHTML = live.detected.length
      ? live.detected
          .slice(0, 6)
          .map((d) => `<li><span class="det-dot"></span><span class="det-san">${esc(d.san)}</span><span class="det-side">${SIDE[d.color]}</span><span class="det-time">${new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></li>`)
          .join('')
      : '<li class="det-empty">No moves detected yet.</li>';
  }
  $<HTMLButtonElement>('#live-resync').disabled = !live.rect;
  document.body.classList.toggle('live-on', on);
  if (st === 'off' && sharingPerson) {
    sharingPerson = false; // the game may go on without us, see `followed`
    refresh(false);
  }
}

function initLiveSupport() {
  const sup = screenCaptureSupport();
  const startBtn = $<HTMLButtonElement>('#live-start');
  const kinds = [...document.querySelectorAll<HTMLInputElement>('[name="live-kind"]')];
  if (!sup.ok) {
    startBtn.hidden = true;
    $('#live-kind').hidden = true;
    const u = $('#live-unsupported');
    u.hidden = false;
    u.textContent = sup.reason;
  }
  // asked anew for every sharing: today it's a bot, tomorrow a game against a person
  const reset = () => {
    for (const k of kinds) k.checked = false;
    startBtn.disabled = true;
  };
  reset();
  for (const k of kinds) k.addEventListener('change', () => (startBtn.disabled = false));
  startBtn.onclick = async () => {
    const kind = kinds.find((k) => k.checked)?.value;
    if (!kind || live.active) return;
    sharingPerson = kind === 'person';
    refresh(false);
    await live.start();
    if (live.running) reset();
  };
}
initLiveSupport();
$('#live-stop').onclick = () => live.stop();
$('#live-redetect').onclick = () => live.redetect();
$('#live-resync').onclick = () => live.resync();

// manual board selection by dragging on the preview
{
  const cv = $('#live-canvas') as HTMLCanvasElement;
  const sel = $('#live-sel');
  let s: { x: number; y: number } | null = null;
  const pos = (e: PointerEvent) => {
    const r = cv.getBoundingClientRect();
    return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
  };
  cv.addEventListener('pointerdown', (e) => {
    s = pos(e);
    cv.setPointerCapture(e.pointerId);
    sel.hidden = false;
    Object.assign(sel.style, { left: s.x + 'px', top: s.y + 'px', width: '0px', height: '0px' });
  });
  cv.addEventListener('pointermove', (e) => {
    if (!s) return;
    const p = pos(e);
    const size = Math.max(Math.abs(p.x - s.x), Math.abs(p.y - s.y));
    Object.assign(sel.style, { left: Math.min(s.x, p.x) + 'px', top: Math.min(s.y, p.y) + 'px', width: size + 'px', height: size + 'px' });
  });
  cv.addEventListener('pointerup', (e) => {
    if (!s) return;
    const p = pos(e);
    const size = Math.max(Math.abs(p.x - s.x), Math.abs(p.y - s.y));
    const x = Math.min(s.x, p.x), y = Math.min(s.y, p.y);
    s = null;
    sel.hidden = true;
    if (size < 24) return;
    const r = cv.getBoundingClientRect(), kx = cv.width / r.width, ky = cv.height / r.height;
    live.selectRegion(x * kx, y * ky, size * kx, size * ky);
  });
}

async function readScreenshot(file: Blob) {
  try {
    const bmp = await createImageBitmap(file);
    const err = await live.readImage(bmp);
    bmp.close();
    if (err) toast(err);
    renderLive();
    if (err) {
      $('#live-off-msg').textContent = err;
      const ie = document.getElementById('import-error');
      if (ie && ($('#dlg-setup') as HTMLDialogElement).open) ie.textContent = err;
    }
  } catch {
    toast('That image could not be opened.');
  }
}
for (const id of ['#live-file', '#import-file']) {
  const inp = $<HTMLInputElement>(id);
  inp.addEventListener('change', () => {
    const f = inp.files?.[0];
    inp.value = '';
    if (f) void readScreenshot(f);
  });
}
document.addEventListener('paste', (e) => {
  if ((e.target as HTMLElement).closest('textarea, input')) return;
  const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'));
  const f = item?.getAsFile();
  if (f && (settings.mode === 'live' || ($('#dlg-setup') as HTMLDialogElement).open)) {
    e.preventDefault();
    void readScreenshot(f);
  }
});
window.addEventListener('pagehide', () => live.active && live.stop());
renderLive();

// ---------------------------------------------------------------- boot
restoreGame();
game = replay(ply);
renderSettingsUi();
refresh(false);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register(BASE + 'sw.js').catch(() => {}));
}

// handy for automated tests
(window as unknown as Record<string, unknown>).__noctaire = {
  get fen() { return game.fen(); },
  get analysis() { return analysis; },
  get line() { return line.map((m) => m.san); },
  get ply() { return ply; },
  load: (fen: string) => newGame(fen),
  engine,
  live,
  get detected() { return line.map((m) => detectedMoves.has(m)); },
};
