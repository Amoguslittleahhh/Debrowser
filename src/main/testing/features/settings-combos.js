'use strict';

/**
 * Every setting, every value, and how they combine. Opt-in only, it is long:
 *
 *   DEBROWSER_SMOKE_ONLY=features DEBROWSER_SMOKE_FEATURE=settings-combos
 *   SETTINGS_WALK=each|pairs|boot|group   each value alone / all-pairs rows / check a launch /
 *                                   every combination of SETTINGS_KEYS=a,b,c
 *   SETTINGS_ROWS=a..b              only these rows of the walk (or SETTINGS_SHARD=i/N)
 *   SETTINGS_WALK=tway SETTINGS_T=3|4  a t-way covering array, built here, or read from
 *                                   SETTINGS_ROWS_FILE (node src/main/testing/covering.js)
 *   SETTINGS_OUT=<dir>              results (summary + failures as JSON lines)
 *   SETTINGS_BOOT_ROW=<n>           with boot: the pairs row the profile was written from
 *
 * A literal cartesian product of every value is astronomically large (it is
 * printed). So: each value of each setting on its own, then a covering array
 * where every pair of values of every two settings meets in some row. The
 * values come from Settings itself (each control's spec), plus the preferences
 * kept by the browser with no row of their own; a preference in neither fails
 * a check, so a new setting cannot slip past.
 *
 * Per row: every value as set (memory, disk, the Settings control), the
 * chrome, Settings and the new tab page answering with nothing logged as an
 * error, a website loading, and a new tab opening and closing.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pages = require('../../pages');
const { SCHEMA } = require('../../prefs');
const { covering } = require('../covering');

// Preferences with no row in Settings: kept by the browser itself.
const HIDDEN = {
  sidebarPinned: [true, false],
  welcomeDone: [true, false],
  hiddenTiles: [[], ['example.com']],
  seenVersion: ['', '0.0.1'],
  installAskedVersion: ['', '0.0.1'],
  devToolsShare: [0.1, 0.42, 0.9],
  gpuOverrideFailed: [false, true],
  vmGpuFailed: [false, true],
  vmGpuState: ['', 'pending', 'working', 'no-3d', 'crashed', 'unsupported'],
  graphicsNoteShown: [false, true],
  graphicsDetected: [null, {}],
  lightChosen: [[], ['reduceMotion']],
  // Set from elsewhere: the accent row's System button, History's switch, Spaces.
  accentFromSystem: [false, true],
  saveHistory: [true, false],
  externalLinksSpace: ['current', 'gone-space']
};
// Free text: what someone might type, including nothing.
const TEXT = {
  homepage: () => ['', 'https://example.com/', 'debrowser://settings'],
  startupSites: () => ['', 'example.com\nexample.org'],
  siteShortcuts: () => [SCHEMA.siteShortcuts.def, '', 'zz  Zed  https://example.com/?q=%s'],
  downloadDir: () => ['', path.join(os.tmpdir(), 'settings-combos-dl')],
  incognitoBridgeLines: () => ['', 'obfs4 192.0.2.1:443 0123456789ABCDEF0123456789ABCDEF01234567 cert=AAAA iat-mode=0']
};
const NUMBERS = {
  memoryBudgetMB: [null, 256, 4096, 65536],
  maxLiveTabs: [null, 0, 1, 200],
  downloadConnections: [1, 4, 16],
  incognitoIdleWipeMinutes: [0, 1, 240]
};
// For the pairs, one of each kind where a list is long and its members alike.
const PAIR_REPS = {
  translateTo: ['auto', 'en', 'ar', 'ja', 'zh-TW'],
  windowOpacity: [1, 0.7, 0.4]
};

const SPEC_PROBE = `(() => {
  const out = {};
  for (const [key, c] of controls) {
    const s = c.spec || {};
    const o = { type: s.type };
    if (s.type === 'select') o.options = (s.options === 'engines' ? engines.map((e) => e.id) : s.options.map((x) => x.value));
    if (s.type === 'select') o.numeric = !!s.numeric, o.boolean = !!s.boolean;
    if (s.type === 'range') { o.values = []; for (let v = +s.min; v <= +s.max + 1e-9; v += +s.step) o.values.push((s.fromSlider || ((x) => x))(Math.round(v * 1000) / 1000)); }
    if (s.type === 'stripColor') o.values = ['default', 'mirror', ...STRIP_COLORS.map((x) => x.value)];
    if (s.type === 'accent') o.values = ACCENTS.map((x) => x.value);
    if (s.type === 'number') o.min = s.min, o.max = s.max;
    out[key] = o;
  }
  return out;
})()`;

// What each control shows, in the preference's own terms where it can say.
const SHOWN_PROBE = `(() => {
  const out = {};
  for (const [key, c] of controls) {
    const s = c.spec || {};
    const i = c.input;
    if (s.type === 'checkbox') out[key] = i.checked;
    else if (s.type === 'select') out[key] = i.value;
    else if (s.type === 'range') out[key] = Number(i.value);
    else if (s.type === 'text' || s.type === 'textarea' || s.type === 'number') out[key] = i.value;
    else if (s.type === 'stripColor' || s.type === 'accent') {
      const on = [...c.node.querySelectorAll('[aria-pressed="true"]')];
      out[key] = on.length;
    }
  }
  return out;
})()`;

/** Greedy all-pairs: rows until every value pair of every two parameters is in one. */
function allPairs(params, seed = 1) {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const n = params.length;
  const sizes = params.map(([, v]) => v.length);
  const left = new Set();
  const key = (i, a, j, b) => `${i}:${a}|${j}:${b}`;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++)
    for (let a = 0; a < sizes[i]; a++) for (let b = 0; b < sizes[j]; b++) left.add(key(i, a, j, b));
  const rows = [];
  while (left.size) {
    // Start from one pair not yet covered, then fill each other column with the value that covers most.
    const [first] = left;
    const m = /^(\d+):(\d+)\|(\d+):(\d+)$/.exec(first).slice(1).map(Number);
    const row = new Array(n).fill(-1);
    row[m[0]] = m[1]; row[m[2]] = m[3];
    const order = [...Array(n).keys()].filter((i) => row[i] < 0).sort(() => rand() - 0.5);
    for (const i of order) {
      let best = 0, bestGain = -1;
      for (let a = 0; a < sizes[i]; a++) {
        let gain = 0;
        for (let j = 0; j < n; j++) {
          if (row[j] < 0 || j === i) continue;
          if (left.has(i < j ? key(i, a, j, row[j]) : key(j, row[j], i, a))) gain++;
        }
        if (gain > bestGain || (gain === bestGain && rand() < 0.3)) { best = a; bestGain = gain; }
      }
      row[i] = best;
    }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) left.delete(key(i, row[i], j, row[j]));
    rows.push(row);
  }
  return rows;
}

