'use strict';

/**
 * The private window, run for real under every combination of the settings
 * that change how it runs - JavaScript level, decoy loads, onion preference,
 * search engine - each run the whole leak test through the kill switch
 * (test/incognito-leak.js --kill-switch --prefs=...), which also checks the
 * window used the settings it was given.
 *
 *     node test/private-matrix.js [--jobs=3] [--out=matrix.json] [--only=N,M]
 *
 * The settings that only reach Tor's own configuration (bridges, keeping Tor's
 * state), the normal browser (keep a private window ready) or a timer (idle
 * limit) are crossed with everything at their own level in
 * test/private-settings-combos.js; bridges on the real network are
 * test/real-tor.js. Resumable: a run already in --out is skipped.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { SEARCH_ENGINES } = require('../src/main/prefs');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const JOBS = Number(arg('jobs', 3));
const OUT = arg('out', path.join(__dirname, '..', 'private-matrix.json'));
const AXES = {
  incognitoJsLevel: ['maximum', 'balanced', 'full'],
  incognitoCamouflage: [false, true],
  incognitoPreferOnion: [false, true],
  incognitoSearchEngine: Object.keys(SEARCH_ENGINES)
};

const combos = [{}];
for (const [k, values] of Object.entries(AXES)) {
  combos.splice(0, combos.length, ...combos.flatMap((c) => values.map((v) => ({ ...c, [k]: v }))));
}
const only = arg('only', '') ? new Set(arg('only').split(',').map(Number)) : null;
const done = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
const todo = combos.map((c, i) => [i, c]).filter(([i]) => (only ? only.has(i) : !done[i]));

function runOne([i, prefs]) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(__dirname, 'incognito-leak.js'), '--kill-switch',
      `--prefs=${JSON.stringify(prefs)}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => {
      const total = /=== (\d+)\/(\d+) leak checks passed ===/.exec(out);
      const fails = out.split('\n').filter((l) => /^\s+FAIL /.test(l)).map((l) => l.trim());
      done[i] = { prefs, code, passed: total ? `${total[1]}/${total[2]}` : null, fails, seconds: Math.round((Date.now() - started) / 1000) };
      fs.writeFileSync(OUT, JSON.stringify(done, null, 1));
      console.log(`#${i} ${code === 0 ? 'PASS' : 'FAIL'} ${done[i].passed} ${done[i].seconds}s ${JSON.stringify(prefs)}`);
      for (const f of fails) console.log(`    ${f}`);
      resolve();
    });
  });
}

(async () => {
  console.log(`${combos.length} combinations, ${todo.length} to run, ${JOBS} at a time`);
  const queue = todo.slice();
  await Promise.all(Array.from({ length: JOBS }, async () => {
    while (queue.length) await runOne(queue.shift());
  }));
  const all = Object.values(done);
  const failed = all.filter((r) => r.code !== 0);
  console.log(`\n=== ${all.length - failed.length}/${combos.length} combinations passed${all.length < combos.length ? ` (${combos.length - all.length} not run)` : ''} ===`);
  process.exit(failed.length ? 1 : 0);
})();
