// png-squeeze-01: strong lossless PNG encoder.
// Colour-type reduction + palette, per-row filter search (fixed / minsum /
// pairs / per-row brute-force by zlib), and a home-grown optimal-parse
// DEFLATE encoder (lazy hash-chain LZ77 + length-limited Huffman per
// block, dynamic or fixed, whichever is smaller), screened against zlib
// level 9. Deterministic: fixed amounts of work, no clock, no env
// variation in the output bytes.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC / PNG
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(w: number, h: number, ct: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------------------------------------------------------------- decode
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header: any = null, palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat as any));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse/forms
function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
interface Colour { rgba: number[]; word: number; count: number }
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'spatial') {
    // Greedy nearest-neighbour walk through colour space: spatially
    // adjacent pixels usually hold similar colours, so giving similar
    // colours adjacent indices makes the filtered index stream far more
    // compressible than count or luminance order. Transparent entries stay
    // first (short tRNS), then the walk starts at the most frequent opaque
    // colour. O(C^2), C <= 256.
    const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaque = colours.filter((c) => c.rgba[3] === 255);
    const used = new Uint8Array(opaque.length);
    const out: Colour[] = [...transparent];
    const dist2 = (a: Colour, b: Colour): number => {
      const dr = a.rgba[0] - b.rgba[0], dg = a.rgba[1] - b.rgba[1], db = a.rgba[2] - b.rgba[2];
      return 299 * dr * dr + 587 * dg * dg + 114 * db * db;
    };
    if (opaque.length > 0) {
      let cur = 0;
      for (let i = 1; i < opaque.length; i++) if (opaque[i].count > opaque[cur].count) cur = i;
      while (out.length < transparent.length + opaque.length) {
        const c = opaque[cur];
        out.push(c);
        used[cur] = 1;
        let best = -1, bestD = Infinity;
        for (let i = 0; i < opaque.length; i++) {
          if (used[i]) continue;
          const d = dist2(c, opaque[i]);
          if (d < bestD) { bestD = d; best = i; }
        }
        if (best < 0) break;
        cur = best;
      }
    }
    return out;
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}
interface Form { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[] }
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0, 'minsum']], ['luminance', [0, 'minsum', 'pairs']], ['spatial', [0, 'minsum', 'brute']]] as [string, (number | string)[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number, trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- DEFLATE
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lengthCode(len: number): number {
  for (let c = 28; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
function distCode(d: number): number {
  for (let c = 29; c >= 0; c--) if (d >= DIST_BASE[c]) return c;
  return 0;
}

// Length-limited Huffman lengths (zlib gen_bitlen style): heap tree, then
// overflow fix, then assign lengths by descending frequency.
function huffmanLengths(freqs: Int32Array | number[], maxLen: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let nz = 0, only = -1;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) { nz++; only = i; }
  if (nz === 0) return lengths;
  if (nz === 1) {
    lengths[only] = 1;
    // give a second symbol length 1 so the code is complete
    const other = only === 0 ? 1 : 0;
    if (other < n) lengths[other] = 1;
    return lengths;
  }
  // heap of nodes: [freq, symbolOr-1, left, right]
  const heapF: number[] = [];
  const heapN: number[] = [];
  const nodes: { f: number; sym: number; l: number; r: number }[] = [];
  const push = (f: number, idx: number) => {
    heapF.push(f); heapN.push(idx);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      [heapN[p], heapN[i]] = [heapN[i], heapN[p]];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heapN[0];
    const lf = heapF.pop() as number, ln = heapN.pop() as number;
    if (heapF.length > 0) {
      heapF[0] = lf; heapN[0] = ln;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        [heapF[m], heapF[i]] = [heapF[i], heapF[m]];
        [heapN[m], heapN[i]] = [heapN[i], heapN[m]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freqs[i] > 0) {
    nodes.push({ f: freqs[i] as number, sym: i, l: -1, r: -1 });
    push(freqs[i] as number, nodes.length - 1);
  }
  // zlib needs at least two leaves; nz>=2 guaranteed here.
  while (heapF.length > 1) {
    const a = pop(), b = pop();
    nodes.push({ f: nodes[a].f + nodes[b].f, sym: -1, l: a, r: b });
    push(nodes[nodes.length - 1].f, nodes.length - 1);
  }
  const root = pop();
  const depth = new Int32Array(nodes.length);
  const stack: number[] = [root];
  depth[root] = 0;
  let maxDepth = 0;
  while (stack.length) {
    const idx = stack.pop() as number;
    const nd = nodes[idx];
    if (nd.sym >= 0) {
      const d = depth[idx];
      if (d > maxDepth) maxDepth = d;
      lengths[nd.sym] = d;
    } else {
      depth[nd.l] = depth[idx] + 1; depth[nd.r] = depth[idx] + 1;
      stack.push(nd.l, nd.r);
    }
  }
  if (maxDepth <= maxLen) return lengths;
  // Clamp over-long lengths, then repair the Kraft sum to exactly 1 with
  // integer arithmetic in units of 2^-maxLen (a complete code must have
  // sum 2^-len == 1, i.e. kraftUnits == 2^maxLen).
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) lengths[i] = maxLen;
  const total = 1 << maxLen;
  let kraft = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) kraft += 1 << (maxLen - lengths[i]);
  while (kraft > total) {
    // Lengthen the rarest symbol among the longest lengths below maxLen.
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (freqs[i] <= 0 || lengths[i] >= maxLen) continue;
      if (pick === -1 || lengths[i] > lengths[pick] || (lengths[i] === lengths[pick] && freqs[i] < freqs[pick])) pick = i;
    }
    if (pick === -1) break;
    kraft -= 1 << (maxLen - lengths[pick] - 1);
    lengths[pick]++;
  }
  while (kraft < total) {
    const gap = total - kraft;
    // Shorten the most frequent symbol whose length step fits the gap.
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (freqs[i] <= 0 || lengths[i] <= 1) continue;
      if ((1 << (maxLen - lengths[i])) > gap) continue;
      if (pick === -1 || freqs[i] > freqs[pick] || (freqs[i] === freqs[pick] && lengths[i] < lengths[pick])) pick = i;
    }
    if (pick === -1) break;
    kraft += 1 << (maxLen - lengths[pick]);
    lengths[pick]--;
  }
  return lengths;
}
function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0; // bit position
  constructor(capacity: number) { this.buf = new Uint8Array(capacity); }
  ensure(extraBits: number): void {
    const need = ((this.pos + extraBits + 7) >> 3) + 1;
    if (need > this.buf.length) {
      const nb = new Uint8Array(Math.max(need, this.buf.length * 2));
      nb.set(this.buf);
      this.buf = nb;
    }
  }
  bits(value: number, count: number): void { // LSB-first
    this.ensure(count);
    for (let i = 0; i < count; i++) {
      if ((value >> i) & 1) this.buf[this.pos >> 3] |= 1 << (this.pos & 7);
      this.pos++;
    }
  }
  code(code: number, len: number): void { // Huffman code, MSB-first
    this.ensure(len);
    for (let i = len - 1; i >= 0; i--) {
      if ((code >> i) & 1) this.buf[this.pos >> 3] |= 1 << (this.pos & 7);
      this.pos++;
    }
  }
  bytes(): Uint8Array { return this.buf.subarray(0, (this.pos + 7) >> 3); }
}

