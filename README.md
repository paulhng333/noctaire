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

1. **Board detection** — long horizontal/vertical edges are grouped into evenly spaced line families; candidate squares are verified by the alternating checker pattern. If wood grain or soft borders hide the edges, the search is repeated at half the size. Works with any colours, sizes, borders and coordinates, flipped or not. If several boards are visible, Live stays with the one it is following; drag a square around another one in the preview to change that. When the whole screen is shared, Noctaire's own board is left out: while sharing it carries a pattern too faint to notice, by which it is recognised.
   Before every reading the crop is snapped exactly onto the squares, so a scrolled, zoomed or moved page can't shift it by part of a square.
2. **Square reading** — each square's background is estimated from its rim; a piece is whatever differs from it by more than the board itself varies (wood grain, marble veins). Outlines and engraving lines don't count for the colour of a piece, only its filling does. The two sides are told apart by the widest gap between those colours, usually in brightness, but silver against gold or yellow against grey works too. Dots, arrows, rings and circles that the site or the player draws on the board are told apart from pieces. Pieces that sit between the two groups are marked as doubtful, unclear squares as "?".
3. **Move detection** — a change is only accepted after it has been stable for 3 looks (animations, drags and highlights are ignored). It must be explained by a legal move, by a few played in quick succession, or by a takeback, and that has to agree with everything seen in between: a piece held over a square on its way hasn't moved there. If it could have gone in more than one way, Live waits for the next move or says that it can't be sure. Anything else is reported as out of sync and nothing changes: moves are never guessed. All this goes on while Noctaire is in a background tab.
4. **Unknown positions** — all pieces are named together (`src/pieces.ts`): outlines are compared with eleven reference sets and with the pieces learned from the current game, and chess common sense does the rest (one king per side, equal shapes are equal pieces, pawns are the smallest, only knights are lopsided, both kings can't be in check). The position is shown in the board editor with doubtful squares highlighted and must be confirmed before tracking starts.

Fair play: every time you share, Live asks what it is. For your own board, a bot, a puzzle or a video the best move appears right away. For a game against a person, friends included, Noctaire only follows along: no engine runs and nothing is shown until the game is over, then you get the full analysis. That stays so when sharing ends early, in the other modes and after reloading the page. It ends with checkmate, stalemate or a dead position on the board, or when you press *Game over: show analysis*. It is visible only inside Noctaire (no overlay, no hidden mode).

Tests (need Playwright + Chromium; `npm run dev` running):

```bash
xvfb-run -a node tests/live-e2e.cjs        # real tab capture of tests/fakesite.html: moves, takeback, desync, promotion, games between people, stop; a, b or c = one part
xvfb-run -a node tests/live-shift.cjs      # real tab capture while the page scrolls, moves or zooms
xvfb-run -a node tests/live-hidden.cjs     # real tab capture while Noctaire is in the background
node tests/live-screen.cjs                 # the whole screen is shared: the game's board is followed, never Noctaire's own (starts xvfb-run itself)
node tests/live-flow.cjs                   # takebacks, quick moves, held pieces, castling, promotions, marks on the board, two boards, and the lock for games between people; lock or flow = one half
node tests/live-sim.cjs                    # made-up games at every pace, without pictures: is every move written down right?
node tests/recognition-bench.cjs           # 26 piece sets × themes/sizes/flip/borders (extra sets go in tests/sets/<name>/, not shipped); 1/3 = first third
node tests/pieces-bench.cjs                # naming the pieces of sets that are not among the references
node tests/colors-bench.cjs                # telling White from Black in 21 pairs of colours; 1/4 = first quarter
node tests/start-bench.cjs                 # the start position against shuffled ones (Chess960); 1/4 = first quarter
node tests/snap-bench.cjs                  # reading from a crop that is off by part of a square
node tests/boards-bench.cjs                # wood, marble, woven boards (pictures go in tests/boards/, not shipped)
node tests/marks-bench.cjs                 # move dots, arrows, rings, circles, check: read right in spite of them? 1/4 = first quarter
node tests/endings-bench.cjs               # positions with only a few pieces; 1/4 = first quarter
node tests/screen-bench.cjs                # which board is picked when the whole screen is shared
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
- Recognition reference pieces (only their outlines are used, they are never displayed): see `ref-pieces/README.md`
- Fonts: Inter, Instrument Serif — SIL Open Font License
