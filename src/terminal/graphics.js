'use strict';
const zlib = require('zlib');

/**
 * Pictures for terminals that can show them, so a page in `debrowser
 * --terminal` looks as it does in a window: its own fonts, its images, every
 * pixel. Kitty's graphics protocol gets the page's pixels losslessly;
 * sixel gets a 252-colour dithered copy. After the first frame only the
 * parts that changed are sent, so it stays quick over SSH. Either is drawn at the terminal's
 * own pixel size, one page pixel to one screen pixel, never scaled down -
 * test/terminal-e2e checks that, so it stays sharp.
 *
 * Terminals that show neither get render.js's half blocks.
 * Copied from the terminal browser's lib.js (claude/headless-debrowser),
 * with the sixel encoder reading Electron's BGRA bitmaps.
 */

/**
 * Which pictures this terminal shows: "kitty", "sixel" or "blocks".
 * DEBROWSER_TERMINAL_GRAPHICS forces one. `da1` is the terminal's answer to
 * "what are you" (CSI c); a 4 in it means sixel. `sized`: the terminal said
 * how big a cell is in pixels (CSI 16t or 14t).
 *
 * On Windows the console in between (ConPTY) answers "what are you" itself,
 * without the 4, so the terminal is known by name instead: Windows Terminal
 * (WT_SESSION) and WezTerm draw sixel, and passing on the cell-size question
 * is something only Windows Terminal 1.22+ does, the version that added
 * sixel. Kitty's pictures don't get through ConPTY, so never Kitty there.
 */
function pick(env, da1, sized = false, platform = process.platform) {
  const forced = String(env.DEBROWSER_TERMINAL_GRAPHICS || '').toLowerCase();
  if (['kitty', 'sixel', 'blocks'].includes(forced)) return forced;
  if (env.TMUX) return 'blocks'; // tmux would need passthrough wrapping
  if (platform === 'win32') return sized && (env.WT_SESSION || env.TERM_PROGRAM === 'WezTerm') ? 'sixel' : 'blocks';
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty' || env.GHOSTTY_RESOURCES_DIR ||
      ['WezTerm', 'ghostty'].includes(env.TERM_PROGRAM)) return 'kitty';
  if (da1 && /^\x1b\[\?[\d;]*c$/.test(da1) && da1.slice(3, -1).split(';').includes('4')) return 'sixel';
  return 'blocks';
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
// A frame for kitty (`img.bgra`: Electron's byte order), only its changed tiles (8x4 cells), each as zlib'd raw pixels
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
    if (img.bgra) for (let i = 0; i < px.length; i += 4) { const b = px[i]; px[i] = px[i + 2]; px[i + 2] = b; }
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
const six = { idx: null, bits: null, buf: Buffer.alloc(1 << 20) };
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
      idx[y * w + x] = QR[d + data[o + 2]] + QG[d + data[o + 1]] + QB[d + data[o]];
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

module.exports = { pick, kittyDelete, kittyFrame, changedTiles, sixel, sixelTiles };
