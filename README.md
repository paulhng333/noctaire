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
- Play against Stockfish with adjustable strength (≈1320 Elo to full strength), as White or Black, with optional hints
- Move history with navigation, undo, flip, FEN/PGN import and export, board editor
- Six board themes, settings and game saved locally, works offline (service worker)
- Multithreaded engine automatically when the host sends COOP/COEP headers; single-threaded otherwise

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
- Pieces: "cburnett" by Colin M.L. Burnett, CC BY-SA 3.0
- Fonts: Inter, Instrument Serif — SIL Open Font License