// Lazy hash-chain LZ77 parse into symbol arrays.
interface Parse { sym: Int32Array; dist: Int32Array; mlen: Int32Array; inPos: Int32Array; count: number }
function lz77Parse(data: Uint8Array, useWorth = false): Parse {
  const n = data.length;
  let avgLit = 0;
  if (useWorth) {
    // Average literal cost from a byte-frequency Huffman: a match is only
    // taken when it beats emitting its bytes as literals. This also shifts
    // the parse path, which can surface better matches one byte later.
    const bf = new Int32Array(256);
    for (let i = 0; i < n; i++) bf[data[i]]++;
    const bl = huffmanLengths(bf, 15);
    let s = 0;
    for (let i = 0; i < 256; i++) s += bf[i] * bl[i];
    avgLit = s / n;
  }
  const HASH_SIZE = 65536;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const cap = n + 16;
  const sym = new Int32Array(cap);
  const dist = new Int32Array(cap);
  const mlen = new Int32Array(cap);
  const inPos = new Int32Array(cap);
  let count = 0;
  const hashAt = (p: number): number => Math.imul(((data[p] << 8) | data[p + 1]) << 8 | data[p + 2], 0x9e3779b1) >>> 16 & 65535;
  const insert = (p: number): void => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };
  const matchWorth = (len: number, d: number): boolean => {
    if (avgLit <= 0) return true;
    const lc = lengthCode(len);
    const dc = distCode(d);
    const bits = (lc <= 22 ? 7 : 8) + 5 + LEN_EXTRA[lc] + DIST_EXTRA[dc];
    return bits < len * avgLit;
  };
  const findMatch = (p: number): [number, number] => {
    const maxLen = Math.min(258, n - p);
    if (maxLen < 3) return [0, 0];
    const h = hashAt(p);
    let cur = head[h];
    let bestLen = 2, bestDist = 0, chain = 0;
    const limit = p > 32768 ? p - 32768 : -1;
    while (cur > limit && cur !== -1 && chain < 128) {
      chain++;
      // quick check of first/last bytes
      if (data[cur + bestLen] === data[p + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cur + len] === data[p + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = p - cur;
          if (len >= 258) break;
        }
      }
      cur = prev[cur];
    }
    return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
  };
  let p = 0;
  while (p < n) {
    if (p + 2 >= n) { sym[count] = data[p]; dist[count] = 0; mlen[count] = 0; inPos[count] = p; count++; p++; continue; }
    const [len, d] = findMatch(p);
    if (len < 3 || !matchWorth(len, d)) {
      sym[count] = data[p]; dist[count] = 0; mlen[count] = 0; inPos[count] = p; count++;
      insert(p); p++;
      continue;
    }
    insert(p);
    let len2 = 0, d2 = 0;
    if (p + 3 < n) [len2, d2] = findMatch(p + 1);
    if (len2 > len && matchWorth(len2, d2)) {
      sym[count] = data[p]; dist[count] = 0; mlen[count] = 0; inPos[count] = p; count++;
      p++;
      continue;
    }
    const lc = lengthCode(len);
    sym[count] = 257 + lc; dist[count] = d; mlen[count] = len; inPos[count] = p; count++;
    for (let k = 1; k < len; k++) insert(p + k);
    p += len;
  }
  return { sym: sym.subarray(0, count), dist: dist.subarray(0, count), mlen: mlen.subarray(0, count), inPos: inPos.subarray(0, count), count };
}

