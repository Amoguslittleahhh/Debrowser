'use strict';

/**
 * Every combination of every Settings > Appearance value this system offers,
 * walked in one running browser, each one checked on every surface that draws
 * it: the toolbar and tabs, the new tab page, Settings, History, Downloads,
 * What's new and a website. Opt-in only, it is hours long:
 *
 *   DEBROWSER_SMOKE_ONLY=features DEBROWSER_SMOKE_FEATURE=appearance-matrix
 *   APPEARANCE_SHARD=3/40      this runner's slice of the walk (default 0/1)
 *   APPEARANCE_LIMIT=500       stop after this many (a quick try)
 *   APPEARANCE_OUT=<dir>       results (summary JSON + failures as JSON lines)
 *
 * The walk is a reflected mixed-radix Gray code: one setting changes between
 * neighbours, through set-pref exactly as Settings sends it, so a slice of the
 * walk is as fast as the browser can apply one change and every value is
 * reached from every neighbouring state. Per combination it checks, rather
 * than photographs: what each page says it is drawing (design, look, theme,
 * layout, tab width, meter, marks, motion, accent, strip), the colours it
 * resolved (light or dark, text contrast, accent, strip), the toolbar's
 * geometry (on screen, not overlapping, bookmarks bar and meter shown when
 * they should be), the views' rectangles in the window, Settings' controls
 * showing the saved values, the wallpaper and the card under the search, dark
 * websites on the website, preferences.json on disk, and that nothing logged
 * an error or crashed.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { nativeImage, nativeTheme } = require('electron');
const pages = require('../../pages');

const ACCENTS = ['#2f857b', '#6f8f5f', '#a8694a', '#b08a3c', '#7b6a9c', '#5f7d9c'];
const STRIPS = ['default', 'mirror', '#1b1f22', '#1d1c22', '#171f1c', '#221c16', '#231a1a'];
const OPACITY = Array.from({ length: 31 }, (_, i) => Math.round((0.4 + i * 0.02) * 100) / 100);

function axes(platform, systemAccent, walk = 'all') {
  const accents = systemAccent ? [...ACCENTS, 'system'] : ACCENTS;
  // Every stop of the translucency slider, against everything that paints
  // the strip it fades and the window behind it.
  if (walk === 'stops') {
    if (platform === 'linux') return null;
    return [
      ['design', ['ledger', 'paper', 'grid', 'calm', 'legacy']],
      ['theme', ['system', 'light', 'dark']],
      ['accent', accents],
      ['tabBarColor', STRIPS],
      ['position', ['top', 'left-pinned', 'left-tucked']],
      ...(platform === 'win32' ? [['backgroundMaterial', ['none', 'mica', 'acrylic', 'tabbed']]] : []),
      ['windowOpacity', OPACITY]
    ];
  }
  const list = [
    // Outermost, so it changes least: an open new tab page reads it only when
    // it is shown again, so each change reloads that page.
    ['continueCard', [true, false]],
    ['design', ['ledger', 'paper', 'grid', 'calm', 'legacy']],
    ['theme', ['system', 'light', 'dark']],
    ['accent', accents],
    ['tabBarColor', STRIPS],
    ['position', ['top', 'left-pinned', 'left-tucked']],
    ['tabWidth', ['roomy', 'compact']],
    ['showBookmarksBar', [true, false]],
    ['showMemoryMeter', [true, false]],
    ['showTierDots', [true, false]],
    ['reduceMotion', [false, true]],
    ['hoverCards', [true, false]],
    ['darkWebsites', [false, true]],
    ['newtabWallpaper', ['', 'w']],
    ['settingsLayout', ['pages', 'scroll']]
  ];
  // What Settings offers here and nowhere else: the material on Windows 11,
  // translucency where there is a material to show through (not Linux).
  if (platform === 'win32') list.push(['backgroundMaterial', ['none', 'mica', 'acrylic', 'tabbed']]);
  // The slider's two ends here (solid, and as sheer as it goes); every stop
  // in between in the 'stops' walk.
  if (platform !== 'linux') list.push(['windowOpacity', [1, 0.4]]);
  return list;
}

/** Position `n` of the reflected mixed-radix Gray code over `radices`. */
function grayAt(n, radices) {
  const out = [];
  let inner = radices.reduce((a, r) => a * r, 1);
  for (const r of radices) {
    inner /= r;
    const outer = Math.floor(n / inner / r);
    const a = Math.floor(n / inner) % r;
    out.push(outer % 2 ? r - 1 - a : a);
  }
  return out;
}

