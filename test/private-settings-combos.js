'use strict';

/**
 * Every combination of the private window's settings, at the level of what
 * each one turns into: the preference is accepted, the torrc carries the
 * bridges asked for (and refuses to connect, never falls back to plain Tor,
 * when none are usable), the JavaScript level's V8 flags, the search engine,
 * the idle limit in seconds. Every value of every setting - all 241 idle
 * limits included - crossed with every other.
 *
 *     node test/private-settings-combos.js
 *
 * The browser itself, running and leak-tested under each combination that
 * changes how the private window runs, is test/private-matrix.js.
 */

const { SCHEMA, SEARCH_ENGINES } = require('../src/main/prefs');
const bridges = require('../src/main/incognito/bridges');
const { JS_LEVELS } = require('../src/main/incognito/mode');
const { bundleDir } = require('../src/main/incognito/tor');

const OBFS4 = 'obfs4 192.0.2.7:443 0123456789ABCDEF0123456789ABCDEF01234567 cert=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA iat-mode=0';
const CUSTOM = { empty: '', good: OBFS4, broken: 'obfs4 not-an-address', mixed: `${OBFS4}\nnonsense here` };
const AXES = {
  incognitoJsLevel: ['maximum', 'balanced', 'full'],
  incognitoBridges: ['auto', 'obfs4', 'custom', 'none'],
  incognitoBridgeLines: Object.keys(CUSTOM),
  incognitoKeepTorState: [true, false],
  incognitoPreferOnion: [true, false],
  incognitoCamouflage: [true, false],
  incognitoIdleWipeMinutes: Array.from({ length: 241 }, (_, i) => i),
  incognitoKeepWarm: [true, false],
  incognitoSearchEngine: Object.keys(SEARCH_ENGINES)
};

const bundle = bundleDir();
const builtIn = (mode) => bridges.torrcLines({ mode }, bundle);
const memo = new Map();
/** What the torrc should say for one bridge choice. */
function expectedTorrc(mode, custom) {
  const lines = bridges.torrcLines({ mode, custom: CUSTOM[custom] }, bundle);
  const bridgeLines = lines.filter((l) => l.startsWith('Bridge '));
  if (mode === 'none') return lines.length === 0 || 'plain Tor has bridge lines';
  if (!lines.includes('UseBridges 1')) return 'bridges asked for, UseBridges missing';
  if (mode === 'custom') {
    const usable = custom === 'good' || custom === 'mixed';
    if (usable !== (bridgeLines.length === 1)) return `custom "${custom}": ${bridgeLines.length} bridge lines`;
    if (!usable && lines.length !== 1) return 'no usable bridge, yet more than UseBridges';
    return true;
  }
  const transport = mode === 'auto' ? 'snowflake' : mode;
  if (!bridgeLines.length) return `no built-in ${transport} bridges (is pt_config.json there?)`;
  if (!bridgeLines.every((l) => l.split(/\s+/)[1] === transport)) return `a non-${transport} bridge`;
  return true;
}

let n = 0;
const failures = [];
const keys = Object.keys(AXES);
const combo = {};
(function walk(i) {
  if (i === keys.length) {
    n++;
    for (const [k, v] of Object.entries(combo)) {
      const value = k === 'incognitoBridgeLines' ? CUSTOM[v] : v;
      if (!SCHEMA[k].ok(value)) failures.push(`${k}=${JSON.stringify(v)} refused`);
    }
    const key = `${combo.incognitoBridges}|${combo.incognitoBridgeLines}`;
    if (!memo.has(key)) memo.set(key, expectedTorrc(combo.incognitoBridges, combo.incognitoBridgeLines));
    if (memo.get(key) !== true) failures.push(`${key}: ${memo.get(key)}`);
    if (!Array.isArray(JS_LEVELS[combo.incognitoJsLevel])) failures.push(`no flags for ${combo.incognitoJsLevel}`);
    if (!/%s/.test(SEARCH_ENGINES[combo.incognitoSearchEngine].url)) failures.push(`${combo.incognitoSearchEngine} has no %s`);
    return;
  }
  for (const v of AXES[keys[i]]) { combo[keys[i]] = v; walk(i + 1); }
})(0);

// Out-of-range values are refused, so a hand-edited file falls back to the default.
for (const [k, v] of [['incognitoIdleWipeMinutes', -1], ['incognitoIdleWipeMinutes', 241], ['incognitoIdleWipeMinutes', 1.5],
  ['incognitoJsLevel', 'none'], ['incognitoBridges', 'meek'], ['incognitoSearchEngine', 'evil'], ['incognitoCamouflage', 'yes']]) {
  if (SCHEMA[k].ok(v)) failures.push(`${k}=${JSON.stringify(v)} accepted`);
}
if (!builtIn('auto').length) failures.push('auto has no torrc lines');

const unique = [...new Set(failures)];
console.log(`${n.toLocaleString('en')} combinations of ${keys.length} settings`);
for (const f of unique.slice(0, 20)) console.log(`  FAIL  ${f}`);
console.log(unique.length ? `=== ${unique.length} distinct failures ===` : '=== every combination passes ===');
process.exit(unique.length ? 1 : 0);