// Length/dist code lookups (built once): length 3..258 -> code, dist 1..32768 -> code.
const LEN_CODE_OF = (() => {
  const t = new Uint8Array(259);
  for (let len = 3; len <= 258; len++) t[len] = lengthCode(len);
  return t;
})();
const DIST_CODE_OF = (() => {
  const t = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = distCode(d);
  return t;
})();

// Huffman lengths for COST estimation: every symbol gets frequency >= 1
// before the tree is built. A symbol with frequency 0 would get length 0,
// and the DP would then treat emitting it as free — a byte that only ever
// occurs inside matches (or a length code the seed parse never uses) would
// look costless, the DP would emit it everywhere, and the real per-block
// encoding would charge full price for it. The floor keeps the cost model
// sane; encodeBlock still builds its own exact lengths from the parse.
function costLengths(freqs: Int32Array, maxLen: number): Uint8Array {
  const f = new Int32Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) f[i] = freqs[i] + 1;
  return huffmanLengths(f, maxLen);
}

function parseFreqs(parse: Parse): { litLen: Uint8Array; distLen: Uint8Array } {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < parse.count; i++) {
    const s = parse.sym[i];
    litFreq[s]++;
    if (s >= 257) distFreq[distCode(parse.dist[i])]++;
  }
  litFreq[256]++;
  return { litLen: costLengths(litFreq, 15), distLen: costLengths(distFreq, 15) };
}