/** The preference writes one axis value stands for. */
function writes(key, value) {
  if (key === 'position') {
    return value === 'top' ? [['tabBarPosition', 'top']]
      : [['tabBarPosition', 'left'], ['sidebarPinned', value === 'left-pinned']];
  }
  if (key === 'accent') return value === 'system' ? [['accentFromSystem', true]] : [['accent', value]];
  return [[key, value]];
}

// Runs in every page. Reports what it draws, in numbers the main process checks.
const PROBE = `(() => {
  const b = document.body, cs = getComputedStyle(b);
  // Any CSS colour (oklch, color-mix, color(srgb ...)) as [r, g, b, alpha 0-1], by painting it.
  const cx = (window.__amCx ||= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true }));
  const rgb = (c) => { if (!c) return null; cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const lum = (c) => { if (!c) return null; const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const contrast = (a, c) => { if (a && a.length > 3) a = over(a, c); const x = lum(a), y = lum(c); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const over = (top, base) => { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + base[i] * (1 - a)); };
  const bgOf = (el, base, stop = null) => { const stack = []; for (let e = el; e && e !== stop; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; }
      // A tab drawn by its ::before (Paper's slanted tab) sits under the title too.
      const p = getComputedStyle(e, '::before'); const pc = p.content !== 'none' && p.position === 'absolute' && parseFloat(p.width) >= e.offsetWidth * 0.8 && parseFloat(p.height) >= e.offsetHeight * 0.8 ? rgb(p.backgroundColor) : null;
      if (pc && pc[3] > 0) { stack.push(pc); if (pc[3] >= 1) break; } }
    return stack.reverse().reduce((acc, c) => over(c, acc), base); };
  const pageBg = rgb(cs.getPropertyValue('--bg').trim()) || rgb(cs.backgroundColor);
  const box = (el) => { if (!el) return null; const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    const shown = s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0 && r.width > 0 && r.height > 0 && !el.closest('[hidden]');
    return shown ? [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] : null; };
  const out = { url: location.href.slice(0, 40), ds: { ...b.dataset }, cls: b.className, accent: b.style.getPropertyValue('--accent').trim(),
    strip: b.style.getPropertyValue('--strip').trim(), pageBg, bgLum: lum(pageBg), w: innerWidth, h: innerHeight,
    font: cs.fontFamily.split(',')[0].replace(/["']/g, '').trim(),
    textContrast: contrast(rgb(cs.color), bgOf(b, pageBg || [255, 255, 255])) };
  if (b.dataset.role === 'chrome' || document.getElementById('tabs')) {
    const ids = ['tabs', 'new-tab', 'back', 'forward', 'reload', 'omnibox', 'star', 'extensions', 'downloads', 'meter', 'menu', 'bookmarks'];
    out.boxes = Object.fromEntries(ids.map((id) => [id, box(document.getElementById(id))]));
    const tab = document.querySelector('.tab.active');
    out.tab = box(tab);
    const title = tab && tab.querySelector('.tab-title');
    if (title && out.tab) { const base = pageBg || [255, 255, 255]; out.titleContrast = contrast(rgb(getComputedStyle(title).color), bgOf(title, base)); }
    out.titleColor = title ? getComputedStyle(title).color + ' on ' + getComputedStyle(tab).backgroundColor + ' / ' + bgOf(title, pageBg || [255, 255, 255]) : '';
    const other = document.querySelector('.tab:not(.active) .tab-title');
    if (other && box(other)) out.otherContrast = contrast(rgb(getComputedStyle(other).color), bgOf(other, pageBg || [255, 255, 255]));
    const url = box(document.getElementById('url')) ? document.getElementById('url') : null;
    // The band across the top (tabs tucked away) is painted under the toolbar by the body's ::before, in the strip's colour.
    const under = b.dataset.band === 'true' ? rgb(out.strip || cs.getPropertyValue('--side').trim()) : null;
    if (url) out.urlContrast = contrast(rgb(getComputedStyle(url).color), under && under[3] ? bgOf(url, under, b) : bgOf(url, pageBg || [255, 255, 255]));
    out.tabMotion = tab ? getComputedStyle(tab).transitionDuration : '';
    out.withBookmarks = b.classList.contains('with-bookmarks');
  }
  if (document.getElementById('wordmark')) {
    out.wallpaper = b.classList.contains('has-wallpaper') && /debrowser:\\/\\/wallpaper\\//.test(b.style.getPropertyValue('--wallpaper'));
    const card = document.getElementById('continue');
    out.card = card ? { hidden: card.hidden, shown: Boolean(box(card)) } : null;
  }
  if (location.href.startsWith('debrowser://settings')) {
    const v = (id) => { const el = document.getElementById(id); return el ? (el.type === 'checkbox' ? el.checked : el.value) : undefined; };
    out.controls = Object.fromEntries(['design', 'theme', 'tabBarPosition', 'tabWidth', 'showBookmarksBar', 'showMemoryMeter', 'showTierDots',
      'reduceMotion', 'hoverCards', 'darkWebsites', 'settingsLayout', 'continueCard', 'backgroundMaterial'].map((k) => [k, v('pref-' + k)]));
    out.pressed = [...document.querySelectorAll('.swatches')].map((w) => [...w.querySelectorAll('.swatch')].findIndex((s) => s.getAttribute('aria-pressed') === 'true'));
  }
  if (/^http:/.test(location.href)) out.siteFilter = getComputedStyle(document.documentElement).filter;
  return out;
})()`;

