'use strict';
// Pure helpers for the terminal browser: PNG decoding, the three ways of
// drawing a frame (kitty, sixel, quarter blocks), terminal input parsing and
// finding a Chromium. No dependencies, so it runs anywhere Node 22 does.
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

// ---------- PNG (8-bit RGB/RGBA, non-interlaced: what Chromium emits) ----------
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8, w = 0, h = 0, type = 0, depth = 0, interlace = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), name = buf.toString('ascii', p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (name === 'IHDR') {
      w = body.readUInt32BE(0); h = body.readUInt32BE(4);
      depth = body[8]; type = body[9]; interlace = body[12];
    } else if (name === 'IDAT') idat.push(body);
    else if (name === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace || (type !== 2 && type !== 6)) {
    throw new Error(`unsupported PNG (depth ${depth}, type ${type})`);
  }
  const bpp = type === 6 ? 4 : 3, stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (!decodePng.out || decodePng.out.length !== h * stride) decodePng.out = new Uint8Array(h * stride);
  const out = decodePng.out; // reused: callers use a frame before decoding the next
  // One loop per filter type: a branch per byte is what made this slow.
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
    if (f === 0 || (f === 2 && !y)) out.set(raw.subarray(src, src + stride), dst);
    else if (f === 1) {
      for (let x = 0; x < bpp; x++) out[dst + x] = raw[src + x];
      for (let x = bpp; x < stride; x++) out[dst + x] = raw[src + x] + out[dst + x - bpp];
    } else if (f === 2) {
      for (let x = 0; x < stride; x++) out[dst + x] = raw[src + x] + out[up + x];
    } else if (f === 3) {
      for (let x = 0; x < stride; x++) {
        out[dst + x] = raw[src + x] + (((x >= bpp ? out[dst + x - bpp] : 0) + (y ? out[up + x] : 0)) >> 1);
      }
    } else if (f === 4) {
      for (let x = 0; x < bpp; x++) out[dst + x] = raw[src + x] + (y ? out[up + x] : 0);
      for (let x = bpp; x < stride; x++) {
        const a = out[dst + x - bpp], b = y ? out[up + x] : 0, c = y ? out[up + x - bpp] : 0;
        let pa = b - c, pb = a - c, pc = pa + pb;
        if (pa < 0) pa = -pa;
        if (pb < 0) pb = -pb;
        if (pc < 0) pc = -pc;
        out[dst + x] = raw[src + x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    }
  }
  return { width: w, height: h, bpp, data: out };
}

// ---------- kitty graphics protocol ----------
// One picture, sent in the 4096-byte pieces the protocol asks for.
function kittySend(head, payload) {
  const b64 = payload.toString('base64');
  let s = '';
  for (let i = 0; i < b64.length || !i; i += 4096) {
    const more = i + 4096 < b64.length ? 1 : 0;
    s += `\x1b_G${i ? '' : head + ','}m=${more};${b64.slice(i, i + 4096)}\x1b\\`;
  }
  return s;
}
// Draws image `id` at the cursor, scaled to cols x rows cells, cursor unmoved.
const kittyImage = (png, id, cols, rows) => kittySend(`a=T,f=100,i=${id},q=2,C=1,c=${cols},r=${rows}`, png);

// ---------- only what changed (for slow links such as SSH) ----------
// Tile edges every `step` up to `n`.
function edges(n, step) {
  const e = [];
  for (let v = 0; v < n; v += step) e.push(v);
  e.push(n);
  return e;
}
// Which tiles (edges xs, ys in pixels) differ from the frame kept in `last`, which then
// keeps this one. No earlier frame of the same size: every tile.
function changedTiles(img, last, xs, ys) {
  const nx = xs.length - 1, ny = ys.length - 1, flags = new Uint8Array(nx * ny);
  const { width, height, bpp, data } = img, stride = width * bpp;
  const a = Buffer.from(data.buffer, data.byteOffset, data.length);
  if (last.width !== width || last.height !== height || last.bpp !== bpp || !last.data) {
    flags.fill(1);
    Object.assign(last, { width, height, bpp, data: Buffer.alloc(data.length) });
  } else {
    for (let ty = 0; ty < ny; ty++) {
      for (let y = ys[ty], end = Math.min(ys[ty + 1], height); y < end; y++) {
        for (let tx = 0, k = ty * nx; tx < nx; tx++, k++) {
          if (flags[k]) continue;
          const o = y * stride + xs[tx] * bpp, e = y * stride + xs[tx + 1] * bpp;
          if (a.compare(last.data, o, e, o, e)) flags[k] = 1;
        }
      }
    }
  }
  a.copy(last.data);
  return flags;
}
// A frame for kitty, only its changed tiles (8x4 cells), each as zlib'd raw pixels
// scaled into its own cells. A tile swaps between two ids, the new one up before the
// old one goes, so nothing flickers. `state` ({}) carries the last frame between calls;
// a fresh one redraws everything.
function kittyFrame(img, cols, rows, top, state) {
  state.ids ||= [];
  const cx = edges(cols, 8), cy = edges(rows, 4);
  const xs = cx.map((c) => Math.round((c * img.width) / cols)), ys = cy.map((r) => Math.round((r * img.height) / rows));
  const flags = changedTiles(img, state.last ||= {}, xs, ys), nx = cx.length - 1;
  const { bpp, data } = img, stride = img.width * bpp;
  let s = '';
  for (let k = 0; k < flags.length; k++) {
    if (!flags[k]) continue;
    const tx = k % nx, ty = (k - tx) / nx, w = xs[tx + 1] - xs[tx], h = Math.min(ys[ty + 1], img.height) - ys[ty];
    if (w <= 0 || h <= 0) continue;
    const px = Buffer.alloc(w * h * bpp);
    for (let y = 0; y < h; y++) {
      const o = (ys[ty] + y) * stride + xs[tx] * bpp;
      px.set(data.subarray(o, o + w * bpp), y * w * bpp);
    }
    const old = state.ids[k], id = old === 10 + 2 * k ? 11 + 2 * k : 10 + 2 * k;
    s += `\x1b[${top + cy[ty]};${1 + cx[tx]}H` + kittySend(`a=T,f=${bpp * 8},s=${w},v=${h},o=z,i=${id},q=2,C=1,c=${cx[tx + 1] - cx[tx]},r=${cy[ty + 1] - cy[ty]}`, zlib.deflateSync(px));
    if (old) s += kittyDelete(old);
    state.ids[k] = id;
  }
  return s;
}
const kittyDelete = (id) => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;

// ---------- sixel: fixed 6x7x6 colour cube with 4x4 ordered dithering ----------
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const PALETTE = []; // colour definitions; a picture defines only those it uses (small pictures over SSH)
for (let i = 0; i < 252; i++) {
  const pc = (v, n) => Math.round((v / n) * 100);
  PALETTE[i] = `#${i};2;${pc(Math.floor(i / 42), 5)};${pc(Math.floor(i / 6) % 7, 6)};${pc(i % 6, 5)}`;
}
// Dithered channel -> palette part, per Bayer threshold, so the pixel loop is three lookups.
const QR = new Uint8Array(16 * 256), QG = new Uint8Array(16 * 256), QB = new Uint8Array(16 * 256);
for (let t = 0; t < 16; t++) {
  for (let v = 0; v < 256; v++) {
    const q = (n) => Math.max(0, Math.min(n, Math.round((v / 255) * n + t / 16 - 0.5)));
    QR[t * 256 + v] = q(5) * 42; QG[t * 256 + v] = q(6) * 6; QB[t * 256 + v] = q(5);
  }
}
// Encoded straight into reused byte buffers: building it as JS strings made the garbage
// collector the biggest cost during video.
let six = { idx: null, bits: null, buf: Buffer.alloc(1 << 20) };
function sixel(img, maxH, ox = 0, oy = 0, tileW = img.width) {
  const { bpp, data } = img;
  const w = Math.min(tileW, img.width - ox);
  const h = Math.min(img.height, maxH) - oy;
  if (!six.idx || six.idx.length < w * h) six.idx = new Uint8Array(w * h);
  if (!six.bits || six.bits.length < 256 * w) six.bits = new Uint8Array(256 * w);
  const { idx, bits } = six;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = ((oy + y) * img.width + ox + x) * bpp, d = (BAYER[((oy + y) & 3) * 4 + ((ox + x) & 3)]) << 8;
      idx[y * w + x] = QR[d + data[o]] + QG[d + data[o + 1]] + QB[d + data[o + 2]];
    }
  }
  let buf = six.buf, n = 0;
  const room = (k) => {
    if (n + k <= buf.length) return;
    const bigger = Buffer.alloc(Math.max(buf.length * 2, n + k));
    buf.copy(bigger, 0, 0, n); buf = six.buf = bigger;
  };
  const str = (t) => { room(t.length); n += buf.write(t, n, 'latin1'); };
  const num = (v) => { // a small decimal number, without making a string
    room(4);
    if (v >= 100) buf[n++] = 48 + ((v / 100) | 0);
    if (v >= 10) buf[n++] = 48 + (((v / 10) | 0) % 10);
    buf[n++] = 48 + (v % 10);
  };
  const run = (count, ch) => {
    if (count > 3) { room(1); buf[n++] = 33; if (count >= 1000) str(String(count)); else num(count); room(1); buf[n++] = ch; }
    else { room(count); for (let i = 0; i < count; i++) buf[n++] = ch; }
  };
  const inUse = new Uint8Array(256);
  for (let i = 0; i < w * h; i++) inUse[idx[i]] = 1;
  str(`\x1bP0;1;0q"1;1;${w};${h}`);
  for (let c = 0; c < 252; c++) if (inUse[c]) str(PALETTE[c]);
  const used = [], seen = new Uint8Array(256), lo = new Int32Array(256), hi = new Int32Array(256);
  for (let y0 = 0; y0 < h; y0 += 6) {
    used.length = 0;
    for (let r = 0; r < 6 && y0 + r < h; r++) {
      for (let x = 0; x < w; x++) {
        const c = idx[(y0 + r) * w + x];
        if (!seen[c]) { seen[c] = 1; used.push(c); lo[c] = x; hi[c] = x; }
        else if (x < lo[c]) lo[c] = x;
        else if (x > hi[c]) hi[c] = x;
        bits[c * w + x] |= 1 << r;
      }
    }
    for (const c of used) {
      // Only the span where this colour appears; the gap before it is one run of "empty".
      room(1); buf[n++] = 35; num(c); // #c
      if (lo[c]) run(lo[c], 63);
      let count = 0, prev = -1;
      for (let x = lo[c], end = hi[c]; x <= end; x++) {
        const v = bits[c * w + x];
        bits[c * w + x] = 0;
        if (v === prev) count++;
        else { if (count) run(count, 63 + prev); prev = v; count = 1; }
      }
      run(count, 63 + prev);
      room(1); buf[n++] = 36; // $
      seen[c] = 0;
    }
    room(1); buf[n++] = 45; // -
  }
  str('\x1b\\');
  return Buffer.from(buf.subarray(0, n)); // a copy: the work buffer is reused next frame
}