module.exports = async function settingsCombos(t) {
  if (process.env.DEBROWSER_SMOKE_FEATURE !== 'settings-combos') return;
  const { check, sleep, waitFor, shell, prefs, runCommand, tabs, app, governor } = t;
  if (governor) governor.stop();
  const walk = process.env.SETTINGS_WALK || 'each';
  const outDir = process.env.SETTINGS_OUT || path.join(app.getPath('userData'), 'settings-combos');
  fs.mkdirSync(outDir, { recursive: true });
  const failLog = fs.createWriteStream(path.join(outDir, `failures-${walk}.jsonl`), { flags: 'a' });
  fs.mkdirSync(path.join(os.tmpdir(), 'settings-combos-dl'), { recursive: true });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>combo site</title><body style="margin:0"><a id=pop href="/?popped" target="_blank" style="display:block;width:300px;height:80px">pop</a><p id=ok>ok</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${server.address().port}/`;

  const siteTab = tabs.all()[0];
  await siteTab.wc.loadURL(site).catch(() => {});
  const settingsTab = tabs.create({ url: pages.SETTINGS_URL, activate: false, realise: true });
  const newTab = tabs.create({ url: pages.NEW_TAB_URL, activate: false, realise: true });
  await waitFor(() => [siteTab, settingsTab, newTab].every((x) => x.isLive && !x.loading), { timeoutMs: 30_000 });
  await waitFor(async () => (await settingsTab.wc.executeJavaScript('typeof controls === "object" && controls.size')) > 10, { timeoutMs: 15_000 });

  // The domain of every preference.
  const specs = await settingsTab.wc.executeJavaScript(SPEC_PROBE);
  const domains = {};
  const missing = [];
  for (const key of Object.keys(SCHEMA)) {
    const s = specs[key];
    let vals = null;
    if (HIDDEN[key]) vals = HIDDEN[key];
    else if (!s) vals = null;
    else if (s.type === 'checkbox') vals = [true, false];
    else if (s.type === 'select') vals = s.options.map((v) => (s.numeric ? Number(v) : s.boolean ? v === 'true' : v));
    else if (s.values) vals = s.values;
    else if (s.type === 'number') vals = NUMBERS[key];
    else if (s.type === 'text' || s.type === 'textarea') vals = TEXT[key] && TEXT[key](site);
    else if (s.type === 'wallpaper') vals = ['', 'w1'];
    if (key === 'accent' && specs.accentFromSystem === undefined) { /* the system's own is a button on the accent row */ }
    if (!vals) { missing.push(`${key} (${s ? s.type : 'no row'})`); continue; }
    // Every value must be one the browser accepts, or the domain is wrong.
    const refused = vals.filter((v) => !SCHEMA[key].ok(v) && !(key === 'newtabWallpaper'));
    if (refused.length) missing.push(`${key} refuses ${JSON.stringify(refused)}`);
    domains[key] = vals;
  }
  // The system accent: only where the system has one.
  // No system accent on Linux: the System button is not offered there.
  const systemAccent = process.platform === 'win32' || process.platform === 'darwin';
  if (!systemAccent) domains.accentFromSystem = [false];
  check('settings-combos: every preference has its values listed', !missing.length, missing.join('; '));
  const keys = Object.keys(domains);
  const total = keys.reduce((a, k) => a * BigInt(domains[k].length), 1n);
  const singles = keys.reduce((a, k) => a + domains[k].length, 0);
  console.log(`  ${keys.length} preferences, ${singles} values; full product ${total} (${total.toString().length} digits)`);
  // The t-way lists, the same on every system so one array (covering.js, built once) serves all three:
  // long lists cut to representatives, and the system accent offered everywhere (Linux, which has none, reads it as off).
  const tway = Object.fromEntries(keys.map((k) => [k, k === 'accentFromSystem' ? [false, true] : PAIR_REPS[k] || domains[k]]));
  fs.writeFileSync(path.join(outDir, 'domains.json'), JSON.stringify({ total: total.toString(), singles, domains, tway }, null, 1));

  // Rows of the walk: each a {key: value} on top of the defaults.
  const defaults = Object.fromEntries(keys.map((k) => [k, SCHEMA[k].def]));
  let rows;
  if (walk === 'each') {
    rows = keys.flatMap((k) => domains[k].map((v) => ({ [k]: v })));
  } else if (walk === 'group') {
    // Every combination of a few settings that act on one another, the rest at their defaults.
    const group = (process.env.SETTINGS_KEYS || '').split(',').filter(Boolean);
    const unknown = group.filter((k) => !domains[k]);
    if (unknown.length) throw new Error(`no such settings: ${unknown}`);
    rows = group.reduce((acc, k) => acc.flatMap((r) => domains[k].map((v) => ({ ...r, [k]: v }))), [{}]);
    console.log(`  group ${group.join(' x ')}: ${rows.length} combinations`);
    // For settings read only at launch: write the rows for test/settings-boot.js --file, and stop.
    if (process.env.SETTINGS_DRY) { fs.writeFileSync(path.join(outDir, 'group.json'), JSON.stringify(rows.map((r) => ({ ...defaults, ...r })))); server.close(); return; }
  } else if (walk === 'tway' && process.env.SETTINGS_ROWS_FILE) {
    // Rows built beforehand (node src/main/testing/covering.js), as indexes into domains.json's tway lists.
    const file = JSON.parse(fs.readFileSync(process.env.SETTINGS_ROWS_FILE, 'utf8'));
    const lists = Object.entries(file.domains);
    const drift = lists.filter(([k, v]) => !domains[k] || v.some((x) => !SCHEMA[k].ok(x) && k !== 'newtabWallpaper')).map(([k]) => k);
    check('settings-combos: the prebuilt rows fit these settings', !drift.length && lists.length === keys.length, `${drift.join(', ')}; ${lists.length} lists for ${keys.length} settings`);
    rows = file.rows.map((r) => Object.fromEntries(r.map((a, i) => [lists[i][0], lists[i][1][a]])));
    if (!systemAccent) for (const r of rows) r.accentFromSystem = false;
    console.log(`  ${file.t}-way (prebuilt): ${rows.length} rows cover all ${file.combinations} ${file.t}-way value combinations`);
  } else if (walk === 'tway') {
    // Every combination of the values of any SETTINGS_T settings (3 or 4) is in some row.
    // SETTINGS_CAP trims a long list to its first values plus its last, so 4-way stays runnable.
    const T = Number(process.env.SETTINGS_T || 3);
    const cap = Number(process.env.SETTINGS_CAP || 99);
    const trim = (v) => (v.length <= cap ? v : [...v.slice(0, cap - 1), v[v.length - 1]]);
    const params = keys.map((k) => [k, trim(PAIR_REPS[k] || domains[k])]);
    const t0 = Date.now();
    const built = covering(params.map(([, v]) => v.length), T, { candidates: Number(process.env.SETTINGS_CANDIDATES || 30),
      log: (m) => console.log(`  building: ${m}`) });
    rows = built.rows.map((r) => Object.fromEntries(r.map((a, i) => [params[i][0], params[i][1][a]])));
    console.log(`  ${T}-way: ${rows.length} rows cover all ${built.combinations} ${T}-way value combinations (built in ${Math.round((Date.now() - t0) / 1000)}s)`);
    fs.writeFileSync(path.join(outDir, `tway${T}.json`), JSON.stringify({ combinations: built.combinations, rows: rows.length }));
  } else {
    const params = keys.map((k) => [k, PAIR_REPS[k] || domains[k]]);
    rows = allPairs(params).map((r) => Object.fromEntries(r.map((a, i) => [params[i][0], params[i][1][a]])));
    // Self-check of the covering array: every pair met.
    let gaps = 0;
    for (let i = 0; i < params.length && gaps < 5; i++) for (let j = i + 1; j < params.length; j++) {
      const seen = new Set(rows.map((r) => `${JSON.stringify(r[params[i][0]])}|${JSON.stringify(r[params[j][0]])}`));
      if (seen.size !== params[i][1].length * params[j][1].length) gaps++;
    }
    check(`settings-combos: ${rows.length} rows cover every pair`, gaps === 0, `${gaps} parameter pairs short`);
    if (walk === 'pairs') fs.writeFileSync(path.join(outDir, 'pairs.json'), JSON.stringify(rows));
  }

  // Surfaces and their errors.
  const errors = [];
  const watched = new WeakSet();
  const watch = () => {
    for (const [name, wc] of [['chrome', shell.chromeView.webContents], ...tabs.all().filter((x) => x.isLive)
      .map((x) => [x.internal ? pages.pageName(x.url) : 'site', x.wc])]) {
      if (!wc || watched.has(wc)) continue;
      watched.add(wc);
      wc.on('console-message', (e, level, message) => {
        const lvl = typeof e === 'object' && e && e.level !== undefined ? e.level : level;
        const msg = (e && e.message) || message;
        if (lvl === 3 || lvl === 'error') errors.push(`${name}: ${String(msg).slice(0, 200)}`);
      });
      wc.on('render-process-gone', (_e, d) => errors.push(`${name}: renderer gone (${d && d.reason})`));
    }
  };
  watch();
  const KNOWN = new RegExp(process.env.SETTINGS_KNOWN || "^newtab: Loading the font .* violates");
  const known = new Set();
  const js = (wc, code, ms = 5000) => Promise.race([wc.executeJavaScript(code), sleep(ms).then(() => { throw new Error('no answer'); })]);
  const prefsFile = path.join(app.getPath('userData'), 'preferences.json');
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const apply = (combo) => {
    for (const [k, v] of Object.entries(combo)) {
      if (k === 'newtabWallpaper') { if (Boolean(prefs.chosen(k)) !== Boolean(v)) runCommand('set-pref', { key: k, value: v ? 'w' + Date.now().toString(36).slice(-6) : '' }); continue; }
      if (!same(prefs.chosen(k), v)) runCommand('set-pref', { key: k, value: v });
    }
  };

  async function verify(combo) {
    const bad = [];
    const expect = (ok, what) => { if (!ok) bad.push(what); };
    // Memory and disk.
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch { /* none yet */ }
    for (const [k, v] of Object.entries(combo)) {
      // Following the system, the accent is whatever the system's is (taken at launch and on change).
      if (k === 'accent' && combo.accentFromSystem === true) continue;
      const now = prefs.chosen(k);
      const want = k === 'newtabWallpaper' ? Boolean(v) : v;
      const got = k === 'newtabWallpaper' ? Boolean(now) : now;
      expect(same(got, want), `pref ${k}=${JSON.stringify(now)} not ${JSON.stringify(v)}`);
      if (disk && k !== 'newtabWallpaper' && Object.hasOwn(disk, k)) expect(same(disk[k], v), `disk ${k}=${JSON.stringify(disk[k])}`);
    }
    // Settings shows them (it repaints from the next state snapshot).
    let shown = null;
    for (let i = 0; i < 40; i++) {
      try { shown = await js(settingsTab.wc, SHOWN_PROBE); } catch (e) { bad.push(`settings: ${e.message}`); break; }
      // Settings shows what is in force: light graphics stands in for some defaults (prefs.js LIGHT_GRAPHICS).
      const eff = prefs.all();
      const wrong = Object.keys(combo).filter((k) => {
        if (!Object.hasOwn(shown, k)) return false;
        const v = eff[k];
        const s = specs[k];
        if (s.type === 'checkbox') return shown[k] !== v;
        if (s.type === 'select') return shown[k] !== String(v);
        if (s.type === 'range') return Math.abs(shown[k] - (1 - v)) > 0.011 && Math.abs(shown[k] - v) > 0.011;
        if (s.type === 'number') return shown[k] !== (v == null ? '' : String(v));
        if (s.type === 'text' || s.type === 'textarea') return shown[k] !== (v || '');
        if (s.type === 'stripColor') return shown[k] !== 1;
        // One pressed: a swatch, or the System button.
        if (s.type === 'accent') return shown[k] !== 1;
        return false;
      });
      if (!wrong.length) { shown = null; break; }
      shown = wrong.map((k) => `${k} shows ${JSON.stringify(shown[k])}`);
      await sleep(50);
    }
    if (Array.isArray(shown)) bad.push(...shown.map((s) => `settings: ${s}`));
    // Every surface answers.
    try { await js(shell.chromeView.webContents, 'document.readyState'); } catch (e) { bad.push(`chrome: ${e.message}`); }
    newTab.wc.reload();
    try {
      await waitFor(() => !newTab.wc.isLoading(), { timeoutMs: 10_000, pollMs: 20 });
      const ok = await js(newTab.wc, '!!document.querySelector("input") && document.body.childElementCount > 0');
      expect(ok, 'newtab: no search field');
    } catch (e) { bad.push(`newtab: ${e.message}`); }
    // A website loads, and a link on it works.
    try {
      await siteTab.wc.loadURL(site);
      expect(await js(siteTab.wc, 'document.getElementById("ok")?.textContent') === 'ok', 'site: page not shown');
    } catch (e) { bad.push(`site: ${e.message}`); }
    // What each page draws from the settings (theme.js applyThemePrefs), on the chrome, Settings and the new tab page.
    const eff = prefs.all();
    const look = { theme: eff.theme, look: eff.design, tabs: eff.tabWidth, layout: eff.tabBarPosition === 'left' ? 'left' : 'top',
      meter: eff.showMemoryMeter ? 'on' : 'off', dots: eff.showTierDots ? 'on' : 'off', hoverCards: eff.hoverCards === false ? 'off' : 'on',
      translucent: eff.windowOpacity < 1 ? 'on' : 'off', calm: eff.reduceMotion === true, accent: eff.accent };
    const LOOK = `(() => { const b = document.body, d = b.dataset; return { theme: d.theme, look: d.look, tabs: d.tabs, layout: d.layout,
      meter: d.meter, dots: d.dots, hoverCards: d.hoverCards, translucent: d.translucent, calm: b.classList.contains('calm'),
      accent: b.style.getPropertyValue('--accent'), card: document.getElementById('continue') ? document.getElementById('continue').hidden : null }; })()`;
    for (const [name, wc] of [['chrome', shell.chromeView.webContents], ['settings', settingsTab.wc], ['newtab', newTab.wc]]) {
      let got = null;
      for (let i = 0; i < 40; i++) {
        try { got = await js(wc, LOOK); } catch (e) { got = { error: e.message }; break; }
        if (Object.keys(look).every((k) => got[k] === look[k])) break;
        await sleep(50);
      }
      if (got.error) { bad.push(`${name}: ${got.error}`); continue; }
      for (const k of Object.keys(look)) expect(got[k] === look[k], `${name} draws ${k}=${JSON.stringify(got[k])} not ${JSON.stringify(look[k])}`);
      // The card under the search: hidden whenever it is turned off.
      if (name === 'newtab' && eff.continueCard === false) expect(got.card !== false, 'newtab: continue card shown while turned off');
    }
    // Default zoom on a website not zoomed by hand.
    expect(Math.abs(siteTab.wc.getZoomFactor() - eff.defaultZoom) < 0.01, `site zoom ${siteTab.wc.getZoomFactor()} not ${eff.defaultZoom}`);
    // Link cleaning takes the tracking off. (History records nothing under --smoke-test, so saveHistory is not checked here.)
    try {
      const mark = `${site}?utm_source=combo&n=${Math.random().toString(36).slice(2)}`;
      await siteTab.wc.loadURL(mark);
      const landed = siteTab.wc.getURL();
      expect(/utm_source/.test(landed) === (eff.cleanLinks === false), `cleanLinks=${eff.cleanLinks} but landed on ${landed}`);
    } catch (e) { bad.push(`links: ${e.message}`); }
    // A link a page opens in a new tab: beside it or at the end, behind it or in front.
    try {
      await tabs.activate(siteTab.id).catch(() => {});
      const count = tabs.all().length;
      // A real click: the redirect guard (Labs) lets only real input open a tab.
      // On screen and painted first: just after launch the view can still be settling, and a click then lands nowhere.
      await waitFor(() => siteTab.wc.executeJavaScript(`document.visibilityState === 'visible' && document.hasFocus() !== undefined &&
        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`), { timeoutMs: 5000, pollMs: 50 });
      siteTab.wc.focus();
      siteTab.wc.sendInputEvent({ type: 'mouseMove', x: 40, y: 30 });
      await sleep(30);
      for (const type of ['mouseDown', 'mouseUp']) siteTab.wc.sendInputEvent({ type, x: 40, y: 30, button: 'left', clickCount: 1 });
      if (!(await waitFor(() => tabs.all().length === count + 1, { timeoutMs: 5000, pollMs: 20 }))) throw new Error('a clicked target=_blank link opened no tab');
      const list = tabs.all();
      const popped = list.find((x) => ![siteTab, settingsTab, newTab].includes(x));
      const want = eff.newTabPosition === 'after-current' ? list.indexOf(siteTab) + 1 : list.length - 1;
      expect(list.indexOf(popped) === want, `newTabPosition=${eff.newTabPosition} but the link opened at ${list.indexOf(popped)} of ${list.length}`);
      const front = tabs.activeTab();
      expect((front === popped) === (eff.linkTabsInBackground === false), `linkTabsInBackground=${eff.linkTabsInBackground} but the ${front === popped ? 'link' : 'opener'} is in front`);
      tabs.close(popped.id);
      if (!(await waitFor(() => tabs.all().length === count, { timeoutMs: 5000, pollMs: 20 }))) throw new Error('link tab not closed');
    } catch (e) { bad.push(`link tab: ${e.message}`); }
    await tabs.activate(siteTab.id).catch(() => {});
    // A new tab opens and closes.
    const before = tabs.all().length;
    runCommand('new-tab');
    try {
      if (!(await waitFor(() => tabs.all().length === before + 1, { timeoutMs: 5000, pollMs: 20 }))) throw new Error('no new tab');
      const added = tabs.all().find((x) => ![siteTab, settingsTab, newTab].includes(x) && !x.closed);
      if (added) runCommand('close-tab', { id: added.id });
      if (!(await waitFor(() => tabs.all().length === before, { timeoutMs: 5000, pollMs: 20 }))) throw new Error('not closed');
    } catch { bad.push(`tabs: ${before} -> ${tabs.all().length}`); }
    await tabs.activate(siteTab.id).catch(() => {});
    watch();
    for (const e of errors) {
      if (/net::ERR_|Failed to load resource|favicon/i.test(e)) continue;
      // Known, reported apart (the frozen new tab page's CSP has no font-src).
      if (KNOWN.test(e)) { known.add(e.slice(0, 120)); continue; }
      bad.push(`console: ${e.slice(0, 160)}`);
    }
    errors.length = 0;
    return bad;
  }

  // SETTINGS_SHARD=i/N: this runner's slice of the rows.
  const [si, sn] = (process.env.SETTINGS_SHARD || '0/1').split('/').map(Number);
  const [from, to] = (process.env.SETTINGS_ROWS ||
    `${Math.floor(rows.length * si / sn)}..${Math.floor(rows.length * (si + 1) / sn)}`).split('..').map(Number);
  if (walk === 'boot') {
    // The profile was written from pairs row N before launch: it must read back as written.
    const n = Number(process.env.SETTINGS_BOOT_ROW);
    const combo = JSON.parse(fs.readFileSync(path.join(outDir, process.env.SETTINGS_BOOT_FILE || 'pairs.json'), 'utf8'))[n];
    const bad = await verify(combo);
    if (bad.length) failLog.write(`${JSON.stringify({ walk, n, combo, bad })}\n`);
    check(`settings-combos boot row ${n}`, !bad.length, bad.slice(0, 6).join('; '));
    server.close();
    return;
  }
  let failed = 0;
  const started = Date.now();
  for (let n = from; n < Math.min(to, rows.length); n++) {
    const combo = walk === 'pairs' || walk === 'tway' ? rows[n] : { ...defaults, ...rows[n] };
    apply(combo);
    await sleep(30);
    const bad = await verify(combo);
    if (bad.length) {
      failed++;
      failLog.write(`${JSON.stringify({ walk, n, row: rows[n], bad })}\n`);
      if (failed <= 40) console.log(`  FAIL ${n} ${JSON.stringify(rows[n]).slice(0, 160)}: ${bad.slice(0, 4).join('; ')}`);
    }
    if (n % 25 === 0) console.log(`  ${n}/${rows.length} (${failed} failed, ${Math.round((Date.now() - started) / 1000)}s)`);
  }
  // Back to the defaults, which must also hold.
  apply(defaults);
  const back = await verify(defaults);
  check('settings-combos: back to the defaults', !back.length, back.slice(0, 6).join('; '));
  check(`settings-combos ${walk}: rows ${from}..${Math.min(to, rows.length) - 1} all pass`, failed === 0, `${failed} failed (see ${outDir})`);
  if (known.size) console.log(`  known, not counted: ${[...known].join(' | ')}`);
  fs.writeFileSync(path.join(outDir, `summary-${walk}.json`), JSON.stringify({ walk, rows: rows.length, from, to, failed, known: [...known], seconds: Math.round((Date.now() - started) / 1000) }));
  failLog.end();
  server.close();
};