module.exports = async function appearanceMatrix(t) {
  // Hours long: never part of a whole run, only when asked for by name.
  if (process.env.DEBROWSER_SMOKE_FEATURE !== 'appearance-matrix') return;
  const { check, sleep, waitFor, shell, prefs, runCommand, tabs, app, bookmarks, governor } = t;
  // Background tabs would freeze under the governor, and a frozen page runs no
  // script to ask. What each page draws is the question here, not sleep.
  if (governor) governor.stop();
  const platform = process.platform;
  const outDir = process.env.APPEARANCE_OUT || path.join(app.getPath('userData'), 'appearance-matrix');
  fs.mkdirSync(outDir, { recursive: true });
  const failLog = fs.createWriteStream(path.join(outDir, 'failures.jsonl'));

  // Something for the bookmarks bar to show (it hides while empty), a light
  // website for dark websites to darken, and a wallpaper on disk.
  bookmarks.add({ url: 'https://example.com/', title: 'Example' });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Light site</title><body style="background:#fff;color:#111"><p>Plain light page.</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${server.address().port}/`;
  const img = nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4, 0x80), { width: 16, height: 16 });
  fs.writeFileSync(path.join(app.getPath('userData'), 'newtab-wallpaper'), img.toPNG());

  const site = tabs.all()[0];
  await site.wc.loadURL(siteUrl).catch(() => {});
  for (const url of [pages.NEW_TAB_URL, pages.SETTINGS_URL, pages.HISTORY_URL, pages.DOWNLOADS_URL, pages.WHATS_NEW_URL]) {
    tabs.create({ url, activate: false, realise: true });
  }
  await waitFor(() => tabs.all().every((tab) => tab.isLive && !tab.loading), { timeoutMs: 30_000 });
  await tabs.activate(site.id).catch(() => {});
  const surfaces = () => [['chrome', shell.chromeView.webContents], ...tabs.all().filter((x) => x.isLive)
    .map((x) => [x.internal ? pages.pageName(x.url) : 'site', x.wc])];

  const errors = [];
  const watched = new WeakSet();
  const watch = () => {
    for (const [name, wc] of surfaces()) {
      if (watched.has(wc)) continue;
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

  const systemAccent = (() => {
    const c = platform === 'win32' || platform === 'darwin' ? require('electron').systemPreferences.getAccentColor() : '';
    return /^[0-9a-f]{6}/i.test(c || '') ? `#${c.slice(0, 6).toLowerCase()}` : null;
  })();
  const walk = process.env.APPEARANCE_WALK || 'all';
  const AX = axes(platform, systemAccent, walk);
  if (!AX) { console.log(`  no '${walk}' walk on ${platform}`); return; }
  // APPEARANCE_FIX='{"tabBarColor":"mirror"}': only the combinations with these values.
  const fixed = JSON.parse(process.env.APPEARANCE_FIX || '{}');
  for (const axis of AX) if (Object.hasOwn(fixed, axis[0])) axis[1] = [fixed[axis[0]]];
  const radices = AX.map(([, v]) => v.length);
  const total = radices.reduce((a, r) => a * r, 1);
  const [shardI, shardN] = (process.env.APPEARANCE_SHARD || '0/1').split('/').map(Number);
  // APPEARANCE_LIST=n1,n2,...: only these positions of the walk, each set from scratch (re-checking failures).
  const list = (process.env.APPEARANCE_LIST || '').split(',').filter(Boolean).map(Number);
  const from = Math.floor(total * shardI / shardN);
  const to = Math.min(Math.floor(total * (shardI + 1) / shardN), from + (Number(process.env.APPEARANCE_LIMIT) || Infinity));
  console.log(`  ${platform} '${walk}' walk: ${total} combinations over ${AX.length} settings; this shard ${from}..${to - 1}`);

  // Self-check of the walk: neighbours differ in exactly one setting.
  for (let n = from; n < Math.min(to, from + 2000) - 1; n++) {
    const a = grayAt(n, radices), c = grayAt(n + 1, radices);
    if (a.filter((d, i) => d !== c[i]).length !== 1) throw new Error(`walk broken at ${n}`);
  }

  const apply = (key, value) => { for (const [k, v] of writes(key, value)) runCommand('set-pref', { key: k, value: k === 'newtabWallpaper' && v ? 'w' + Date.now().toString(36).slice(-6) : v }); };
  const FIXED = { continueCard: true, tabWidth: 'roomy', showBookmarksBar: true, showMemoryMeter: true, showTierDots: true,
    reduceMotion: false, hoverCards: true, darkWebsites: false, newtabWallpaper: '', settingsLayout: 'pages' };
  const comboOf = (digits) => ({ ...(walk === 'stops' ? FIXED : {}), ...Object.fromEntries(AX.map(([k, vals], i) => [k, vals[digits[i]]])) });
  const prefsFile = path.join(app.getPath('userData'), 'preferences.json');

  /** Everything that should be true of combination `c`, given what the pages report. */
  function verify(c, report) {
    const bad = [];
    const expect = (ok, what) => { if (!ok) bad.push(what); };
    const left = c.position !== 'top';
    const dark = c.theme === 'dark' || (c.theme === 'system' && nativeTheme.shouldUseDarkColors);
    const accent = c.accent === 'system' ? systemAccent : c.accent;
    expect(prefs.get('accent') === accent, `pref accent ${prefs.get('accent')}`);
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch { /* reported below */ }
    // Not written until something differs from the defaults.
    expect(disk || !fs.existsSync(prefsFile), 'preferences.json unreadable');
    for (const [k, v] of AX.flatMap(([key]) => writes(key, c[key]))) {
      if (k === 'newtabWallpaper' || k === 'accentFromSystem') continue;
      expect(prefs.get(k) === v, `pref ${k}=${JSON.stringify(prefs.get(k))}`);
      if (disk) expect((disk[k] === undefined ? prefs.get(k) === v : disk[k] === v), `on disk ${k}=${JSON.stringify(disk && disk[k])}`);
    }
    expect(Boolean(prefs.get('newtabWallpaper')) === Boolean(c.newtabWallpaper), 'pref newtabWallpaper');

    for (const [name, r] of report) {
      if (!r || r.error) { bad.push(`${name}: no report (${r && r.error})`); continue; }
      const ds = r.ds;
      const design = name === 'newtab' && c.design === 'calm' ? 'ledger' : c.design;
      if (name !== 'site') {
        expect(ds.design === design, `${name}: design ${ds.design}`);
        expect(ds.look === c.design, `${name}: look ${ds.look}`);
        expect(ds.theme === c.theme, `${name}: theme ${ds.theme}`);
        expect(ds.layout === (left ? 'left' : 'top'), `${name}: layout ${ds.layout}`);
        expect(ds.tabs === c.tabWidth, `${name}: tabs ${ds.tabs}`);
        expect(ds.meter === (c.showMemoryMeter ? 'on' : 'off'), `${name}: meter ${ds.meter}`);
        expect(ds.dots === (c.showTierDots ? 'on' : 'off'), `${name}: dots ${ds.dots}`);
        expect(ds.hoverCards === (c.hoverCards ? 'on' : 'off'), `${name}: hoverCards ${ds.hoverCards}`);
        expect(/\bcalm\b/.test(r.cls) === c.reduceMotion, `${name}: reduce-motion class ${r.cls}`);
        expect(r.accent.toLowerCase() === accent, `${name}: accent ${r.accent}`);
        const strip = c.tabBarColor === 'mirror' ? accent : c.tabBarColor === 'default' ? '' : c.tabBarColor;
        expect(r.strip.toLowerCase() === strip, `${name}: strip ${r.strip}`);
        const translucent = (c.windowOpacity ?? 1) < 1 ? 'on' : 'off';
        expect(ds.translucent === translucent, `${name}: translucent ${ds.translucent}`);
        expect(r.bgLum !== null && (dark ? r.bgLum < 0.2 : r.bgLum > 0.5), `${name}: background ${dark ? 'not dark' : 'not light'} (${r.bgLum?.toFixed(3)})`);
        expect(r.textContrast >= 4.5, `${name}: text contrast ${r.textContrast?.toFixed(2)}`);
        const face = c.design === 'grid' ? /helvetica|arial/i : platform === 'darwin' ? /system|sf|apple|plex/i : /plex/i;
        if (name !== 'newtab') expect(face.test(r.font), `${name}: font ${r.font}`);
      }
      if (name === 'chrome') {
        const B = r.boxes;
        // Tucked away, the strip is off screen until the pointer reaches the edge.
        for (const id of ['tabs', 'back', 'reload', 'omnibox', 'menu']) if (id !== 'tabs' || c.position !== 'left-tucked') expect(B[id], `chrome: #${id} not shown`);
        expect(Boolean(B.meter) === c.showMemoryMeter, `chrome: meter shown=${Boolean(B.meter)}`);
        for (const [id, bx] of Object.entries(B)) {
          if (bx) expect(bx[0] >= -1 && bx[1] >= -1 && bx[2] <= r.w + 1 && bx[3] <= r.h + 1, `chrome: #${id} off screen ${bx}`);
        }
        const btns = ['back', 'forward', 'reload', 'omnibox', 'star', 'extensions', 'downloads', 'meter', 'menu'].filter((id) => B[id] && id !== 'star');
        for (let i = 0; i < btns.length; i++) for (let j = i + 1; j < btns.length; j++) {
          const p = B[btns[i]], q = B[btns[j]];
          const ov = Math.min(p[2], q[2]) - Math.max(p[0], q[0]) > 2 && Math.min(p[3], q[3]) - Math.max(p[1], q[1]) > 2;
          expect(!ov, `chrome: #${btns[i]} overlaps #${btns[j]}`);
        }
        if (B.omnibox) expect(B.omnibox[2] - B.omnibox[0] >= 160, `chrome: address bar ${B.omnibox[2] - B.omnibox[0]}px wide`);
        const tabsBox = B.tabs;
        if (tabsBox && c.position !== 'left-tucked') {
          const w = tabsBox[2] - tabsBox[0], h = tabsBox[3] - tabsBox[1];
          expect(left ? tabsBox[0] < 60 && tabsBox[2] <= 420 : tabsBox[1] < 120 && w > h, `chrome: tab strip at ${tabsBox} for ${c.position}`);
        }
        const barWanted = c.showBookmarksBar && c.position !== 'left-pinned';
        expect(r.withBookmarks === barWanted, `chrome: bookmarks bar ${r.withBookmarks}`);
        expect(shell.bookmarksBarVisible() === barWanted, `window: bookmarks bar ${shell.bookmarksBarVisible()}`);
        if (r.tab && c.position === 'top') expect(r.tab[2] - r.tab[0] <= (c.tabWidth === 'compact' ? 171 : 400), `chrome: ${c.tabWidth} tab ${r.tab[2] - r.tab[0]}px`);
        if (r.titleContrast !== undefined && (c.windowOpacity ?? 1) === 1) expect(r.titleContrast >= 3, `chrome: tab title contrast ${r.titleContrast.toFixed(2)}`);
        if (r.otherContrast !== undefined && (c.windowOpacity ?? 1) === 1) expect(r.otherContrast >= 3, `chrome: other tab title contrast ${r.otherContrast.toFixed(2)}`);
        if (r.urlContrast !== undefined && (c.windowOpacity ?? 1) === 1) expect(r.urlContrast >= 4.5, `chrome: address text contrast ${r.urlContrast.toFixed(2)}`);
        if (c.reduceMotion && r.tabMotion) expect(r.tabMotion.split(',').every((d) => parseFloat(d) <= 0.001), `chrome: tab still moves (${r.tabMotion})`);
      }
      if (name === 'newtab') {
        expect(r.wallpaper === Boolean(c.newtabWallpaper), `newtab: wallpaper ${r.wallpaper}`);
        expect(r.card && r.card.hidden === !c.continueCard, `newtab: continue card hidden=${r.card && r.card.hidden}`);
      }
      if (name === 'settings') {
        const want = { design: c.design, theme: c.theme, tabBarPosition: left ? 'left' : 'top', tabWidth: c.tabWidth,
          showBookmarksBar: c.showBookmarksBar, showMemoryMeter: c.showMemoryMeter, showTierDots: c.showTierDots, reduceMotion: c.reduceMotion,
          hoverCards: c.hoverCards, darkWebsites: c.darkWebsites, settingsLayout: c.settingsLayout, continueCard: String(c.continueCard) };
        if (c.backgroundMaterial) want.backgroundMaterial = c.backgroundMaterial;
        for (const [k, v] of Object.entries(want)) expect(r.controls[k] === v, `settings: control ${k}=${JSON.stringify(r.controls[k])}`);
        expect(ds.settingsLayout === c.settingsLayout, `settings: layout ${ds.settingsLayout}`);
        const [accentIdx, stripIdx] = r.pressed;
        expect(stripIdx === STRIPS.indexOf(c.tabBarColor), `settings: strip swatch ${stripIdx}`);
        expect(accentIdx === (c.accent === 'system' ? ACCENTS.length : ACCENTS.indexOf(c.accent)), `settings: accent swatch ${accentIdx}`);
      }
      if (name === 'site') {
        // Darkened only when asked to; the page's own white otherwise.
        expect(/invert\(1\)/.test(r.siteFilter) === c.darkWebsites, `site: filter "${r.siteFilter}" with dark websites ${c.darkWebsites}`);
      }
    }
    // The views: the chrome and the page share the window without overlapping.
    const win = shell.window.getContentBounds();
    const cv = shell.chromeView.getBounds();
    const pv = site.view.getBounds();
    expect(cv.width > 0 && cv.height > 0, `window: chrome view ${JSON.stringify(cv)}`);
    expect(pv.width > 200 && pv.height > 200, `window: page view ${JSON.stringify(pv)}`);
    expect(pv.x + pv.width <= win.width + 1 && pv.y + pv.height <= win.height + 1, 'window: page view past the window');
    if (platform === 'win32') {
      const opacity = c.windowOpacity ?? 1;
      const material = c.backgroundMaterial === 'none' && opacity < 1 ? 'acrylic' : c.backgroundMaterial;
      expect(shell.appliedMaterial === material, `window: material ${shell.appliedMaterial}, wanted ${material}`);
    }
    if (platform !== 'linux') {
      // Translucent across the top: the window clears its background for the strip to show through.
      const winBg = shell.window.getBackgroundColor();
      // #AARRGGBB when it has an alpha; #RRGGBB (which may well start 00, as Windows' blue does) when opaque.
      // Windows reads a fully clear colour back as #000000, dropping the alpha; no solid surface here is pure black.
      const clear = winBg.toLowerCase() === '#000000' || /^#[0-9a-f]{8}$/i.test(winBg) && winBg.slice(1, 3).toLowerCase() !== 'ff';
      if (c.position === 'top' && (c.windowOpacity ?? 1) < 1 && shell.translucentNow()) expect(clear, `window: background ${winBg} while translucent`);
      if ((c.windowOpacity ?? 1) === 1) expect(!clear, `window: background ${winBg} while solid`);
    }
    return bad;
  }

  const probeAll = () => Promise.all(surfaces().map(async ([name, wc]) => {
    try { return [name, await Promise.race([wc.executeJavaScript(PROBE), sleep(4000).then(() => ({ error: 'timeout' }))])]; }
    catch (e) { return [name, { error: e.message }]; }
  }));

  async function reloadNewTab() {
    const nt = tabs.all().find((x) => x.internal && pages.pageName(x.url) === 'newtab');
    if (!nt) return;
    nt.wc.reload();
    await waitFor(() => !nt.wc.isLoading(), { timeoutMs: 10_000 });
  }

  let shots = 0;
  const shotKinds = new Set();
  /** Poll every surface until combination `c` shows everywhere, or `ms` passes. The problems left. */
  async function settle(c, n, ms = 4000) {
    errors.length = 0;
    let bad = [];
    let same = 0;
    const deadline = Date.now() + ms;
    for (;;) {
      await new Promise((r) => setImmediate(r));
      const rep = await probeAll();
      const was = bad.join('|');
      bad = verify(c, rep);
      if (process.env.APPEARANCE_DEBUG) fs.writeFileSync(path.join(outDir, `debug-${n}.json`), JSON.stringify(rep, null, 1));
      // Done when right, or when the same thing is wrong for a second: applied, and wrong.
      same = bad.join('|') === was ? same + 1 : 0;
      // What is drawn from a style is there or not by now; what waits on a
      // request or a page (dark websites, the wallpaper, a page's answer) gets
      // longer before it counts.
      const slow = bad.some((b) => /^site:|wallpaper|card|no report|console/.test(b));
      if (!bad.length || same >= (slow ? 30 : 12) || Date.now() > deadline) break;
      await sleep(50);
    }
    // A picture of the first few failures of each kind, for a person to look at.
    if (bad.length && shots < 60) {
      const kind = bad.map((b) => b.replace(/[\d.]+/g, '#')).join('|');
      if (!shotKinds.has(kind)) {
        shotKinds.add(kind);
        shots++;
        try { fs.writeFileSync(path.join(outDir, `fail-${n}.png`), (await shell.chromeView.webContents.capturePage()).toPNG()); } catch { /* best effort */ }
      }
    }
    // Errors logged while it settled count against this combination.
    for (const e of errors) if (!/net::ERR_|Failed to load resource|favicon/i.test(e)) bad.push(`console: ${e}`);
    return bad;
  }

  // Kept across a restart: launch i checks what launch i-1 chose, then chooses
  // its own. Each value of every setting is chosen in some launch.
  if (process.env.APPEARANCE_RESTART !== undefined) {
    const i = Number(process.env.APPEARANCE_RESTART);
    const pick = (k) => comboOf(radices.map((r, j) => (k + j) % r));
    if (i > 0) {
      const bad = await settle(pick(i - 1), i, 10_000);
      fs.appendFileSync(path.join(outDir, 'restart.jsonl'), `${JSON.stringify({ launch: i, c: pick(i - 1), bad })}\n`);
      check(`appearance after restart ${i}: as set before it`, !bad.length, bad.slice(0, 6).join('; '));
    }
    const next = pick(i);
    for (const [key, value] of Object.entries(next)) apply(key, value);
    await reloadNewTab();
    const bad = await settle(next, i, 10_000);
    check(`appearance restart ${i}: set`, !bad.length, bad.slice(0, 6).join('; '));
    prefs.set('restoreTabs', false);
    server.close();
    return;
  }

  const counts = { combos: 0, failed: 0, byProblem: {}, where: {} };
  const started = Date.now();
  let digits = grayAt(list.length ? list[0] : from, radices);
  for (const [i, [key]] of AX.entries()) apply(key, AX[i][1][digits[i]]);
  await reloadNewTab();
  const positions = list.length ? list : null;
  for (let k = 0, n = positions ? positions[0] : from; positions ? k < positions.length : n < to; k++, n = positions ? positions[k] : n + 1) {
    if (positions) {
      if (k > 0) {
        const next = grayAt(n, radices);
        for (const [i, [key, vals]] of AX.entries()) if (next[i] !== digits[i]) apply(key, vals[next[i]]);
        if (next[0] !== digits[0]) await reloadNewTab();
        digits = next;
      }
    } else if (n > from) {
      const next = grayAt(n, radices);
      const i = next.findIndex((d, k) => d !== digits[k]);
      digits = next;
      apply(AX[i][0], AX[i][1][digits[i]]);
      if (AX[i][0] === 'continueCard') await reloadNewTab();
    }
    const c = comboOf(digits);
    const bad = await settle(c, n);
    // APPEARANCE_SHOTS=1: the toolbar and tabs of every combination walked (with APPEARANCE_FIX, a few).
    if (process.env.APPEARANCE_SHOTS) {
      const name = AX.filter(([, v]) => v.length > 1).map(([k]) => String(c[k]).replace('#', '')).join('-') || String(n);
      fs.writeFileSync(path.join(outDir, `${name}.png`), (await shell.chromeView.webContents.capturePage()).toPNG());
    }
    counts.combos++;
    if (bad.length) {
      counts.failed++;
      for (const b of bad) {
        const k = b.replace(/[\d.]+(px)?/g, '#').replace(/"[^"]*"/g, '"…"').slice(0, 120);
        counts.byProblem[k] = (counts.byProblem[k] || 0) + 1;
        // Which values each problem happens with: one that needs a setting
        // shows it there with every other setting spread across its values.
        const where = (counts.where[k] ||= {});
        for (const [axis, value] of Object.entries(c)) {
          const w = (where[axis] ||= {});
          w[value] = (w[value] || 0) + 1;
        }
      }
      if (counts.failed <= 3000) failLog.write(`${JSON.stringify({ n, c, bad })}\n`);
    }
    if (counts.combos % 500 === 0) {
      const rate = counts.combos / ((Date.now() - started) / 1000);
      console.log(`  ${counts.combos}/${list.length || to - from} done, ${counts.failed} failing, ${rate.toFixed(1)}/s`);
      // So a slice cut short by a time limit still leaves what it found.
      fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ ...counts, partial: true, walk, range: [from, n] }, null, 1));
      watch();
    }
  }
  counts.seconds = Math.round((Date.now() - started) / 1000);
  counts.platform = platform;
  counts.shard = `${shardI}/${shardN}`;
  counts.range = [from, to];
  counts.total = total;
  counts.axes = AX.map(([k, v]) => [k, v.length]);
  counts.walk = walk;
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(counts, null, 1));
  await new Promise((r) => failLog.end(r));
  server.close();
  check(`appearance: ${counts.combos} combinations, every surface as set`, counts.failed === 0,
    `${counts.failed} failing; ${Object.entries(counts.byProblem).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${v}x ${k}`).join('; ')}`);
};

module.exports.grayAt = grayAt;
module.exports.axes = axes;