/**
 * A frame as sixel tiles, each placed at its cell: xterm, out of the box,
 * drops a sixel image wider or taller than 1000 pixels or longer than about
 * 600 KB, and showed a blank page instead. One image when it fits; else
 * tiles at most 960 pixels square, and a tile whose sixels still come to
 * more than 500 KB (dense text) split in half, by whole groups of 6 cell
 * rows, until each fits. Placed by cell, so a terminal that won't say its
 * cell size leaves the cells a guess, and a wrong guess shows at the seams:
 * the fewer tiles the better.
 */
const SIXEL_MAX = 500000;
function sixelTiles(img, maxH, cellW, cellH, top, last) {
  const h = Math.min(img.height, maxH), parts = [];
  const tw = img.width <= 1000 ? img.width : Math.max(1, Math.floor(960 / cellW)) * cellW;
  const unit = 6 * cellH;   // a whole number of cell rows and of sixel bands
  const th = h <= 996 ? h : Math.max(1, Math.floor(996 / unit)) * unit;
  const band = cellH % 6 === 0 ? cellH : cellH % 3 === 0 ? 2 * cellH : cellH % 2 === 0 ? 3 * cellH : unit; // fewest whole rows making whole sixel bands
  const tile = (x, y, height, width = tw) => {
    const seq = sixel(img, y + height, x, y, width);
    if (seq.length > SIXEL_MAX && height > unit) {
      const half = Math.max(1, Math.floor(height / unit / 2)) * unit;
      tile(x, y, half, width);
      tile(x, y + half, height - half, width);
      return;
    }
    parts.push(Buffer.from(`\x1b[${top + y / cellH};${1 + x / cellW}H`), seq);
  };
  // With `last` (only when the cell size is known, or the pieces would not line up):
  // each band of cell rows sends just the span from its first to last changed 8 columns.
  const xs = last && edges(img.width, 8 * cellW), ys = last && edges(h, band);
  const flags = last && changedTiles(img.height > h ? { ...img, height: h, data: img.data.subarray(0, h * img.width * img.bpp) } : img, last, xs, ys);
  if (flags && !flags.every(Boolean)) {
    const nx = xs.length - 1;
    for (let ty = 0; ty < ys.length - 1; ty++) {
      const row = flags.subarray(ty * nx, ty * nx + nx), a = row.indexOf(1), b = row.lastIndexOf(1);
      if (a < 0) continue;
      for (let x = xs[a]; x < xs[b + 1]; x += tw) tile(x, ys[ty], ys[ty + 1] - ys[ty], Math.min(tw, xs[b + 1] - x));
    }
    return Buffer.concat(parts);
  }
  for (let y = 0; y < h; y += th) {
    for (let x = 0; x < img.width; x += tw) tile(x, y, Math.min(th, h - y));
  }
  return Buffer.concat(parts);
}