// True optimal parse: shortest-path DP over match candidates with exact
// bit costs (zopfli-style, fixed match set, three cost iterations). At each
// position the candidates are the longest match and the nearest match
// (first hash-chain entry with length >= 3). The DP picks the globally
// cheapest literal/match placement; the lazy parse only seeds the first
// cost estimate and serves as the safety-net encode.
function optimalParse(data: Uint8Array, init: Parse): Parse {
  const n = data.length;
  const lit0 = parseFreqs(init);
  // 4-byte-at-a-time match extension. The filtered buffers are fresh
  // Uint8Arrays (byteOffset 0), but stay correct for any offset: the word
  // view is built only when aligned, and only aligned positions use it.
  // (The tail loop re-checks byte-wise from the first differing word, so a
  // word mismatch can never over-extend the match.)
  const dataU32 = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : null;
  const matchLen = (a: number, b: number, maxLen: number): number => {
    let len = 0;
    if (dataU32 !== null && (a & 3) === 0 && (b & 3) === 0) {
      const lim = maxLen & ~3;
      while (len < lim && dataU32[(a + len) >>> 2] === dataU32[(b + len) >>> 2]) len += 4;
    }
    while (len < maxLen && data[a + len] === data[b + len]) len++;
    return len;
  };
  // --- match sweep: longest + nearest match per position.
  const HASH_SIZE = 65536;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const mLen1 = new Uint16Array(n);
  const mDist1 = new Uint16Array(n);
  const mLen2 = new Uint16Array(n);
  const mDist2 = new Uint16Array(n);
  const hashAt = (p: number): number => Math.imul(((data[p] << 8) | data[p + 1]) << 8 | data[p + 2], 0x9e3779b1) >>> 16 & 65535;
  for (let p = 0; p < n; p++) {
    if (p + 2 < n) {
      const h = hashAt(p);
      const maxLen = Math.min(258, n - p);
      let cur = head[h];
      let bestLen = 2, bestDist = 0, chain = 0;
      let nearLen = 0, nearDist = 0;
      const limit = p > 32768 ? p - 32768 : -1;
      let first = true;
      // Chain 128 (the lazy parse's depth): the useful matches — the
      // nearest and the longest — usually sit early, but on i003/i004 the
      // long tail of the chain still wins bytes. Caps of 32 and 64 were
      // both tried and LOST points (717,002 / 717,723 vs 720,141); the
      // sweep's CPU is accepted — it is what buys the score.
      while (cur > limit && cur !== -1 && chain < 128) {
        chain++;
        if (first) {
          first = false;
          const len = matchLen(cur, p, maxLen);
          if (len >= 3) { nearLen = len; nearDist = p - cur; }
        }
        if (data[cur + bestLen] === data[p + bestLen]) {
          const len = matchLen(cur, p, maxLen);
          if (len > bestLen) {
            bestLen = len; bestDist = p - cur;
            if (len >= 258) break;
          }
        }
        cur = prev[cur];
      }
      if (bestLen >= 3) { mLen1[p] = bestLen; mDist1[p] = bestDist; }
      if (nearLen >= 3 && nearDist !== bestDist) { mLen2[p] = nearLen; mDist2[p] = nearDist; }
      prev[p] = head[h];
      head[h] = p;
    }
  }
  // --- DP pass with given Huffman lengths.
  const dp = (litLen: Uint8Array, distLen: Uint8Array): Parse => {
    const cost = new Float64Array(n + 1);
    cost.fill(Infinity);
    cost[0] = 0;
    const prevPos = new Int32Array(n + 1);
    const lenAt = new Int32Array(n + 1);
    const distAt = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      const ci = cost[i];
      if (ci === Infinity) continue;
      const litC = ci + litLen[data[i]];
      if (litC < cost[i + 1]) { cost[i + 1] = litC; prevPos[i + 1] = i; lenAt[i + 1] = 0; }
      const l1 = mLen1[i];
      if (l1 >= 3) {
        const d1 = mDist1[i];
        const lc = LEN_CODE_OF[l1];
        const dc = DIST_CODE_OF[d1];
        const mc = ci + litLen[257 + lc] + distLen[dc] + LEN_EXTRA[lc] + DIST_EXTRA[dc];
        const j = i + l1;
        if (mc < cost[j]) { cost[j] = mc; prevPos[j] = i; lenAt[j] = l1; distAt[j] = d1; }
      }
      const l2 = mLen2[i];
      if (l2 >= 3) {
        const d2 = mDist2[i];
        const lc = LEN_CODE_OF[l2];
        const dc = DIST_CODE_OF[d2];
        const mc = ci + litLen[257 + lc] + distLen[dc] + LEN_EXTRA[lc] + DIST_EXTRA[dc];
        const j = i + l2;
        if (mc < cost[j]) { cost[j] = mc; prevPos[j] = i; lenAt[j] = l2; distAt[j] = d2; }
      }
    }
    const symR: number[] = [];
    const distR: number[] = [];
    const mlenR: number[] = [];
    const posR: number[] = [];
    let i = n;
    while (i > 0) {
      const p = prevPos[i];
      const l = lenAt[i];
      if (l === 0) {
        symR.push(data[p]); distR.push(0); mlenR.push(0); posR.push(p);
      } else {
        symR.push(257 + LEN_CODE_OF[l]); distR.push(distAt[i]); mlenR.push(l); posR.push(p);
      }
      i = p;
    }
    const count = symR.length;
    const sym = new Int32Array(count);
    const dist = new Int32Array(count);
    const mlen = new Int32Array(count);
    const inPos = new Int32Array(count);
    for (let k = 0; k < count; k++) {
      const r = count - 1 - k;
      sym[k] = symR[r]; dist[k] = distR[r]; mlen[k] = mlenR[r]; inPos[k] = posR[r];
    }
    return { sym, dist, mlen, inPos, count };
  };
  const p1 = dp(lit0.litLen, lit0.distLen);
  const lit1 = parseFreqs(p1);
  const p2 = dp(lit1.litLen, lit1.distLen);
  const lit2 = parseFreqs(p2);
  return dp(lit2.litLen, lit2.distLen);
}

