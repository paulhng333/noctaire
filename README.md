# Noctaire

**The best next chess move, the moment you make yours.**

Noctaire is a free, ad-free chess analysis website. Make a move on the board and
Stockfish 19 (compiled to WebAssembly) immediately calculates the best reply in your
browser — no button to press, no account, no server, no limits.

## Features

- Interactive board: tap-to-move, drag and drop, legal-move dots, last-move and check highlights, promotion picker
- Full chess rules via chess.js: castling, en passant, promotion, checkmate, stalemate, threefold repetition, fifty-move rule, insufficient material
- Automatic Stockfish analysis after every move: best move (SAN + plain words), arrow on the board, evaluation, eval bar, top 3 lines with continuations, live depth
- Depth selector (12–30), *Analyze again*, *Go deeper*
- Play against a Stockfish-based bot that adapts to your Elo (400–3000): the lower the rating, the more often it makes mistakes, and the bigger they are (≈75% accuracy at 700, ≈86% at 1500, best moves only at 3000). As White or Black, with optional hints. Ratings are approximate; `tests/bot-sim.mjs` measures them
- Move history with navigation, undo, flip, FEN/PGN import and export, board editor
- Six board themes, settings and game saved locally, works offline (service worker)
- Multithreaded engine automatically when the host sends COOP/COEP headers; single-threaded otherwise
- **Live Board Recognition** (desktop browsers): share a window or tab that shows a chessboard; Noctaire finds the board, reads all 64 squares, follows new moves and analyses each validated position with Stockfish. Screenshot upload / paste as fallback (and for iOS, which cannot share the screen with websites)

## Live Board Recognition — how it works

Everything runs locally in the page; frames are never stored, recorded or uploaded.

1. **Board detection** — long horizontal/vertical edges are grouped into evenly spaced line families; candidate squares are verified by the alternating checker pattern. Works with any colours, sizes, borders and coordinates, flipped or not. If several boards are visible, drag a square around the right one in the preview.
2. **Square reading** — each square's background is estimated from its rim; a piece is whatever differs from it. Piece colour comes from the solid interior of the piece (thin outlines and engraving lines are ignored). Unclear squares are marked "?".
3. **Move detection** — a change is only accepted after it has been stable for 3 frames (animations, drags and highlights are ignored). It must be explained by exactly one legal move (or two quick moves, or a takeback). Anything else is reported as out of sync and nothing changes: moves are never guessed.
4. **Unknown positions** — piece types are suggested by comparing silhouettes with reference sets and pieces learned from the current game; the position is shown in the board editor with doubtful squares highlighted and must be confirmed before tracking starts.

Fair play: the feature is meant for your own analysis, replays, videos and training. It is visible only inside Noctaire (no overlay, no hidden mode) and requires an explicit acknowledgement. Don't use it during games against other people.

Tests (need Playwright + Chromium; `npm run dev` running):

```bash
xvfb-run -a node tests/live-e2e.cjs        # real tab capture of tests/fakesite.html, moves, takeback, desync, promotion, stop
node tests/recognition-bench.cjs           # 18 piece sets × themes/sizes/flip/borders (extra sets go in tests/sets/<name>/, not shipped)
```

## Develop

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/
```

`dist/` is a fully static site: host it anywhere (GitHub Pages, Netlify, Cloudflare Pages, …).
`public/_headers` enables cross-origin isolation (multithreaded engine) on hosts that support it.

## Licenses

- Noctaire: GPL-3.0 (see `LICENSE`)
- Stockfish / stockfish.js: GPL-3.0
- chess.js: BSD-2-Clause
- Pieces: "cburnett" by Colin M.L. Burnett, CC BY-SA 3.0 / GPLv2+
- Recognition reference pieces (not displayed): "merida" by Armando Hernandez Marroquin (GPLv2+), "chessnut" by Alexis Luengas (Apache-2.0), "mpchess" by Maxime Chupin (GPLv3+)
- Fonts: Inter, Instrument Serif — SIL Open Font License
