'use strict';

/**
 * Which country an IPv4 address is in, for the circuit panel - looked up here,
 * from the database Tor itself ships, so no relay address ever leaves this
 * computer to be looked up.
 *
 * geoip4.bin is Tor's `geoip` text file packed by tools/tor/fetch-tor.js: one
 * 6-byte record per range, its first address (uint32, big-endian) and a
 * two-letter country code, in order, with gaps recorded as "--".
 */

const fs = require('fs');
const path = require('path');

const RECORD = 6;

/** Tor's "first,last,CC" lines -> geoip4.bin. */
function pack(text) {
  const out = [];
  let next = 0;
  const push = (start, cc) => {
    const b = Buffer.alloc(RECORD);
    b.writeUInt32BE(start, 0);
    b.write(cc.slice(0, 2).padEnd(2, '-'), 4, 'ascii');
    out.push(b);
  };
  for (const line of text.split('\n')) {
    const [a, z, cc] = line.trim().split(',');
    if (!cc || line.startsWith('#')) continue;
    const start = Number(a);
    if (start > next) push(next, '--');
    push(start, cc);
    next = Number(z) + 1;
  }
  if (next <= 0xffffffff) push(next, '--');
  return Buffer.concat(out);
}

let table = null;

function load() {
  if (table) return table;
  const { bundleDir } = require('./tor');
  try {
    table = fs.readFileSync(path.join(bundleDir(), 'geoip4.bin'));
  } catch {
    table = Buffer.alloc(0);
  }
  return table;
}

/** "FR" for a dotted IPv4 address, or null when unknown. */
function country(ip, data = load()) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip));
  if (!m || !data.length) return null;
  const n = ((Number(m[1]) << 24) >>> 0) + (Number(m[2]) << 16) + (Number(m[3]) << 8) + Number(m[4]);
  let lo = 0;
  let hi = data.length / RECORD - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (data.readUInt32BE(mid * RECORD) <= n) lo = mid; else hi = mid - 1;
  }
  if (data.readUInt32BE(lo * RECORD) > n) return null;
  const cc = data.toString('ascii', lo * RECORD + 4, lo * RECORD + 6).toUpperCase();
  return /^[A-Z]{2}$/.test(cc) && cc !== '??' ? cc : null;
}

module.exports = { pack, country };
