# png-squeeze — @aint965

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/aint965/png-squeeze-01-run-20261127-xingchi/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/aint965/png-squeeze-01-run-20261127-xingchi/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) competition on make.fun: it rewrites 1280×720 RGBA screenshots as the smallest exact PNG it can, within one 60-second budget for a set of 8.

## How it works

- **Colour reduction** — palette (type 3 + tRNS) when the image uses at most 256 distinct RGBA colours (tried in count order, luminance order, and a spatial nearest-neighbour order through colour space), grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6) otherwise, including a tRNS-keyed form when the image has a single fully transparent value.
- **Filter search** — per image, every form is tried with fixed filters 0–4, the minimum-sum heuristic, the fewest-distinct-pairs heuristic, and per-row brute force (each row's five filters weighed by zlib), screened by zlib level 6.
- **Strong DEFLATE** — a home-grown true optimal-parse encoder: shortest-path DP over the longest + nearest match at each position with exact bit costs (three cost re-estimations, Huffman lengths floored at frequency ≥ 1 so the cost model never treats a symbol as free), a lazy hash-chain LZ77 seed parse (64K hash table, 128-deep chains, 4-byte-at-a-time match extension), a match-pruning pass judged by the parse's own Huffman lengths, and length-limited Huffman codes (heap tree + Kraft-exact repair) in 256 KiB blocks, dynamic or fixed per block — screened against zlib level 9 (default, filtered, RLE and Huffman-only strategies) and level 6, keeping the smallest output.
- **Safety** — every output is decoded again in-process and compared pixel-for-pixel before it is written; the encoder is deterministic (fixed amounts of work, no clock, no environment input to the output bytes).

## Practice-set result

Grade-local on the kit's practice set: **720,897 / 1,000,000** (house baseline fixed-paeth: 420,399 on the same set). Per instance: i001 718,370, i002 712,985, i003 721,790, i004 720,615, i005 742,251, i006 733,643, i007 701,871, i008 715,650 (points × 1,000). Full-set runtime ≈ 41 s CPU, inside the 60 s wall budget (on the server's 1 dedicated CPU, wall tracks CPU). The 900,000 stretch target was not reached: it would need ~30% smaller files on *every* instance, beyond what DEFLATE can do over the scale compressor (zlib level 6) on this data — measured ceiling of this approach is ~721k.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, TypeScript erasable syntax only, Node built-in modules only.

---
<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
