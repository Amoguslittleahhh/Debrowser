'use strict';

/**
 * A t-way covering array: rows of values such that, for every t columns, every
 * combination of their values is in some row. Pairs (t=2) catch most bugs that
 * need two settings at once; t=3 and t=4 catch the rarer ones, at a few times
 * the rows.
 *
 * Built greedily (AETG-style): each row starts from the first combination
 * still missing, the other columns are filled at random a number of times, and
 * the candidate covering the most missing combinations is kept. Coverage is a
 * bitmap per column set, so a candidate is scored in one pass over all of them.
 * Deterministic for a seed. `verify` recounts from the rows alone.
 */

function* columnSets(n, t, from = 0, prefix = []) {
  if (prefix.length === t) { yield prefix; return; }
  for (let i = from; i <= n - (t - prefix.length); i++) yield* columnSets(n, t, i + 1, [...prefix, i]);
}

function covering(sizes, t, { seed = 1, candidates = 30, log = () => {} } = {}) {
  let s = seed >>> 0 || 1;
  const rand = (n) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
  const n = sizes.length;
  const sets = [...columnSets(n, t)];
  const offsets = new Float64Array(sets.length + 1);
  for (let c = 0; c < sets.length; c++) offsets[c + 1] = offsets[c] + sets[c].reduce((a, i) => a * sizes[i], 1);
  const total = offsets[sets.length];
  const covered = new Uint8Array(total);
  let left = total;
  const flat = Int32Array.from(sets.flat());

  // The tuple index of `row` in column set c.
  const at = (row, c) => {
    let k = 0;
    for (let q = 0; q < t; q++) { const i = flat[c * t + q]; k = k * sizes[i] + row[i]; }
    return offsets[c] + k;
  };
  const gain = (row) => { let g = 0; for (let c = 0; c < sets.length; c++) if (!covered[at(row, c)]) g++; return g; };

  const rows = [];
  let cursor = 0;            // every tuple below this is covered
  let c0 = 0;                // the column set holding cursor
  while (left > 0) {
    while (covered[cursor]) cursor++;
    while (offsets[c0 + 1] <= cursor) c0++;
    // Decode the missing tuple into its columns' values.
    const fixed = new Map();
    let k = cursor - offsets[c0];
    for (let q = t - 1; q >= 0; q--) { const i = flat[c0 * t + q]; fixed.set(i, k % sizes[i]); k = Math.floor(k / sizes[i]); }
    let best = null, bestGain = -1;
    for (let m = 0; m < candidates; m++) {
      const row = sizes.map((size, i) => (fixed.has(i) ? fixed.get(i) : rand(size)));
      const g = gain(row);
      if (g > bestGain) { best = row; bestGain = g; }
    }
    for (let c = 0; c < sets.length; c++) { const x = at(best, c); if (!covered[x]) { covered[x] = 1; left--; } }
    rows.push(best);
    if (rows.length % 250 === 0) log(`${rows.length} rows, ${left} of ${total} combinations left`);
  }
  return { rows, combinations: total };
}

/** How many t-way combinations the rows miss (0 for a covering array). */
function verify(sizes, t, rows) {
  let missing = 0;
  for (const set of columnSets(sizes.length, t)) {
    const want = set.reduce((a, i) => a * sizes[i], 1);
    const seen = new Set(rows.map((r) => set.map((i) => r[i]).join(',')));
    missing += want - seen.size;
  }
  return missing;
}

module.exports = { covering, verify };

// node src/main/testing/covering.js <domains.json from a settings-combos run> <t> <out.json> [candidates]
if (require.main === module) {
  const fs = require('fs');
  const [, , from, t, out, candidates = '20'] = process.argv;
  const domains = JSON.parse(fs.readFileSync(from, 'utf8')).tway;
  const started = Date.now();
  const built = covering(Object.values(domains).map((v) => v.length), Number(t), { candidates: Number(candidates),
    log: (m) => console.log(`${m} (${Math.round((Date.now() - started) / 1000)}s)`) });
  fs.writeFileSync(out, JSON.stringify({ t: Number(t), combinations: built.combinations, domains, rows: built.rows }));
  console.log(`${t}-way: ${built.rows.length} rows over ${built.combinations} combinations`);
}
