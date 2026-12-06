'use strict';
/**
 * The new tab page's wallpaper: one image the user picked, copied into the
 * profile and served as `debrowser://wallpaper/<token>`.
 *
 * The token is random per run because websites can reach our scheme (see
 * icons.js): without it any page could read the user's picture.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 25 * 1024 * 1024;
const TOKEN = crypto.randomBytes(16).toString('hex');

/** The type, read from the bytes themselves - never from the file name. */
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  const ascii = (a, b) => buf.toString('latin1', a, b);
  if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && /^(avif|avis)$/.test(ascii(8, 12))) return 'image/avif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  // SVG: text whose first element is <svg>. Drawn as a CSS background it runs
  // no script and fetches nothing, and it is served under a CSP besides.
  const head = buf.toString('utf8', 0, Math.min(buf.length, 4096));
  if (!head.includes('\0') && /^﻿?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE svg[^>]*>\s*)*<svg[\s>]/i.test(head)) {
    return 'image/svg+xml';
  }
  return null;
}

function create(dir) {
  const file = path.join(dir, 'newtab-wallpaper');
  return {
    file,
    url: (stamp) => (stamp && fs.existsSync(file) ? `debrowser://wallpaper/${TOKEN}?v=${stamp}` : null),

    /** Validate and copy a picked file in. Returns { ok, stamp } or { ok: false, reason }. */
    async adopt(source) {
      let stat;
      try { stat = await fs.promises.stat(source); } catch { return { ok: false, reason: 'That file could not be read.' }; }
      if (!stat.isFile()) return { ok: false, reason: 'That is not a file.' };
      if (stat.size > MAX_BYTES) return { ok: false, reason: 'Choose an image under 25 MB.' };
      const buf = await fs.promises.readFile(source);
      if (!sniff(buf)) return { ok: false, reason: 'Choose a PNG, JPEG, GIF, WebP, AVIF, BMP or SVG image.' };
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, buf);
      await fs.promises.rename(tmp, file);
      return { ok: true, stamp: Date.now().toString(36) };
    },

    async clear() {
      await fs.promises.rm(file, { force: true });
    },

    async serve(url) {
      if (url.pathname !== `/${TOKEN}`) return new Response('Not found', { status: 404 });
      let buf;
      try { buf = await fs.promises.readFile(file); } catch { return new Response('Not found', { status: 404 }); }
      const type = sniff(buf);
      if (!type) return new Response('Not found', { status: 404 });
      return new Response(buf, {
        headers: {
          'content-type': type,
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=31536000, immutable'
        }
      });
    }
  };
}

module.exports = { create, sniff, MAX_BYTES };