// ---------- quarter blocks: each cell is 2x2 pixels in two colours, truecolor ----------
// Each pixel is the average of its share of a larger frame, and the four are split into
// the two colour groups that fit them best, drawn with one of the quadrant characters.
// `prev` (3 ints per cell) holds what was last drawn so only changed cells are re-sent.
// `text` (cell index -> [char, rgb]) puts the page's own characters in cells instead.
const QUAD = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█';
const dist = (a, b) => Math.abs((a >> 16) - (b >> 16)) + Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)) + Math.abs((a & 255) - (b & 255));
function blocks(img, cols, rows, top, prev, text) {
  const { width: w, height: h, bpp, data } = img;
  let s = '', at = -1, fg = -1, bg = -1, wideAt = -1;
  const rgb = (v) => `${v >> 16};${(v >> 8) & 255};${v & 255}`;
  const q = new Float64Array(12); // 4 quadrants x r,g,b
  const avg = (x0, x1, y0, y1, o) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) { const i = (y * w + x) * bpp; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    }
    q[o] = r / n; q[o + 1] = g / n; q[o + 2] = b / n;
  };
  const pack = (r, g, b) => (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // The cell's source rectangle, split in four (each part at least one pixel).
      const xs = [0, 1, 2].map((k) => Math.min(w, Math.floor(((c * 2 + k) * w) / (cols * 2))));
      const ys = [0, 1, 2].map((k) => Math.min(h, Math.floor(((r * 2 + k) * h) / (rows * 2))));
      for (let k = 0; k < 2; k++) { if (xs[k + 1] <= xs[k]) xs[k + 1] = Math.min(w, xs[k] + 1); if (ys[k + 1] <= ys[k]) ys[k + 1] = Math.min(h, ys[k] + 1); }
      for (let k = 0; k < 4; k++) { // top-left, top-right, bottom-left, bottom-right
        const x = Math.min(xs[k & 1], w - 1), y = Math.min(ys[k >> 1], h - 1);
        avg(x, Math.max(x + 1, xs[(k & 1) + 1]), y, Math.max(y + 1, ys[(k >> 1) + 1]), k * 3);
      }
      // Best split of the four into two groups (7 ways), by squared error from group means.
      let best = Infinity, mask = 0, F = 0, B = 0;
      for (let m = 1; m < 15; m++) {
        if (m & 8) continue; // a split and its complement are the same split
        const sum = [0, 0, 0, 0, 0, 0], cnt = [0, 0];
        for (let k = 0; k < 4; k++) { const g = (m >> k) & 1; sum[g * 3] += q[k * 3]; sum[g * 3 + 1] += q[k * 3 + 1]; sum[g * 3 + 2] += q[k * 3 + 2]; cnt[g]++; }
        let err = 0;
        for (let k = 0; k < 4; k++) {
          const g = (m >> k) & 1;
          for (let ch = 0; ch < 3; ch++) { const d = q[k * 3 + ch] - sum[g * 3 + ch] / cnt[g]; err += d * d; }
        }
        if (err < best) {
          best = err; mask = m;
          F = pack(sum[3] / cnt[1], sum[4] / cnt[1], sum[5] / cnt[1]); B = pack(sum[0] / cnt[0], sum[1] / cnt[0], sum[2] / cnt[0]);
        }
      }
      const mean = pack((q[0] + q[3] + q[6] + q[9]) / 4, (q[1] + q[4] + q[7] + q[10]) / 4, (q[2] + q[5] + q[8] + q[11]) / 4);
      let t = F, b2 = B, glyph = QUAD[mask];
      if (dist(F, B) < 24) { t = b2 = mean; glyph = ' '; } // the two groups look alike: a plain background cell
      const k = r * cols + c, ch = text && text.get(k);
      if (wideAt === k) { prev[k * 3 + 2] = -1; continue; } // covered by the wide letter before it
      if (ch) { // the page's own character, on the cell's average colour (its pixel text is hidden)
        b2 = mean;
        t = ch[1] >= 0 ? ch[1] : ((b2 >> 16) * 299 + ((b2 >> 8) & 255) * 587 + (b2 & 255) * 114) / 1000 > 128 ? 0 : 0xffffff;
        glyph = ch[0];
      }
      const key = glyph.codePointAt(0), wide = ch && c < cols - 1 && cellWidth(key) === 2;
      if (wide) wideAt = k + 1;
      else if (ch && cellWidth(key) === 2) glyph = ' '; // no room for it in the last column
      if (prev[k * 3] === t && prev[k * 3 + 1] === b2 && prev[k * 3 + 2] === key) continue;
      prev[k * 3] = t; prev[k * 3 + 1] = b2; prev[k * 3 + 2] = key;
      if (at !== k) s += `\x1b[${top + r};${c + 1}H`;
      if (glyph !== ' ' && t !== fg) { s += `\x1b[38;2;${rgb(t)}m`; fg = t; }
      if (b2 !== bg) { s += `\x1b[48;2;${rgb(b2)}m`; bg = b2; }
      s += glyph;
      at = wide ? -1 : k + 1; // where a wide letter leaves the cursor differs between terminals
    }
    at = -1;
  }
  return s && s + '\x1b[0m';
}