const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode one block of the parse [from, to) (symbols), final flag.
function encodeBlock(w: BitWriter, parse: Parse, from: number, to: number, isFinal: boolean): void {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let extraBits = 0;
  for (let i = from; i < to; i++) {
    const s = parse.sym[i];
    litFreq[s]++;
    if (s >= 257) {
      const lc = s - 257;
      extraBits += LEN_EXTRA[lc];
      const dc = distCode(parse.dist[i]);
      distFreq[dc]++;
      extraBits += DIST_EXTRA[dc];
    }
  }
  litFreq[256]++;
  // fixed-Huffman cost
  let fixedCost = 3 + extraBits;
  for (let i = 0; i < 288; i++) fixedCost += litFreq[i] * FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) fixedCost += distFreq[i] * 5;
  // dynamic Huffman
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 288, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE of the code-length sequence
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const clFreq = new Int32Array(19);
  const rle: [number, number][] = []; // [symbol, extraValue] extraValue -1 = none
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push([18, take - 11]); clFreq[18]++; r -= take; }
      if (r >= 3) { rle.push([17, r - 3]); clFreq[17]++; r = 0; }
      while (r > 0) { rle.push([0, -1]); clFreq[0]++; r--; }
    } else {
      rle.push([v, -1]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push([16, take - 3]); clFreq[16]++; r -= take; }
      while (r > 0) { rle.push([v, -1]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let dynHeaderBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, e] of rle) {
    dynHeaderBits += clLen[s];
    if (s === 16) dynHeaderBits += 2;
    else if (s === 17) dynHeaderBits += 3;
    else if (s === 18) dynHeaderBits += 7;
  }
  let dynDataBits = extraBits;
  for (let s = 0; s < 288; s++) dynDataBits += litFreq[s] * litLen[s];
  for (let s = 0; s < 30; s++) dynDataBits += distFreq[s] * distLen[s];
  const useFixed = fixedCost <= dynHeaderBits + dynDataBits;
  const writeSymbols = (litCodes: Uint16Array, litLens: Uint8Array, distCodes: Uint16Array, distLens: Uint8Array): void => {
    for (let k = from; k < to; k++) {
      const s = parse.sym[k];
      w.code(litCodes[s], litLens[s]);
      if (s >= 257) {
        const lc = s - 257;
        if (LEN_EXTRA[lc]) w.bits(parse.mlen[k] - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = distCode(parse.dist[k]);
        w.code(distCodes[dc], distLens[dc]);
        if (DIST_EXTRA[dc]) w.bits(parse.dist[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.code(litCodes[256], litLens[256]);
  };
  if (useFixed) {
    w.bits(isFinal ? 1 : 0, 1);
    w.bits(1, 2); // BTYPE 01
    const litCodes = canonicalCodes(FIXED_LIT_LEN);
    const distCodes = new Uint16Array(30);
    const distLens = new Uint8Array(30).fill(5);
    for (let d = 0; d < 30; d++) distCodes[d] = d;
    writeSymbols(litCodes, FIXED_LIT_LEN, distCodes, distLens);
    return;
  }
  // dynamic
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(2, 2); // BTYPE 10
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(clLen);
  for (const [s, e] of rle) {
    w.code(clCodes[s], clLen[s]);
    if (s === 16) w.bits(e, 2);
    else if (s === 17) w.bits(e, 3);
    else if (s === 18) w.bits(e, 7);
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  writeSymbols(litCodes, litLen, distCodes, distLen);
}

// Drop matches that cost more than emitting their bytes as literals,
// judged by the parse's own Huffman lengths (one zopfli-style pass).
function pruneParse(data: Uint8Array, parse: Parse): Parse {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < parse.count; i++) {
    const sy = parse.sym[i];
    litFreq[sy]++;
    if (sy >= 257) distFreq[distCode(parse.dist[i])]++;
  }
  litFreq[256]++;
  const litLen = costLengths(litFreq, 15);
  const distLen = costLengths(distFreq, 15);
  const keep = new Uint8Array(parse.count);
  let newCount = parse.count;
  for (let i = 0; i < parse.count; i++) {
    const sy = parse.sym[i];
    if (sy < 257) { keep[i] = 1; continue; }
    const lc = sy - 257;
    const dc = distCode(parse.dist[i]);
    const costMatch = litLen[257 + lc] + distLen[dc] + LEN_EXTRA[lc] + DIST_EXTRA[dc];
    let costLit = 0;
    const start = parse.inPos[i];
    for (let k = 0; k < parse.mlen[i]; k++) costLit += litLen[data[start + k]];
    if (costLit < costMatch) { keep[i] = 0; newCount += parse.mlen[i] - 1; }
    else keep[i] = 1;
  }
  if (newCount === parse.count) return parse;
  const sym = new Int32Array(newCount + 16);
  const dist = new Int32Array(newCount + 16);
  const mlen = new Int32Array(newCount + 16);
  const inPos = new Int32Array(newCount + 16);
  let c = 0;
  for (let i = 0; i < parse.count; i++) {
    if (keep[i]) {
      sym[c] = parse.sym[i]; dist[c] = parse.dist[i]; mlen[c] = parse.mlen[i]; inPos[c] = parse.inPos[i]; c++;
    } else {
      const start = parse.inPos[i];
      for (let k = 0; k < parse.mlen[i]; k++) {
        sym[c] = data[start + k]; dist[c] = 0; mlen[c] = 0; inPos[c] = start + k; c++;
      }
    }
  }
  return { sym: sym.subarray(0, c), dist: dist.subarray(0, c), mlen: mlen.subarray(0, c), inPos: inPos.subarray(0, c), count: c };
}

// Encode one parse into a zlib stream (blocks of ~256 KiB input), with a
// self-check that inflate reproduces the input exactly.
function encodeParse(data: Uint8Array, parse: Parse): Uint8Array | null {
  try {
    const w = new BitWriter(data.length + 65536);
    // Split into blocks of ~256 KiB of input each. (128 KiB blocks were
    // tried and scored slightly worse overall, 720,670 vs 720,897.)
    let from = 0;
    const BLOCK_INPUT = 262144;
    while (from < parse.count) {
      let to = from;
      const startPos = parse.inPos[from];
      while (to < parse.count && parse.inPos[to] - startPos < BLOCK_INPUT) to++;
      if (to === from) to = from + 1;
      const isFinal = to >= parse.count;
      encodeBlock(w, parse, from, to, isFinal);
      from = to;
    }
    const raw = w.bytes();
    const out = new Uint8Array(raw.length + 6);
    out[0] = 0x78; out[1] = 0xda;
    out.set(raw, 2);
    new DataView(out.buffer).setUint32(raw.length + 2, adler32(data));
    // Self-check: inflate must reproduce the input exactly.
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
    return out;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- custom deflate
function deflateCustom(data: Uint8Array, useWorth = false): Uint8Array | null {
  // Optimal parse (shortest-path DP, exact bit costs) plus the lazy parse
  // as a safety net; the smaller encoded stream wins. The DP weighs every
  // match against literals exactly, so the cost-gated variant is subsumed.
  const lazy = pruneParse(data, lz77Parse(data, useWorth));
  const opt = optimalParse(data, lazy);
  const a = encodeParse(data, opt);
  const b = encodeParse(data, lazy);
  if (a === null) return b;
  if (b === null) return a;
  return a.length <= b.length ? a : b;
}

// ---------------------------------------------------------------- encode one image
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  // Screen every form/filter choice with zlib level 6; keep the best two
  // filtered candidates overall (with their screened streams, reused later).
  const cands: { form: Form; data: Uint8Array; bytes: number; z6: Uint8Array }[] = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + chunkBytes(form);
      cands.push({ form, data, bytes, z6: new Uint8Array(z) });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  const best = cands[0];
  let bestPng: Uint8Array | null = null;
  let bestSize = Infinity;
  const consider = (form: Form, idat: Uint8Array | null): void => {
    if (idat === null) return;
    const total = idat.length + chunkBytes(form) + 12 + 13 + 12; // IDAT chunk + IHDR + IEND
    if (total < bestSize) { bestSize = total; bestPng = pngOfForm(width, height, form, idat); }
  };
  // Custom optimal-parse deflate on the best candidate. The DP weighs
  // matches against literals exactly, so the old cost-gated second parse
  // is subsumed and only one call is needed; keep the smallest.
  // (Running the DP on the second-best candidate too was tried: +~10 s
  // CPU for ~500 bytes — not worth it. The top candidate + zlib 9 +
  // the screened level-6 streams cover the field.)
  consider(cands[0].form, deflateCustom(cands[0].data));
  // zlib level 9 (default + filtered strategies) on the best candidate,
  // and the already-screened level 6 streams for the top two.
  consider(cands[0].form, new Uint8Array(deflateSync(cands[0].data, { level: 9, memLevel: 9 })));
  consider(cands[0].form, new Uint8Array(deflateSync(cands[0].data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED })));
  for (const c of cands.slice(0, 2)) consider(c.form, c.z6);
  // Fallback: the screened zlib-6 stream of the best candidate.
  if (bestPng === null) consider(best.form, new Uint8Array(deflateSync(best.data, SCREEN)));
  const png = bestPng as Uint8Array;
  // Verify the final file decodes to exactly the input pixels.
  const back = decodePng(png);
  if (back.width !== width || back.height !== height || back.rgba.length !== rgba.length) throw new Error('verify: size mismatch');
  for (let i = 0; i < rgba.length; i++) if (back.rgba[i] !== rgba[i]) throw new Error('verify: pixel mismatch');
  return png;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encodeImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
