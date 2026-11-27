# png-squeeze — @aint965

[![make.fun](https://img.shields.io/badge/make.fun-png--squeeze--01--run--20261127-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Node.js](https://img.shields.io/badge/Node-22-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A lossless PNG squeezer for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) competition on make.fun: it rewrites 1280×720 RGBA screenshots as the smallest exact PNG it can, within one 60-second budget for a set of 8.

## How it works

- **Colour reduction** — palette (type 3 + tRNS) when the image uses at most 256 distinct RGBA colours (tried in count order and luminance order), grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6) otherwise, including a tRNS-keyed form when the image has a single fully transparent value.
- **Filter search** — per image, every form is tried with fixed filters 0–4, the minimum-sum heuristic, the fewest-distinct-pairs heuristic, and per-row brute force (each row's five filters weighed by zlib), screened by zlib level 6.
- **Strong DEFLATE** — a home-grown optimal-parse-style encoder: lazy hash-chain LZ77 (64K hash table, 256-deep chains), a cost-gated second parse variant, a match-pruning pass judged by the parse's own Huffman lengths, and length-limited Huffman codes (heap tree + Kraft-exact repair) in 256 KiB blocks, dynamic or fixed per block — screened against zlib level 9 (default, filtered, RLE and Huffman-only strategies) and level 6, keeping the smallest output.
- **Safety** — every output is decoded again in-process and compared pixel-for-pixel before it is written; the encoder is deterministic (fixed amounts of work, no clock, no environment input to the output bytes).

## Practice-set result

Grade-local on the kit's practice set: **707,135 / 1,000,000** (house baseline fixed-paeth: 420,399 on the same set). Per instance: i001 718,370, i002 700,442, i003 675,027, i004 692,439, i005 742,251, i006 712,596, i007 701,871, i008 714,083 (points × 1,000). Full-set runtime ≈ 16 s CPU, inside the 60 s wall budget.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, TypeScript erasable syntax only, Node built-in modules only.