// Cells a character takes in a terminal: 2 for East Asian wide letters and emoji, 0 for
// combining marks and zero-width joiners, 1 otherwise (a short wcwidth). Emoji are those
// shown as pictures by default, in the Basic Plane too (✅ ❌ ⭐ ⚡ ⌛).
const WIDE = [[0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x20000, 0x3fffd]];
function cellWidth(cp) {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  return WIDE.some(([a, b]) => cp >= a && cp <= b) || /\p{Emoji_Presentation}/u.test(String.fromCodePoint(cp)) ? 2 : 1;
}
// Page text (titles, URLs, dialog messages, file names) is the page's to choose. Control
// characters in it would be terminal commands (set the clipboard, move the cursor, draw),
// so every one is replaced before it reaches the screen. So are the bidi overrides, which
// would let a title reverse what is drawn after it in a terminal that does bidi.
const safeText = (t) => String(t).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
// A URL as the address bar shows it at rest: without user:pass@, which can push the real
// host off the end of the bar (https://bank.example:login@evil.example), as Chrome does.
const displayUrl = (u) => String(u || '').replace(/^([a-z][\w+.-]*:\/\/)[^/?#]*@/i, '$1');
// Cells a string takes.
const textWidth = (t) => [...String(t)].reduce((w, c) => w + cellWidth(c.codePointAt(0)), 0);
// Cut to n cells (wide characters count two), with an ellipsis when cut, padded to n.
function fit(t, n) {
  const chars = [...safeText(t)], cw = chars.map((c) => cellWidth(c.codePointAt(0)));
  let total = cw.reduce((a, b) => a + b, 0), s = chars.join('');
  if (total > n) { // keep what fits in n-1 cells, then the ellipsis
    s = ''; total = 0;
    for (let i = 0; i < chars.length && total + cw[i] <= n - 1; i++) { s += chars[i]; total += cw[i]; }
    if (n > 0) { s += '…'; total++; }
  }
  return s + ' '.repeat(Math.max(0, n - total));
}

// A computed colour as 0xRRGGBB; null when fully transparent; -1 when it is not rgb() (oklch(),
// lab(), color() stay in their own space when computed), which blocks() draws for contrast.
function colorOf(css) {
  // Only the alpha can make it transparent: rgb(0, 0, 0) ends in ", 0)" too, and is black.
  if (/^rgba\(\d+, \d+, \d+, 0\)$|\/ 0\)$/.test(css)) return null;
  const m = /^rgba?\((\d+), (\d+), (\d+)/.exec(css);
  return m ? (m[1] << 16) | (m[2] << 8) | +m[3] : -1;
}

// Text boxes from DOMSnapshot.captureSnapshot laid onto the cell grid, one character per
// cell. TEXT_STYLES is the computedStyles list the snapshot must be taken with.
const TEXT_STYLES = ['color', 'visibility', 'opacity', 'overflow-x', 'overflow-y', 'clip'];
function textCells(snap, cols, rows, cssPerCol, cssPerRow) {
  const cells = new Map(), str = snap.strings, boxes = [], marks = [];
  const top = snap.documents[0];
  if (!top) return cells;
  // A document's text, moved by (dx, dy) to the viewport and cut to the frame it shows in.
  // Same-site iframes are documents of their own here, placed by their <iframe> element.
  const addDoc = (doc, dx, dy, frame, depth) => {
    const { layout, textBoxes, nodes } = doc;
    const layoutOf = new Map();
    layout.nodeIndex.forEach((n, li) => layoutOf.set(n, li));
    const style = (li, k) => str[layout.styles[li][k]] || '';
    // The visible rectangle of a node: its ancestors' clipping (overflow, clip) intersected,
    // or null when an ancestor is transparent. Text in a closed menu or a "skip to content"
    // link has a layout but is never painted, and must not be drawn. Worked out from the top
    // down without recursion: a page can nest elements deeper than the call stack goes.
    const clipCache = new Map([[-1, frame ? [frame[0] - dx, frame[1] - dy, frame[2] - dx, frame[3] - dy] : [-Infinity, -Infinity, Infinity, Infinity]]]);
    const visibleRect = (n) => {
      const chain = [];
      for (let a = n; !clipCache.has(a); a = nodes.parentIndex[a]) chain.push(a);
      let r = clipCache.get(chain.length ? nodes.parentIndex[chain[chain.length - 1]] : n);
      for (let i = chain.length - 1; i >= 0; i--) {
        const li = layoutOf.get(chain[i]);
        if (r && li !== undefined) {
          if (style(li, 2) === '0') r = null;
          else if (style(li, 3) !== 'visible' || style(li, 4) !== 'visible' || (style(li, 5) && style(li, 5) !== 'auto')) {
            const [x, y, w, h] = layout.bounds[li];
            r = [Math.max(r[0], x), Math.max(r[1], y), Math.min(r[2], x + w), Math.min(r[3], y + h)];
            if (r[0] >= r[2] || r[1] >= r[3]) r = null;
          }
        }
        clipCache.set(chain[i], r);
      }
      return r;
    };
    for (let i = 0; i < textBoxes.layoutIndex.length; i++) {
      const li = textBoxes.layoutIndex[i], [x, y, bw, bh] = textBoxes.bounds[i];
      const full = str[layout.text[li]];
      if (!full || bh < 4 || style(li, 1) === 'hidden') continue; // tiny text has no room in a cell
      const clip = visibleRect(nodes.parentIndex[layout.nodeIndex[li]]);
      const cx = x + bw / 2, cy = y + bh / 2;
      if (!clip || cx < clip[0] || cx > clip[2] || cy < clip[1] || cy > clip[3]) continue;
      const row = Math.floor((y + dy + bh / 2) / cssPerRow);
      if (row < 0 || row >= rows) continue;
      const color = colorOf(style(li, 0));
      if (color === null) continue; // transparent text
      boxes.push({ x: x + dx, bw, row, part: [...full.substr(textBoxes.start[i], textBoxes.length[i])],
        // Clipped only where its box really cuts it (an ellipsis), not by rounding at the edge.
        left: clip[0] > x + 1 ? Math.round((clip[0] + dx) / cssPerCol) : -Infinity,
        right: clip[2] < x + bw - 1 ? Math.floor((clip[2] + dx) / cssPerCol) : Infinity,
        color });
    }
    // Checkboxes, radio buttons and switches are a few pixels each, a smudge at this size, so
    // they become one character that shows their state. Styled ones often hide the real input
    // (opacity 0) right over the box they draw, so only its ancestors' visibility counts.
    const checked = new Set((nodes.inputChecked && nodes.inputChecked.index) || []);
    const inner = nodes.contentDocumentIndex || { index: [], value: [] };
    layout.nodeIndex.forEach((n, li) => {
      const [x, y, bw, bh] = layout.bounds[li];
      const k = inner.index.indexOf(n), child = k >= 0 && snap.documents[inner.value[k]];
      if (child && depth < 8) {
        const clip = visibleRect(n);
        if (clip) {
          const r = [Math.max(clip[0], x), Math.max(clip[1], y), Math.min(clip[2], x + bw), Math.min(clip[3], y + bh)];
          if (r[0] < r[2] && r[1] < r[3]) {
            addDoc(child, dx + x - (child.scrollOffsetX || 0), dy + y - (child.scrollOffsetY || 0),
              [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy], depth + 1);
          }
        }
        return;
      }
      const name = str[(nodes.nodeName || [])[n]];
      const attrs = (nodes.attributes && nodes.attributes[n]) || [];
      const attr = (a) => { for (let i = 0; i < attrs.length; i += 2) if (str[attrs[i]] === a) return str[attrs[i + 1]]; return null; };
      const type = name === 'INPUT' ? (attr('type') || '').toLowerCase() : null;
      const role = attr('role');
      let kind = null, on = false;
      if (type === 'checkbox' || type === 'radio') { kind = type; on = checked.has(n); }
      else if (role === 'checkbox' || role === 'switch' || role === 'radio') { kind = role === 'radio' ? 'radio' : 'checkbox'; on = attr('aria-checked') === 'true'; }
      if (!kind) return;
      if (bw < 4 || bh < 4) return;
      const clip = visibleRect(nodes.parentIndex[n]), cx = x + bw / 2, cy = y + bh / 2;
      if (!clip || cx < clip[0] || cx > clip[2] || cy < clip[1] || cy > clip[3]) return;
      const row = Math.floor((cy + dy) / cssPerRow), col = Math.floor((cx + dx) / cssPerCol);
      if (row < 0 || row >= rows || col < 0 || col >= cols) return;
      marks.push([row * cols + col, kind === 'radio' ? (on ? '◉' : '○') : (on ? '☒' : '☐'), colorOf(style(li, 0)) ?? -1]);
    });
  };
  addDoc(top, -(top.scrollOffsetX || 0), -(top.scrollOffsetY || 0), null, 0);
  // Left to right along each row, letters side by side from where the run starts (pages are
  // laid out in a monospace font one cell wide). A run that would start inside the one before
  // it on the same line is moved along rather than written over it.
  boxes.sort((a, b) => a.row - b.row || a.x - b.x);
  // Separate items (menu entries, labels) that had a gap between them keep at least one cell
  // of it. Text cut off by its box (an ellipsis) is cut at the box's edge.
  let rowAt = -1, rowEnd = -1, endX = -Infinity;
  for (const { x, bw, row, part, color, left, right } of boxes) {
    if (row !== rowAt) { rowAt = row; rowEnd = -1; endX = -Infinity; }
    const natural = Math.round(x / cssPerCol), gap = x - endX >= 2 ? 1 : 0;
    const start = natural < rowEnd + gap && natural >= rowEnd - 12 ? rowEnd + gap : natural;
    let col = start;
    for (const ch of part) {
      const cw = cellWidth(ch.codePointAt(0));
      if (!cw) continue; // combining marks would draw over the letter before
      if (ch !== ' ' && !/[\x00-\x1f\x7f-\x9f]/.test(ch) && col >= 0 && col >= left && col + cw - 1 < right && col + cw - 1 < cols) {
        cells.set(row * cols + col, [ch, color]);
        if (cw === 2) cells.delete(row * cols + col + 1);
      }
      col += cw;
    }
    rowEnd = Math.max(rowEnd, col);
    endX = Math.max(endX, x + bw);
  }
  for (const [k, glyph, color] of marks) cells.set(k, [glyph, color]);
  return cells;
}

// ---------- keyboard: DOM key/code/keyCode for what the terminal sends ----------
const NAMED = {
  Enter: ['Enter', 13], Tab: ['Tab', 9], Backspace: ['Backspace', 8], Escape: ['Escape', 27],
  ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39], Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34], Insert: ['Insert', 45], Delete: ['Delete', 46],
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = [`F${i}`, 111 + i];
const PUNCT = {
  ' ': ['Space', 32], '-': ['Minus', 189], _: ['Minus', 189], '=': ['Equal', 187],
  '+': ['Equal', 187], ',': ['Comma', 188], '<': ['Comma', 188], '.': ['Period', 190],
  '>': ['Period', 190], '/': ['Slash', 191], '?': ['Slash', 191], ';': ['Semicolon', 186],
  ':': ['Semicolon', 186], "'": ['Quote', 222], '"': ['Quote', 222], '[': ['BracketLeft', 219],
  '{': ['BracketLeft', 219], ']': ['BracketRight', 221], '}': ['BracketRight', 221],
  '\\': ['Backslash', 220], '|': ['Backslash', 220], '`': ['Backquote', 192], '~': ['Backquote', 192],
};
')!@#$%^&*('.split('').forEach((ch, i) => { PUNCT[ch] = [`Digit${i}`, 48 + i]; });

// {key, code, keyCode, text?, shift, alt, ctrl}
function keyInfo(key, mods = {}) {
  if (NAMED[key]) {
    const [code, keyCode] = NAMED[key];
    return { key, code, keyCode, text: key === 'Enter' ? '\r' : undefined, ...mods };
  }
  let code = 'Unidentified', keyCode = 0;
  if (/^[a-z]$/i.test(key)) { code = `Key${key.toUpperCase()}`; keyCode = key.toUpperCase().charCodeAt(0); }
  else if (/^[0-9]$/.test(key)) { code = `Digit${key}`; keyCode = 48 + +key; }
  else if (PUNCT[key]) [code, keyCode] = PUNCT[key];
  const shift = mods.shift || /^[A-Z]$/.test(key) || /^[!@#$%^&*()_+{}|:"<>?~]$/.test(key);
  return { key, code, keyCode, text: mods.ctrl ? undefined : key, ...mods, shift };
}

const CSI_TILDE = { 1: 'Home', 2: 'Insert', 3: 'Delete', 4: 'End', 5: 'PageUp', 6: 'PageDown',
  7: 'Home', 8: 'End', 15: 'F5', 17: 'F6', 18: 'F7', 19: 'F8', 20: 'F9', 21: 'F10', 23: 'F11', 24: 'F12' };
const CSI_FINAL = { A: 'ArrowUp', B: 'ArrowDown', C: 'ArrowRight', D: 'ArrowLeft', H: 'Home',
  F: 'End', P: 'F1', Q: 'F2', R: 'F3', S: 'F4', Z: 'Tab' };
const modsOf = (n) => ({ shift: !!(n - 1 & 1), alt: !!(n - 1 & 2), ctrl: !!(n - 1 & 4) });

// Splits a chunk of terminal input into events:
// {type:'key', ...keyInfo} | {type:'mouse', button, x, y, release, motion, wheel, mods}
// | {type:'paste', text} | {type:'reply', seq} (answers to our queries).
function parseInput(str, state = {}, final = false) {
  const ev = [];
  if (state.paste != null) str = state.paste + str, state.paste = null;
  if (state.esc) str = state.esc + str, state.esc = null;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (str.startsWith('\x1b[200~', i)) {
      const end = str.indexOf('\x1b[201~', i);
      if (end < 0) { state.paste = str.slice(i); break; }
      ev.push({ type: 'paste', text: str.slice(i + 6, end) });
      i = end + 6;
      continue;
    }
    // A sequence cut in two by the read (common over SSH) is kept for the next chunk.
    if (!final && ch === '\x1b' && /^\x1b([[O][<?]?[\d;]*)?$/.test(str.slice(i)) && str.length - i < 32) { state.esc = str.slice(i); break; }
    if (ch === '\x1b' && (str[i + 1] === '[' || str[i + 1] === 'O') && i + 2 < str.length) {
      const m = /^\x1b([[O])([<?]?)([\d;]*)([A-Za-z~])/.exec(str.slice(i, i + 32));
      if (m) {
        i += m[0].length;
        const [, intro, priv, params, fin] = m;
        const nums = params.split(';').map(Number);
        if (priv === '<' && (fin === 'M' || fin === 'm')) {
          const b = nums[0];
          ev.push({ type: 'mouse', x: nums[1], y: nums[2], release: fin === 'm',
            motion: !!(b & 32), wheel: b & 64 ? ['up', 'down', 'left', 'right'][b & 3] : null,
            button: ['left', 'middle', 'right', 'none'][b & 3],
            shift: !!(b & 4), alt: !!(b & 8), ctrl: !!(b & 16) });
        } else if (priv === '?' || fin === 't' || (intro === '[' && fin === 'c')) {
          ev.push({ type: 'reply', seq: m[0] });
        } else if (fin === '~') {
          if (CSI_TILDE[nums[0]]) ev.push({ type: 'key', ...keyInfo(CSI_TILDE[nums[0]], modsOf(nums[1] || 1)) });
        } else if (CSI_FINAL[fin]) {
          const mods = modsOf(nums[1] || 1);
          if (fin === 'Z') mods.shift = true;
          ev.push({ type: 'key', ...keyInfo(CSI_FINAL[fin], mods) });
        }
        continue;
      }
    }
    if (ch === '\x1b') {
      const next = str[i + 1];
      if (next === undefined || next === '\x1b') { ev.push({ type: 'key', ...keyInfo('Escape') }); i++; continue; }
      const [k] = parseInput(next); // Alt+key
      if (k && k.type === 'key') ev.push({ ...k, alt: true, text: undefined });
      i += 2;
      continue;
    }
    const cp = str.codePointAt(i);
    const len = cp > 0xffff ? 2 : 1;
    i += len;
    if (cp === 13 || cp === 10) ev.push({ type: 'key', ...keyInfo('Enter') });
    else if (cp === 9) ev.push({ type: 'key', ...keyInfo('Tab') });
    else if (cp === 127 || cp === 8) ev.push({ type: 'key', ...keyInfo('Backspace') });
    else if (cp === 0) ev.push({ type: 'key', ...keyInfo(' ', { ctrl: true }) });
    else if (cp < 27) ev.push({ type: 'key', ...keyInfo(String.fromCharCode(96 + cp), { ctrl: true }) });
    else if (cp >= 32) ev.push({ type: 'key', ...keyInfo(String.fromCodePoint(cp)) });
  }
  return ev;
}

// ---------- which picture protocol the terminal speaks ----------
// On Windows the console in between (ConPTY) answers DA1 itself, without the 4 that means
// sixel, so the terminal is known by name: Windows Terminal (WT_SESSION) or WezTerm that
// also passes on the cell-size question (only Windows Terminal 1.22+, which added sixel, does).
function pickMode(env, da1, sized = false, platform = process.platform) {
  if (['kitty', 'sixel', 'blocks'].includes(env.DEBROWSER_MODE)) return env.DEBROWSER_MODE;
  // tmux and screen would need passthrough wrapping; zellij has no kitty graphics. Inside any of
  // them the outer terminal's KITTY_WINDOW_ID and TERM_PROGRAM are still set.
  if (env.TMUX || env.STY || env.ZELLIJ) return 'blocks';
  if (platform === 'win32') return sized && (env.WT_SESSION || env.TERM_PROGRAM === 'WezTerm') ? 'sixel' : 'blocks';
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty' || env.GHOSTTY_RESOURCES_DIR ||
      ['WezTerm', 'ghostty'].includes(env.TERM_PROGRAM)) return 'kitty';
  if (da1 && /^\x1b\[\?[\d;]*c$/.test(da1) && da1.slice(3, -1).split(';').includes('4')) return 'sixel';
  return 'blocks';
}

// ---------- a Chromium to drive ----------
function findChrome(env = process.env) {
  if (env.DEBROWSER_CHROME) return env.DEBROWSER_CHROME;
  const home = os.homedir(), win = process.platform === 'win32', exe = (n) => (win ? `${n}.exe` : n);
  const globs = [
    [path.join(home, '.cache/puppeteer/chrome-headless-shell'), exe('chrome-headless-shell')],
    [path.join(home, win ? 'AppData/Local/ms-playwright' : process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright'), exe('chrome-headless-shell')],
    ['/opt/pw-browsers', 'chrome-headless-shell'],
    [path.join(home, '.cache/puppeteer/chrome'), exe('chrome')],
  ];
  for (const [dir, name] of globs) {
    const hits = [];
    const walk = (d, depth) => {
      let list = [];
      try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.name === name) hits.push(p);
      }
    };
    walk(dir, 0);
    // Newest version last: by number, or 131.0.6778.85 would beat 131.0.6778.108.
    if (hits.length) return hits.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop();
  }
  for (const name of ['chrome-headless-shell', 'chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
    try { return execFileSync(win ? 'where' : 'which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim(); } catch { /* next */ }
  }
  if (process.platform === 'darwin') { // an installed Chrome, Chromium or Edge works too
    for (const app of ['Google Chrome', 'Chromium', 'Microsoft Edge']) {
      const p = `/Applications/${app}.app/Contents/MacOS/${app}`;
      if (fs.existsSync(p)) return p;
    }
  }
  if (win) { // an installed Chrome or Edge works too
    for (const p of [`${env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`]) if (fs.existsSync(p)) return p;
  }
  return null;
}

// What the address field turns into: a URL, or a search.
function toUrl(text) {
  const t = text.trim();
  // A path: # ? and % in a file name are part of it, not a fragment, query or escape.
  if (/^[a-z]:[\\/]/i.test(t) || t.startsWith('\\\\')) return pathToFileURL(t, { windows: true }).href;
  if (/^~?\//.test(t)) return pathToFileURL(t.replace(/^~/, os.homedir()), { windows: false }).href;
  // A scheme, unless it is "word: more words" (a search) or host:port.
  if (/^[a-z][\w+.-]*:(\/\/|\S*$)/i.test(t) && !/^[\w.-]+:\d/.test(t)) return t;
  if (/^(localhost|[\w-]+(\.[\w-]+)+|\[[\d:a-f]+\])(:\d+)?(\/.*)?$/i.test(t)) {
    // Like Chrome, addresses and local names (a router, a dev box) are not upgraded to https.
    return (/^(localhost|[\d.]+|\[.*\]|[\w.-]+\.local)(:\d+)?(\/|$)/i.test(t) ? 'http://' : 'https://') + t;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}

// Where a finished download goes: its own name in dir, or "name (1).ext" when that is taken,
// so a page can never overwrite a file already there. The name is the page's: no folders in it.
function freeName(dir, name) {
  let safe = path.basename(safeText(name).replace(/[\\/:]/g, '_')).trim();
  if (!safe || /^\.+$/.test(safe)) safe = 'download';
  const ext = path.extname(safe), stem = safe.slice(0, safe.length - ext.length);
  for (let i = 0; ; i++) {
    const p = path.join(dir, i ? `${stem} (${i})${ext}` : safe);
    if (!fs.existsSync(p)) return p;
  }
}

// Client hints to go with the Chrome user agent: an override without them sends no Sec-CH-UA at all, and
// bot walls (Akamai on microsoft.com, outlook.live.com) take a Chrome without them for a script. The
// engine's own brands, GREASE chosen by major version as Chromium chooses it - never another browser's.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
function uaMetadata(userAgent, platform = process.platform, arch = process.arch) {
  const full = (/Chrome\/([\d.]+)/.exec(userAgent) || [])[1] || '0';
  const major = Number(full.split('.')[0]);
  const grease = { brand: `Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand`, version: ['8', '99', '24'][major % 3] };
  const list = (v) => { const c = { brand: 'Chromium', version: v }, g = { ...grease, version: v === full ? `${grease.version}.0.0.0` : grease.version }; return major % 2 ? [c, g] : [g, c]; };
  return { brands: list(String(major)), fullVersionList: list(full), fullVersion: full, mobile: false, model: '',
    platform: { win32: 'Windows', darwin: 'macOS' }[platform] || 'Linux', platformVersion: '',
    architecture: /arm/.test(arch) ? 'arm' : 'x86', bitness: /64/.test(arch) ? '64' : '32', wow64: false };
}

module.exports = { displayUrl, freeName, uaMetadata, colorOf, cellWidth, textWidth, safeText, fit, decodePng, kittyImage, kittyDelete, kittyFrame, changedTiles, sixel, sixelTiles, blocks, textCells, TEXT_STYLES, keyInfo, parseInput, pickMode, findChrome, toUrl };
