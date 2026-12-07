'use strict';

/**
 * Pictures for terminals that can show them, so a page in `debrowser
 * --terminal` looks as it does in a window: its own fonts, its images, every
 * pixel. Kitty's graphics protocol gets the page's PNG as-is (lossless);
 * sixel gets a 252-colour dithered copy. Either is drawn at the terminal's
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

// ---------- kitty graphics protocol: the PNG goes over as-is ----------
// Draws image `id` at the cursor, scaled to cols x rows cells, cursor unmoved.
function kittyImage(png, id, cols, rows) {
  const b64 = png.toString('base64');
  let s = '';
  for (let i = 0; i < b64.length; i += 4096) {
    const more = i + 4096 < b64.length ? 1 : 0;
    const head = i ? `m=${more}` : `a=T,f=100,i=${id},q=2,C=1,c=${cols},r=${rows},m=${more}`;
    s += `\x1b_G${head};${b64.slice(i, i + 4096)}\x1b\\`;
  }
  return s;
}
const kittyDelete = (id) => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;

// ---------- sixel: fixed 6x7x6 colour cube with 4x4 ordered dithering ----------
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
let palette = '';
for (let i = 0; i < 252; i++) {
  const pc = (v, n) => Math.round((v / n) * 100);
  palette += `#${i};2;${pc(Math.floor(i / 42), 5)};${pc(Math.floor(i / 6) % 7, 6)};${pc(i % 6, 5)}`;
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
  str(`\x1bP0;1;0q"1;1;${w};${h}${palette}`);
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
function sixelTiles(img, maxH, cellW, cellH, top) {
  const h = Math.min(img.height, maxH), parts = [];
  const tw = img.width <= 1000 ? img.width : Math.max(1, Math.floor(960 / cellW)) * cellW;
  const unit = 6 * cellH;   // a whole number of cell rows and of sixel bands
  const th = h <= 996 ? h : Math.max(1, Math.floor(996 / unit)) * unit;
  const tile = (x, y, height) => {
    const seq = sixel(img, y + height, x, y, tw);
    if (seq.length > SIXEL_MAX && height > unit) {
      const half = Math.max(1, Math.floor(height / unit / 2)) * unit;
      tile(x, y, half);
      tile(x, y + half, height - half);
      return;
    }
    parts.push(Buffer.from(`\x1b[${top + y / cellH};${1 + x / cellW}H`), seq);
  };
  for (let y = 0; y < h; y += th) {
    for (let x = 0; x < img.width; x += tw) tile(x, y, Math.min(th, h - y));
  }
  return Buffer.concat(parts);
}

module.exports = { pick, kittyImage, kittyDelete, sixel, sixelTiles };
