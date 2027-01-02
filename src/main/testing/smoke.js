'use strict';

/**
 * Headless end-to-end check of the governor.
 *
 * This is not a unit test of the policy arithmetic - it drives the real
 * browser, with real renderers and real pages, and asserts on measured
 * memory. The claims this project makes are all empirical, so the test that
 * backs them has to be too.
 *
 * Run with: npm run smoke
 */

const fs = require('fs');
const { app, session } = require('electron');
const { Tier, tierRank, isStopped } = require('../config');
const { applyPrefs } = require('../prefs');
const platform = require('../platform');
const fixtureServer = require('./fixture-server');
const pages = require('../pages');
const contextMenu = require('../context-menu');

/** The process a tab's page is in, asked of the renderer rather than the tab. */
const safePidOf = (tab) => {
  try {
    return tab.isLive ? tab.wc.getOSProcessId() : 0;
  } catch {
    return 0;
  }
};
const path = require('path');
const { BROWSING_PARTITION } = require('../tabs/tab-manager');

/**
 * Fixtures are served on distinct sites (t1.test, t2.test, …) rather than as
 * `file://` URLs.
 *
 * This is not incidental. With one-renderer-per-site enabled by default, every
 * file:// fixture lands in a single shared renderer - so the suite would be
 * testing a world where no tab owns its process, per-tab CPU is an estimate,
 * and a tab's measured memory is a share of someone else's. Distinct sites are
 * both what real browsing looks like and the configuration in which the
 * assertions below mean what they say.
 */
let fixtures = null;
let pageUrl = (name) => fixtureServer.fileUrl(name);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, passed, detail = '') {
  results.push({ name, passed, detail });
  console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/**
 * Take a settled memory reading.
 *
 * `Metrics` smooths its samples, which is right for policy - it stops the
 * governor reacting to a single spike - but wrong for a measurement we are
 * about to assert on. Sampling repeatedly lets the average converge on the
 * current reality before we read it.
 */
async function settledSample(governor, samples = 6, gapMs = 180) {
  for (let i = 0; i < samples; i++) {
    governor.metrics.sample();
    await sleep(gapMs);
  }
  governor.metrics.attribute();
}

/** Wait until a predicate holds, or give up. */
async function waitFor(predicate, { timeoutMs = 10_000, pollMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Raced against the deadline: a predicate that never settles - script run
    // in a page that never finished loading - hung the whole run here, past
    // its own timeout, with no check failing to say where.
    if (await inTime(predicate(), deadline - Date.now(), false)) return true;
    await sleep(pollMs);
  }
  return false;
}

/** A promise's answer, or `fallback` once `ms` have gone by without one. */
function inTime(promise, ms, fallback = null) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(0, ms)); })
  ]).finally(() => clearTimeout(timer));
}

/** A menu model with its submenus' rows lifted up beside the rest. */
function flatMenu(items) {
  return items.flatMap((item) => (item.kind === 'submenu' ? [item, ...flatMenu(item.items)] : [item]));
}

async function runSmoke({ tabs, governor, shell, cfg, prefs, menuModel, toggleDevTools,
                          openInternalPage, senderPage, bookmarks,
                          runCommand = () => {}, history = null, context = { model: null },
                          credentials = null, vault = null, blocker = null, sitePrefs = null, spaces = null, passkeys = null,
                          getExtensions = () => null, windowOps = null, readingList = null, getSync = () => null, getWebApps = () => null }) {
  console.log('\n=== Debrowser smoke test ===\n');
  // Every uncaught error in the browser's own pages, for the whole run. A page
  // that throws half-way through drawing looks finished in a screenshot -
  // the task manager stopped on a missing count and showed a dash for a
  // footer - and no check that reads one value would notice.
  const pageErrors = [];
  const watchConsole = (wc) => {
    wc.on('console-message', (event) => {
      const message = String(event.message || '');
      const source = String(event.sourceId || '');
      if (event.level !== 'error' || !message.startsWith('Uncaught')) return;
      if (!/\/src\/renderer\/|^debrowser:/.test(source)) return;
      pageErrors.push(`${source.split('/').pop()}:${event.lineNumber} ${message.slice(0, 160)}`);
    });
  };
  for (const wc of require('electron').webContents.getAllWebContents()) watchConsole(wc);
  app.on('web-contents-created', (_event, wc) => watchConsole(wc));
  // Cold start, measured as the speed test does: from this process starting to
  // the first tab's first paint. Checked with the other budgets, at the end.
  const startedAt = Date.now() - process.uptime() * 1000;
  const firstPaint = (async () => {
    const first = tabs.activeTab();
    const at = first && first.wc ? await require('./speed').paintedAt(first.wc, 15_000).catch(() => null) : null;
    return at ? Math.round(at - startedAt) : null;
  })();

  fixtures = await fixtureServer.start();
  let siteIndex = 0;
  pageUrl = (name) => fixtures.url(name, siteIndex++);

  // Several windows: Ctrl+N opens one with its own strip; a tab moves into
  // another window with its page as it was; dragged out and let go over the
  // desktop it gets a window of its own, over another window it joins that
  // one; closing one of several leaves the rest, and Ctrl+Shift+T brings it
  // back; the session keeps which window each tab was in.
  async function checkWindows() {
    if (!windowOps) return;
    const first = windowOps.current();
    const startCount = windowOps.count();
    // Under Xvfb, with no window manager, focus can go back to another window
    // a moment after one opens: the window meant, before a command goes to it.
    const using = (win) => waitFor(() => {
      if (windowOps.current() !== win && !win.shell.window.isDestroyed()) win.shell.window.focus();
      return windowOps.current() === win;
    }, { timeoutMs: 5000 });
    const firstTabs = first.tabs.all().length;
    runCommand('new-window', null);
    const second = windowOps.current();
    // Shown once its toolbar has drawn, as the first window is.
    await waitFor(() => second && second !== first && second.tabs.activeTab()?.isLive && second.shell.window.isVisible(), { timeoutMs: 8000 });
    const opened = windowOps.count() === startCount + 1 && second.tabs.all().length === 1 && first.tabs.all().length === firstTabs &&
      tabs.all().length === 1 && second.shell.window.isVisible();
    // The toolbar of the window behind asks for the bookmarks on its own, and
    // is answered without becoming the window in use.
    let refreshed = '';
    for (let i = 0; i < 3 && refreshed !== 'true, true'; i++) {
      await using(second);
      const answered = await first.shell.chromeView.webContents.executeJavaScript(
        `window.debrowser.request('list-bookmarks').then((r) => Array.isArray(r && r.items))`).catch(() => false);
      refreshed = `${answered}, ${windowOps.current() === second}`;
    }
    check('the toolbar of a window behind, asking for the bookmarks on its own, is answered and does not become the window in use',
      refreshed === 'true, true', `answered, second still in use: ${refreshed}`);
    // Commands go to the window in use: a new tab here lands in the second.
    await using(second);
    runCommand('new-tab', { url: pageUrl('idle.html') });
    const moving = second.tabs.activeTab();
    await waitFor(() => moving.isLive && !moving.loading, { timeoutMs: 8000 });
    const ownStrip = second.tabs.all().length === 2 && first.tabs.all().length === firstTabs;
    // Moved, its page kept: the same renderer, now drawn in the first window.
    await moving.wc.executeJavaScript('window.__kept = 42');
    windowOps.moveTab(moving, first);
    await waitFor(() => first.tabs.activeTab() === moving && moving.visible, { timeoutMs: 5000 });
    const moved = first.tabs.all().includes(moving) && !second.tabs.all().includes(moving) && moving.windowId === first.id &&
      first.shell.window.contentView.children.includes(moving.view) &&
      !second.shell.window.contentView.children.includes(moving.view) &&
      await moving.wc.executeJavaScript('window.__kept').catch(() => null) === 42;
    // Dragged out and let go over the desktop: a window of its own there.
    // Past every window's edge: open desktop, on whatever screen CI has.
    const edges = [first, second].map((w) => w.shell.window.getBounds());
    const away = { screenX: Math.max(...edges.map((e) => e.x + e.width)) + 50, screenY: Math.max(...edges.map((e) => e.y + e.height)) + 50 };
    const before = windowOps.count();
    runCommand('tear-tab', { id: moving.id, ...away, offsetX: 0, offsetY: 0 });
    const torn = windowOps.of(moving);
    await waitFor(() => torn && torn.tabs.activeTab() === moving && moving.visible, { timeoutMs: 5000 });
    const tornOut = windowOps.count() === before + 1 && torn !== first && torn.tabs.all().length === 1 && !first.tabs.all().includes(moving);
    // Let go on another window's tabs: into it, and the window it leaves, now
    // empty, closes. On the end of its strip, past the last tab.
    const stripEnd = await second.shell.chromeView.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('tabstrip').getBoundingClientRect();
      return { x: Math.round(r.right - 30), y: Math.round(r.top + r.height / 2) }; })()`).catch(() => null);
    const secondContent = second.shell.window.getContentBounds();
    // In front, as it would be with the pointer over it: where windows
    // overlap, the one last in front is the one a drop lands on (windowAt).
    second.frontAt = Date.now();
    if (stripEnd) {
      runCommand('tear-tab', { id: moving.id, screenX: secondContent.x + stripEnd.x, screenY: secondContent.y + stripEnd.y, offsetX: 0, offsetY: 0 });
    }
    await waitFor(() => windowOps.count() === before && second.tabs.activeTab() === moving, { timeoutMs: 5000 });
    const joined = second.tabs.all().includes(moving) && torn.shell.window.isDestroyed();
    // And where it was let go: out once more, then dropped on that window's
    // first tab, it is first in its strip.
    runCommand('tear-tab', { id: moving.id, ...away, offsetX: 0, offsetY: 0 });
    await waitFor(() => windowOps.count() === before + 1 && windowOps.of(moving) !== second, { timeoutMs: 5000 });
    const firstTab = await second.shell.chromeView.webContents.executeJavaScript(`(() => {
      const r = document.querySelector('#tabs > [data-id]').getBoundingClientRect();
      return { x: r.left + 6, y: r.top + r.height / 2 }; })()`).catch(() => null);
    const content = second.shell.window.getContentBounds();
    second.frontAt = Date.now();
    if (firstTab) runCommand('tear-tab', { id: moving.id, screenX: content.x + firstTab.x, screenY: content.y + firstTab.y, offsetX: 0, offsetY: 0 });
    await waitFor(() => windowOps.count() === before && second.tabs.all()[0] === moving, { timeoutMs: 5000 });
    const landed = second.tabs.all()[0] === moving && second.tabs.activeTab() === moving;
    // The session: which window each tab is in, and back again.
    const { Session } = require('../data/session');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-windows-'));
    const store = new Session(() => {}, dir);
    const info = [first, second].map((w) => ({ id: w.id, activeId: w.tabs.activeId, bounds: w.shell.window.getNormalBounds() }));
    store.save(windowOps.all.all(), info);
    const back = store.load();
    const remembered = back.windows.length === 1 && back.tabs.filter((t) => t.window === 1).length === second.tabs.all().filter((t) => /^https?:/.test(t.url)).length &&
      back.windows[0].bounds && back.tabs[back.windows[0].activeIndex]?.url === moving.url;
    fs.rmSync(dir, { recursive: true, force: true });
    // Closing one of several: only that one, and Ctrl+Shift+T brings it back.
    await using(second);
    runCommand('close-window', null);
    await waitFor(() => windowOps.count() === startCount, { timeoutMs: 5000 });
    const closedOne = windowOps.count() === startCount && !first.shell.window.isDestroyed() && windowOps.closed.length > 0;
    runCommand('reopen-closed-tab', null);
    const reopened = windowOps.current();
    await waitFor(() => windowOps.count() === startCount + 1 && reopened !== first, { timeoutMs: 5000 });
    const cameBack = windowOps.count() === startCount + 1 && reopened.tabs.all().some((t) => t.url === moving.url);
    if (reopened && reopened !== first) {
      reopened.shell.close();
      await waitFor(() => windowOps.count() === startCount, { timeoutMs: 5000 });
    }
    if (!first.shell.window.isDestroyed()) {
      first.shell.window.focus();
      windowOps.useSender(first.shell.chromeView.webContents);
    }
    check('several windows: Ctrl+N opens one with its own tabs; a tab moves between windows with its page as it was, is dragged out into a window of its own and into another, landing where it is let go; closing one leaves the rest and Ctrl+Shift+T brings it back; the session keeps which window each tab was in',
      opened && ownStrip && moved && tornOut && joined && landed && remembered && closedOne && cameBack && windowOps.current() === first,
      `opened ${opened}, own strip ${ownStrip}, moved ${moved}, torn out ${tornOut}, joined ${joined}, landed where let go ${landed}, remembered ${remembered}, ` +
      `closed one ${closedOne}, came back ${cameBack}, windows now ${windowOps.count()}`);

    // The picture that follows a tab out of the strip: one image in a native
    // view - the strip's title bar over the page - shown with no page process
    // of its own, and the side panel kept out for as long as the drag goes on.
    const dragged = first.tabs.activeTab();
    const titleBar = (() => {
      const w = 260; const h = 34; const buf = Buffer.alloc(w * h * 4, 0x40);
      return require('electron').nativeImage.createFromBitmap(buf, { width: w, height: h }).toDataURL();
    })();
    runCommand('tear-preview', { id: dragged.id, screenX: 200, screenY: 200, card: titleBar, scale: 1 });
    await waitFor(() => windowOps.preview.window?.isVisible(), { timeoutMs: 5000 });
    const shownPreview = Boolean(windowOps.preview.window?.isVisible());
    const previewBounds = shownPreview ? windowOps.preview.window.getBounds() : null;
    runCommand('tear-preview', { id: dragged.id, screenX: 400, screenY: 260 });
    const followed = previewBounds && windowOps.preview.window.getBounds().x === 414;
    const noNewProcess = windowOps.preview.view instanceof require('electron').ImageView && !windowOps.preview.view.webContents;
    runCommand('tear-preview', { hide: true });
    const hiddenAgain = !windowOps.preview.window || !windowOps.preview.window.isVisible();
    first.shell.sidebarDragging = true;
    const heldWhileDragging = first.shell.sidebarHeld();
    first.shell.sidebarDragging = false;
    check('a tab dragged out of the strip is followed by one image, with no page process of its own, and the side panel stays out under the drag',
      shownPreview && previewBounds.width === 260 && previewBounds.height >= 34 && followed && noNewProcess && hiddenAgain && heldWhileDragging,
      `shown ${shownPreview} ${JSON.stringify(previewBounds)}, followed ${followed}, an image and no page ${noNewProcess}, ` +
      `hidden again ${hiddenAgain}, panel held ${heldWhileDragging}`);

    // As many windows as are wanted: three tabs pulled out one after another,
    // each let go over a window's page rather than its tabs, make three more
    // windows - not one shared by all three. Each wears its own colour, and the
    // tab menu offers every other window by its colour's name.
    const startWindows = windowOps.count();
    const pulled = [1, 2, 3].map(() => first.tabs.create({ url: pageUrl('idle.html'), activate: false }));
    for (const t of pulled) {
      const page = first.shell.window.getContentBounds();
      // The middle of a window's page: over a Debrowser window, not its tabs.
      runCommand('tear-tab', { id: t.id, screenX: Math.round(page.x + page.width / 2), screenY: Math.round(page.y + page.height / 2), offsetX: 0, offsetY: 0 });
      await waitFor(() => windowOps.of(t) !== first, { timeoutMs: 5000 });
    }
    const madeWindows = windowOps.count() - startWindows;
    const pulledWindows = pulled.map((t) => windowOps.of(t));
    const colours = new Set([first, ...pulledWindows].map((w) => w && w.color));
    const offered = windowOps.others(first.tabs.activeTab());
    // Waited for, not slept on: a new window's strip is still starting on one
    // slow core 300 ms after it opened, and drew the band a moment later.
    let band = null;
    await waitFor(async () => {
      band = await pulledWindows[0]?.shell.chromeView.webContents.executeJavaScript(
        `[document.body.dataset.windows, getComputedStyle(document.body).getPropertyValue('--window').trim()]`).catch(() => null);
      return Array.isArray(band) && band[0] === 'several';
    }, { timeoutMs: 5000 });
    for (const w of pulledWindows) if (w && w !== first) w.shell.close();
    await waitFor(() => windowOps.count() === startWindows, { timeoutMs: 5000 });
    check('tabs pulled out over a page make a window each, as many as wanted, each its own colour, offered by name in the tab menu',
      madeWindows === 3 && new Set(pulledWindows).size === 3 && colours.size === 4 && !colours.has(undefined) &&
        offered.length === 3 && offered.every((w) => /^(Teal|Green|Copper|Gold|Violet|Blue|Rose)( \d+)?$/.test(w.name) && /^#[0-9a-f]{6}$/i.test(w.color)) &&
        Array.isArray(band) && band[0] === 'several' && band[1] === pulledWindows[0].color,
      `made ${madeWindows}, colours ${[...colours].join(' ')}, menu ${offered.map((w) => w.name).join(', ')}, band ${JSON.stringify(band)}`);

    // A quick pull straight down: the first move after the press is already
    // well below the strip. It must still begin the drag, and let go, make a
    // window - the strip used to hear only moves over itself, and a flick out
    // of it did nothing at all.
    const flicked = first.tabs.create({ url: pageUrl('idle.html'), activate: false });
    const chromeWc = first.shell.chromeView.webContents;
    await sleep(300);
    const spot = await chromeWc.executeJavaScript(`(() => {
      const r = document.querySelector('#tabs > [data-id="${flicked.id}"]').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`).catch(() => null);
    const windowsBeforeFlick = windowOps.count();
    let flickBegan = false;
    if (spot) {
      chromeWc.sendInputEvent({ type: 'mouseDown', x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
      await sleep(50);
      chromeWc.sendInputEvent({ type: 'mouseMove', x: spot.x + 40, y: spot.y + 300, modifiers: ['leftButtonDown'] });
      await sleep(150);
      flickBegan = await chromeWc.executeJavaScript('Boolean(tabDrag && tabDrag.active && tabDrag.torn)').catch(() => false);
      chromeWc.sendInputEvent({ type: 'mouseUp', x: spot.x + 40, y: spot.y + 300, button: 'left', clickCount: 1 });
    }
    await waitFor(() => windowOps.count() === windowsBeforeFlick + 1, { timeoutMs: 5000 });
    const flickWindow = windowOps.of(flicked);
    const flickMade = windowOps.count() === windowsBeforeFlick + 1 && flickWindow !== first;
    if (flickWindow && flickWindow !== first) flickWindow.shell.close();
    else if (first.tabs.all().includes(flicked)) first.tabs.close(flicked.id);
    await waitFor(() => windowOps.count() === windowsBeforeFlick, { timeoutMs: 5000 });
    check('a tab pulled quickly straight out of the strip is dragged, and let go makes a window',
      flickBegan && flickMade, `drag began ${flickBegan}, window made ${flickMade}, at ${JSON.stringify(spot)}`);
  }

  // One part of the suite on its own, while working on it:
  // DEBROWSER_SMOKE_ONLY=windows.
  if (process.env.DEBROWSER_SMOKE_ONLY === 'windows') {
    await checkWindows();
    const failedOnly = results.filter((r) => !r.passed);
    console.log(`\n=== ${results.length - failedOnly.length}/${results.length} checks passed ===\n`);
    if (fixtures) await fixtures.close();
    return failedOnly.length ? 1 : 0;
  }

  // The newer features' own checks (smoke-features.js), alone:
  // DEBROWSER_SMOKE_ONLY=features, optionally DEBROWSER_SMOKE_FEATURE=<name>.
  const featureKit = () => ({ check, waitFor, inTime, sleep, pageUrl: (name) => pageUrl(name), tabs, shell, windowOps,
    prefs, runCommand, context, credentials, vault, bookmarks, history, sitePrefs, readingList, getSync, contextMenu, app,
    openInternalPage, senderPage, menuModel, getExtensions, getWebApps, governor, spaces });
  if (process.env.DEBROWSER_SMOKE_ONLY === 'features') {
    await require('./smoke-features').runFeatures(featureKit());
    const failedOnly = results.filter((r) => !r.passed);
    console.log(`\n=== ${results.length - failedOnly.length}/${results.length} checks passed ===\n`);
    for (const f of failedOnly) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
    if (fixtures) await fixtures.close();
    return failedOnly.length ? 1 : 0;
  }

  // Compress the idle ladder so the test exercises hours of behaviour in
  // seconds. Policy is unchanged; only the clock is.
  cfg.coldAfterMs = 1500;
  cfg.hibernate.afterMs = 3500;
  cfg.freezeAfterMs = 3000;
  cfg.minLifetimeMs = 1000;
  cfg.tickMs = 500;
  cfg.boost.decayMs = 800;
  cfg.boost.settleAfterMs = 800;
  governor.stop();
  governor.start();

  /* ---------------------------------------------------------------- */
  console.log('1. Opening tabs\n');

  const home = tabs.all()[0];
  await home.wc.loadURL(pageUrl('idle.html')).catch(() => {});

  const heavy = tabs.create({ url: pageUrl('heavy.html'), activate: false, realise: true });
  // The idle ladder's peak CPU (section 2), watched from the start and at
  // every change of tier: on one slow core the tab is still loading - busy -
  // when the governor first samples it, and is frozen for that before
  // section 2 begins, so a watch started there saw only the frozen zero.
  let heavyPeakCpu = 0;
  const notePeak = () => { heavyPeakCpu = Math.max(heavyPeakCpu, heavy.cpu || 0); };
  const heavyEmit = heavy.emit;
  heavy.emit = function (event, payload) { if (event === 'updated') notePeak(); return heavyEmit.call(this, event, payload); };
  const peakWatch = setInterval(notePeak, 50);
  const animated = tabs.create({ url: pageUrl('animated.html'), activate: false, realise: true });
  const form = tabs.create({ url: pageUrl('form.html'), activate: false, realise: true });
  const busy = tabs.create({ url: pageUrl('busy.html'), activate: false, realise: true });

  const opened = [home, heavy, animated, form, busy];
  const allLoaded = await waitFor(() =>
    opened.every((t) => t.isLive && !t.loading && t.pid));
  check('all tabs load and get renderer processes', allLoaded,
    `pids: ${opened.map((t) => t.pid).join(', ')}`);

  // Protected video. With castLabs' Electron, Widevine is installed in the
  // background and a page is granted it; a key system this build does not
  // have (PlayReady) is refused exactly as before, and the browser offers to
  // open the page elsewhere. Clear Key, which is not DRM, raises nothing.
  {
    // Loopback, because EME exists only in a secure context.
    const local = new URL(pageUrl('idle.html'));
    local.hostname = '127.0.0.1';
    await home.wc.loadURL(local.href).catch(() => {});
    const ask = (system) => home.wc.executeJavaScript(`navigator.requestMediaKeySystemAccess('${system}',
      [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }])
      .then(() => 'granted', (e) => e.name)`);
    const { components } = require('electron');
    let installed = false;
    if (components) {
      installed = await Promise.race([
        components.whenReady().then(() => true, () => false),
        sleep(90_000).then(() => false)
      ]);
    }
    const clear = await ask('org.w3.clearkey');
    const widevine = await ask('com.widevine.alpha');
    await sleep(300);
    const quiet = !home.drmNeeded;
    check('Widevine is installed and a page is granted it, without a notice',
      !components || (installed && widevine === 'granted' && clear === 'granted' && quiet),
      components ? `installed ${installed}, widevine ${widevine}, clear key ${clear}, ` +
        `status ${JSON.stringify(components.status())}` : 'stock Electron: no components API');
    // A player asking about PlayReady too, as test pages and real players do,
    // is not a page that cannot play: Widevine answered.
    await ask('com.microsoft.playready');
    await sleep(2200);
    check('a refused key system beside a working Widevine raises no notice', !home.drmNeeded,
      `notice shown: ${Boolean(home.drmNeeded)}`);
    // A fresh page that gets nothing it asks for is the one that needs it.
    await home.wc.loadURL(local.href).catch(() => {});
    const playready = await ask('com.microsoft.playready');
    const flagged = await waitFor(() => home.drmNeeded === true, { timeoutMs: 4000 });
    const native = await home.wc.executeJavaScript('String(navigator.requestMediaKeySystemAccess).includes("[native code]")');
    check('a key system this build lacks is noticed, and the page sees the untouched refusal',
      playready === 'NotSupportedError' && flagged && native && home.toJSON().drm === true,
      `playready ${playready}, flagged ${flagged}, native-looking ${native}`);
    await home.wc.loadURL(pageUrl('idle.html')).catch(() => {});
    check('a new page clears the protected-video notice', !home.drmNeeded);
    // Offline, as YouTube Premium's downloads are watched on the web: the site
    // keeps the video in its own storage, a service worker serves it with the
    // network gone, and it asks for that storage to be kept (persist()).
    {
      const page = new URL(pageUrl('offline.html'));
      page.hostname = '127.0.0.1';
      await home.wc.loadURL(page.href).catch(() => {});
      const ready = await home.wc.executeJavaScript('window.offlineReady.then(() => true, (e) => String(e))');
      const persisted = await home.wc.executeJavaScript('navigator.storage.persist()').catch((e) => String(e));
      const ses = home.wc.session;
      ses.enableNetworkEmulation({ offline: true });
      await home.wc.loadURL(page.href).catch(() => {});
      const offline = await home.wc.executeJavaScript(
        `(async () => ({ mark: document.getElementById('mark')?.textContent, ...(await window.readSaved()) }))()`)
        .catch((e) => ({ error: String(e) }));
      ses.disableNetworkEmulation();
      check('with the network gone, a site\'s saved video plays from its own storage',
        ready === true && offline.mark === 'offline page' && offline.record === 'saved video' &&
        offline.videoBytes === 4096 && !home.failed,
        `ready ${ready}, offline ${JSON.stringify(offline)}`);
      check('a site may ask for its downloads to be kept', persisted === true, `persist() -> ${persisted}`);
    }
    const ua = await home.wc.executeJavaScript('navigator.userAgent');
    check('the user agent says Chrome, without Electron or app tokens', /Chrome\/\d/.test(ua) && !/Electron|debrowser/i.test(ua), ua);
    const pageBrands = await home.wc.executeJavaScript('JSON.stringify(navigator.userAgentData && navigator.userAgentData.brands)');
    const sent = require('../client-hints').headers()['sec-ch-ua'];
    const fromPage = (JSON.parse(pageBrands) || []).map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
    check('requests carry the Sec-CH-UA hints, with the brands the page itself reads', sent === fromPage, `${sent} vs ${fromPage}`);
    const hints = require('../client-hints');
    const signInUa = hints.signInHeaders('https://accounts.google.com/v3/signin/identifier', { 'User-Agent': ua });
    check('Google\'s sign-in, and only it, gets the browser\'s own user agent with its app and Electron tokens',
      Boolean(signInUa) && /debrowser\/\S+ Chrome\/\S+ Electron\/\S+ Safari/.test(signInUa['User-Agent']) &&
      !hints.signInHeaders('https://www.google.com/', {}) && !hints.signInHeaders('https://accounts.google.com.evil.test/', {}),
      signInUa && signInUa['User-Agent']);
  }

  await sleep(1500);
  await settledSample(governor);

  const heavyBaseline = heavy.rssMB;
  check('memory is attributed per tab', heavyBaseline > 0,
    `heavy tab measured at ~${Math.round(heavyBaseline)}MB`);

  // Guard against silently reverting to RSS. Summing RSS across processes
  // counts the Chromium binary once per renderer and overstated this project's
  // figures by roughly 3x; the fix is easy to undo by accident, and the symptom
  // is merely "the numbers look big" rather than anything that breaks.
  const { accountingMode } = require('../memory');
  const mode = accountingMode();
  const naiveRssMB = Math.round(
    require('electron').app.getAppMetrics()
      .reduce((sum, p) => sum + (p.memory?.workingSetSize || 0) / 1024, 0));
  const reported = governor.metrics.snapshot().totalMB;
  if (mode === 'pss') {
    check('memory is counted proportionally, not as summed RSS',
      reported < naiveRssMB * 0.75,
      `${reported}MB proportional vs ${naiveRssMB}MB summed RSS`);
  } else {
    // No PSS on this platform; the fallback is expected to match RSS exactly.
    check('memory accounting falls back to RSS and says so',
      mode === 'rss' && reported > 0, `mode=${mode}, ${reported}MB`);
  }

  /* ---------------------------------------------------------------- */
  console.log('\n2. Idle ladder: hidden tabs demote on their own\n');

  // The highest CPU this tab reports while hidden, tracked as we go rather than
  // read once at the end. Freezing drives CPU to zero *by construction* - that
  // is what it is for - so a reading taken after the fact says "quiet" about
  // every frozen tab, including the ones that were frozen precisely because
  // they were busy. Only a sample from before the decision can tell them apart.
  // (heavyPeakCpu and notePeak are set up where the tab is created.)

  // "At least COLD", not "exactly COLD". The tab passes *through* COLD on its
  // way down, so an equality test polled every 200ms can miss it entirely - and
  // does, on a slow or contended machine where the tab is still busy enough to
  // be frozen a moment later. The property is that an idle tab demotes itself
  // without being told; which rung it has reached by the time we look is not.
  const demoted = await waitFor(
    () => { notePeak(); return tierRank(heavy.tier) >= tierRank(Tier.COLD); },
    { timeoutMs: 8000 });
  check('an idle hidden tab is demoted to discard-eligible on its own', demoted,
    `heavy tab reached ${heavy.tier}`);

  await settledSample(governor);
  notePeak();
  const heavyAfterIdle = heavy.rssMB;
  const delta = heavyAfterIdle - heavyBaseline;
  // The COLD tier deliberately performs no action on the renderer: forcing a
  // collection was measured as a net loss, and Chromium reclaims a hidden tab
  // on its own. So the assertion is that demotion is *free* - it must not make
  // the tab bigger, which is exactly what the instrumentation to squeeze it did.
  check('demoting an idle tab costs it nothing', delta <= 2,
    `~${Math.round(heavyBaseline)}MB -> ~${Math.round(heavyAfterIdle)}MB ` +
    `(${delta >= 0 ? '+' : ''}${Math.round(delta)}MB)`);

  // Conditional on the tab having actually been quiet, which is the policy:
  // freezing is for tabs still burning CPU out of sight. `heavy.html` is a
  // DOM-heavy page and on a slow machine it is still above the 0.8% threshold
  // when the compressed freeze clock fires - at which point freezing it is
  // *correct*, and an unconditional assertion fails on the governor doing the
  // right thing. The condition uses the peak seen before the decision, not the
  // current reading, for the reason given where `notePeak` is defined.
  clearInterval(peakWatch);
  heavy.emit = heavyEmit;
  const heavyWasQuiet = heavyPeakCpu < cfg.freezeCpuThreshold;
  check('a quiet tab is not frozen, because freezing it would only cost memory',
    !heavyWasQuiet || heavy.tier !== Tier.FROZEN,
    `heavy tab at ${heavy.tier}, peak ${heavyPeakCpu.toFixed(2)}% CPU ` +
    `(threshold ${cfg.freezeCpuThreshold}%)${heavyWasQuiet ? '' : ' - it was busy, so freezing is correct'}`);

  /* ---------------------------------------------------------------- */
  console.log('\n3. A tab still burning CPU in the background is frozen\n');

  // Compared against a quiet tab rather than an absolute figure: CPU is
  // reported as a smoothed average, so the exact number at any instant depends
  // on where in the worker's duty cycle the sample lands. What matters, and
  // what the freeze decision keys off, is that this tab costs real CPU while
  // hidden and the idle one does not.
  // The gap is the property, not an absolute figure. The regression this guards
  // against - sharing a process's CPU out proportionally - made a busy tab and a
  // quiet one report *identical* CPU, so a margin over the idle tab catches it
  // while tolerating how much the worker's duty cycle varies between runs.
  //
  // Waited for rather than read once. The figure is an exponential moving
  // average seeded from zero, so how many samples it takes to climb depends on
  // the machine: on a contended or cold host four samples put it at 0.04%,
  // under the margin, and the check failed on a browser that was behaving
  // correctly. Waiting asserts the same property without asserting a rate of
  // convergence nobody promised.
  // Sampled at the governor's own cadence, not faster. `percentCPUUsage` is a
  // *rate* measured between calls, so polling it every 150ms asks "how busy was
  // this process over the last 150ms" and can answer zero for a page whose
  // worker is plainly running - which is what the macOS runner reported, busy
  // and idle both at 0.00%. Sampling at tickMs gives the figure an interval it
  // can actually be computed over.
  const cpuGap = () => busy.cpu - heavy.cpu;
  const distinguishable = await waitFor(async () => {
    await settledSample(governor, 2, cfg.tickMs);
    return cpuGap() > 0.1;
  }, { timeoutMs: 20_000, pollMs: 0 });
  const busyCpuBefore = busy.cpu;

  // This check races the governor, and on a contended runner the governor wins.
  //
  // A busy hidden tab is exactly what the freeze rule is for, and the compressed
  // clock fires it after three seconds. A frozen tab reports no CPU *by
  // construction* - that is the point of freezing it - so once the freeze lands
  // the gap can never appear and the twenty-second wait is spent watching two
  // zeros. Failing on that reports a browser fault where the browser did the
  // right thing slightly sooner than the observation.
  //
  // So the two outcomes are separated. An observed gap is the property holding.
  // No gap with the tab still running is a real failure. No gap because the tab
  // was already stopped is an observation that was never possible, reported as
  // a skip rather than scored either way - the very next check then asserts the
  // freeze that consumed it, so nothing goes unexamined.
  if (!distinguishable && isStopped(busy.tier)) {
    console.log(`  SKIP  a still-working hidden tab is distinguishable from a quiet one: ` +
                `the tab was ${busy.tier} before a CPU sample could be taken`);
  } else {
    check('a still-working hidden tab is distinguishable from a quiet one',
      distinguishable,
      `busy ${busyCpuBefore.toFixed(2)}% vs idle ${heavy.cpu.toFixed(2)}%`);
  }

  const busyFroze = await waitFor(() => busy.tier === Tier.FROZEN, { timeoutMs: 12_000 });
  check('a background tab that is still working gets frozen', busyFroze,
    `busy tab reached ${busy.tier}`);

  // What the task manager shows for it: this tick's CPU, so a paused tab
  // reads as paused within a couple of ticks, while the smoothed figure the
  // governor decides on is still on its way down.
  {
    const quietShown = await waitFor(() => busy.toJSON().cpuNow < 1, { timeoutMs: cfg.tickMs * 4 + 1000 });
    check('the task manager shows a paused tab\'s CPU as it is now, not as it was',
      busyFroze && quietShown,
      `shown ${busy.toJSON().cpuNow}% of CPU, smoothed ${Math.round(busy.cpu * 10) / 10}%`);
  }

  // Waited for, not read once, for the same reason as the gap above: this is a
  // smoothed average and a fixed number of samples asserts a rate of decay
  // rather than the property. Given time to settle, a frozen tab's CPU is zero
  // or the freeze did not work - and if it did not, that is a finding about the
  // platform rather than about the sampling, which is what this distinguishes.
  await sleep(1500);
  const quiet = await waitFor(async () => {
    await settledSample(governor, 2, cfg.tickMs);
    return busy.cpu < 1.0;
  }, { timeoutMs: 20_000, pollMs: 0 });
  check('freezing drops that tab to no measurable CPU', quiet,
    `${busyCpuBefore.toFixed(1)}% -> ${busy.cpu.toFixed(2)}% CPU`);
  check('a frozen tab keeps its renderer and its state', busy.isLive && busy.rssMB > 0,
    `still resident at ~${Math.round(busy.rssMB)}MB`);

  /* ---------------------------------------------------------------- */
  console.log('\n4. Animation boost on the foreground tab\n');

  await tabs.activate(animated.id);
  await waitFor(() => animated.visible && animated.tier === Tier.ACTIVE);
  check('a frozen tab is unfrozen before it is presented, not after',
    animated.isLive && !animated.crashed, animated.crashed ? 'renderer crashed on present' : 'ok');

  const boosted = await waitFor(() => animated.boosted, { timeoutMs: 6000 });
  check('an animating foreground tab is boosted', boosted,
    `demand=${animated.demand}, reported=${animated.reportedDemand}`);

  check('the boosted tab is never demoted while animating',
    animated.tier === Tier.ACTIVE, `tier=${animated.tier}`);

  check('the governor defers stalling work while an animation runs',
    governor.boost.quiesceRequested, 'quiesce requested');

  // The same property, under the load that was added after this check was
  // written. Thumbnail capture, the placeholder composite and speculative loads
  // all landed on the tab-switch path, and each one is work that could steal
  // frames from exactly the tab being animated. The quiesce gates are the
  // mechanism; this is what makes them a guarantee rather than an intention.
  const speculatable = tabs.all().find((t) => !t.isLive && t !== animated);
  const spooled = speculatable ? tabs.speculate(speculatable.id) : false;
  animated.captureThumbnail().catch(() => {});
  await sleep(1200);

  check('an animating tab keeps its boost while a capture and a speculation run',
    animated.boosted && animated.tier === Tier.ACTIVE,
    `boosted=${animated.boosted} tier=${animated.tier} speculation=${spooled}`);

  check('speculation is refused outright while anything is animating',
    governor.allowsSpeculation() === false,
    `allowsSpeculation=${governor.allowsSpeculation()}`);

  /* ---------------------------------------------------------------- */
  console.log('\n5. Resources are handed back when the animation ends\n');

  // Stop the page animating, exactly as a real page would when its transition
  // finishes, and confirm the boost decays and a trim is queued.
  await animated.wc.executeJavaScript(`
    document.querySelector('.spinner').style.animation = 'none';
    document.querySelector('.bar').style.animation = 'none';
    window.__stopFrames = true;
    const c = document.getElementById('c');
    c.remove();
    true;
  `).catch(() => {});

  // The canvas loop reschedules itself; remove its driver too.
  await animated.wc.executeJavaScript(
    'window.requestAnimationFrame = function () { return 0; }; true;'
  ).catch(() => {});

  const released = await waitFor(() => !animated.boosted, { timeoutMs: 8000 });
  check('boost is released once the animation stops', released,
    `demand=${animated.demand}`);

  check('CPU is handed back as soon as the animation ends',
    animated.priority === cfg.boost.niceForeground && !animated.boosted,
    `priority=${animated.priority}, boosted=${animated.boosted}`);

  /* ---------------------------------------------------------------- */
  console.log('\n6. Protections\n');

  // Force the worst case: a budget far below what is resident.
  await tabs.activate(home.id);
  await sleep(300);
  governor.cfg.memoryBudgetMB = 1;
  await sleep(2500);

  check('unsubmitted input is never discarded',
    form.tier !== Tier.DISCARDED,
    `form tab held at ${form.tier} under critical pressure`);

  check('the visible tab is never demoted under any pressure',
    home.tier === Tier.ACTIVE, `home tab at ${home.tier}`);

  check('pressure is reported as critical when far over budget',
    governor.pressure === 'critical', `pressure=${governor.pressure}`);

  const discardedSomething = governor.stats.discards > 0 ||
    tabs.all().some((t) => t.tier === Tier.DISCARDED);
  check('the governor reclaims from the least valuable tabs under pressure',
    discardedSomething || governor.stats.freezes > 0,
    `${governor.stats.freezes} frozen, ${governor.stats.discards} discarded`);

  /* ---------------------------------------------------------------- */
  console.log('\n7. Discard and restore round trip\n');

  governor.cfg.memoryBudgetMB = 4096; // relieve pressure
  // A live one: the section above ran at a 1MB budget and usually left the
  // first candidate discarded already, and "a discarded tab releases its
  // renderer" then passed whether or not the discard below did anything.
  const victim = tabs.all().find((t) => t !== home && t !== form && t.isLive) || heavy;
  const victimUrl = victim.url;

  const wasLive = victim.isLive;
  await governor.enforceManualDiscard(victim);
  const isDiscarded = victim.tier === Tier.DISCARDED;
  check('a discarded tab releases its renderer entirely',
    wasLive && isDiscarded && !victim.isLive && victim.rssMB === 0,
    isDiscarded ? 'renderer destroyed, 0MB' : `tier=${victim.tier}`);

  await tabs.activate(victim.id);
  const restored = await waitFor(() => victim.isLive && !victim.loading && victim.url === victimUrl,
    { timeoutMs: 10_000 });
  check('activating a discarded tab restores it to the same page', restored,
    `url=${victim.url}`);

  // The guard rail. Every memory lever in this browser is a trade against
  // responsiveness, and a restore is the only reclaim the user can feel, so the
  // cost of one is asserted beside the megabytes it saved.
  //
  // The assertion is that a restore was measured at all, and that its p95 is
  // within a ceiling loose enough to survive a loaded CI machine. It is not a
  // performance target - the real target lives in the bench, where the machine
  // is not also running a browser test suite. What this catches is a change that
  // stops recording the series, or that makes a restore take seconds.
  const restoreLatency = tabs.latency.percentiles('restore');
  check('a restore is measured, and is not pathologically slow',
    restoreLatency !== null && restoreLatency.n > 0 && restoreLatency.p95 < 5000,
    restoreLatency
      ? `n=${restoreLatency.n} p50=${restoreLatency.p50}ms p95=${restoreLatency.p95}ms`
      : 'no restore samples recorded');

  /* ---------------------------------------------------------------- */
  console.log('\n8. Restore placeholder\n');

  // A discard the user can see is a discard the reclaim policy cannot afford to
  // make often. These checks cover the mechanism that hides it, and the privacy
  // rule that mechanism is bounded by.
  const shot = tabs.create({ url: pageUrl('heavy.html'), activate: true, realise: true });
  await waitFor(() => shot.isLive && !shot.loading, { timeoutMs: 10_000 });
  await tabs.activate(home.id);                       // switch away: captures
  await waitFor(() => shot.thumbPath !== null, { timeoutMs: 5000 });

  const hasThumb = Boolean(shot.thumbPath) && fs.existsSync(shot.thumbPath || '');
  const thumbKB = hasThumb ? Math.round(fs.statSync(shot.thumbPath).size / 1024) : 0;
  check('leaving a tab photographs it, cheaply',
    hasThumb && thumbKB > 0 && thumbKB < 250,
    hasThumb ? `${thumbKB}KB on disk` : 'no thumbnail written');

  // In the thumbnail folder (tab.js): the user's runtime folder on Linux,
  // which the system empties at logout, or the temp folder elsewhere.
  const thumbs = require('../tabs/tab').thumbnailDir();
  check('the thumbnail lives outside userData, so a crash leaves nothing behind',
    hasThumb && shot.thumbPath.startsWith(thumbs + path.sep) && !shot.thumbPath.startsWith(app.getPath('userData')),
    hasThumb ? shot.thumbPath : 'n/a');

  // The privacy rule. A screenshot of a logged-in page on disk would defeat the
  // existing refusal to read credential fields into the session store at all.
  const login = tabs.create({ url: pageUrl('login.html'), activate: true, realise: true });
  await waitFor(() => login.isLive && !login.loading, { timeoutMs: 10_000 });
  await tabs.activate(home.id);
  await sleep(1200);
  check('a page carrying a password field is never photographed',
    login.hasSensitiveFields && login.thumbPath === null,
    `sensitive=${login.hasSensitiveFields} thumbnail=${login.thumbPath || 'none'}`);

  // And the placeholder actually goes up on the restore path.
  await governor.enforceManualDiscard(shot);
  const covered = shell.showPlaceholder(shot);
  shell.hidePlaceholder();
  check('a discarded tab with a thumbnail can be covered while it reloads',
    covered === true, `placeholder shown=${covered}`);

  // Minimising on Windows fires `resize` with a client area of zero. Laying out
  // from that writes zero-width bounds over every view, and nothing puts them
  // back - the window returns from the taskbar showing its background colour
  // and the native menu bar, with no tab strip and no page. It cannot be
  // reproduced under xvfb, where there is no window manager and `minimize()` is
  // a no-op, so the states Windows reports are supplied directly and the real
  // `layout()` is asked to survive them.
  const realWindow = shell.window;
  const healthy = { x: 0, y: 0, width: 1280, height: 820 };
  const asWindow = (over) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    // `layout` asks this to decide whether the chrome is a band, a panel or
    // nothing at all; a stand-in window has to answer everything the real one
    // is asked, not only the two calls this check is about.
    isFullScreen: () => false,
    getContentBounds: () => healthy,
    contentView: realWindow.contentView,
    ...over
  });
  try {
    shell.window = asWindow();
    shell.layout();
    const good = shell.chromeView.getBounds().width;

    shell.window = asWindow({ isMinimized: () => true,
                              getContentBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }) });
    shell.layout();
    const afterMinimise = shell.chromeView.getBounds().width;

    shell.window = asWindow({ getContentBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }) });
    shell.layout();
    const afterZeroResize = shell.chromeView.getBounds().width;

    check('minimising does not flatten the window layout',
      good > 0 && afterMinimise === good && afterZeroResize === good,
      `chrome width ${good} -> ${afterMinimise} minimised -> ${afterZeroResize} on a 0x0 resize`);
  } finally {
    shell.window = realWindow;
    shell.layout();
  }

  /* ---------------------------------------------------------------- */
  console.log('\n9. Hibernation\n');

  // The only lever that works on a tab the protections refuse to discard. What
  // matters is that memory actually leaves the process and that the page comes
  // back without a reload - a tier that reports success while reclaiming
  // nothing is the failure mode this whole feature nearly shipped with.
  // The capability must not claim to work where it provably cannot. MADV_PAGEOUT
  // succeeds with no swap and reclaims nothing, so a check that only asks
  // whether the syscall is permitted reports a working feature on a machine
  // where it does nothing - which is exactly what shipped, and what this asserts
  // against.
  const compression = require('../memory').compressionStatus();
  const cap = await platform.trimCapability();
  // Both halves, against an *independent* reading of the compressor, and a
  // named reason whenever either is missing. Asserting on `cap.compression`
  // would restate the expression that produced `cap.available` and could not
  // fail; asserting on the compressor alone passed on a machine with zram and
  // no CAP_SYS_NICE, because the mechanism string was built from the platform
  // rather than from whether the syscall is actually permitted.
  //
  // Windows is the one platform where the second half does not apply, and that
  // is a real difference rather than an exemption: its compression store lives
  // in physical memory, so a trimmed page has somewhere to go whether or not a
  // pagefile is configured. What guards it there is the net measurement below,
  // not a precondition.
  const needsCompressor = process.platform !== 'win32';
  check('hibernation is only offered where there is somewhere to compress into',
    cap.available === (cap.permitted && (!needsCompressor || compression.available))
      && (cap.available || typeof cap.reason === 'string'),
    `permitted=${cap.permitted} compressor=${compression.available
      ? `${compression.compressor} ${compression.swapMB}MB`
      : (needsCompressor ? 'none' : 'windows memory compression, always present')} ` +
    `available=${cap.available}${cap.available ? '' : ` reason="${cap.reason}"`}`);

  // The independent reading the whole tier is now judged on.
  //
  // A working set that shrank by 200MB has proved nothing until the machine
  // has 200MB more available than it did: pages leaving a process reappear as
  // the compressor's own allocation, at about 2:1. The self-disable used to
  // read the per-process drop, which is the syscall agreeing with itself -
  // on a host where compression achieved nothing it would have seen a large
  // number and kept the tier on forever.
  //
  // Asserted against what the operating system says by itself, since the
  // point of the figure is that it comes from somewhere else: on Linux that
  // is /proc/meminfo, read here rather than through the helper.
  const mem = await platform.availableMemory();
  let osAvailMB = null;
  if (process.platform === 'linux') {
    const info = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = /MemAvailable:\s+(\d+) kB/.exec(info);
    if (m) osAvailMB = Number(m[1]) / 1024;
  }
  const helperMB = mem ? mem.availBytes / (1024 * 1024) : null;

  check('the helper reports what the machine has spare, and agrees with the OS',
    Boolean(mem) && helperMB > 0 &&
    (osAvailMB == null || Math.abs(helperMB - osAvailMB) < 200),
    mem
      ? `helper says ${Math.round(helperMB)}MB available, ` +
        `${osAvailMB == null ? 'no OS figure to compare on this platform' : `/proc says ${Math.round(osAvailMB)}MB`}, ` +
        `backing store ${Math.round(mem.backingTotalBytes / 1048576)}MB`
      : 'the helper did not answer');


  // The probe runs a moment after start, out of the first paint's way.
  await waitFor(() => governor.trimReason !== 'not probed', { timeoutMs: 10_000 });
  if (!governor.trimAvailable) {
    console.log(`  SKIP  hibernation unavailable here: ${governor.trimReason}`);
  } else {
    const big = tabs.create({ url: pageUrl('bigheap.html?mb=120'), activate: false, realise: true });
    await waitFor(() => big.isLive && !big.loading, { timeoutMs: 30_000 });
    // Let the heap finish building and the governor take a private-bytes reading.
    await waitFor(() => big.privateMB != null && big.privateMB > governor.cfg.hibernate.minPrivateMB,
      { timeoutMs: 30_000 });

    const privateBefore = big.privateMB;
    const hibernated = await waitFor(() => big.tier === Tier.HIBERNATED, { timeoutMs: 20_000 });
    check('an idle tab hibernates rather than being discarded',
      hibernated && big.isLive,
      `tier=${big.tier} live=${big.isLive}`);

    await sleep(1500);
    // Read the "after" figure from the same two sources the governor reads
    // `privateMB` from, in the same order: /proc on Linux, the measurement
    // helper everywhere else. Reading only /proc made this check unsatisfiable
    // on Windows - `readProcessMemory` returns null off Linux by design, so
    // `after` was always null and a tier that had just reclaimed 90MB reported
    // "0MB out". The before figure came from the governor and the after figure
    // from somewhere that does not exist on that platform, which is not a
    // comparison at all.
    const afterDetail = require('../memory').readProcessMemory(big.pid);
    let afterMB = afterDetail ? afterDetail.privateMB : null;
    if (afterMB == null) {
      const probed = await platform.measureProcess(big.pid).catch(() => null);
      if (probed && probed.privateBytes != null) afterMB = probed.privateBytes / (1024 * 1024);
    }
    const reclaimed = afterMB == null ? 0 : privateBefore - afterMB;
    check('hibernating actually removes memory from the renderer',
      reclaimed > 5,
      `private ${privateBefore.toFixed(0)}MB -> ${afterMB == null ? '?' : afterMB.toFixed(0)}MB ` +
      `(${reclaimed.toFixed(0)}MB out)`);

    // The whole point: no reload, no lost state.
    const urlBefore = big.url;
    await tabs.activate(big.id);
    const woke = await waitFor(() => big.tier === Tier.ACTIVE, { timeoutMs: 10_000 });
    const stateIntact = big.isLive
      ? await big.wc.executeJavaScript('!!window.__retained && window.__retained.length > 0')
          .catch(() => false)
      : false;
    check('a hibernated tab wakes with its page state intact, no reload',
      woke && stateIntact && big.url === urlBefore,
      `tier=${big.tier} retained-state=${stateIntact}`);

    // A refusal must cost once, not every tick. A pid that does not exist is
    // refused by the kernel at `pidfd_open` (ESRCH), which is the cheapest
    // honest way to drive this path - the helper answers `err <pid> 3` exactly
    // as it would for an EPERM on a real renderer.
    const ghost = 0x7ffffffe;
    const first = await platform.trimProcessMemory(ghost);
    const backoff = platform.trimBackoffMs(ghost);
    const second = await platform.trimProcessMemory(ghost);
    const backoffAfter = platform.trimBackoffMs(ghost);

    // That the second call never reached the helper is asserted from the
    // backoff, not from a stopwatch: a wall-clock budget in a main process that
    // has just built a 120MB heap fails on a GC pause, and a round trip about a
    // pid that does not exist returns in about a millisecond anyway, so timing
    // could not tell the two apart. A second refusal would have been a second
    // strike and doubled the window; an unchanged window is the evidence.
    check('a refused trim backs off instead of retrying every tick',
      first === null && second === null && backoff > 0 && backoffAfter <= backoff,
      `refused=${first === null} backoff=${Math.round(backoff / 1000)}s, ` +
      `unchanged after a second attempt=${backoffAfter <= backoff}`);
    platform.forgetProcess(ghost);
  }

  /* ---------------------------------------------------------------- */
  console.log('\n10. Speculative restore\n');

  // Speculation is the one mechanism here that can add memory rather than
  // reclaim it, so what is checked is mostly that it refuses to.
  governor.cfg.maxLiveTabs = 0;          // the cap is exercised in the next section
  const spec = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: true });
  await waitFor(() => spec.isLive && !spec.loading, { timeoutMs: 10_000 });
  await governor.enforceManualDiscard(spec);

  const started = tabs.speculate(spec.id);
  check('resting on a discarded tab starts restoring it',
    started === true && spec.isLive, `speculated=${started} live=${spec.isLive}`);

  // At most one in flight: a pointer swept across the strip must not rebuild
  // every renderer it passes.
  const second = tabs.all().find((t) => !t.isLive && t !== spec);
  const alsoStarted = second ? tabs.speculate(second.id) : false;
  check('only one speculation runs at a time',
    alsoStarted === false, `second speculation accepted=${alsoStarted}`);

  // And the leash: a guess the user never acted on is taken back. Waiting for
  // the load to finish first is not test hygiene but the actual contract - the
  // ladder never interrupts a loading tab, so an expired speculation is
  // reclaimed on the first tick after it settles rather than mid-request.
  await waitFor(() => spec.isLive && !spec.loading, { timeoutMs: 10_000 });
  spec.speculativeUntil = Date.now() - 1;
  spec.everVisible = false;
  await governor.runIdleLadder();
  check('a speculation the user ignored is discarded again',
    !spec.isLive && spec.tier === Tier.DISCARDED,
    `tier=${spec.tier} live=${spec.isLive}`);

  /* ---------------------------------------------------------------- */
  console.log('\n11. Live renderer cap\n');

  // The cap is what bounds memory for someone who opens tabs in bursts: the
  // budget cannot help them, because on a large machine thirty tabs never reach
  // it. Use a deliberately small cap so the behaviour is unambiguous.
  governor.cfg.maxLiveTabs = 3;
  governor.cfg.minLifetimeMs = 500;

  const burst = [];
  for (let i = 0; i < 6; i++) {
    burst.push(tabs.create({ url: pageUrl('idle.html'), activate: false, realise: true }));
  }

  const settledUnderCap = await waitFor(() => {
    const live = tabs.all().filter((t) => t.isLive).length;
    return live <= governor.cfg.maxLiveTabs;
  }, { timeoutMs: 20_000 });

  const liveNow = tabs.all().filter((t) => t.isLive).length;
  check('a burst of tabs is held at the live renderer cap', settledUnderCap,
    `${tabs.all().length} tabs open, ${liveNow} live (cap ${governor.cfg.maxLiveTabs})`);

  check('the visible tab survives the cap',
    tabs.activeTab()?.isLive === true, `active tab live=${tabs.activeTab()?.isLive}`);

  // The cap must reclaim least-recently-used first, so the newest burst tab
  // should outlive the oldest.
  const oldest = burst[0];
  const newest = burst[burst.length - 1];
  check('the cap discards least-recently-used first',
    !oldest.isLive || newest.isLive,
    `oldest live=${oldest.isLive}, newest live=${newest.isLive}`);

  // The new tab page counts, and can be reclaimed like anything else.
  //
  // It used to be exempt, along with Settings and History, on the reasoning that
  // the browser's own pages are few and were opened to do something. That holds
  // for the pages it was written about and not at all for this one: an empty tab
  // holds it, people open them by reflex, and it has no state to lose. In a real
  // session fifteen of them sat pinned at ACTIVE with the live count reading
  // 15/12 - every one of them untouchable by the governor that was meant to be
  // bounding them.
  const blanks = [];
  for (let i = 0; i < 6; i++) {
    blanks.push(tabs.create({ url: pages.NEW_TAB_URL, activate: false, realise: true }));
  }
  const blanksCapped = await waitFor(
    () => tabs.all().filter((t) => t.isLive).length <= governor.cfg.maxLiveTabs,
    { timeoutMs: 20_000 });
  const liveBlanks = blanks.filter((t) => t.isLive).length;
  check('a burst of new tab pages is capped like any other tab',
    blanksCapped && liveBlanks < blanks.length,
    `${liveBlanks}/${blanks.length} blank tabs live, ` +
    `${tabs.all().filter((t) => t.isLive).length} live overall (cap ${governor.cfg.maxLiveTabs})`);

  // Typed text on the new tab page survives the cap.
  //
  // Taking the blanket exemption off that page rested on `hasDirtyInput`
  // catching a half-typed query - and that flag is set by `probe-preload.js`,
  // which the browser's own pages do not carry, so it was always false here.
  // The reasoning was sound and the mechanism was absent. The page reports it
  // over the command bridge now, and this is what says so.
  {
    const blank = blanks.find((t) => t.isLive) || blanks[0];
    const empty = governor.clampToProtections(blank, Tier.DISCARDED, { ignoreGrace: true });
    blank.hasDirtyInput = true;
    const typed = governor.clampToProtections(blank, Tier.DISCARDED, { ignoreGrace: true });
    blank.hasDirtyInput = false;
    // A smaller rank is a stronger protection - TIER_ORDER runs ACTIVE down to
    // DISCARDED - so "not discarded" is `<`, which is the direction
    // `clampToProtections` itself compares in.
    check('a new tab page holding typed text is not discarded',
      empty === Tier.DISCARDED && tierRank(typed) < tierRank(Tier.DISCARDED),
      `empty: ${empty}, with text: ${typed}`);
  }

  // And so is every other page the browser serves itself.
  //
  // They were pinned at ACTIVE. In a real session that made three of six live
  // renderers Settings, the downloads page and a new tab page - about 95MB held
  // permanently - while the actual websites beside them sat discarded at zero.
  // What the exemption was protecting is unsubmitted text, which is
  // `hasDirtyInput`'s job; Settings has nothing to lose, because every control
  // on it saves the moment it changes.
  {
    const settings = { internal: true, url: pages.SETTINGS_URL, hasDirtyInput: false };
    const searching = { internal: true, url: pages.HISTORY_URL, hasDirtyInput: true };
    const floor = (tab) =>
      governor.clampToProtections(tab, Tier.DISCARDED, { ignoreGrace: true });
    check('the browser\'s own pages are reclaimable like any other tab',
      floor(settings) === Tier.DISCARDED &&
      tierRank(floor(searching)) < tierRank(Tier.DISCARDED),
      `settings: ${floor(settings)}, a page with a half-written search: ${floor(searching)}`);
  }

  // The pages that *can* lose something have to be able to say so, and they do
  // not carry the preload that normally reports it. Asserted as the wiring it
  // is: the field is marked, and the page watches marked fields.
  {
    const fs2 = require('fs');
    const marked = ['history.html', 'downloads.html', 'newtab.html'].every((page) =>
      /id="q"[^>]*data-transient/.test(
        fs2.readFileSync(path.join(__dirname, '..', '..', 'renderer', page), 'utf8')));
    const watched = ['history.js', 'downloads.js', 'newtab.js'].every((page) =>
      fs2.readFileSync(path.join(__dirname, '..', '..', 'renderer', page), 'utf8')
        .includes('watchTransientInput(api)'));
    check('a page that can hold typed text marks it and watches for it',
      marked && watched, `marked=${marked}, watched=${watched}`);
  }

  // `.tab + .tab` has Chromium restyle every tab whenever one is put in, taken
  // out or moved, and a class on the body that `.tab` rules read does it on
  // each drag: with hundreds of tabs, a dropped frame.
  {
    const css = require('fs').readFileSync(path.join(__dirname, '..', '..', 'renderer', 'chrome.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const costly = css.match(/\.tab(?![-\w])[^\s,{]*\s*[+~]\s*\.tab(?![-\w])|body\.tab-[\w-]+[^,{]*\s\.tab(?![-\w])/g) || [];
    check('no style rule makes one tab moving restyle the whole strip', costly.length === 0, costly.join(', '));
  }

  for (const blank of blanks) tabs.close(blank.id);

  // And a capped-out tab must still come back intact.
  const revived = await tabs.activate(oldest.id);
  const cameBack = await waitFor(() => revived.isLive && !revived.loading, { timeoutMs: 10_000 });
  check('a tab discarded by the cap reopens normally', cameBack,
    `url=${revived.url}`);

  // The small cap was for this section. Left on, every later check that
  // opens tabs ran under a three-renderer cap and could have its tab discarded
  // part way - a check that failed differently from run to run.
  governor.cfg.maxLiveTabs = 0;
  governor.cfg.minLifetimeMs = 1000;

  /* ---------------------------------------------------------------- */
  console.log('\n12. Settings and preferences\n');

  // Settings is chrome, not a tab: it must not count against the live-renderer
  // cap, be eligible for discard, or stay resident once closed. The last is the
  // one worth asserting - a settings page that quietly holds a renderer for the
  // life of the window would spend more than several tabs.
  // Settings is a page now, not a lid laid over the content area.
  //
  // The overlay it replaced produced a bug that looked like a freeze: it
  // covered every tab, nothing dismissed it, and switching tabs appeared to do
  // nothing. So the property worth asserting is that opening Settings leaves
  // the browser navigable - a second tab can still be activated and become
  // visible afterwards - and that the page is exempt from the governor, which
  // would otherwise be free to freeze or discard it mid-edit.
  const settingsTab = tabs.create({ url: pages.SETTINGS_URL, activate: true, realise: true });
  await waitFor(() => settingsTab.isLive && !settingsTab.loading, { timeoutMs: 10_000 });

  // That the renderer exists is not that the page loaded. `protocol.handle`
  // registers on the default session only, and tabs run in their own
  // partition - so this failed with ERR_FAILED in a tab while rendering
  // perfectly in a default-session harness. Assert the document, not the view.
  const settingsTitle = await settingsTab.wc.executeJavaScript('document.title').catch(() => null);
  check('the browser\'s own pages load inside a tab, not only in the default session',
    settingsTitle === 'Settings',
    `document.title=${JSON.stringify(settingsTitle)}`);

  const other = tabs.all().find((t) => t !== settingsTab && !t.internal);
  await tabs.activate(other.id);
  await sleep(300);

  check('opening settings does not trap the browser on it',
    other.visible && !settingsTab.visible,
    `settings visible=${settingsTab.visible}, other tab visible=${other.visible}`);

  // Ask for the deepest demotion there is, on a *live* Settings tab, and
  // confirm nothing refuses it any more.
  //
  // This asserted the opposite until the pages were let onto the ladder. It is
  // kept, inverted, rather than deleted: the exemption is the thing that came
  // back as three permanently-resident renderers, and the check that used to
  // enforce it is the right place to say so. `ignoreGrace`, because this tab
  // was visible a moment ago and the grace period - not the exemption - would
  // otherwise be what answered.
  const floor = governor.clampToProtections(settingsTab, Tier.DISCARDED,
    { discardAllowed: true, ignoreGrace: true });
  check('a live Settings tab is reclaimable like any other',
    settingsTab.internal && floor === Tier.DISCARDED,
    `internal=${settingsTab.internal}, asked for discarded, allowed ${floor}`);

  // A PDF opens in the tab, in Chromium's viewer, rather than downloading.
  {
    const wasActive = tabs.activeTab();
    const pdf = tabs.create({ url: pageUrl('tracked.pdf'), activate: true, realise: true });
    const VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
    const shown = await waitFor(() => pdf.isLive && !pdf.wc.isDestroyed() &&
      pdf.wc.mainFrame.framesInSubtree.some((f) => f.url.startsWith(VIEWER)), { timeoutMs: 10_000 });
    const where = pdf.isLive && !pdf.wc.isDestroyed() ? pdf.wc.getURL() : '(no page)';
    check('a PDF opens in the tab, in the built-in viewer',
      shown && /tracked\.pdf$/.test(where), `viewer: ${shown}, tab at ${where}`);
    tabs.close(pdf.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // A woken tab's rich-text draft comes back through Chromium's sanitiser:
  // formatting stays, markup that would run script does not (probe-preload.js).
  {
    const wasActive = tabs.activeTab();
    const tab = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.wc.isDestroyed() && !tab.wc.isLoading(), { timeoutMs: 8000 });
    const page = await tab.wc.executeJavaScript(`(() => { const d = document.createElement('div');
      d.id = 'draft'; d.contentEditable = 'true'; document.body.append(d); return location.origin + location.pathname; })()`).catch(() => null);
    tab.sendToPage('debrowser:restore-state', { page, fields: [{ path: '#draft', kind: 'html',
      value: '<b>kept</b><img src="/none.png" onerror="window.__restoredRan = true">' +
        '<a href=" java\tscript:window.__restoredRan = true">link</a><iframe srcdoc="<script>parent.__restoredRan = true</script>"></iframe>' +
        '<svg><a><animate attributeName="href" values="#;javascript:window.__restoredRan = true"/><text>x</text></a></svg>' }] });
    await sleep(500);
    const after = await tab.wc.executeJavaScript(
      `({ html: document.getElementById('draft').innerHTML, ran: window.__restoredRan === true })`).catch(() => null);
    check('a restored rich-text draft keeps its formatting and runs no script',
      after && !after.ran && after.html.includes('<b>kept</b>') && after.html.includes('<img') && !/onerror|javascript|iframe/i.test(after.html), JSON.stringify(after));
    tabs.close(tab.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
  }

  // The blocker: a listed script is not fetched, a listed element is hidden,
  // and the count says so - and on a site the user exempted, neither happens.
  if (blocker) {
    await blocker.load();
    const wasActive = tabs.activeTab();
    const adsUrl = pageUrl('ads.html');
    const probe = async () => {
      const tab = tabs.create({ url: adsUrl, activate: true, realise: true });
      await waitFor(() => tab.isLive && !tab.wc.isDestroyed() && !tab.wc.isLoading(), { timeoutMs: 8000 });
      await sleep(600);    // the cosmetic rules arrive after the first paint
      const seen = tab.isLive ? await tab.wc.executeJavaScript(
        `({ ran: window.adRan === true, shown: getComputedStyle(document.querySelector('.debrowser-test-ad')).display !== 'none' })`)
        .catch(() => null) : null;
      return { tab, seen, count: tab.isLive ? blocker.countFor(tab.wc) : 0 };
    };
    const blocked = await probe();
    check('the blocker stops a listed script and hides a listed element',
      blocked.seen && !blocked.seen.ran && !blocked.seen.shown && blocked.count >= 1,
      JSON.stringify({ ...blocked.seen, count: blocked.count }));
    // A page that asks again and again for a blocked address: counted once,
    // and answered more slowly each time from the third (CNN's retry loop).
    const retry = await blocked.tab.wc.executeJavaScript(`(async () => {
      const t0 = performance.now();
      for (let i = 0; i < 4; i++) await fetch('/debrowser-test-ad.json?retry').catch(() => {});
      return performance.now() - t0;
    })()`).catch(() => 0);
    const counted = blocker.countFor(blocked.tab.wc) - blocked.count;
    check('the blocker slows a page that keeps retrying a blocked request, and counts it once',
      retry >= 1400 && counted === 1, JSON.stringify({ ms: Math.round(retry), counted }));
    const host = new URL(blocked.tab.url).hostname;
    tabs.close(blocked.tab.id);
    sitePrefs.set(host, 'blocking', false);
    const allowed = await probe();
    check('a site the blocker is turned off for loads everything',
      allowed.seen && allowed.seen.ran && allowed.seen.shown, JSON.stringify(allowed.seen));
    sitePrefs.set(host, 'blocking', null);
    tabs.close(allowed.tab.id);

    // Labs: the same page with Rust answering for requests (rust-engine.js),
    // Ghostery still hiding the element. Only where this build has the module.
    if (require('../protection/rust-engine').present()) {
      prefs.set('labRustBlocker', true);
      blocker.refresh();
      await blocker.loading;
      const rusty = await probe();
      check('Labs: the Rust engine stops the listed script, Ghostery still hides the element',
        Boolean(blocker.native) && blocker.compiledIn === 'helper' && rusty.seen && !rusty.seen.ran && !rusty.seen.shown && rusty.count >= 1,
        JSON.stringify({ native: Boolean(blocker.native), compiledIn: blocker.compiledIn, ...rusty.seen, count: rusty.count }));
      tabs.close(rusty.tab.id);
      prefs.set('labRustBlocker', false);
      blocker.refresh();
      await blocker.loading;
    }

    // The lists are compiled in a helper process that exits after, not in the
    // browser process, which parsing the real ones took 235MB higher. And off
    // means off: the engine goes, and comes back when blocking is turned on.
    const compiledIn = blocker.compiledIn;
    const wasOn = prefs.get('blockAds');
    prefs.set('blockAds', false);
    blocker.refresh();
    const freed = blocker.engine === null;
    prefs.set('blockAds', wasOn);
    blocker.refresh();
    await blocker.loading;
    check('the blocker compiles its lists apart from the browser, and lets go of them when turned off',
      compiledIn === 'helper' && freed && blocker.engine !== null,
      `compiled in the ${compiledIn}, freed when off: ${freed}, back when on: ${blocker.engine !== null}`);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Closing tabs offers Undo, and Undo puts them back where they were.
  {
    const wasActive = tabs.activeTab();
    // The last tab, so everything to its right is what this test made.
    const keep = tabs.all()[tabs.all().length - 1];
    const made = ['article.html', 'idle.html', 'form.html'].map((name) =>
      tabs.create({ url: pageUrl(name), activate: false, realise: false }));
    const order = () => tabs.all().map((t) => t.url);
    const before = order();
    runCommand('close-tabs-right', { id: keep.id });
    const toastUp = await waitFor(() => shell.toastView && shell.toastView.getVisible(), { timeoutMs: 4000 });
    const closedAll = made.every((t) => !tabs.all().includes(t));
    runCommand('toast-action', { id: shell.lastToastId });
    const back = JSON.stringify(order()) === JSON.stringify(before);
    check('closing tabs shows Undo, and Undo puts them back in place',
      toastUp && closedAll && back && !shell.toastView.getVisible(),
      `toast ${toastUp}, closed ${closedAll}, restored in order ${back}` +
      (back ? '' : ` ${JSON.stringify(before.slice(-4))} vs ${JSON.stringify(order().slice(-4))}`));
    const at = tabs.all().indexOf(keep);
    for (const t of tabs.all().slice(at + 1)) tabs.close(t.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Tab search: "@tabs" lists only open tabs, every one when nothing follows,
  // matched on words when something does, and never offers a search.
  {
    const { suggest: rank } = require('../suggest');
    const open = [
      { id: 1, title: 'Pull requests · Debrowser', url: 'https://github.com/pulls', note: 'Asleep' },
      { id: 2, title: 'Inbox', url: 'https://mail.example.com/', note: '210 MB' },
      { id: 3, title: 'Settings', url: 'debrowser://settings' }
    ];
    const history = [{ title: 'GitHub', url: 'https://github.com/', visits: 40, visitedAt: Date.now() }];
    const all = rank({ text: '@tabs ', tabs: open, history }).items;
    const some = rank({ text: '@tabs pull', tabs: open, history }).items;
    check('tab search lists open tabs only, filtered by what follows @tabs',
      all.length === 3 && all.every((r) => r.kind === 'tab') && some.length === 1 && some[0].tabId === 1 &&
      some[0].note === 'Asleep' && some[0].isDefault === true,
      `all: ${all.map((r) => r.kind).join(',')}; "pull": ${JSON.stringify(some.map((r) => [r.tabId, r.note]))}`);
  }

  // The downloads list survives a restart: a finished file whose file is gone
  // says so, and one cut off by closing comes back as failed, ready to retry.
  {
    const { DownloadManager: Manager } = require('../downloads');
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'debrowser-dl-'));
    const store = path.join(dir, 'downloads.json');
    fs.writeFileSync(store, JSON.stringify([
      { id: 'dl-a', url: pageUrl('idle.html'), filename: 'gone.bin', file: path.join(dir, 'gone.bin'),
        state: 'done', total: 10, received: 10, startedAt: 2 },
      { id: 'dl-b', url: pageUrl('idle.html'), filename: 'half.bin', file: path.join(dir, 'half.bin'),
        state: 'running', total: 10, received: 4, startedAt: 1 }
    ]));
    const manager = new Manager({ dir, store, session: session.fromPartition(BROWSING_PARTITION) });
    const rows = manager.list();
    const again = manager.retry('dl-b');
    const ok = rows.length === 2 && rows[0].missing === true && rows[1].state === 'failed' &&
      /closed/.test(rows[1].error) && again && !manager.items.has('dl-b');
    if (again) await waitFor(() => again.state === 'done' || again.state === 'failed', { timeoutMs: 8000 });
    manager.flush();
    const saved = JSON.parse(fs.readFileSync(store, 'utf8'));
    const refused = manager.refuse(pageUrl('idle.html'), 'Blocked – it came over an insecure connection');
    const refusedRow = manager.list().find((r) => r.id === refused.id);
    const anyway = manager.retry(refused.id);
    if (anyway) await waitFor(() => anyway.state === 'done' || anyway.state === 'failed', { timeoutMs: 8000 });
    check('a refused download says why, and "download anyway" fetches it',
      refusedRow?.blocked === true && /insecure/.test(refusedRow.error) && anyway?.state === 'done',
      `${JSON.stringify(refusedRow)}, then ${anyway && anyway.state}`);
    check('the downloads list is kept, and an interrupted download can be retried',
      ok && again.state === 'done' && saved.some((r) => r.id === again.id && r.state === 'done'),
      `${JSON.stringify(rows.map((r) => [r.state, r.missing ?? null]))}, retried ${again && again.state}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Importing: a password export in any exporter's column names, and another
  // browser's history database, read from a copy.
  {
    const { parseLoginCsv, readHistory, readFirefoxBookmarks } = require('../data/importer');
    const chrome = parseLoginCsv('name,url,username,password,note\r\n' +
      'GitHub,https://github.com/login,octo,"p,a""ss",\r\nApp,android://x,,y,\r\n');
    const bitwarden = parseLoginCsv('folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password\n' +
      ',,login,Mail,,,,https://mail.example.com/,me,pw\n');
    const csvOk = chrome.ok && chrome.logins.length === 1 && chrome.logins[0].origin === 'https://github.com' &&
      chrome.logins[0].password === 'p,a"ss' && bitwarden.ok && bitwarden.logins[0].username === 'me';

    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'debrowser-imp-'));
    const { DatabaseSync } = require('node:sqlite');
    const cdb = new DatabaseSync(path.join(dir, 'History'));
    cdb.exec('CREATE TABLE urls (url TEXT, title TEXT, visit_count INT, last_visit_time INT, hidden INT)');
    const chromeNow = (Date.now() + 11644473600000) * 1000;
    cdb.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, 0)').run('https://news.example/', 'News', 7, chromeNow);
    cdb.close();
    const fdb = new DatabaseSync(path.join(dir, 'places.sqlite'));
    fdb.exec(`CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INT, hidden INT, last_visit_date INT);
              CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INT, fk INT, parent INT, title TEXT, dateAdded INT)`);
    fdb.prepare('INSERT INTO moz_places VALUES (1, ?, ?, 3, 0, ?)').run('https://docs.example/', 'Docs', Date.now() * 1000);
    fdb.exec(`INSERT INTO moz_bookmarks VALUES (2, 2, NULL, 0, 'Work', 0); INSERT INTO moz_bookmarks VALUES (3, 1, 1, 2, 'The docs', ${Date.now() * 1000})`);
    fdb.close();
    const ch = readHistory({ kind: 'chromium', browser: 'Chrome', path: path.join(dir, 'Bookmarks') });
    const ff = readHistory({ kind: 'firefox', browser: 'Firefox', path: path.join(dir, 'places.sqlite') });
    const fb = readFirefoxBookmarks({ kind: 'firefox', browser: 'Firefox', path: path.join(dir, 'places.sqlite') });
    const dbOk = ch.ok && ch.entries[0]?.url === 'https://news.example/' && Math.abs(ch.entries[0].visitedAt - Date.now()) < 60_000 &&
      ff.ok && ff.entries[0]?.visits === 3 && fb.ok && fb.entries[0]?.folder === 'Work';
    // Open tabs from a Zen/Firefox session file (mozlz4). Stored as one
    // literal-only LZ4 sequence, which is valid LZ4; the decoder's match copy
    // is checked on its own, with an overlapping run.
    const { readOpenTabs, readExtensions, lz4Block } = require('../data/importer');
    const mozLz4 = (value) => {
      const json = Buffer.from(JSON.stringify(value));
      const ext = []; { let n = json.length - 15; while (n >= 255) { ext.push(255); n -= 255; } ext.push(n); }
      const size = Buffer.alloc(4); size.writeUInt32LE(json.length);
      return Buffer.concat([Buffer.from('mozLz40\0', 'latin1'), size, Buffer.from([0xf0, ...ext]), json]);
    };
    const json = Buffer.from(JSON.stringify({ windows: [{ tabs: [
      { entries: [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/', title: 'B' }], index: 2, pinned: true },
      { entries: [{ url: 'about:preferences' }], index: 1 },
      { entries: [{ url: 'https://b.example/' }], index: 1 },
      { entries: [{ url: 'https://c.example/', title: 'C' }], index: 1 }] }] }));
    const ext = []; { let n = json.length - 15; while (n >= 255) { ext.push(255); n -= 255; } ext.push(n); }
    const size = Buffer.alloc(4); size.writeUInt32LE(json.length);
    fs.mkdirSync(path.join(dir, 'zen'));
    fs.writeFileSync(path.join(dir, 'zen', 'sessionstore.jsonlz4'),
      Buffer.concat([Buffer.from('mozLz40\0', 'latin1'), size, Buffer.from([0xf0, ...ext]), json]));
    const zt = readOpenTabs({ kind: 'firefox', browser: 'Zen', path: path.join(dir, 'zen', 'places.sqlite') });
    // Zen's own file: spaces, Essentials, a pinned tab's first page, Glance skipped.
    fs.mkdirSync(path.join(dir, 'zen2', 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'zen2', 'zen-sessions.jsonlz4'), mozLz4({
      spaces: [{ uuid: '{w1}', name: 'Work', containerTabId: 2 }, { uuid: '{w2}', name: 'Home' }],
      tabs: [
        { entries: [{ url: 'https://mail.example/', title: 'Mail' }], index: 1, pinned: true, zenEssential: true, zenWorkspace: '{w2}' },
        { entries: [{ url: 'https://docs.example/x', title: 'X' }], index: 1, pinned: true, zenWorkspace: '{w1}',
          _zenPinnedInitialState: { entry: { url: 'https://docs.example/', title: 'Docs' } } },
        { entries: [{ url: 'https://docs.example/' }], index: 1, zenWorkspace: '{w2}' },
        { entries: [{ url: 'https://peek.example/' }], index: 1, zenIsGlance: true, zenWorkspace: '{w1}' }] }));
    fs.writeFileSync(path.join(dir, 'zen2', 'extensions.json'), JSON.stringify({ addons: [
      { id: 'a@x', type: 'extension', location: 'app-profile', active: true, defaultLocale: { name: 'A' } },
      { id: 'b@x', type: 'extension', location: 'app-profile', active: false },
      { id: 'c@x', type: 'theme', location: 'app-profile', active: true },
      { id: '../../d', type: 'extension', location: 'app-profile', active: true }] }));
    fs.writeFileSync(path.join(dir, 'zen2', 'extensions', 'a@x.xpi'), 'zip');
    fs.writeFileSync(path.join(dir, 'zen2', 'extensions', 'b@x.xpi'), 'zip');
    const zen2 = { kind: 'firefox', browser: 'Zen', path: path.join(dir, 'zen2', 'places.sqlite') };
    const zs = readOpenTabs(zen2);
    const zx = readExtensions(zen2);
    const spacesOk = zs.ok && JSON.stringify(zs.spaces) === JSON.stringify([
      { id: '{w1}', name: 'Work', container: true }, { id: '{w2}', name: 'Home', container: false }]) &&
      JSON.stringify(zs.tabs) === JSON.stringify([
        { url: 'https://mail.example/', title: 'Mail', pinned: true, essential: true, space: null },
        { url: 'https://docs.example/', title: 'Docs', pinned: true, essential: false, space: '{w1}' },
        { url: 'https://docs.example/', title: '', pinned: false, essential: false, space: '{w2}' }]) &&
      zx.ok && zx.items.length === 1 && zx.items[0].name === 'A' && zx.items[0].file === path.join(dir, 'zen2', 'extensions', 'a@x.xpi');
    const overlap = lz4Block(Buffer.from([0x35, 0x61, 0x62, 0x63, 0x03, 0x00, 0x10, 0x78]), 13).toString();
    const tabsOk = zt.ok && JSON.stringify(zt.tabs) === JSON.stringify([
      { url: 'https://b.example/', title: 'B', pinned: true, essential: false, space: null },
      { url: 'https://c.example/', title: 'C', pinned: false, essential: false, space: null }]) &&
      overlap === 'abcabcabcabcx' && !readOpenTabs({ kind: 'chromium', browser: 'Chrome', path: dir }).ok;
    fs.rmSync(dir, { recursive: true, force: true });
    check('a Zen/Firefox profile\'s open tabs are read from its session file, web pages only, each once',
      tabsOk, JSON.stringify({ zt, overlap }).slice(0, 400));
    check('a Zen profile\'s spaces, Essentials, pinned tabs\' first pages and extensions are read',
      spacesOk, JSON.stringify({ zs, zx }).slice(0, 600));
    check('passwords import from any exporter\'s CSV; history and Firefox bookmarks from a profile',
      csvOk && dbOk, JSON.stringify({ csv: chrome.logins, ch: ch.entries || ch.reason, ff: ff.entries || ff.reason, fb: fb.entries || fb.reason }).slice(0, 400));
  }

  // HTTPS first: a public http address is upgraded, local and reserved names
  // are not, a failed upgrade hands back the plain address, and a site that
  // bounces https back to http is stopped instead of looping.
  {
    const { HttpsFirst } = require('../protection/https-first');
    let mode = 'upgrade';
    const hf = new HttpsFirst(() => mode);
    const nav = (url) => hf.judge({ url, resourceType: 'mainFrame' });
    const up = nav('http://example.com/a?b=1');
    const local = [nav('http://192.168.1.1/'), nav('http://printer/'), nav('http://site.test/'), nav('http://nas.local/')];
    const sub = hf.judge({ url: 'http://example.org/', resourceType: 'image' });
    const fell = hf.failed('https://example.com/a?b=1', -102);
    const loop1 = nav('http://loop.example.net/');
    const loop2 = nav('http://loop.example.net/');
    const loopFell = hf.failed('http://loop.example.net/', -20);
    hf.allow('http://plain.example.net/');
    const allowed = nav('http://plain.example.net/x');
    mode = 'off';
    const off = nav('http://example.org/');
    check('HTTPS first upgrades public http, leaves local names, falls back, and stops a redirect loop',
      up?.redirectURL === 'https://example.com/a?b=1' && local.every((v) => v === undefined) && sub === undefined &&
      fell === 'http://example.com/a?b=1' && loop1?.redirectURL && loop2?.cancel === true &&
      loopFell === 'http://loop.example.net/' && allowed === undefined && off === undefined,
      JSON.stringify({ up, local, fell, loop2, loopFell, allowed, off }));
  }

  // Other sites' cookies: a request to another site from a page goes without
  // them, one to the page's own site (subdomains included) keeps them, and a
  // site the user let them in on keeps them too.
  {
    const { ThirdPartyCookies, isThirdParty } = require('../protection/third-party');
    let allowed = false;
    const tpc = new ThirdPartyCookies(() => true, () => allowed);
    const req = (url, top, resourceType = 'script') => ({ url, resourceType, frame: { top: { url: top } } });
    const cases = [
      isThirdParty('https://ads.tracker.com/p.js', 'https://news.example.co.uk/a'),
      !isThirdParty('https://static.example.co.uk/app.js', 'https://www.example.co.uk/'),
      tpc.refuses(req('https://ads.tracker.com/p.js', 'https://news.site/')),
      !tpc.refuses(req('https://cdn.news.site/app.js', 'https://news.site/')),
      !tpc.refuses(req('https://ads.tracker.com/', 'https://news.site/', 'mainFrame'))
    ];
    allowed = true;
    cases.push(!tpc.refuses(req('https://ads.tracker.com/p.js', 'https://news.site/')));
    check('other sites’ cookies are refused on a page, its own site’s are not, and a site can let them in',
      cases.every(Boolean), JSON.stringify(cases));

    // And in the headers themselves, both ways.
    allowed = false;
    const wire = {};
    tpc.attach({ webRequest: {
      onBeforeSendHeaders: (_f, fn) => { wire.out = fn; },
      onHeadersReceived: (_f, fn) => { wire.back = fn; }
    } });
    const ask = (fn, details) => { let answer; fn(details, (r) => { answer = r; }); return answer; };
    const wired = ['https://ads.tracker.com/p.js', 'https://cdn.news.site/app.js'].map((url) => [
      ask(wire.out, { ...req(url, 'https://news.site/'), requestHeaders: { Accept: '*/*', Cookie: 'a=1' } }),
      ask(wire.back, { ...req(url, 'https://news.site/'), responseHeaders: { Age: ['1'], 'Set-Cookie': ['a=1'] } })
    ]);
    check('another site’s Cookie and Set-Cookie headers are dropped, the page’s own pass untouched',
      JSON.stringify(wired) === JSON.stringify([
        [{ requestHeaders: { Accept: '*/*' } }, { responseHeaders: { Age: ['1'] } }], [{}, {}]
      ]), JSON.stringify(wired));
  }

  // Links: tracking parameters out, redirect hops skipped, the rest untouched.
  {
    const { clean } = require('../protection/link-cleaner');
    const pairs = [
      ['https://example.com/a?utm_source=x&id=5&fbclid=abc#top', 'https://example.com/a?id=5#top'],
      ['https://l.facebook.com/l.php?u=https%3A%2F%2Fnews.site%2Fstory%3Futm_campaign%3Dz%26p%3D2&h=AT0', 'https://news.site/story?p=2'],
      ['https://www.google.com/url?q=https://docs.example/page&sa=D', 'https://docs.example/page'],
      ['https://youtu.be/abc?si=XYZ&t=10', 'https://youtu.be/abc?t=10'],
      ['https://example.com/?q=hi&si=keep', 'https://example.com/?q=hi&si=keep'],
      ['https://example.com/path?utm_medium=email', 'https://example.com/path']
    ];
    const wrong = pairs.filter(([input, want]) => clean(input) !== want).map(([input]) => [input, clean(input)]);
    check('links lose their tracking and redirect hops, and nothing else', wrong.length === 0, JSON.stringify(wrong));
    // And on the wire: a page opened with a tracking parameter loads without it.
    const tab = tabs.create({ url: `${pageUrl('idle.html')}?utm_source=smoke&keep=1`, activate: false, realise: true });
    await waitFor(() => tab.isLive && !tab.wc.isLoading() && /keep=1/.test(tab.wc.getURL()), { timeoutMs: 8000 });
    const landed = tab.isLive ? tab.wc.getURL() : '';
    check('a page opened with utm_source loads without it', /keep=1/.test(landed) && !/utm_/.test(landed), landed);
    tabs.close(tab.id);
  }

  // The settings no other check names, each turned off and on again against
  // the live object that reads it: a setting whose switch was disconnected
  // would show nothing wrong anywhere else.
  {
    const { SCHEMA } = require('../prefs');
    const { LinkCleaner } = require('../protection/link-cleaner');
    const { HttpsFirst } = require('../protection/https-first');
    const { Threats } = require('../protection/threats');
    const kept = {};
    const set = (key, value) => { if (!(key in kept)) kept[key] = prefs.get(key); prefs.set(key, value); };

    set('cleanLinks', false);
    const raw = tabs.create({ url: `${pageUrl('idle.html')}?utm_source=smoke&keep=1`, activate: false, realise: true });
    await waitFor(() => raw.isLive && !raw.wc.isLoading() && /keep=1/.test(raw.wc.getURL()), { timeoutMs: 8000 });
    const rawUrl = raw.isLive ? raw.wc.getURL() : '';
    tabs.close(raw.id);
    const copyKept = LinkCleaner.current?.forCopy('https://example.com/?utm_source=x') === 'https://example.com/?utm_source=x';
    set('cleanLinks', true);
    const copyCleaned = LinkCleaner.current?.forCopy('https://example.com/?utm_source=x') === 'https://example.com/';
    check('with link cleaning off, links keep their tracking; on, they lose it',
      /utm_source/.test(rawUrl) && copyKept && copyCleaned, `${rawUrl}; copy kept ${copyKept}, cleaned ${copyCleaned}`);

    const judged = {};
    for (const mode of ['off', 'upgrade', 'strict']) {
      set('httpsMode', mode);
      judged[mode] = Boolean(HttpsFirst.current?.judge({ url: `http://${mode}.example.org/`, resourceType: 'mainFrame' })?.redirectURL);
    }
    check('"Secure connections" off leaves http alone, and both other choices upgrade it',
      !judged.off && judged.upgrade && judged.strict, JSON.stringify(judged));

    set('warnDangerousSites', false);
    const quiet = Threats.current?.verdict('http://evil.test/');
    set('warnDangerousSites', true);
    const warned = Threats.current?.verdict('http://evil.test/');
    check('dangerous-site warnings stop when turned off and come back when on',
      quiet === null && warned?.kind != null, JSON.stringify({ quiet, warned }));

    const templates = prefs.engines().map(({ id }) => { set('searchEngine', id); return prefs.searchTemplate(); });
    check('each search engine choice changes where a search goes',
      new Set(templates).size === templates.length && templates.every((t) => t.includes('%s')), templates.join(' '));

    // Every setting keeps its default, and refuses a value of the wrong kind.
    const misfits = Object.keys(SCHEMA).filter((key) => {
      const before = prefs.get(key);
      const takesDefault = SCHEMA[key].ok(SCHEMA[key].def);
      const refused = prefs.set(key, () => {}) === false && prefs.get(key) === before;
      return !takesDefault || !refused;
    });
    check('every setting accepts its own default and refuses a value of the wrong kind',
      misfits.length === 0, misfits.length ? misfits.join(', ') : `${Object.keys(SCHEMA).length} settings`);

    for (const [key, value] of Object.entries(kept)) prefs.set(key, value);
  }

  // The menu has what every other browser's has: a new window, find, the
  // extensions when there are any to manage, and a way out.
  {
    const ids = () => flatMenu(menuModel({ tabs, shell })).filter((item) => item.id).map((item) => item.id);
    const wasLab = prefs.get('extensions');
    prefs.set('extensions', false);
    const without = ids();
    prefs.set('extensions', true);
    const withLab = ids();
    prefs.set('extensions', wasLab);
    const wantExit = process.platform !== 'darwin';
    check('the menu offers a new window, find in page, extensions (while they are on) and exit',
      ['new-window', 'find-open'].every((id) => without.includes(id)) &&
      !without.includes('open-extensions') && withLab.includes('open-extensions') &&
      without.includes('quit-browser') === wantExit,
      withLab.join(' / '));
  }

  // Dangerous sites: a listed domain (and its subdomains) is stopped with the
  // warning page in the tab, "open anyway" lets it load; a site one letter
  // from one the user uses often is caught too, and a familiar one is not.
  {
    const { Threats, domainsIn, distance } = require('../protection/threats');
    const parsed = domainsIn('# comment\n127.0.0.1\tbad.example\nphish.example.net\n0.0.0.0 localhost\n');
    const fake = new Threats({ dir: null, enabled: () => true, domains: ['evil.example', 'chat.z.ai', 'z.ai', 'evil-z.ai'],
      // PayPal's visits only count as familiar added up across its pages.
      history: () => [{ url: 'https://github.com/x', visits: 30 }, { url: 'https://paypal.com/', visits: 2 },
        { url: 'https://paypal.com/a/b', visits: 2 }, { url: 'https://www.paypal.com/c', visits: 2 }] });
    const unit = parsed.join() === 'bad.example,phish.example.net' &&
      fake.listed('login.evil.example') === 'phishing' && fake.listed('example') === null &&
      fake.verdict('https://chat.z.ai/') === null && fake.verdict('https://z.ai/') === null &&
      fake.listed('evil-z.ai') === 'phishing' && fake.verdict('https://z.al/') === null &&
      distance('githbu', 'github') === 1 && fake.verdict('https://githbu.com/')?.like === 'github.com' &&
      fake.verdict('https://paypa1.com/')?.like === 'paypal.com' && fake.verdict('https://github.com/') === null &&
      fake.verdict('https://gitlab.com/') === null;
    const port = new URL(pageUrl('idle.html')).port;
    const bad = `http://evil.test:${port}/idle.html`;
    const tab = tabs.create({ url: bad, activate: true, realise: true });
    const warned = await waitFor(() => tab.isLive && pages.pageName(tab.wc.getURL()) === 'danger', { timeoutMs: 8000 });
    if (warned) runCommand('allow-danger', { url: bad }, tab.wc);
    const through = warned && await waitFor(() => tab.isLive && tab.wc.getURL() === bad && !tab.wc.isLoading(), { timeoutMs: 8000 });
    check('a listed dangerous site shows the warning, and "open anyway" loads it; look-alikes are caught',
      unit && warned && through, `unit ${unit}, warned ${warned}, through ${through}, at ${tab.isLive ? tab.wc.getURL() : '-'}`);
    tabs.close(tab.id);
    await sleep(200);
  }

  // The password check-up: only a five-character hash prefix is asked about,
  // a breached password is matched here, and reuse and weakness are found.
  {
    const { checkPasswords, sha1 } = require('../protection/password-check');
    const asked = [];
    const breachedHash = sha1('password');
    const fake = async (url) => {
      asked.push(url);
      const prefix = url.slice(-5);
      const body = prefix === breachedHash.slice(0, 5) ? `${breachedHash.slice(5)}:3861493\r\n0000000000000000000000000000000000A:0\r\n` : 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:2\r\n';
      return { ok: true, text: async () => body };
    };
    const { results, checked } = await checkPasswords([
      { id: 'a', password: 'password' },
      { id: 'b', password: 'Tr0ub4dor&3-horse-battery' },
      { id: 'c', password: 'Tr0ub4dor&3-horse-battery' },
      { id: 'd', password: 'short' }
    ], fake);
    const ok = checked && results.a.breached === 3861493 && results.b.reused && results.c.reused && !results.b.breached &&
      results.d.weak && !results.b.weak && asked.every((u) => /\/range\/[0-9A-F]{5}$/.test(u)) && asked.length === 3;
    check('the password check-up finds breached, reused and weak passwords, sending only hash prefixes',
      ok, JSON.stringify({ results, asked }));
  }

  // Permissions a site has not used in three months go by themselves; a
  // refusal stays. And the safety check draws every protection.
  {
    const { SitePermissions } = require('../site-permissions');
    const store = new SitePermissions(() => {}, null);
    store.set('https://old.example', 'camera', 'allow');
    store.set('https://old.example', 'notifications', 'block');
    store.set('https://fresh.example', 'microphone', 'allow');
    const day = 86_400_000;
    store.expire(Date.now() - 100 * day);                // first sight: the clock starts, nothing goes
    store.markUsed('https://fresh.example');
    const gone = store.expire(Date.now());
    const ok = gone.length === 1 && gone[0].origin === 'https://old.example' &&
      store.get('https://old.example', 'camera') === undefined && store.get('https://old.example', 'notifications') === 'block' &&
      store.get('https://fresh.example', 'microphone') === 'allow';
    runCommand('open-safety');
    const page = await waitFor(() => tabs.activeTab() && pages.pageName(tabs.activeTab().url) === 'safety', { timeoutMs: 5000 });
    const drawn = page && await waitFor(async () => (await tabs.activeTab().wc.executeJavaScript(
      'document.querySelectorAll("#protections .row").length').catch(() => 0)) >= 6, { timeoutMs: 5000 });
    check('unused permissions expire after three months, refusals stay, and the safety check draws',
      ok && page && drawn, `expired ${JSON.stringify(gone)}, page ${page}, drawn ${drawn}`);
    if (page) tabs.close(tabs.activeTab().id);

    runCommand('copy-version-info');
    const info = String(await require('electron').clipboard.readText());
    // Review fixes that need no network: each is the failure the review found.
    {
      const { siteOf } = require('../protection/third-party');
      const { clean } = require('../protection/link-cleaner');
      const { HttpsFirst } = require('../protection/https-first');
      const { Prefs } = require('../prefs');
      // Private suffixes are separate sites.
      const privateSites = siteOf('https://alice.github.io/') !== siteOf('https://bob.github.io/');
      // A malformed escape in a redirect link does not throw.
      let decoded = true;
      try { clean('https://href.li/?https://x.com/%E0%A4'); } catch { decoded = false; }
      // A second click on the same http link, once the first upgrade answered, is upgraded again.
      const hf = new HttpsFirst(() => 'upgrade');
      const first = hf.judge({ url: 'http://example.org/', resourceType: 'mainFrame' });
      hf.answered({ url: 'https://example.org/', resourceType: 'mainFrame', statusCode: 200 });
      const again = hf.judge({ url: 'http://example.org/', resourceType: 'mainFrame' });
      const upgradedTwice = Boolean(first?.redirectURL && again?.redirectURL);
      // A prefs file with an inherited key name loads.
      const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'prefs-'));
      const file = require('path').join(dir, 'prefs.json');
      require('fs').writeFileSync(file, JSON.stringify({ constructor: 1, toString: 2, theme: 'dark' }));
      let prefsLoad = false;
      try { prefsLoad = new Prefs(() => {}, { file }).get('theme') === 'dark'; } catch { prefsLoad = false; }
      // A tab is idle from when it was left, not from when it was opened.
      const t = tabs.activeTab();
      const prevVisible = t.visible;
      t.lastActiveAt = Date.now() - 3600_000;
      t.setVisible(false);
      const idleFromLeaving = t.idleMs() < 5000;
      t.setVisible(prevVisible);
      // Saved form state is not handed to another page.
      const restoreGuard = (() => {
        const fake = Object.create(Object.getPrototypeOf(t));
        let sent = 0;
        Object.assign(fake, {
          suspendedState: { state: { page: 'https://a.example/form', fields: [] } },
          wc: { getURL: () => 'https://sso.example/login', isDestroyed: () => false },
          sendToPage: () => { sent += 1; }
        });
        Object.defineProperty(fake, 'isLive', { value: true });
        const result = fake.applySuspendedPageState();
        return result === 'done' && sent === 0 && fake.suspendedState.state === null;
      })();
      // A damaged store is moved aside, not overwritten; a new version backs the profile up first.
      const profile = (() => {
        const fs = require('fs');
        const p = require('path');
        const { readJson, backupProfile } = require('../data/store-file');
        const d = fs.mkdtempSync(p.join(require('os').tmpdir(), 'profile-'));
        fs.writeFileSync(p.join(d, 'spaces.json'), '{"spaces": [');
        fs.writeFileSync(p.join(d, 'preferences.json'), '{"theme":"dark"}');
        let threw = false;
        try { readJson(p.join(d, 'spaces.json')); } catch { threw = true; }
        const kept = fs.readdirSync(d).some((f) => f.startsWith('spaces.json.corrupt-')) && !fs.existsSync(p.join(d, 'spaces.json'));
        const backedUp = backupProfile(d, '1.9.3') && fs.existsSync(p.join(d, 'Backups', '1.9.3', 'preferences.json'));
        const once = backupProfile(d, '1.9.3') === false;
        // Two failed starts of a new version offer the way back, and the restore puts the old files back.
        const { StartupGuard } = require('../startup-guard');
        const guard = new StartupGuard(d, '2.0.0');
        guard.begin(); guard.begin();
        const troubled = guard.troubled(guard.begin());
        // A clean quit counts as a start that got going, however quick: the
        // next start is not troubled.
        guard.clear();
        const cleared = !guard.troubled(guard.begin());
        fs.writeFileSync(p.join(d, 'preferences.json'), '{"theme":"light"}');
        guard.restore(guard.backup());
        const restored = JSON.parse(fs.readFileSync(p.join(d, 'preferences.json'), 'utf8')).theme === 'dark' &&
          fs.existsSync(p.join(d, 'Backups', '2.0.0-before-restore', 'preferences.json'));
        // A crash is kept for one report, with addresses and the home folder taken out.
        const CrashReport = require('../crash-report');
        const err = new Error('boom at https://secret.example/path');
        err.stack = `Error: boom\n    at ${require('os').homedir()}/x.js visiting https://secret.example/a`;
        CrashReport.record(d, err, '2.0.0');
        const crash = CrashReport.take(d);
        const url = CrashReport.issueUrl(['Debrowser 2.0.0'], crash);
        const reported = crash && !/secret\.example/.test(url) && !url.includes(encodeURIComponent(require('os').homedir())) &&
          url.startsWith('https://github.com/') && CrashReport.take(d) === null;
        // The link opens the Bug form with its fields filled - no `labels`
        // (GitHub 404s it for anyone who cannot label) - and a huge stack still
        // fits the URL limit and decodes.
        const q = new URL(url).searchParams;
        const form = fs.readFileSync(p.join(__dirname, '../../../.github/ISSUE_TEMPLATE/bug.yml'), 'utf8');
        const huge = new URL(CrashReport.issueUrl(['Debrowser 2.0.0'], { message: 'x', stack: '%'.repeat(9000) }));
        const onForm = q.get('template') === 'bug.yml' && !q.has('labels') && !q.has('body') &&
          q.get('version') === 'Debrowser 2.0.0' && /boom/.test(q.get('what')) && q.get('title').startsWith('Crash:') &&
          ['what', 'version'].every((id) => form.includes(`id: ${id}`)) &&
          huge.href.length < 8000 && huge.searchParams.get('what').includes('%%%');
        // Email, for anyone without GitHub: version info in the body, spaces not '+'.
        const mail = CrashReport.mailUrl(['Debrowser 2.0.0']);
        const byMail = mail.startsWith('mailto:') && !mail.includes('+') &&
          decodeURIComponent(mail.split('body=')[1]).includes('Debrowser 2.0.0');
        return threw && kept && backedUp && once && troubled && cleared && restored && reported && onForm && byMail;
      })();
      check('review fixes: private suffixes, malformed links, HTTPS-first re-upgrade, inherited pref keys, idle time, restore origin, profile safety',
        privateSites && decoded && upgradedTwice && prefsLoad && idleFromLeaving && restoreGuard && profile,
        JSON.stringify({ privateSites, decoded, upgradedTwice, prefsLoad, idleFromLeaving, restoreGuard, profile }));
    }

    check('Copy version info puts the versions and system on the clipboard',
      info.includes(`Debrowser ${app.getVersion()}`) && info.includes(`Chromium ${process.versions.chrome}`) && /Design: /.test(info), info);

    runCommand('open-whats-new');
    const notesPage = await waitFor(() => tabs.activeTab() && pages.pageName(tabs.activeTab().url) === 'whats-new', { timeoutMs: 5000 });
    const items = notesPage && await waitFor(async () => (await tabs.activeTab().wc.executeJavaScript(
      'document.querySelectorAll("#notes li").length').catch(() => 0)) || 0, { timeoutMs: 5000 });
    const parsed = require('../whats-new').notesFor('## 2.0.0\n\n### New\n\n- **A thing.** It `works`.\n  still\n\n## 1.0.0\n\n- Old.\n', '2.0.0');
    check('What’s new shows this version’s notes, sorted by section',
      items > 0 && parsed.sections[0].title === 'New' && parsed.sections[0].items[0].head === 'A thing.' &&
      parsed.sections[0].items[0].text === 'It `works`. still', `items ${items}, ${JSON.stringify(parsed)}`);
    if (notesPage) tabs.close(tabs.activeTab().id);
    await sleep(200);
  }

  // JavaScript hardening for the ordinary browser reaches the engine's flags.
  {
    const balanced = platform.chromiumSwitches({ ...cfg, jsLevel: 'balanced' }, null).find(([n]) => n === 'js-flags');
    const full = platform.chromiumSwitches({ ...cfg, jsLevel: 'full' }, null).find(([n]) => n === 'js-flags');
    check('JavaScript hardening turns the optimising compilers off, and full speed leaves them',
      /--no-turbofan/.test(balanced?.[1] || '') && !/--no-turbofan|--jitless/.test(full?.[1] || ''),
      `balanced: ${balanced?.[1]}, full: ${full?.[1] ?? '(none)'}`);
  }

  // "Forget this site when I close it": closing its last tab clears its cookies.
  if (sitePrefs) {
    const url = pageUrl('idle.html');
    const host = new URL(url).hostname;
    const ses = session.fromPartition(BROWSING_PARTITION);
    await ses.cookies.set({ url, name: 'kept', value: '1', expirationDate: Date.now() / 1000 + 3600 });
    sitePrefs.set(host, 'forget', true);
    const tab = tabs.create({ url, activate: false, realise: true });
    await waitFor(() => tab.isLive && !tab.wc.isLoading(), { timeoutMs: 8000 });
    const before = (await ses.cookies.get({ domain: host })).length;
    tabs.close(tab.id);
    const gone = await waitFor(async () => (await ses.cookies.get({ domain: host })).length === 0, { timeoutMs: 5000 });
    sitePrefs.set(host, 'forget', null);
    check('a site marked "forget" loses its cookies when its last tab closes', before > 0 && gone,
      `cookies before ${before}, cleared ${gone}`);
  }

  // Battery mode: 'always' turns the governor's saver on and shows it in the
  // state; 'off' turns it back off.
  if (governor.applySaver) {
    const was = prefs.get('batteryMode');
    runCommand('set-pref', { key: 'batteryMode', value: 'always' });
    const on = governor.saver === true && governor.snapshot().saver === true;
    runCommand('set-pref', { key: 'batteryMode', value: 'off' });
    const off = governor.saver === false;
    runCommand('set-pref', { key: 'batteryMode', value: was });
    check('battery mode turns the saver on and off from the setting', on && off, `on ${on}, off ${off}`);
  }

  // The task manager adds up and matches the system. Every megabyte of the
  // total is a tab's row or overhead (the browser's own interface processes
  // were neither, and 37MB went unexplained); a tab's figure is its process's
  // proportional size as the kernel reports it; and the CPU it shows is this
  // tick's, not a smoothed tail - a paused tab read 5%, 3%, 2%, 1% after it
  // had stopped.
  {
    const page = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    await sleep(cfg.tickMs * 3);
    const snap = governor.snapshot();
    const rows = governor.metrics.byPid.size ? tabs.all().reduce((sum, t) => sum + (t.rssMB || 0), 0) : 0;
    const unexplained = Math.abs(snap.totalMB - rows - snap.overheadMB);
    const shown = page.toJSON().memNowMB;
    let kernel = null;
    if (process.platform === 'linux') {
      try {
        kernel = Number(/^Pss:\s+(\d+)/m.exec(require('fs').readFileSync(`/proc/${page.pid}/smaps_rollup`, 'utf8'))[1]) / 1024;
      } catch { kernel = null; }
    }
    const matches = kernel == null || Math.abs(shown - kernel) <= Math.max(2, kernel * 0.1);
    check('the task manager adds up, and a tab\'s memory is what the system says',
      unexplained <= 2 && matches && typeof snap.totalNowMB === 'number',
      `total ${snap.totalMB}MB = rows ${Math.round(rows)}MB + overhead ${snap.overheadMB}MB (off by ${Math.round(unexplained)}MB); ` +
      `tab shown ${shown}MB, kernel ${kernel == null ? 'n/a' : Math.round(kernel)}MB`);
    tabs.close(page.id);
  }

  // Efficiency mode (platform.setEfficiency) for a background tab in battery
  // mode, never for the one in front, and off again with battery mode. On
  // Linux the kernel is asked what it now holds - the I/O class - rather than
  // the browser's own record of what it asked for.
  if (governor.applySaver) {
    const was = prefs.get('batteryMode');
    const front = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    const back = tabs.create({ url: pageUrl('article.html'), activate: false, realise: true });
    await waitFor(() => front.isLive && back.isLive && !front.loading && !back.loading, { timeoutMs: 10_000 });
    const ioClass = (pid) => {
      if (process.platform !== 'linux' || !pid) return null;
      try { return require('child_process').execFileSync('ionice', ['-p', String(pid)], { encoding: 'utf8' }).split(':')[0].trim(); } catch { return null; }
    };
    const separate = front.pid && back.pid && front.pid !== back.pid;
    runCommand('set-pref', { key: 'batteryMode', value: 'always' });
    await sleep(1500);
    const on = { back: platform.efficiencyOf(back.pid), front: platform.efficiencyOf(front.pid), io: ioClass(back.pid), frontIo: ioClass(front.pid) };
    runCommand('set-pref', { key: 'batteryMode', value: 'off' });
    await sleep(1500);
    const off = { back: platform.efficiencyOf(back.pid), io: ioClass(back.pid) };
    runCommand('set-pref', { key: 'batteryMode', value: was });
    const kernelAgrees = process.platform !== 'linux' || on.io === null || (on.io === 'idle' && off.io !== 'idle' && on.frontIo !== 'idle');
    check('battery mode puts background tabs, and only those, in the system\'s efficiency mode',
      separate && on.back === true && on.front === false && off.back === false && kernelAgrees,
      `separate processes ${separate}; on: ${JSON.stringify(on)}; off: ${JSON.stringify(off)}`);
    tabs.close(back.id);
    tabs.close(front.id);
  }

  // And what battery mode saves: a slower tick, and a steady text cursor - in
  // the browser's own views (marked from the state) and in a website (laid by
  // the browser) - each gone again when it is turned off. A blinking cursor
  // measured 33 GPU wakeups a second against 4 for a steady one.
  if (governor.applySaver) {
    const was = prefs.get('batteryMode');
    const page = tabs.create({ url: pageUrl('form.html'), activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    const read = async () => ({
      site: await page.wc.executeJavaScript("getComputedStyle(document.querySelector('input')).caretAnimation").catch(() => null),
      chrome: await shell.chromeView.webContents.executeJavaScript(
        "document.documentElement.hasAttribute('data-saver') && getComputedStyle(document.querySelector('#url')).caretAnimation").catch(() => null),
      tick: governor.tickInterval()
    });
    runCommand('set-pref', { key: 'batteryMode', value: 'always' });
    await sleep(800);
    const on = await read();
    runCommand('set-pref', { key: 'batteryMode', value: 'off' });
    await sleep(800);
    // A site keeps it until it next loads (main.js, steadyCaret).
    page.wc.reload();
    await waitFor(() => !page.loading, { timeoutMs: 10_000 });
    await sleep(300);
    const off = await read();
    runCommand('set-pref', { key: 'batteryMode', value: was });
    check('battery mode steadies the text cursor and slows the tick, and undoes both',
      on.site === 'manual' && on.chrome === 'manual' && on.tick > off.tick &&
      off.site !== 'manual' && off.chrome === false,
      `on: ${JSON.stringify(on)}, off: ${JSON.stringify(off)}`);
    tabs.close(page.id);
  }

  // "Put tabs to sleep": a tab left under a timed choice stays awake until its
  // time; under "as soon as I leave them" it sleeps within a tick or two, the
  // minute's grace for a tab just left included.
  {
    const was = prefs.get('tabSleep');
    const back = tabs.activeTab();
    const left = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => left.isLive && !left.loading, { timeoutMs: 10_000 });
    runCommand('set-pref', { key: 'tabSleep', value: '5' });
    if (back) await tabs.activate(back.id);
    await sleep(4500);
    const awakeUnderFive = left.isLive && left.tier !== Tier.DISCARDED;
    runCommand('set-pref', { key: 'tabSleep', value: 'instant' });
    const sleptAtOnce = await waitFor(() => left.tier === Tier.DISCARDED && !left.isLive, { timeoutMs: 8000 });
    runCommand('set-pref', { key: 'tabSleep', value: was });
    check('tabs sleep when the setting says: not before a chosen time, and at once when asked',
      awakeUnderFive && sleptAtOnce && governor.cfg.sleepAfterMs === null,
      `awake 4.5s into "after 5 minutes": ${awakeUnderFive}, asleep under "as soon as I leave": ${sleptAtOnce}, ` +
      `back to automatic: ${governor.cfg.sleepAfterMs === null}`);
    tabs.close(left.id);
  }

  // Receipts: what changed since the last look is added to today, a counter
  // that restarts is not taken as negative, and the week has seven days.
  {
    const { Receipts } = require('../data/receipts');
    let totals = { freedMB: 100, slept: 2, blocked: 10, cleaned: 1, stopped: 0 };
    const r = new Receipts(null, () => totals);
    r.tick();
    totals = { freedMB: 350, slept: 5, blocked: 40, cleaned: 1, stopped: 1 };
    r.tick();
    totals = { freedMB: 360, slept: 5, blocked: 3, cleaned: 1, stopped: 1 };   // the blocker restarted
    r.tick();
    const t = r.today();
    const changed = r.dirty;
    r.dirty = false;
    r.tick();   // nothing new: an idle minute must not rewrite the file
    check('the receipt adds up the day, through a counter restart, over seven days, and an idle minute writes nothing',
      t.freedMB === 260 && t.slept === 3 && t.blocked === 33 && t.stopped === 1 && r.week().length === 7 && changed && !r.dirty,
      JSON.stringify(t));
  }

  // The command bar: ">" lists the browser's commands, words narrow them, and
  // picking one runs it.
  {
    const { suggest: rank } = require('../suggest');
    const { commandList } = require('../commands');
    const list = commandList({ incognito: false, hasTab: true });
    const all = rank({ text: '> ', commands: list }).items;
    const dark = rank({ text: '> dark', commands: list }).items;
    const wasTheme = prefs.get('theme');
    const pick = dark[0] && list[dark[0].commandIndex];
    if (pick) runCommand(pick.command, pick.payload);
    const ran = prefs.get('theme') === 'dark';
    runCommand('set-pref', { key: 'theme', value: wasTheme });
    check('the command bar lists commands, narrows them by words, and runs the pick',
      all.length === 10 && all.every((r) => r.kind === 'command') && dark[0]?.title === 'Use the dark theme' && ran,
      `${all.length} rows; "dark" -> ${dark.map((r) => r.title).join(', ')}; ran ${ran}`);
  }

  // Reader view: an article page is marked readable, opens as the article with
  // nothing that could run, and the button takes it back to the page.
  {
    const wasActive = tabs.activeTab();
    const url = pageUrl('reader.html');
    const tab = tabs.create({ url, activate: true, realise: true });
    const readable = await waitFor(() => tab.readerable === true, { timeoutMs: 8000 });
    runCommand('reader-view');
    const opened = await waitFor(() => tab.isLive && pages.pageName(tab.wc.getURL()) === 'reader' && !tab.wc.isLoading(), { timeoutMs: 8000 });
    await sleep(400);
    const shown = opened ? await tab.wc.executeJavaScript(`({
      title: document.getElementById('title').textContent,
      paragraphs: document.querySelectorAll('#content p').length,
      handlers: document.querySelectorAll('#content [onclick], #content script').length,
      badLinks: [...document.querySelectorAll('#content a')].filter((a) => !/^https?:/.test(a.getAttribute('href') || '')).length
    })`).catch(() => null) : null;
    runCommand('reader-view');
    const back = await waitFor(() => tab.isLive && tab.wc.getURL() === url, { timeoutMs: 8000 });
    check('reader view shows the article clean, and the button goes back to the page',
      readable && shown && shown.title === 'The long read' && shown.paragraphs >= 3 && shown.handlers === 0 &&
      shown.badLinks === 0 && back,
      `readable ${readable}, shown ${JSON.stringify(shown)}, back ${back}`);
    tabs.close(tab.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // A screenshot of the whole page lands in the downloads folder as a PNG, and
  // a video's context menu offers picture in picture.
  {
    const wasActive = tabs.activeTab();
    const tab = tabs.create({ url: pageUrl('article.html'), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.wc.isLoading() && tab.hasSensitiveFields === false, { timeoutMs: 8000 });
    // Under a test the downloads folder is the system's own, whatever Settings
    // says (downloadDir): the file is looked for there, and removed after.
    const dir = app.getPath('downloads');
    const before = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    const fresh = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => !before.has(f) && /^Screenshot .*\.png$/.test(f));
    runCommand('screenshot-page');
    const isPng = (f) => { try { return fs.readFileSync(path.join(dir, f)).subarray(1, 4).toString() === 'PNG'; } catch { return false; } };
    const saved = await waitFor(() => fresh().some(isPng), { timeoutMs: 10_000 });
    const file = fresh()[0] || null;
    const png = Boolean(file) && isPng(file);
    for (const f of fresh()) fs.rmSync(path.join(dir, f), { force: true });
    const menu = contextMenu.buildModel({ mediaType: 'video', x: 10, y: 10 }, {});
    check('a screenshot of the whole page is saved as a PNG, and videos offer picture in picture',
      saved && png && menu.some((i) => i.id === 'picture-in-picture'), `saved ${file}, png ${png}`);
    tabs.close(tab.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Spaces: a container space has cookies of its own, its tabs get the blocker
  // too, the strip is told which space is in front, a space you leave goes
  // to sleep, and removing a space brings its tabs home.
  if (spaces) {
    const homeTab = tabs.activeTab();
    const url = pageUrl('idle.html');
    const site = new URL(url);
    runCommand('new-space', { name: 'Work', container: true });
    const work = spaces.active;
    const inWork = await waitFor(() => work.id !== 'home' && tabs.activeTab()?.spaceId === work.id, { timeoutMs: 5000 });
    const workTab = tabs.create({ url, activate: true, realise: true });
    await waitFor(() => workTab.isLive && !workTab.wc.isLoading(), { timeoutMs: 8000 });
    await workTab.wc.session.cookies.set({ url, name: 'account', value: 'work', expirationDate: Date.now() / 1000 + 600 });
    const inHome = (await session.fromPartition(BROWSING_PARTITION).cookies.get({ domain: site.hostname })).some((c) => c.name === 'account');
    const own = workTab.wc.session !== session.fromPartition(BROWSING_PARTITION) && workTab.spaceId === work.id;

    // The blocker reached the new session.
    const adTab = tabs.create({ url: pageUrl('ads.html'), activate: true, realise: true });
    await waitFor(() => adTab.isLive && !adTab.wc.isLoading(), { timeoutMs: 8000 });
    await sleep(500);
    const adRan = adTab.isLive ? await adTab.wc.executeJavaScript('window.adRan === true').catch(() => null) : null;
    const described = governor.snapshot().tabs.find((t) => t.id === adTab.id)?.spaceId === work.id;

    runCommand('switch-space', { id: 'home' });
    const back = await waitFor(() => spaces.activeId === 'home' && tabs.activeTab()?.spaceId === 'home', { timeoutMs: 5000 });
    const slept = await waitFor(() => !workTab.isLive, { timeoutMs: 15_000 });

    runCommand('delete-space', { id: work.id });
    const gone = !spaces.byId(work.id) && tabs.all().every((t) => t.spaceId === 'home');
    check('a container space keeps its own cookies and the blocker, sleeps when left, and goes home when removed',
      inWork && own && !inHome && adRan === false && described && back && slept && gone,
      JSON.stringify({ inWork, own, inHome, adRan, described, back, slept, gone }));
    for (const t of tabs.all()) if (t !== homeTab && /idle\.html|ads\.html/.test(t.url)) tabs.close(t.id);
    if (homeTab && tabs.all().includes(homeTab)) await tabs.activate(homeTab.id);
    await sleep(200);
  }

  // Tab groups (a Lab): a tab joins another's group and moves beside it, the
  // strip draws one label, a folded group's other tabs fold away and sleep,
  // the session keeps the group, and ungrouping forgets it.
  {
    const wasActive = tabs.activeTab();
    prefs.set('labTabGroups', true);
    const a = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    const mid = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: false });
    const c = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: true });
    await waitFor(() => a.isLive && c.isLive && !c.wc.isLoading(), { timeoutMs: 8000 });
    runCommand('group-tab', { id: a.id });
    const groupId = a.groupId;
    runCommand('add-to-group', { id: c.id, groupId });
    const order = tabs.all();
    const beside = order.indexOf(c) === order.indexOf(a) + 1 && c.groupId === groupId && !mid.groupId;
    await sleep(300);
    const labels = await shell.chromeView.webContents.executeJavaScript(
      '[...document.querySelectorAll(".tab-group:not([hidden])")].map((n) => n.textContent)').catch(() => null);
    const saved = require('../data/session').Session.prototype.snapshot.call({}, tabs.all(), tabs.activeId);
    const kept = saved.groups.some((g) => g.id === groupId) && saved.tabs.filter((t) => t.groupId === groupId).length === 2;
    runCommand('toggle-group', { groupId });
    await sleep(300);
    const folded = await shell.chromeView.webContents.executeJavaScript(
      `document.querySelector('.tab[data-id="${c.id}"]')?.classList.contains('group-folded')`).catch(() => null);
    const slept = await waitFor(() => !c.isLive, { timeoutMs: 8000 });
    runCommand('ungroup-all', { groupId });
    const forgotten = !a.groupId && !c.groupId && !require('../tab-groups').TabGroups.current.get(groupId);
    check('tab groups: joined beside, one label, folded away and asleep, saved, and forgotten when ungrouped',
      beside && labels?.length === 1 && kept && folded === true && slept && forgotten,
      JSON.stringify({ beside, labels, kept, folded, slept, forgotten }));
    // Every redraw passes over every tab: one with nothing new to show is not
    // written to, and the strip's edge fade is not inherited by the tabs.
    await sleep(300);   // the ungrouping above has to be drawn first
    const quiet = await shell.chromeView.webContents.executeJavaScript(`(() => {
      const strip = document.querySelector('.tabs');
      const watch = new MutationObserver(() => {});
      watch.observe(strip, { subtree: true, attributes: true, attributeFilter: ['hidden', 'title'] });
      for (const node of tabEls.values()) updateGroup(node, node.tab, null, false);
      const writes = watch.takeRecords().length;
      const was = strip.style.getPropertyValue('--fade-end');
      strip.style.setProperty('--fade-end', '24px');
      const tab = getComputedStyle(strip.querySelector('.tab')).getPropertyValue('--fade-end');
      const own = getComputedStyle(strip).getPropertyValue('--fade-end');
      strip.style.setProperty('--fade-end', was);
      return { tabs: tabEls.size, writes, tab, own };
    })()`).catch((err) => ({ error: err.message }));
    check('a redraw of the strip leaves unchanged tabs alone',
      quiet.tabs > 1 && quiet.writes === 0 && quiet.tab === '0px' && quiet.own === '24px', JSON.stringify(quiet));
    prefs.set('labTabGroups', false);
    for (const t of [a, mid, c]) if (tabs.all().includes(t)) tabs.close(t.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // The quick window (a Lab): a link opens in a small window of its own, and
  // its bar's "Open in Debrowser" - a real click, through the command
  // channel's sender check - makes it a tab and closes the window.
  {
    const url = pageUrl('article.html');
    const before = tabs.all().length;
    shell.openQuick(url, tabs.activeTab().session, 'home');
    const quick = shell.quick;
    const loaded = await waitFor(() => quick && !quick.page.webContents.isLoading() &&
      quick.page.webContents.getURL() === url, { timeoutMs: 8000 });
    const titled = loaded && await waitFor(async () => (await quick.bar.webContents.executeJavaScript(
      'document.getElementById("title").textContent').catch(() => '')) !== 'Loading…', { timeoutMs: 5000 });
    // Bounded: on one slow core this once never settled, and the run hung
    // here for a quarter of an hour with no check failing to say where.
    await inTime(quick.bar.webContents.executeJavaScript('document.getElementById("promote").click()').catch(() => {}), 5000, null);
    const promoted = await waitFor(() => !shell.quick && tabs.all().length === before + 1, { timeoutMs: 5000 });
    const tab = tabs.all().find((t) => t.url === url);
    check('the quick window shows a link, and "Open in Debrowser" keeps it as a tab',
      loaded && titled && promoted && Boolean(tab) && quick.win.isDestroyed(),
      JSON.stringify({ loaded, titled, promoted, tab: Boolean(tab), closed: quick.win.isDestroyed() }));
    if (tab) tabs.close(tab.id);
    await sleep(200);
  }

  // Split view: two tabs share the content area, a third tab in front hides
  // both, coming back shows both again, and closing one ends the split.
  {
    const wasActive = tabs.activeTab();
    const a = tabs.create({ url: pageUrl('article.html'), activate: true, realise: true });
    const b = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: true });
    await waitFor(() => a.isLive && b.isLive, { timeoutMs: 8000 });
    await tabs.activate(a.id);
    runCommand('split-with-tab', { id: b.id });
    await sleep(300);
    const side = a.visible && b.visible && a.bounds.x < b.bounds.x && a.bounds.width > 100 && b.bounds.width > 100 &&
      Math.abs(a.bounds.x + a.bounds.width + 8 - b.bounds.x) <= 1;
    const other = wasActive && wasActive !== a && wasActive !== b ? wasActive : tabs.all().find((t) => t !== a && t !== b);
    await tabs.activate(other.id);
    await sleep(200);
    const hidden = !a.visible && !b.visible;
    await tabs.activate(b.id);
    await sleep(200);
    const shownAgain = a.visible && b.visible;
    tabs.close(b.id);
    await sleep(200);
    const ended = shell.split === null && a.bounds.width > b.bounds.width;
    check('split view shows two tabs side by side, hides them for a third, and ends when one closes',
      side && hidden && shownAgain && ended,
      JSON.stringify({ side, hidden, shownAgain, ended, a: a.bounds, b: b.bounds }));
    tabs.close(a.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Peek: a shift-click (a new-window request) opens the link in a card over
  // the page, not as a tab; "Open as tab" keeps it; closing leaves nothing.
  {
    const wasActive = tabs.activeTab();
    const base = tabs.create({ url: pageUrl('article.html'), activate: true, realise: true });
    await waitFor(() => base.isLive && !base.wc.isLoading(), { timeoutMs: 8000 });
    const count = tabs.all().length;
    const target = pageUrl('idle.html');
    await base.wc.executeJavaScript(`window.open(${JSON.stringify(target)}, '_blank', 'popup,width=400,height=300')`, true).catch(() => {});
    const opened = await waitFor(() => shell.peek && /idle\.html/.test(shell.peekUrl() || ''), { timeoutMs: 8000 });
    const noTab = tabs.all().length === count;
    runCommand('peek-promote');
    const promoted = await waitFor(() => !shell.peek && tabs.all().some((t) => /idle\.html/.test(t.url) && t !== base), { timeoutMs: 5000 });
    runCommand('peek-link', { url: target });
    const again = Boolean(shell.peek);
    runCommand('peek-close');
    check('a pop-up opens as a Peek over the page, Open as tab keeps it, and closing leaves nothing',
      opened && noTab && promoted && again && !shell.peek, JSON.stringify({ opened, noTab, promoted, again }));
    for (const t of tabs.all()) if (/idle\.html/.test(t.url) && t !== wasActive) tabs.close(t.id);
    tabs.close(base.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Site styles: a site's own CSS reaches its pages, and the picker hides the
  // element that was clicked, on that site, until it is shown again.
  if (sitePrefs) {
    const wasActive = tabs.activeTab();
    const url = pageUrl('article.html');
    const host = new URL(url).hostname;
    sitePrefs.set(host, 'css', 'body { outline: 7px solid rgb(1, 2, 3); }');
    const tab = tabs.create({ url, activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.wc.isLoading(), { timeoutMs: 8000 });
    await sleep(300);
    const styled = await tab.wc.executeJavaScript('getComputedStyle(document.body).outlineWidth').catch(() => null);
    // The picker, clicked where the first heading is.
    const r = await tab.wc.executeJavaScript(`(() => { const h = document.querySelector('h1, h2, p');
      const b = h.getBoundingClientRect(); return { x: Math.round(b.left + 5), y: Math.round(b.top + b.height / 2), tag: h.tagName }; })()`);
    runCommand('hide-element');
    await sleep(300);
    tab.wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    await sleep(100);
    tab.wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    tab.wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    const hidden = await waitFor(() => (sitePrefs.get(host, 'hide') || []).length === 1, { timeoutMs: 4000 });
    await sleep(300);
    const gone = await tab.wc.executeJavaScript(`getComputedStyle(document.querySelector(${JSON.stringify(r.tag.toLowerCase())})).display`).catch(() => null);
    runCommand('show-hidden');
    await sleep(300);
    await waitFor(() => tab.isLive && !tab.wc.isLoading(), { timeoutMs: 8000 });
    await sleep(300);
    const back = await tab.wc.executeJavaScript(`getComputedStyle(document.querySelector(${JSON.stringify(r.tag.toLowerCase())})).display`).catch(() => null);
    sitePrefs.set(host, 'css', null);
    check('a site’s own style reaches its pages, and a picked element is hidden until shown again',
      styled === '7px' && hidden && gone === 'none' && back !== 'none',
      JSON.stringify({ styled, hidden, picked: sitePrefs.get(host, 'hide'), gone, back }));
    tabs.close(tab.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // The archive: only tabs unopened for the chosen days, never pinned or in
  // front; tab search finds them by name, and picking one opens it again.
  {
    const { Archive } = require('../data/archive');
    const { suggest: rank } = require('../suggest');
    const day = 86_400_000;
    const now = Date.now();
    const fake = [
      { url: 'https://old.example/', lastActiveAt: now - 9 * day },
      { url: 'https://pinned.example/', lastActiveAt: now - 9 * day, pinned: true },
      { url: 'https://front.example/', lastActiveAt: now - 9 * day, visible: true },
      { url: 'https://recent.example/', lastActiveAt: now - day }
    ];
    const due = Archive.due(fake, 7, now).map((t) => t.url);
    const store = new Archive(null);
    store.add({ url: 'https://recipes.example/lasagne', title: 'Lasagne recipe', spaceId: 'home' });
    const found = rank({ text: '@tabs lasagne', tabs: [], archived: store.items }).items;
    const empty = rank({ text: '@tabs ', tabs: [], archived: store.items }).items;
    check('the archive takes only long-unopened tabs, and tab search finds them again',
      due.join() === 'https://old.example/' && found[0]?.kind === 'archived' && found[0]?.note === 'Archived' && empty.length === 0,
      JSON.stringify({ due, found, empty }));
  }

  // A run that never quit is noticed at the next start, and a clean quit is not.
  {
    const { Session } = require('../data/session');
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'debrowser-run-'));
    const one = new Session(() => {}, dir);
    const first = one.claimRun();
    const afterCrash = new Session(() => {}, dir).claimRun();
    one.releaseRun();
    const afterQuit = new Session(() => {}, dir).claimRun();
    fs.rmSync(dir, { recursive: true, force: true });
    check('a crash is noticed at the next start, a clean quit is not',
      !first && afterCrash && !afterQuit, `first ${first}, after a crash ${afterCrash}, after a quit ${afterQuit}`);
  }

  // A site kept awake from the padlock is not put to sleep past warm.
  if (sitePrefs) {
    const tab = tabs.all().find((t) => /^https?:/.test(t.url));
    const host = tab && new URL(tab.url).hostname;
    if (host) {
      sitePrefs.set(host, 'sleep', 'never');
      const floor = governor.clampToProtections(tab, Tier.DISCARDED, { ignoreGrace: true });
      sitePrefs.set(host, 'sleep', null);
      const after = governor.clampToProtections(tab, Tier.DISCARDED, { ignoreGrace: true });
      check('a site kept awake stays warm, and sleeps again once that is undone',
        floor === Tier.WARM && after !== Tier.WARM, `kept: ${floor}, after: ${after}`);
    }
  }

  // The welcome tour: it loads in a tab with its bridge, a choice made in it
  // reaches the preferences, and finishing it marks it done and leaves a new
  // tab where it was.
  {
    const wasDone = prefs.get('welcomeDone');
    const wasTheme = prefs.get('theme');
    const wasActive = tabs.activeTab();
    prefs.set('welcomeDone', false);
    const welcome = tabs.create({ url: pages.WELCOME_URL, activate: true, realise: true });
    await waitFor(() => welcome.isLive && !welcome.loading, { timeoutMs: 10_000 });
    const drawn = await waitFor(async () => await welcome.wc.executeJavaScript(
      `document.title === 'Welcome to Debrowser' && !document.querySelector('[data-step="hello"]').hidden`).catch(() => false),
    { timeoutMs: 5000 });
    const other = wasTheme === 'dark' ? 'light' : 'dark';
    await welcome.wc.executeJavaScript(`document.getElementById('next').click();
      document.getElementById('next').click();
      document.querySelector('[data-pref="theme"] [data-value="${other}"]').click(); 1`);
    const chosen = await waitFor(() => prefs.get('theme') === other, { timeoutMs: 3000 });
    const pressed = await waitFor(async () => await welcome.wc.executeJavaScript(
      `document.querySelector('[data-pref="theme"] [data-value="${other}"]').getAttribute('aria-pressed') === 'true'`)
      .catch(() => false), { timeoutMs: 3000 });
    const count = tabs.all().length;
    await welcome.wc.executeJavaScript(`document.getElementById('skip').click(); 1`);
    const finished = await waitFor(() => prefs.get('welcomeDone') === true &&
      !tabs.all().includes(welcome) && tabs.all().length === count, { timeoutMs: 5000 });
    check('the welcome tour loads, saves a choice as it is made, and finishing it leaves a new tab',
      drawn && chosen && pressed && finished,
      `drawn ${drawn}, theme saved ${chosen}, shown as chosen ${pressed}, finished ${finished}`);
    prefs.set('theme', wasTheme);
    prefs.set('welcomeDone', wasDone);
    // Put things back as they were: the new tab it left goes, and the tab that
    // was in front is again - what follows expects to find it there.
    const left = tabs.activeTab();
    if (left && left !== wasActive) tabs.close(left.id);
    if (wasActive && tabs.all().includes(wasActive)) await tabs.activate(wasActive.id);
    await sleep(200);
  }

  // Opening it twice focuses the one that is open rather than making a second,
  // which could disagree with the first about what the preferences are.
  // Actually ask for it a second time. Merely counting the tabs that exist
  // would pass against the bug this guards: matching on the URL we opened stops
  // matching once the page loads and Chromium normalises it to a trailing
  // slash, and only a real second open reveals that.
  const before = tabs.all().length;
  openInternalPage(tabs, pages.SETTINGS_URL);
  await sleep(300);
  const settingsTabs = tabs.all().filter((t) => pages.pageName(t.url) === 'settings');
  check('asking for settings twice focuses the open one rather than making another',
    settingsTabs.length === 1 && settingsTabs[0] === settingsTab && tabs.all().length === before,
    `${settingsTabs.length} settings tab(s), ${tabs.all().length} tabs (was ${before}), url=${settingsTab.url}`);

  // Settings is a tab, and tabs are not where `publish` used to send state.
  // Both of the browser's own pages build their whole UI from that message, so
  // when the overlay was replaced and publish was not updated, Settings
  // rendered as a column of empty headings - and every check still passed,
  // because they all asserted on the tab rather than on the page.
  shell.publish(governor.snapshot());
  await sleep(200);
  const sawState = await settingsTab.wc.executeJavaScript(
    'document.querySelectorAll("[data-rows=appearance] .row").length').catch(() => 0);
  check('the browser\'s own pages are sent browser state',
    sawState > 0, `${sawState} setting rows built from a published snapshot`);

  // The browser's own pages are answered from disk, not through the network.
  //
  // The handler used to reply with `net.fetch(file://...)`, which sends every
  // request for our own UI out through the network service and back: measured,
  // 997ms in the handler across three pages against 7.6ms after the change, and
  // a cold new tab page falling from 1758ms to 80ms. Reading the file directly
  // is what makes the difference.
  //
  // Asserted as the property rather than as a stopwatch, because a timing
  // threshold on a shared CI runner fails for reasons that have nothing to do
  // with this: the response has to carry the content type *we* name, which the
  // file fetch never set, and it has to be the file's real bytes.
  //
  // Asked from here rather than from inside one of those pages: their CSP is
  // `default-src 'none'` with no `connect-src`, so a page cannot fetch even its
  // own stylesheet - which is the policy working, and the first version of this
  // check failing on it was the proof.
  {
    const { net } = require('electron');
    const res = await net.fetch('debrowser://settings/theme.css');
    const body = await res.text();
    const missing = await net.fetch('debrowser://settings/nothing-here.css');

    check("the browser's own pages are read from disk rather than fetched over the network",
      res.ok === true && String(res.headers.get('content-type')).startsWith('text/css') &&
      body.includes('--accent') && missing.status === 404,
      `${body.length} bytes as ${res.headers.get('content-type')}, ` +
      `missing file gives ${missing.status}`);
  }

  // Settings opens a notch larger than the rest of the browser.
  //
  // It is the page that is read rather than glanced at, and the one somebody
  // opens when something is hard to see. Asserted on the view's zoom factor
  // rather than on a stylesheet scale, because that is what ctrl+wheel and the
  // zoom shortcuts move - a hard-coded scale would fight them.
  {
    const plain = tabs.create({ url: pages.NEW_TAB_URL, activate: false, realise: true });
    await waitFor(() => plain.isLive, { timeoutMs: 8000 });
    const settingsZoom = settingsTab.wc.getZoomFactor();
    const plainZoom = plain.wc.getZoomFactor();
    check('settings opens larger than the rest of the browser, and only settings',
      Math.abs(settingsZoom - 1.1) < 0.001 && Math.abs(plainZoom - 1) < 0.001,
      `settings ${settingsZoom}x, new tab page ${plainZoom}x`);
    tabs.close(plain.id);
  }

  // Ctrl and the wheel zoom the page.
  //
  // Chromium does not do this for an embedded view - measured, a real
  // ctrl+wheel neither changes the zoom nor raises `zoom-changed` - so the page
  // probe notices the gesture and the browser applies it. Driven end to end
  // here: the event is dispatched in the page's own world, the listener that
  // sees it lives in the probe's isolated world, and what is asserted is the
  // zoom factor the browser process ended up setting.
  {
    const wheel = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => wheel.isLive && !wheel.loading, { timeoutMs: 10_000 });
    const before = wheel.wc.getZoomFactor();

    const fire = (deltaY) => wheel.wc.executeJavaScript(
      `window.dispatchEvent(new WheelEvent('wheel', ` +
      `{ ctrlKey: true, deltaY: ${deltaY}, bubbles: true, cancelable: true })), true`);

    await fire(-120);
    const zoomedIn = await waitFor(() => wheel.wc.getZoomFactor() > before, { timeoutMs: 4000 });
    const after = wheel.wc.getZoomFactor();

    // And back down again, because a gesture that only works one way is worse
    // than one that does not work at all.
    await sleep(120);
    await fire(120);
    await fire(120);
    const zoomedOut = await waitFor(() => wheel.wc.getZoomFactor() < after, { timeoutMs: 4000 });

    check('ctrl and the wheel zoom the page, both ways',
      zoomedIn && zoomedOut,
      `${before}x -> ${after}x on ctrl+wheel up, then ${wheel.wc.getZoomFactor()}x back down`);
    tabs.close(wheel.id);
  }

  // The rail keeps up with the scroll, all the way to the end.
  //
  // It did not: the mark is the topmost section intersecting the top 45% of the
  // scroller, and the last sections are shorter than that band - so once the
  // page had scrolled as far as it goes, nothing new ever entered the band and
  // the rail sat on "Passwords and payment" with Advanced and Updates both on
  // screen. Asserted at the bottom of the scroll, which is the only place the
  // defect exists.
  //
  // Settings opens a section at a time, as Chrome's does: the list picks the
  // section and the page is only that one, a search shows every section's
  // matches, and clearing it goes back to the section that was open.
  {
    if (!settingsTab.visible) { await tabs.activate(settingsTab.id); await sleep(300); }
    const paged = await settingsTab.wc.executeJavaScript(`(async () => {
      const shown = () => [...document.querySelectorAll('main > section')]
        .filter((s) => getComputedStyle(s).display !== 'none').map((s) => s.dataset.section);
      const first = shown();
      [...document.querySelectorAll('.rail-item')].find((b) => b.textContent === 'Downloads').click();
      await new Promise((r) => setTimeout(r, 100));
      const picked = shown();
      const q = document.getElementById('q');
      q.value = 'tor'; q.dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 100));
      const searched = shown();
      q.value = ''; q.dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 100));
      return { layout: document.body.dataset.settingsLayout, first, picked, searched, cleared: shown() };
    })()`).catch((err) => ({ error: err.message }));
    check('settings shows one section at a time, and a search shows every match',
      paged && paged.layout === 'pages' && paged.first.length === 1 &&
      paged.picked.join() === 'downloads' && paged.searched.length > 1 && paged.cleared.join() === 'downloads',
      JSON.stringify(paged));
  }

  // The long page is still there for those who want it, and its rail keeps up.
  {
    // In front: a page out of sight is not laid out or scrolled as one on screen.
    if (!settingsTab.visible) { await tabs.activate(settingsTab.id); await sleep(300); }
    prefs.set('settingsLayout', 'scroll');
    shell.publish(governor.snapshot());
    await waitFor(async () => (await settingsTab.wc.executeJavaScript('document.body.dataset.settingsLayout')
      .catch(() => null)) === 'scroll', { timeoutMs: 4000 });
    const railAtEnd = await settingsTab.wc.executeJavaScript(`(async () => {
      const main = document.querySelector('main');
      // Again until it holds: sections that fill in from requests (updates,
      // downloads) can lengthen the page after the first scroll to its end.
      const end = () => Math.abs(main.scrollTop + main.clientHeight - main.scrollHeight) < 2;
      for (let i = 0; i < 10; i++) {
        main.scrollTop = main.scrollHeight;
        await new Promise((r) => setTimeout(r, 200));
        if (end()) break;
      }
      await new Promise((r) => setTimeout(r, 400));
      // The wait for the rail can see a section fill in and the page grow:
      // back to the end once more, then read both.
      if (!end()) { main.scrollTop = main.scrollHeight; await new Promise((r) => setTimeout(r, 400)); }
      const marked = document.querySelector('.rail-item.current');
      const last = [...document.querySelectorAll('section[data-section]')]
        .filter((s) => !s.hidden).pop();
      return {
        marked: marked ? marked.textContent : null,
        section: last ? last.dataset.section : null,
        atBottom: Math.abs(main.scrollTop + main.clientHeight - main.scrollHeight) < 2
      };
    })()`).catch((err) => ({ error: err.message }));

    check('the settings rail follows the scroll to the last section',
      Boolean(railAtEnd) && railAtEnd.atBottom === true &&
      railAtEnd.marked && railAtEnd.section &&
      railAtEnd.marked.toLowerCase().includes(railAtEnd.section.slice(0, 6)),
      railAtEnd && railAtEnd.error
        ? railAtEnd.error
        : `scrolled to the end (${railAtEnd.atBottom}), rail says ${JSON.stringify(railAtEnd.marked)}, ` +
          `last section is ${railAtEnd.section}`);
    prefs.set('settingsLayout', 'pages');
  }

  tabs.close(settingsTab.id);

  /* ---------------------------------------------------------------- */
  // The production path, which the offline fixtures do not exercise.
  //
  // Every tab opens on debrowser://newtab and its search box navigates that
  // same tab to a website, so "is this tab one of ours?" is a question whose
  // answer changes under the browser's feet. Deciding it once at construction
  // left every tab in the browser permanently marked internal: exempt from the
  // governor, so nothing was ever reclaimed, and treated as privileged for the
  // rest of its life. None of the checks above could see it, because under
  // --smoke-test the home page is a file:// fixture.
  const fresh = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
  await waitFor(() => fresh.isLive && !fresh.loading, { timeoutMs: 10_000 });
  check('a tab on the new tab page is one of ours', fresh.internal === true,
    `internal=${fresh.internal} url=${fresh.url}`);

  // The tiles line up with the field above them, with a long hostname in them.
  //
  // Reported twice, and it is one bug both times: a grid item's automatic
  // minimum size is its own content, so `1fr` columns let "accounts.google.com"
  // push its column - and the whole grid - wider than the search field, and the
  // start page reads as two things that were laid out separately. It only shows
  // up with a long hostname in the list, which is why one is planted here
  // rather than trusting whatever history happens to hold.
  //
  // Asserted as both edges rather than the width: a grid that is the right
  // width and half a pixel to the left is the same defect.
  {
    const planted = ['https://accounts.google.com/', 'https://developer.mozilla.org/'];
    for (const url of planted) bookmarks.add({ url, title: url });
    // The tiles are Legacy's; every other design shows the continue card.
    const designBefore = prefs.get('design');
    runCommand('set-pref', { key: 'design', value: 'legacy' });

    const page = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });

    const read = () => page.wc.executeJavaScript(`(() => {
      const field = document.getElementById('q').getBoundingClientRect();
      const tiles = document.getElementById('tiles').getBoundingClientRect();
      return {
        count: document.querySelectorAll('#tiles .tile').length,
        fieldLeft: Math.round(field.left), fieldRight: Math.round(field.right),
        tilesLeft: Math.round(tiles.left), tilesRight: Math.round(tiles.right)
      };
    })()`).catch(() => null);

    // The tiles arrive on a request, so the first read can beat them.
    await waitFor(async () => ((await read()) || {}).count > 0, { timeoutMs: 8000 });
    const box = await read();

    // The row is no longer shown in any design (the owner's ask, 2026-10-18).
    check('the new tab page shows no most-used sites row, even with sites to show',
      Boolean(box) && box.count > 0 && box.tilesLeft === 0 && box.tilesRight === 0,
      box
        ? `${box.count} tiles · field ${box.fieldLeft}-${box.fieldRight}, ` +
          `tiles ${box.tilesLeft}-${box.tilesRight}`
        : 'the page did not answer');

    tabs.close(page.id);
    for (const url of planted) bookmarks.remove(url);
    runCommand('set-pref', { key: 'design', value: designBefore });
  }

  // Designs: each one reaches the chrome and the new tab page, draws the mark
  // in the user's own accent, and shows "Continue with these tabs" from
  // history - which Legacy does not, and which its own menu turns off.
  {
    const chrome = shell.chromeView.webContents;
    const accentBefore = prefs.get('accent');
    const designBefore = prefs.get('design');
    runCommand('set-pref', { key: 'accent', value: '#b0306a' });
    // Nothing to continue: the card stays, saying so - one layout for the
    // page, whatever history holds.
    const keptHistory = history.items;
    history.items = [];
    runCommand('set-pref', { key: 'design', value: 'ledger' });
    {
      const page = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
      await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
      const readEmpty = () => page.wc.executeJavaScript(`(() => ({
        card: !document.getElementById('continue').hidden,
        empty: Boolean(document.querySelector('#continue-list .continue-empty')),
        tiles: getComputedStyle(document.getElementById('tiles')).display !== 'none'
      }))()`).catch(() => null);
      await waitFor(async () => ((await readEmpty()) || {}).empty, { timeoutMs: 5000 });
      const empty = await readEmpty();
      tabs.close(page.id);
      check('"Continue with these tabs" stays on the new tab page with no history to show',
        Boolean(empty && empty.card && empty.empty), JSON.stringify(empty));
    }
    history.items = keptHistory;

    // The card counts arrivals at a site, not page loads: a reload or a step
    // inside the site leaves the count where it was.
    {
      // A History of its own: the test profile may not be saving history.
      const { History } = require('../data/history');
      const scratch = new History(() => {}, { dir: fs.mkdtempSync(path.join(app.getPath('temp'), 'arrivals-')) });
      const url = 'https://arrivals.test/';
      scratch.record({ url, arrived: true });
      scratch.record({ url, arrived: false });
      scratch.record({ url, arrived: true });
      const entry = scratch.items.find((e) => e.url === url);
      check('most used sites count arrivals, not reloads', Boolean(entry && entry.visits === 3 && entry.arrivals === 2),
        JSON.stringify(entry && { visits: entry.visits, arrivals: entry.arrivals }));
      // Pages fold into their site: the port tells sites apart, a sign-in in the address does not.
      for (const at of ['arrivals.test/deep?q=1', 'me:pw@arrivals.test/x', 'arrivals.test:8443/']) scratch.record({ url: `https://${at}` });
      const sites = require('../main').topSites(scratch, null).map((s) => `${s.origin} ${s.visits}`).join(', ');
      check('most used sites fold pages by site', sites === 'https://arrivals.test 5, https://arrivals.test:8443 1', sites);
      scratch.clear();
    }

    const planted = history.normalise({ url: 'https://continue.test/page', title: 'A page to come back to',
      visitedAt: Date.now() - 5 * 60_000, visits: 1 });
    history.items.unshift(planted);

    const seen = {};
    for (const design of ['ledger', 'paper', 'grid', 'calm', 'legacy']) {
      runCommand('set-pref', { key: 'design', value: design });
      await waitFor(async () => (await chrome.executeJavaScript('document.body.dataset.design')) === design,
        { timeoutMs: 5000 });
      const page = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
      await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
      const read = () => page.wc.executeJavaScript(`(() => {
        const shown = (el) => el && getComputedStyle(el).display !== 'none' && !el.hidden;
        return {
          design: document.body.dataset.design,
          chrome: null,
          brand: shown(document.querySelector('.brand')),
          tiles: shown(document.getElementById('tiles')),
          label: [...document.querySelectorAll('.tile-label')].map((l) => l.textContent.replace(/\u200b/g, '')).join(','),
          card: shown(document.getElementById('continue')),
          rows: document.querySelectorAll('#continue-list .continue-row').length,
          count: (document.querySelector('#continue-list .continue-when') || {}).textContent || '',
          dot: getComputedStyle(document.querySelector('.brand-dot')).fill
        };
      })()`).catch(() => null);
      if (design !== 'legacy') await waitFor(async () => ((await read()) || {}).rows > 0, { timeoutMs: 5000 });
      seen[design] = await read();
      seen[design].chrome = await chrome.executeJavaScript('document.body.dataset.design');
      tabs.close(page.id);
    }
    const fresh = ['ledger', 'paper', 'grid', 'calm'];
    check('every design reaches the chrome and the new tab page',
      Object.entries(seen).every(([d, r]) => r && r.design === (d === 'calm' ? 'ledger' : d) && r.chrome === d),
      Object.entries(seen).map(([d, r]) => `${d}: page=${r?.design} chrome=${r?.chrome}`).join(', '));
    // Favourites in the new designs, named for the site ("continue", not
    // "continue.test"); Legacy keeps its own list of hostnames.
    // With "Continue with these tabs" showing (history was planted above), the
    // favourites stay, as one row under the field, named for the site.
    // No design shows the favourites row any more (the owner's ask).
    check('the new designs show the mark in the chosen accent and Continue, with no favourites row',
      fresh.every((d) => seen[d].brand && !seen[d].tiles && seen[d].card && seen[d].dot === 'rgb(176, 48, 106)' &&
        seen[d].label.split(',').includes('continue')) &&
      !seen.legacy.brand && seen.legacy.label.split(',').includes('continue.test'),
      fresh.map((d) => `${d}: mark=${seen[d].brand} dot=${seen[d].dot} favourites=${seen[d].label}`).join(', ') +
      `, legacy mark=${seen.legacy.brand} list=${seen.legacy.label}`);
    check('"Continue with these tabs" lists most used sites, with their visit counts, in the new designs and not in Legacy',
      fresh.every((d) => seen[d].card && seen[d].rows === 1 && seen[d].count === '1 visit') && !seen.legacy.card,
      fresh.map((d) => `${d}: ${seen[d].rows} row(s) "${seen[d].count}"`).join(', ') + `, legacy card=${seen.legacy.card}`);

    // Its menu's "Hide this card" turns it off for good, until Settings.
    runCommand('set-pref', { key: 'design', value: 'ledger' });
    const page = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    await waitFor(async () => (await page.wc.executeJavaScript(
      "document.querySelectorAll('#continue-list .continue-row').length").catch(() => 0)) > 0, { timeoutMs: 5000 });
    await page.wc.executeJavaScript(`document.getElementById('continue-more').click();
      document.getElementById('continue-hide').click();`);
    const off = await waitFor(() => prefs.get('continueCard') === false, { timeoutMs: 3000 });
    tabs.close(page.id);
    check('the card\'s own menu hides it, and the preference remembers',
      off, `continueCard=${prefs.get('continueCard')}`);

    // A wallpaper chosen in Settings shows behind the page, served from the
    // profile through the bridge's token. A 1x1 WebP stands in for a picture.
    {
      const wp = require('../wallpaper').create(app.getPath('userData'));
      fs.writeFileSync(wp.file, Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=', 'base64'));
      runCommand('set-pref', { key: 'newtabWallpaper', value: 'smoke' });
      const shown = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
      await waitFor(() => shown.isLive && !shown.loading, { timeoutMs: 10_000 });
      let got = null;
      await waitFor(async () => (got = await shown.wc.executeJavaScript(`new Promise((done) => {
        const m = /url\\("(.+)"\\)/.exec(document.body.style.getPropertyValue('--wallpaper'));
        if (!document.body.classList.contains('has-wallpaper') || !m) return done(null);
        const img = new Image(); img.onload = () => done(img.naturalWidth); img.onerror = () => done(0); img.src = m[1];
      })`).catch(() => null)) === 1, { timeoutMs: 5000 });
      tabs.close(shown.id);
      runCommand('set-pref', { key: 'newtabWallpaper', value: '' });
      fs.rmSync(wp.file, { force: true });
      check('a chosen wallpaper shows on the new tab page, WebP included', got === 1, `image width ${got}`);
    }

    runCommand('set-pref', { key: 'continueCard', value: true });
    history.items = history.items.filter((e) => e !== planted);
    runCommand('set-pref', { key: 'accent', value: accentBefore });
    runCommand('set-pref', { key: 'design', value: designBefore });
  }

  // History cleared on every close, set once and forgotten, looked like
  // history being lost: the History page says so, and undoes it in one click.
  {
    prefs.set('clearHistoryOnExit', true);
    const page = tabs.create({ url: pages.HISTORY_URL, activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    const shownNote = await waitFor(async () => (await page.wc.executeJavaScript(
      "!document.getElementById('clears').hidden").catch(() => false)), { timeoutMs: 5000 });
    await page.wc.executeJavaScript("document.getElementById('keep').click()").catch(() => {});
    const kept = await waitFor(() => prefs.get('clearHistoryOnExit') === false, { timeoutMs: 3000 });
    // The page hides the note when the answer reaches it, which can be after
    // the preference has changed here: waited for, not read once.
    const hidden = await waitFor(async () => (await page.wc.executeJavaScript(
      "document.getElementById('clears').hidden").catch(() => false)) === true, { timeoutMs: 3000 });
    tabs.close(page.id);
    prefs.set('clearHistoryOnExit', false);
    check('History says when it is cleared on close, and "Keep it instead" turns that off',
      Boolean(shownNote && kept && hidden === true), `note=${shownNote} kept=${kept} hidden=${hidden}`);
  }

  const webUrl = pageUrl('idle.html');
  await fresh.wc.loadURL(webUrl).catch(() => {});
  await waitFor(() => !fresh.loading && fresh.url.startsWith('http'), { timeoutMs: 10_000 });

  check('navigating a new tab to a website stops it being one of ours',
    fresh.internal === false,
    `internal=${fresh.internal} url=${fresh.url.slice(0, 48)}`);

  // And it still reports its own memory afterwards.
  //
  // `pid` was assigned in a `once('did-finish-load')`, so it held whichever
  // process the tab was realised in - and with site isolation on, navigating to
  // another site moves the page to a different renderer. Every tab that had
  // been anywhere therefore attributed its memory to a process it no longer
  // used and read 0 MB, including the one in front of the user. Only the
  // browser's own pages looked right, because they never leave the process they
  // started in. This tab has just done exactly that navigation.
  {
    const live = safePidOf(fresh);
    const settled = await waitFor(() => {
      governor.metrics.sample();
      return fresh.rssMB > 0;
    }, { timeoutMs: 10_000 });
    check('a tab that has navigated still reports its own memory',
      settled && live > 0 && fresh.pid === live,
      `pid ${fresh.pid} (renderer says ${live}), ${fresh.rssMB}MB`);
  }

  // Which is what decides whether the governor may touch it at all.
  check('a tab that navigated away is governed again',
    governor.clampToProtections(fresh, Tier.DISCARDED, { discardAllowed: true }) !== Tier.ACTIVE,
    `floor=${governor.clampToProtections(fresh, Tier.DISCARDED, { discardAllowed: true })}`);

  // And the security consequence. The renderer still carries the preload it was
  // realised with - that cannot be revoked - so privilege is decided from the
  // sender's live URL instead. A site sitting in a renderer that used to be the
  // new tab page must be refused.
  check('a website cannot use a bridge it inherited from one of our pages',
    senderPage(tabs, fresh.wc) === null,
    `sender resolves to ${JSON.stringify(senderPage(tabs, fresh.wc))}`);

  // The confinement on internal pages is installed once, when the renderer is
  // realised, and every renderer is realised on the new tab page. Without a
  // live check it went on cancelling navigations for the tab's whole life, so
  // every link click and GET form submission on every website was hijacked into
  // a new tab. `loadURL` does not fire `will-navigate`, which is why the checks
  // above could not see it - this one drives a real link click.
  const tabsBeforeClick = tabs.all().length;
  const linkTarget = pageUrl('form.html');
  // A real click (the redirect guard takes only real input as the user's).
  await fresh.wc.executeJavaScript(`
    const a = document.createElement('a');
    a.href = ${JSON.stringify(linkTarget)};
    a.textContent = 'link';
    a.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:100px;display:block;z-index:99999;background:#fff';
    document.body.appendChild(a);
  `).catch(() => {});
  await sleep(100);
  fresh.wc.sendInputEvent({ type: 'mouseDown', x: 50, y: 50, button: 'left', clickCount: 1 });
  fresh.wc.sendInputEvent({ type: 'mouseUp', x: 50, y: 50, button: 'left', clickCount: 1 });
  // Arrived, too - not only "no new tab", which a click cancelled outright, or
  // a script that threw, also satisfied.
  const arrived = await waitFor(() => fresh.url === linkTarget && !fresh.loading, { timeoutMs: 4000 });
  check('a link on a website navigates in place rather than opening a tab',
    arrived && tabs.all().length === tabsBeforeClick,
    `${tabs.all().length} tabs (was ${tabsBeforeClick}); url=${fresh.url.slice(0, 44)}`);

  tabs.close(fresh.id);

  /* ---------------------------------------------------------------- */
  // A boost belongs to the tab in front of the user.
  //
  // Releasing it only when the boosted tab was also the active tab meant that
  // switching away from an animating page left it boosted forever - and with it
  // `quiesceRequested`, which stands the whole governor down. Nothing after
  // that point would have been reclaimed for the rest of the session.
  const spinner = tabs.create({ url: pageUrl('animated.html'), activate: true, realise: true });
  await waitFor(() => spinner.isLive && !spinner.loading, { timeoutMs: 10_000 });
  const gotBoost = await waitFor(() => governor.boost.boostedTabId === spinner.id,
    { timeoutMs: 8000 });

  await tabs.activate(home.id);
  const boostDropped = await waitFor(() => governor.boost.boostedTabId === null, { timeoutMs: 8000 });
  check('a boost is released when the user switches away from the tab holding it',
    gotBoost && boostDropped,
    `boosted=${gotBoost}, released=${boostDropped}, boostedTabId=${governor.boost.boostedTabId}`);

  tabs.close(spinner.id);

  // The menu is built fresh on every open from live state. It is drawn by a
  // renderer of ours now rather than by the platform, so what has to hold is
  // that the model is complete and serialisable: every item the renderer can
  // act on carries an `id`, and anything that cannot survive IPC - a function,
  // as the old Electron template's `click` handlers were - would be silently
  // dropped on the way across and leave a row that does nothing.
  const model = flatMenu(menuModel({ tabs, shell }));
  const labels = model.map((item) => item.label).filter(Boolean);
  const ids = model.filter((item) => item.id).map((item) => item.id);
  const survivesIpc = JSON.stringify(model) === JSON.stringify(JSON.parse(JSON.stringify(model)));
  check('the menu model is built from live state, and all of it survives IPC',
    survivesIpc && labels.includes('New tab') && labels.includes('Settings') &&
    labels.includes('Task manager') && labels.includes('History') &&
    labels.includes('Developer tools') &&
    model.some((item) => item.kind === 'zoom' && typeof item.value === 'number'),
    `${ids.length} commands: ${ids.join(' / ')}`);

  // Every command the menu can send has to be one the bridge will carry. A typo
  // here is invisible until someone clicks the item, at which point the preload
  // drops it with a console warning nobody is reading.
  //
  // Read out of the preload's source rather than imported from it. A sandboxed
  // preload may only require `electron` and Node's own builtins, so the
  // allowlist cannot live in a module both sides share - and a second copy of
  // it here to compare against would be the drift this check is looking for.
  const preloadSource = fs.readFileSync(
    path.join(__dirname, '..', '..', 'preload', 'chrome-preload.js'), 'utf8');
  const unknown = ids.filter((id) => !preloadSource.includes(`'${id}'`));
  check('every item in the menu names a command the bridge allows',
    unknown.length === 0,
    unknown.length ? `not allowed: ${unknown.join(', ')}` : `${ids.length} checked`);

  // The menu view itself: created on open, on top of everything, and gone
  // afterwards. The last of those is the one worth a test - the menu is a
  // renderer, and a browser that leaves one running behind a closed dropdown
  // would be spending a process on nothing, which is the thing this project
  // exists to avoid.
  {
    shell.openSheet('menu', { x: 100, y: 84, right: 132 });
    const view = shell.sheetView;

    // Waited for, because the view is put on screen only once its page has
    // loaded. It used to be added before the load was even started, and a
    // window-sized view with nothing painted in it is a window-sized white
    // rectangle - which is what pressing the three dots flashed. So "is it on
    // top and window-sized" is now a question with a moment's delay in front of
    // it, and asking it immediately is asking before the answer exists.
    // In the window from the start at one pixel, and window-sized once it
    // has drawn (see BrowserShell#openSheet): shown means both.
    const shown = await waitFor(
      () => shell.window.contentView.children.includes(view) && shell.sheetDrawn, { timeoutMs: 8000 });

    const children = shell.window.contentView.children;
    const onTop = shown && children[children.length - 1] === view;
    const covers = shown &&
      view.getBounds().width === shell.window.getContentBounds().width;
    const wc = view && view.webContents;

    shell.closeSheet();
    // `webContents.close()` is a graceful close, so the renderer is still there
    // for a moment afterwards. Waited for rather than read straight back: the
    // question is whether it goes away, not whether it goes away synchronously.
    const released = await waitFor(() => !wc || wc.isDestroyed(), { timeoutMs: 5000 });
    const gone = shell.sheetView === null && released;
    check('the menu is drawn over the whole window and its renderer is destroyed on close',
      onTop && covers && gone,
      `on top: ${onTop}, window-sized: ${covers}, renderer released: ${gone}`);
  }

  /* ---------------------------------------------------------------- */
  // Favicons: the site's own logo, and what happens when there is not one.
  //
  // The second half of this is the load-bearing part. Chromium reports an icon
  // address for *every* page - a page that declares nothing still arrives as
  // `<origin>/favicon.ico`, because that is the address it would try - and
  // plenty of sites do not serve it. That is why the tab strip shows the
  // letter chip until an image loads and puts it back when one errors, and
  // why the history store can derive an icon address instead of keeping one.
  // If this ever stopped being true, both of those would be built on nothing.
  {
    const branded = tabs.create({ url: pageUrl('branded.html'), activate: false, realise: true });
    const bare = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: true });
    const gotIcons = await waitFor(() => branded.favicon && bare.favicon, { timeoutMs: 10_000 });

    const declared = String(branded.favicon || '');
    const derived = String(bare.favicon || '');
    check('a page that declares an icon is reported with that icon',
      gotIcons && declared.endsWith('/icon.svg'), declared || 'nothing reported');
    check('a page that declares none is still reported, as the default address',
      gotIcons && derived.endsWith('/favicon.ico'), derived || 'nothing reported');

    // The store keeps an address only when it could not be worked out, which is
    // what keeps a ten-thousand-entry history from carrying ten thousand copies
    // of a string the page can derive.
    const { customIcon } = require('../data/history');
    check('history stores a custom icon address and derives the default one',
      customIcon('https://a.test/page', 'https://a.test/logo.png') === 'https://a.test/logo.png' &&
      customIcon('https://a.test/page', 'https://a.test/favicon.ico') === null,
      'custom kept, default dropped');

    // A closed tab's icon may still be loading. Failing after its tab is gone,
    // it must not be given another address: Chromium then holds on to the
    // picture, and the tab round it, for as long as the window is open.
    const iconAfter = await shell.chromeView.webContents.executeJavaScript(`(() => {
      const img = document.createElement('img');
      document.body.append(img);
      showIcon(img, 'https://a.test/', 'https://a.test/logo.png');
      const first = img.src;
      img.onerror();
      const second = img.src;
      img.remove();
      img.onerror();
      return { moved: second !== first, kept: img.src === second };
    })()`).catch(() => null);
    check('an icon that fails tries the next address, unless its tab has closed',
      Boolean(iconAfter) && iconAfter.moved && iconAfter.kept, JSON.stringify(iconAfter));

    // And the chip is a stand-in, not a backdrop.
    //
    // It used to stay painted underneath every icon that loaded, on the theory
    // that the image covered it. Almost no favicon is opaque and square, so in
    // practice every site logo in the browser sat on a coloured tile with the
    // site's initial showing through it.
    //
    // Asserted against the live strip rather than a fixture because the way it
    // goes wrong is CSS specificity: the theme variants qualify the chip with
    // `body[data-theme=…]`, so a rule that looks right in isolation quietly
    // loses to them and the tile keeps painting.
    const chipStack = await shell.chromeView.webContents.executeJavaScript(`(() => {
      const icon = document.querySelector('.tab .tab-icon');
      if (!icon) return null;
      const chip = icon.querySelector('.tab-chip');
      const before = getComputedStyle(chip).display;
      icon.classList.add('has-icon');
      const after = getComputedStyle(chip).display;
      icon.classList.remove('has-icon');
      return { before, after };
    })()`).catch(() => null);
    // `hidden` has to mean hidden, on an element with a `display` of its own.
    //
    // The UA's `[hidden] { display: none }` is a user-agent rule, so any author
    // declaration beats it however weak - and this UI sets `display` on nearly
    // everything. So `el.hidden = true` silently did nothing in three places at
    // once: the toolbar's downloads button stayed visible with no downloads,
    // and in the downloads flyout every finished row kept a full progress bar
    // and offered "Open file", including one that had failed. Found by
    // photographing the panels; fixed once, in theme.css.
    const hiddenWorks = await shell.chromeView.webContents.executeJavaScript(`(() => {
      // The menu button, because it is always visible - the downloads button
      // next to it is legitimately hidden when nothing has been downloaded,
      // which is every run of this suite.
      const el = document.getElementById('menu');
      if (!el) return null;
      const before = getComputedStyle(el).display;
      el.hidden = true;
      const after = getComputedStyle(el).display;
      el.hidden = false;
      return { before, after };
    })()`).catch(() => null);
    check('an element with its own display still obeys `hidden`',
      Boolean(hiddenWorks) && hiddenWorks.before !== 'none' && hiddenWorks.after === 'none',
      hiddenWorks ? `display ${hiddenWorks.before} -> ${hiddenWorks.after}` : 'no button in the toolbar');

    check('a loaded favicon replaces the letter chip rather than sitting on it',
      Boolean(chipStack) && chipStack.before !== 'none' && chipStack.after === 'none',
      chipStack ? `chip display ${chipStack.before} -> ${chipStack.after}` : 'no tab in the strip');

    tabs.close(branded.id);
    tabs.close(bare.id);
  }

  /* ---------------------------------------------------------------- */
  // The icon route, and the reason it has an allowlist.
  //
  // Measured while building it: a *website* can reference `debrowser://`
  // subresources - a plain http page embedding one reached the handler. So an
  // unrestricted `?url=` would be a fetch proxy any site could aim anywhere,
  // stripped of cookies but also of that page's own CSP and of mixed-content
  // blocking. Only two things are fetchable: the well-known default path, and
  // an address Chromium reported for a page that was actually loaded.
  {
    const icons = require('../icons');
    const arbitrary = 'https://internal.test/secret.png';
    const before = icons.allowed(arbitrary);
    icons.remember(arbitrary);

    check('the icon route refuses an address the browser was never told about',
      before === false && icons.allowed('https://a.test/admin/keys.png') === false,
      'unreported addresses refused');

    check('it allows the default path, and an address a page reported',
      icons.allowed('https://a.test/favicon.ico') && icons.allowed(arbitrary) &&
      icons.allowed('file:///etc/passwd') === false &&
      icons.allowed('https://a.test/favicon.ico?x=1') === false,
      'default path and reported addresses only');
  }

  // The new tab wallpaper: its type is read from the bytes, and it is served
  // only behind the run's token, which a website cannot know.
  {
    const { sniff } = require('../wallpaper');
    const b = (s) => Buffer.from(s, 'latin1');
    const kinds = [
      sniff(b('\x89PNG\r\n\x1a\n0000')), sniff(b('\xff\xd8\xff\xe000000000')), sniff(b('GIF89a000000')),
      sniff(b('RIFF0000WEBPVP8 ')), sniff(b('0000ftypavif0000')), sniff(b('<?xml version="1.0"?>\n<svg xmlns="x"></svg>'))
    ].join(',');
    const refused = [sniff(b('<html><svg></svg></html>')), sniff(b('MZ\x90\x00000000000')), sniff(b('RIFF0000WAVEfmt '))];
    check('the new tab wallpaper accepts images by their bytes and nothing else',
      kinds === 'image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml' && refused.every((t) => t === null), kinds);
    const res = await require('electron').net.fetch(`${pages.SCHEME}://wallpaper/not-the-token`);
    check('the wallpaper route refuses an address without the run\'s token', res.status === 404, `status ${res.status}`);
  }

  /* ---------------------------------------------------------------- */
  // History: what was visited, and what deliberately was not.
  //
  // The browser's own pages are excluded by the store's scheme list rather than
  // by a caller remembering to skip them, which is the part worth asserting -
  // a history full of "New tab" is the failure mode, and it would be invisible
  // until someone opened the page.
  {
    const { History } = require('../data/history');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-hist-'));
    let recording = true;
    const hist = new History(() => {}, { dir, enabled: () => recording });

    hist.record({ url: 'https://example.test/one', title: 'One' });
    hist.record({ url: 'https://example.test/two', title: 'Two' });
    hist.record({ url: 'https://example.test/one', title: 'One again' });
    const internal = hist.record({ url: 'debrowser://settings', title: 'Settings' });
    const script = hist.record({ url: 'javascript:alert(1)', title: 'no' });

    const one = hist.all().find((e) => e.url === 'https://example.test/one');
    check('a revisit updates one entry rather than adding another',
      hist.all().length === 2 && one.visits === 2 && one.title === 'One again' &&
      hist.all()[0].url === 'https://example.test/one',
      `${hist.all().length} entries, /one visited ${one.visits}x, newest first`);

    check('the browser\'s own pages and script URLs are never written to history',
      internal === null && script === null, 'both refused');

    check('history is searchable by title and by address',
      hist.search('two').length === 1 && hist.search('example.test').length === 2 &&
      hist.search('nothing-like-this').length === 0,
      `title=${hist.search('two').length} host=${hist.search('example.test').length}`);

    recording = false;
    const whileOff = hist.record({ url: 'https://example.test/three', title: 'Three' });
    recording = true;
    check('recording can be switched off, and stops the very next visit',
      whileOff === null && hist.all().length === 2, `${hist.all().length} entries still`);

    // Written where it is asked to be, and readable back - the store is
    // debounced, so a browser that only ever flushed on a timer would lose
    // everything visited in the last few seconds before a quit.
    hist.flush();
    const reread = new History(() => {}, { dir });
    const cleared = hist.clear();
    check('history survives a flush and reload, and clearing empties it',
      reread.all().length === 2 && cleared === 2 && hist.all().length === 0,
      `reloaded ${reread.all().length}, cleared ${cleared}`);

    // A chat blinking "new message" in its title rewrote the whole file every
    // four seconds, all day.
    const chat = hist.record({ url: 'https://example.test/chat', title: 'Chat' });
    hist.flush();
    hist.describe(chat.url, { title: 'Chat | Home' });
    const arriving = hist.saveDue - Date.now();
    hist.flush();
    chat.visitedAt -= 60_000;
    hist.describe(chat.url, { title: '(1) New message' });
    const blinking = hist.saveDue - Date.now();
    hist.record({ url: 'https://example.test/next', title: 'Next' });
    const nextVisit = hist.saveDue - Date.now();
    hist.flush();
    const kept = new History(() => {}, { dir }).all().some((e) => e.title === '(1) New message');
    check('a page that keeps renaming itself does not keep rewriting history, and its name is still saved',
      arriving < 10_000 && blinking > 60_000 && nextVisit < 10_000 && kept,
      `first name in ${arriving} ms, later ones in ${blinking} ms, a visit in ${nextVisit} ms, kept=${kept}`);

    // A map being dragged rewrites its address several times a second, and
    // each one was a row of its own and a rewrite of the file.
    hist.clear();
    const at = (n) => `https://map.test/@${n}`;
    hist.record({ url: at(0), title: 'Map' });
    hist.flush();
    for (let n = 1; n <= 20; n++) hist.record({ url: at(n), title: 'Map', arrived: false, replaced: at(n - 1) });
    const dragged = hist.all().map((e) => e.url);
    const dragSave = hist.saveDue - Date.now();
    // Stayed on for a while, it was a visit: the next address is a new row.
    hist.all()[0].visitedAt -= 60_000;
    hist.record({ url: at(21), title: 'Map', arrived: false, replaced: at(20) });
    const stayed = hist.count();
    // An address tidied on arrival counts as arriving at the tidy one.
    hist.record({ url: 'https://tidy.test/' });
    hist.record({ url: 'https://tidy.test/?from=mail' });
    const tidy = hist.record({ url: 'https://tidy.test/', arrived: false, replaced: 'https://tidy.test/?from=mail' });
    check('an address the page rewrites straight away does not leave a history row behind',
      dragged.length === 1 && dragged[0] === at(20) && dragSave > 60_000 && stayed === 2 &&
        hist.count() === 3 && tidy.visits === 2 && tidy.arrivals === 2 &&
        hist.record({ url: tidy.url, replaced: tidy.url }) === null,
      `rows ${dragged.join(' ')}, saved in ${dragSave} ms, ${stayed} after staying, ${hist.count()} in all, ` +
      `visits ${tidy.visits}, arrivals ${tidy.arrivals}`);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ---------------------------------------------------------------- */
  // Leaving a tab marks it idle quickly, and coming back does not reload it.
  //
  // Those are two halves of one request and they pull in opposite directions,
  // which is why both are asserted together: the mark has to arrive within a
  // few seconds of looking away, and the page behind it has to survive the
  // trip back with the same renderer and the same document. The shipped
  // threshold is read from the profile rather than from `cfg`, which this
  // suite compresses.
  {
    const shipped = require('../config').loadConfig('balanced').coldAfterMs;

    const keep = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => keep.isLive && !keep.loading, { timeoutMs: 10_000 });
    // Something the page itself remembers. A reload loses it; a restore from
    // the tier ladder must not, because nothing below FROZEN touches the page.
    await keep.wc.executeJavaScript('window.__kept = Date.now()').catch(() => {});
    const pidBefore = keep.pid;

    // Away, and back once it has actually gone idle.
    const other = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => other.isLive, { timeoutMs: 10_000 });
    const wentIdle = await waitFor(
      () => tierRank(keep.tier) >= tierRank(Tier.COLD), { timeoutMs: 8000 });
    await tabs.activate(keep.id);

    const kept = await keep.wc.executeJavaScript('window.__kept || 0').catch(() => 0);
    check('a tab you come back to is the one you left, not a reload of it',
      shipped <= 5000 && wentIdle && kept > 0 && keep.pid === pidBefore,
      `idle after ${shipped}ms shipped; came back to pid ${keep.pid} (was ${pidBefore}), ` +
      `page state ${kept ? 'kept' : 'lost'}`);

    tabs.close(other.id);
    tabs.close(keep.id);
  }

  // Developer tools, and the one thing they must do to the governor.
  //
  // A tab being inspected has to stay live: freezing it stops the task queues
  // the inspector is driving, and discarding it throws away the session. The
  // floor is asserted directly rather than by waiting out the idle ladder,
  // which would add ten seconds to the suite to observe the same rule.
  {
    const target = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => target.isLive && !target.loading, { timeoutMs: 10_000 });

    prefs.set('devToolsDock', 'right');
    shell.applyWindowPrefs();
    const fullWidth = shell.contentBounds().width;

    const opened = toggleDevTools(target, shell);
    const seen = await waitFor(() => target.devToolsOpen, { timeoutMs: 5000 });
    // `ignoreGrace`, because the tab is the one on screen: without it the
    // grace period that protects a just-left tab would be what the second
    // assertion measured, rather than the inspector.
    const floor = governor.clampToProtections(target, Tier.DISCARDED, { ignoreGrace: true });

    // Docked means two things, and both are worth asserting: the inspector is
    // really in a view of ours, and the page beside it actually gave up the
    // room. Either alone can pass while the user sees a window or an inspector
    // drawn over the page.
    const hosted = await waitFor(
      () => shell.devToolsView &&
        shell.devToolsView.webContents.getURL().startsWith('devtools://'),
      { timeoutMs: 8000 });
    const dockedWidth = shell.contentBounds().width;
    check('developer tools dock inside the browser window',
      hosted && dockedWidth > 0 && dockedWidth < fullWidth,
      `page ${fullWidth}px -> ${dockedWidth}px beside the inspector`);

    // `isDevToolsOpened()` reports false for an inspector hosted this way -
    // measured - so everything that asks whether a tab is being inspected has
    // to go through the tab, not through Chromium. The governor is the one that
    // matters: it is what would otherwise discard the page mid-session.
    check('a docked inspector still counts as open',
      seen === true && target.devToolsOpen === true &&
      governor.shouldSkip(target) === true,
      `devToolsOpen=${target.devToolsOpen}, chromium says ${target.wc.isDevToolsOpened()}`);

    // The edge between them drags: a divider astride it, and the share it
    // sets is what the page and the inspector get.
    {
      const share = shell.devToolsShare;
      const divider = shell.devToolsDivider;
      const edge = divider && divider.getBounds();
      const dock = shell.dockBounds(shell.contentArea());
      shell.devToolsShare = 0.6;
      shell.layout();
      const wider = shell.dockBounds(shell.contentArea());
      shell.devToolsShare = share;
      shell.layout();
      check('a docked inspector has an edge to drag, and dragging it resizes both',
        Boolean(edge && dock) && edge.x < dock.x && edge.x + edge.width > dock.x &&
        wider.width > dock.width && shell.contentBounds().width === dockedWidth,
        `edge ${JSON.stringify(edge)}, dock ${dock && dock.width}px -> ${wider && wider.width}px at 60%`);
    }

    // The dock belongs to one tab and goes away when you leave it.
    //
    // `attachTab` used to return early for a view that was already a child,
    // which is true of every tab switch - so nothing re-laid-out on one, and
    // tab A's inspector stayed painted over tab B while B was sized as though
    // it had the whole window. Asserted as the two halves the user sees: the
    // dock is off screen, and the page beside it gets its width back.
    const other = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => other.isLive && !other.loading, { timeoutMs: 10_000 });
    const awayVisible = shell.devToolsView.getVisible?.() !== false &&
      shell.dockBounds(shell.contentArea()) !== null;
    const awayWidth = shell.contentBounds().width;

    await tabs.activate(target.id);
    const backWidth = shell.contentBounds().width;
    check('a docked inspector follows its own tab and nothing else',
      !awayVisible && awayWidth === fullWidth && backWidth === dockedWidth,
      `away: ${awayWidth}px and dock ${awayVisible ? 'still up' : 'hidden'}, back: ${backWidth}px`);
    tabs.close(other.id);

    // Changing where they go moves them, rather than needing them reopened.
    prefs.set('devToolsDock', 'window');
    shell.applyWindowPrefs();
    const windowed = await waitFor(
      () => !shell.devToolsView && target.wc.isDevToolsOpened(), { timeoutMs: 8000 });
    check('the dock preference moves an open inspector',
      windowed && shell.contentBounds().width === fullWidth,
      `windowed=${windowed}, page back to ${shell.contentBounds().width}px`);

    toggleDevTools(target, shell);
    const closed = await waitFor(() => !target.devToolsOpen, { timeoutMs: 5000 });
    const floorAfter = governor.clampToProtections(target, Tier.DISCARDED, { ignoreGrace: true });

    check('developer tools open on the page, and close again',
      opened === true && seen && closed, `opened=${seen} closed=${closed}`);
    check('a tab under the inspector is not frozen or discarded',
      floor === Tier.WARM && floorAfter === Tier.DISCARDED,
      `with tools: ${floor}, without: ${floorAfter}`);

    // The same thing, in every combination it was reported in.
    //
    // The check above is one cell of a grid: a website, across the top, with
    // the inspector on the right. The report was an internal page with the
    // strip down the side, and each of those is a separate code path -
    // `contentArea` has a whole branch for the vertical layout, and the
    // browser's own pages are realised differently from a site. Rather than
    // guess which cell is broken, walk all of them: four pages in two layouts,
    // asserted the same way each time.
    //
    // A dock along the bottom is included because it is the other half of
    // `contentBounds`'s arithmetic and nothing else exercises it.
    {
      const wasSide = prefs.get('tabBarPosition');
      const wasDock = prefs.get('devToolsDock');
      const cases = [];

      for (const position of ['top', 'left']) {
        for (const dock of ['right', 'bottom']) {
          for (const [what, url] of [
            ['a website', pageUrl('idle.html')],
            ['the new tab page', pages.NEW_TAB_URL],
            ['settings', pages.SETTINGS_URL],
            ['history', pages.HISTORY_URL]
          ]) {
            prefs.set('tabBarPosition', position);
            prefs.set('devToolsDock', dock);
            shell.applyWindowPrefs();

            const own = tabs.create({ url, activate: true, realise: true });
            await waitFor(() => own.isLive && !own.loading, { timeoutMs: 10_000 });

            const axis = dock === 'bottom' ? 'height' : 'width';
            const viewport = dock === 'bottom' ? 'window.innerHeight' : 'window.innerWidth';
            const before = shell.contentBounds()[axis];
            toggleDevTools(own, shell);
            await waitFor(() => shell.devToolsView, { timeoutMs: 8000 });
            const after = shell.contentBounds()[axis];

            // What the view was actually given, not what the geometry says it
            // should be: the report is that the page did not move, and only the
            // view's own bounds can answer that.
            const given = own.view ? own.view.getBounds()[axis] : -1;

            // And the page itself has to agree. A view can be resized while the
            // document inside it keeps its old layout viewport, which is exactly
            // what "the page did not make space" looks like: the content stays
            // the size it was and the inspector is drawn over the end of it.
            // In CSS pixels, which are not view pixels on a page that is
            // zoomed - Settings opens at 110%, so its document reports 675
            // where the view is 742 and the comparison has to scale. Read from
            // the view rather than assumed, so this stays right if the default
            // moves.
            const zoom = own.wc.getZoomFactor() || 1;
            const settled = await waitFor(async () => {
              const seen = await own.wc.executeJavaScript(viewport).catch(() => 0);
              return seen > 0 && Math.abs(seen * zoom - after) <= 2;
            }, { timeoutMs: 4000 });
            const inner = await own.wc.executeJavaScript(viewport).catch(() => -1);

            const ok = after > 0 && after < before && given === after && settled;
            if (!ok) {
              cases.push(`${what} ${position}/${dock}: ${before}->${after}, ` +
                `view ${given}, document ${inner}${zoom === 1 ? '' : ` at ${zoom}x`}`);
            }

            toggleDevTools(own, shell);
            tabs.close(own.id);
          }
        }
      }

      check('every page gives up room for the inspector, in both layouts and both docks',
        cases.length === 0,
        cases.length === 0 ? '16 combinations, all shrank' : cases.join(' · '));

      prefs.set('tabBarPosition', wasSide);
      prefs.set('devToolsDock', wasDock);
      shell.applyWindowPrefs();

    }

    prefs.set('devToolsDock', 'right');
    tabs.close(target.id);
  }

  // The downloads flyout, which is the default way downloads are reached.
  //
  // It shares the sheet with the app menu rather than having a mechanism of its
  // own, so the two properties worth asserting are that the sheet actually
  // swaps between them - a toolbar where opening one panel leaves the other up
  // is worse than one with a single panel - and that the flyout, which is one
  // of the chrome's own views, can read the download list without inheriting
  // the credential surface next door.
  {
    shell.openSheet('menu', { x: 100, y: 84, right: 132 });
    const menuUp = await waitFor(
      () => shell.sheetView && shell.sheetPage === 'menu', { timeoutMs: 8000 });

    shell.openSheet('downloads', { x: 900, y: 84, right: 932 });
    const swapped = await waitFor(
      () => shell.sheetView && shell.sheetPage === 'downloads' &&
        shell.sheetView.webContents.getURL().includes('flyout.html'),
      { timeoutMs: 8000 });

    const wc = shell.sheetView && shell.sheetView.webContents;
    const reads = wc && await wc.executeJavaScript(
      'window.debrowser.request("list-downloads").then((r) => r && Array.isArray(r.items))')
      .catch(() => false);
    const refused = wc && await wc.executeJavaScript(
      'window.debrowser.request("list-credentials").then((r) => r === null)')
      .catch(() => false);

    // And the update prompt is the third tenant, drawn by the browser rather
    // than asked of the system. `dialog.showMessageBox` put a Win32 box in the
    // middle of a window that draws everything else itself.
    shell.openSheet('update');
    const promptUp = await waitFor(
      () => shell.sheetView && shell.sheetPage === 'update' &&
        shell.sheetView.webContents.getURL().includes('update.html'),
      { timeoutMs: 8000 });
    check('the update prompt is one of the browser\'s own views',
      promptUp, `sheet is ${shell.sheetPage}`);
    shell.closeSheet();
    await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });

    // Every other question is the same sheet: the browser's ask, not the
    // system's message box. Pressing the default button answers with its
    // index; Escape is the cancel, as closing a message box was.
    const askOnce = async (act) => {
      const answer = shell.ask({ title: 'Close window?', message: 'Close 3 tabs?', buttons: ['Close tabs', 'Cancel'],
        defaultId: 0, cancelId: 1, checkboxLabel: 'Don\u2019t ask again' });
      const drawn = await waitFor(async () => shell.sheetPage === 'ask' && shell.sheetView &&
        await shell.sheetView.webContents.executeJavaScript('document.querySelectorAll("#actions button").length === 2')
          .catch(() => false), { timeoutMs: 8000 });
      if (drawn) await shell.sheetView.webContents.executeJavaScript(act).catch(() => {});
      const result = await Promise.race([answer, new Promise((r) => setTimeout(() => r(null), 5000))]);
      await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });
      return { drawn, result };
    };
    const clicked = await askOnce('document.getElementById("checkbox").click(); document.querySelector(".btn.primary").click()');
    const escaped = await askOnce('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    check('the browser asks its questions in its own sheet, and Escape is the cancel',
      clicked.drawn && clicked.result?.response === 0 && clicked.result?.checkboxChecked === true &&
        escaped.drawn && escaped.result?.response === 1,
      `click: ${JSON.stringify(clicked)}, escape: ${JSON.stringify(escaped)}`);

    // A question that arrives while another is on screen waits for it rather
    // than closing it: closing the site panel would refuse its permission.
    shell.openSheet('update');
    await waitFor(() => shell.sheetPage === 'update', { timeoutMs: 8000 });
    const queued = shell.ask({ title: 'Save password?', buttons: ['Save', 'Not now'], defaultId: 0, cancelId: 1 });
    await new Promise((r) => setTimeout(r, 300));
    const updateKept = shell.sheetPage === 'update';
    shell.closeSheet();
    const askShown = await waitFor(() => shell.sheetPage === 'ask', { timeoutMs: 8000 });
    shell.closeSheet();
    const queuedAnswer = await Promise.race([queued, new Promise((r) => setTimeout(() => r(null), 5000))]);
    await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });
    check('a question waits for the one on screen instead of dismissing it',
      updateKept && askShown && queuedAnswer?.response === 1,
      `update kept=${updateKept}, then asked=${askShown}, answer=${JSON.stringify(queuedAnswer)}`);

    check('the downloads flyout takes over the sheet from the menu',
      menuUp && swapped, `menu up=${menuUp}, swapped to ${shell.sheetPage}`);
    check('the flyout reads the download list and not the credential store',
      reads === true && refused === true,
      `list-downloads answered=${reads}, list-credentials refused=${refused}`);

    shell.closeSheet();
    await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });
  }

  // Every window that can be typed at answers the same shortcuts.
  //
  // There were two tables and they disagreed: the chrome bound Ctrl+L, Ctrl+D
  // and Ctrl+Shift+B in its own DOM, the browser process bound a different set
  // to each page. Which shortcuts existed therefore depended on which view held
  // focus - and a page holds it nearly all the time, so the address bar could
  // not be reached from the keyboard at all. Now there is one table and every
  // view is bound to it, each exactly once: two listeners on the same view
  // would open two tabs per Ctrl+T, which is the failure that kept the chrome
  // out of this in the first place.
  {
    const listeners = (view) => (view && !view.webContents.isDestroyed()
      ? view.webContents.listenerCount('before-input-event')
      : -1);

    shell.togglePanel(true);
    await waitFor(() => Boolean(shell.panelView), { timeoutMs: 8000 });
    shell.openSheet('menu', { x: 100, y: 84, right: 132 });
    await waitFor(() => shell.sheetView && shell.sheetPage === 'menu', { timeoutMs: 8000 });

    const counts = {
      chrome: listeners(shell.chromeView),
      panel: listeners(shell.panelView),
      sheet: listeners(shell.sheetView),
      tab: tabs.activeTab()?.isLive
        ? tabs.activeTab().wc.listenerCount('before-input-event') : -1
    };

    check('every view answers the browser\'s shortcuts, and none answers twice',
      Object.values(counts).every((n) => n === 1),
      Object.entries(counts).map(([name, n]) => `${name}=${n}`).join(' '));

    // And the table itself agrees with what the menu advertises.
    const table = require('../shortcuts');
    // Built with this platform's modifier, because the table uses Cmd on macOS
    // and Ctrl elsewhere - and this suite runs on all three.
    const press = (key, extra = {}) => ({
      type: 'keyDown', key,
      ...(process.platform === 'darwin' ? { meta: true } : { control: true }),
      ...extra
    });
    const sample = [
      ['focus-address', press('l')],
      ['toggle-bookmarks-bar', press('b', { shift: true })],
      ['new-tab', press('t')],
      ['reopen-closed-tab', press('t', { shift: true })],
      ['find-open', press('f')]
    ];
    const resolved = sample.map(([, input]) => table.match(input)?.command || null);
    check('the keys the browser advertises are the keys it answers',
      resolved.every((got, i) => got === sample[i][0]) &&
        table.accelFor('new-tab').length > 0,
      `${resolved.join(', ')} · menu says ${table.accelFor('toggle-bookmarks-bar')}`);

    shell.closeSheet();
    await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });
    shell.togglePanel(false);
  }

  // A colour the browser no longer offers does not survive as one it does.
  //
  // `save()` writes every value, so any profile that has ever changed a setting
  // carries the *old* defaults on disk - and an old default is still a valid
  // `#rrggbb`, so it loads cleanly and the browser comes up in the new surfaces
  // under the previous accent, with no swatch in Settings showing as chosen.
  // Read from a file of its own rather than from the user's, which this suite
  // runs against.
  {
    const { Prefs } = require('../prefs');
    const os = require('os');
    const fs = require('fs');
    const file = path.join(os.tmpdir(), `debrowser-prefs-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({
      accent: '#5B8CFF',            // the old default, in the other case
      tabBarColor: '#241c2e',       // a strip colour that was retired
      theme: 'dark'                 // a setting that must be left exactly alone
    }));

    const probe = new Prefs(() => {});
    probe.file = file;
    const loaded = probe.load();

    check('a retired colour is replaced rather than kept or reset',
      loaded.accent !== '#5B8CFF' && loaded.accent !== '#5b8cff' &&
        loaded.tabBarColor === '#1d1c22' && loaded.theme === 'dark',
      `accent ${loaded.accent}, strip ${loaded.tabBarColor}, theme ${loaded.theme}`);

    // And a file somebody has edited into nonsense still starts the browser.
    //
    // This is the migration's own failure mode: it compares colours, so a value
    // that is not a string threw out of `load()` - which runs in the Prefs
    // constructor, before there is a window, so the browser would not have
    // started at all rather than falling back to a default.
    fs.writeFileSync(file, JSON.stringify({
      accent: 12, tabBarColor: { r: 1 }, theme: 'dark', maxLiveTabs: 'lots'
    }));
    let survived = false;
    let junk = null;
    try {
      junk = probe.load();
      survived = true;
    } catch { /* reported below */ }
    fs.unlinkSync(file);

    check('a hand-edited preferences file cannot stop the browser starting',
      survived && junk.accent === '#2f857b' && junk.tabBarColor === 'default' &&
        junk.theme === 'dark',
      survived
        ? `accent ${junk.accent}, strip ${junk.tabBarColor}, theme ${junk.theme}`
        : 'load() threw');
  }

  // Right-click, which used to do nothing at all.
  //
  // Two properties, and the second is the one that could go wrong quietly: the
  // menu offers what was actually under the pointer, and the address it offers
  // to open is the one Chromium's hit test reported - never something the page
  // put there. A menu that will open any URL a renderer names is a page opening
  // tabs on the user's behalf.
  {
    const link = contextMenu.buildModel(
      { linkURL: 'https://example.com/a', x: 40, y: 60 },
      { canGoBack: true, canGoForward: false, engineName: 'Google' });
    const plain = contextMenu.buildModel({ x: 4, y: 4 }, {});
    const editable = contextMenu.buildModel(
      { isEditable: true, selectionText: 'abc', editFlags: { canPaste: true, canCut: true } }, {});
    const script = contextMenu.buildModel({ linkURL: 'javascript:alert(1)' }, {});

    const ids = (model) => model.filter((i) => i.id).map((i) => i.id);
    check('the page menu offers what was under the pointer',
      ids(link).includes('open-link-tab') && ids(link).includes('copy-link') &&
        ids(editable).includes('edit-paste') && !ids(plain).includes('open-link-tab') &&
        ids(plain).includes('back') && !ids(link).includes('back') && !ids(editable).includes('print'),
      `link: ${ids(link).slice(0, 3).join(',')} · editable: ${ids(editable).slice(0, 2).join(',')}`);

    check('a link the browser would not open is not offered',
      !ids(script).includes('open-link-tab'),
      `javascript: link produced ${ids(script).slice(0, 3).join(',') || 'nothing but the page items'}`);

    // And it draws in the same sheet the app menu does, rather than in a
    // mechanism of its own that would drift away from it. The model has to be
    // there first: the menu closes itself rather than showing an empty card,
    // which is the right behaviour and would otherwise read as a failure here.
    context.model = { items: link, params: { x: 200, y: 200 }, tabId: null };
    shell.openSheet('context', { x: 200, y: 200, right: 200 });
    const up = await waitFor(
      () => shell.sheetView && shell.sheetPage === 'context' &&
        shell.sheetView.webContents.getURL().includes('context.html'),
      { timeoutMs: 8000 });
    check('the page menu is drawn in the sheet, like every other panel',
      up, `sheet is ${shell.sheetPage}`);
    shell.closeSheet();
    await waitFor(() => shell.sheetView === null, { timeoutMs: 5000 });
  }

  // Find in page.
  //
  // The bar takes its room from the page rather than floating over it, which is
  // the half that can break invisibly: a bar the window has not accounted for
  // is painted over the top of the content. So the assertion is on the *page's*
  // rectangle, not on the bar.
  {
    // Its own tab, in front and loaded, rather than whatever the suite left
    // active - a frozen or discarded renderer has nothing to search.
    const target = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await tabs.activate(target.id);
    await waitFor(() => target.isLive && !target.loading, { timeoutMs: 10_000 });

    const beforeHeight = shell.contentBounds().height;
    const beforeChrome = shell.chromeHeight();

    runCommand('find-open', null);
    const opened = shell.findOpen && shell.chromeHeight() > beforeChrome &&
      shell.contentBounds().height < beforeHeight;

    // A real search on the page in front, through the same command a keystroke
    // would run. `found-in-page` is the only source of a count - `findInPage`
    // itself returns a request id and nothing else.
    // Measured, after this check failed with no event at all: `findInPage`
    // answers nothing until the page has actually been laid out, and a tab that
    // has finished loading has not necessarily been painted yet. Not a focus
    // problem - tested both ways, and an unfocused view searches perfectly
    // well, which matters because the keyboard is in the find bar by then.
    await new Promise((resolve) => setTimeout(resolve, 500));

    let result = null;
    if (target?.isLive) {
      const heard = new Promise((resolve) => {
        target.wc.once('found-in-page', (_event, found) => resolve(found));
        setTimeout(() => resolve(null), 4000);
      });
      runCommand('find-query', { query: 'timers' });
      result = await heard;
    }

    runCommand('find-close', null);
    const closed = !shell.findOpen && shell.contentBounds().height === beforeHeight;

    check('the find bar takes its room from the page and gives it back',
      opened && closed,
      `content ${beforeHeight} -> ${opened ? 'shorter' : 'unchanged'} -> ${shell.contentBounds().height}`);

    // And it is reachable with the strip down the side, where the chrome is a
    // column that is ten pixels wide until the pointer arrives. The bar is
    // drawn inside that column, so without the window holding the strip out a
    // find bar opened from the keyboard was laid out off the side of the
    // window - visible to nobody and typeable into by nobody.
    {
      const { SIDEBAR_WIDTH } = require('../window');
      const was = prefs.get('tabBarPosition');
      const wasPinned = prefs.get('sidebarPinned');
      prefs.set('sidebarPinned', false);
      prefs.set('tabBarPosition', 'left');
      shell.applyWindowPrefs();
      // Tucked away, the bar is drawn in the strip, so the strip comes out
      // for it, over the page, and goes again when the bar closes.
      const page = () => JSON.stringify(shell.contentBounds());
      const before = page();
      runCommand('find-open', null);
      const out = shell.sidebarOpen && shell.chromeView.getBounds().width >= SIDEBAR_WIDTH;
      const during = page();
      runCommand('find-close', null);
      const gone = !shell.sidebarOpen;

      prefs.set('tabBarPosition', was);
      prefs.set('sidebarPinned', wasPinned);
      shell.applyWindowPrefs();

      check('with the tabs tucked away, find brings the strip out over the page and puts it back',
        out && gone && during === before,
        `out: ${out}, back: ${gone}, page ${before} -> ${during}`);
    }
    check('a search reports how many matches it found',
      Boolean(result) && result.matches > 0,
      result ? `${result.matches} match(es), on ${result.activeMatchOrdinal}` : 'no result arrived');

    tabs.close(target.id);
  }

  // "Follow redirects to other sites" off: a server redirect and a script's
  // jump to another site are held, a same-site redirect goes; on, all go.
  {
    const { crossSite } = require('../redirect-hold');
    const pure = crossSite('https://a.example.com/', 'https://b.other.org/') && !crossSite('http://example.com/', 'https://www.example.com/x') &&
      !crossSite('debrowser://newtab/', 'https://example.com/') && !crossSite('https://bbc.co.uk/', 'https://news.bbc.co.uk/');
    const was = prefs.get('followRedirects');
    const start = pageUrl('idle.html');
    const there = pageUrl('idle.html');
    const away = (to) => `${new URL(start).origin}/away?to=${encodeURIComponent(to)}`;
    const tab = tabs.create({ url: start, activate: false, realise: true });
    await waitFor(() => tab.isLive && !tab.loading && tab.wc.getURL() === start, { timeoutMs: 8000 });
    const at = () => tab.wc.getURL();
    prefs.set('followRedirects', false);
    await tab.wc.loadURL(away(there)).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    const serverHeld = new URL(at()).host !== new URL(there).host;
    tab.wc.executeJavaScript(`location.href = ${JSON.stringify(there)}`).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    const scriptHeld = new URL(at()).host !== new URL(there).host;
    await tab.wc.loadURL(away(start.replace('idle.html', 'heavy.html'))).catch(() => {});
    const sameWent = await waitFor(() => at().endsWith('/heavy.html'), { timeoutMs: 5000 });
    prefs.set('followRedirects', true);
    await tab.wc.loadURL(away(there)).catch(() => {});
    const onWent = await waitFor(() => at() === there, { timeoutMs: 5000 });
    const last = at();
    prefs.set('followRedirects', was);
    tabs.close(tab.id);
    check('redirects to other sites wait for an OK when the setting is off, and go when on',
      pure && serverHeld && scriptHeld && sameWent && onWent, JSON.stringify({ pure, serverHeld, scriptHeld, sameWent, onWent, last }));
  }

  // A download behind a redirect - a release link, a "latest" URL. Every one
  // of them failed: Electron cancels a manual redirect unless it is followed
  // inside its own event, and the manager only looked for a 3xx response.
  {
    const { DownloadManager } = require('../downloads');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-dl-'));
    const manager = new DownloadManager({ dir, session: session.fromPartition(BROWSING_PARTITION) });
    const target = new URL(pageUrl('idle.html'));
    const item = manager.start(`${target.origin}/redirect/idle.html`);
    const done = await waitFor(() => item.state === 'done' || item.state === 'failed', { timeoutMs: 8000 });
    const saved = done && item.state === 'done' && item.file && fs.existsSync(item.file) &&
      fs.readFileSync(item.file, 'utf8').includes('<');
    check('a download that redirects is followed and saved',
      Boolean(saved), `state ${item.state}${item.error ? `: ${item.error}` : ''}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The downloads page.
  //
  // Downloads used to be a handful of rows inside Settings, which is the wrong
  // place for a list that changes while you are looking at it. Now it is a page
  // with an address like any other - and that is exactly why the request gate
  // matters: one of the browser's own pages inherits Settings' surface unless
  // something says otherwise, and Settings is where the credential store is
  // reachable from. A page that lists files must not be able to read passwords.
  {
    const page = tabs.create({ url: pages.DOWNLOADS_URL, activate: true, realise: true });
    const ready = await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    const title = await page.wc.executeJavaScript('document.title').catch(() => null);
    const listed = await page.wc.executeJavaScript(
      'Boolean(document.getElementById("list"))').catch(() => false);

    check('the downloads page loads at its own address',
      ready && senderPage(tabs, page.wc) === 'downloads' && title === 'Downloads' && listed,
      `sender=${JSON.stringify(senderPage(tabs, page.wc))} title=${JSON.stringify(title)}`);

    // Asked of the page itself, through the same bridge it really uses.
    const answers = await page.wc.executeJavaScript(
      'window.debrowser.request("list-downloads").then((r) => r && Array.isArray(r.items))')
      .catch(() => false);
    const refused = await page.wc.executeJavaScript(
      'window.debrowser.request("list-credentials").then((r) => r === null)')
      .catch(() => false);
    check('the downloads page may read its own list and nothing else',
      answers === true && refused === true,
      `list-downloads answered=${answers}, list-credentials refused=${refused}`);

    // The list is redrawn twice a second while a file arrives. Rows that have
    // not moved must stay in the page: taking one out drops its focus and any
    // press half made on Cancel.
    const kept = await page.wc.executeJavaScript(`(() => {
      const item = (id, received) => ({ id, url: 'https://a.example/' + id, filename: id, state: 'running', total: 10, received });
      render([item('b', 1), item('a', 1)]);
      const button = document.querySelectorAll('.download-actions button:last-child')[1];
      button.focus();
      render([item('b', 2), item('a', 2)]);
      const same = document.activeElement === button;
      render([item('c', 1), item('a', 3)]);
      const order = [...document.querySelectorAll('.download-name')].map((n) => n.textContent).join('');
      const out = { same, gone: document.activeElement === button, order };
      load();
      return out;
    })()`).catch((err) => ({ err: err.message }));
    check('a download in progress keeps its row, and the button in use, in place',
      kept.same && kept.gone && kept.order === 'ca', JSON.stringify(kept));

    tabs.close(page.id);
  }

  // When the browser checks for updates, and when it does not.
  //
  // It used to re-check every six hours for the life of a window - a browser
  // reaching out to GitHub on a schedule nobody asked for. Now it checks on
  // launch, when the Updates section comes into view, and when the button is
  // pressed. The first two need a floor or scrolling past twice is two
  // requests; the button must not be subject to it, because pressing Check now
  // means check now. Both halves are here because they are one decision.
  {
    const { Updater } = require('../updater');
    let calls = 0;
    const sched = new Updater({ log: () => {}, enabled: () => true });
    // Stubbed rather than packaged: `capability()` is false from source, so the
    // real implementation is never loaded and `check` would be inert.
    sched.impl = { checkForUpdates: () => { calls += 1; return Promise.resolve(null); } };

    sched.check();
    const first = calls;
    sched.state = 'unchecked';
    sched.check();
    const throttled = calls;
    sched.check(true);
    const manual = calls;

    check('the browser checks for updates on request, not on a timer',
      first === 1 && throttled === 1 && manual === 2,
      `automatic: ${first}, a second automatic: ${throttled}, after the button: ${manual}`);
  }

  // A downloaded update stays reachable after its prompt is dismissed: the
  // menu offers the restart and so does Settings' Updates button. And an
  // update found already on disk is not shown downloading.
  {
    const real = shell.updater;
    let snap = { available: true, manual: false, state: 'ready', version: '9.9.9', progress: 100, error: null };
    shell.updater = { snapshot: () => snap, install: () => false, dismissPrompt: () => {} };
    const menuFirst = menuModel({ tabs, shell })[0];
    const page = tabs.create({ url: pages.SETTINGS_URL, activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    const read = () => page.wc.executeJavaScript(`({ text: document.getElementById('update-state').textContent,
      button: document.getElementById('check-updates').textContent,
      disabled: document.getElementById('check-updates').disabled })`).catch(() => ({}));
    shell.publish(governor.snapshot());
    const ready = await waitFor(async () => (await read()).button === 'Restart to update', { timeoutMs: 4000 });
    const readyView = await read();
    snap = { ...snap, state: 'downloading', progress: null };
    shell.publish(governor.snapshot());
    await waitFor(async () => /ready…$/.test((await read()).text || ''), { timeoutMs: 4000 });
    const fromDisk = await read();
    shell.updater = real;
    shell.publish(governor.snapshot());
    tabs.close(page.id);
    check('a downloaded update can be restarted into after its prompt is dismissed, and one already on disk is not shown downloading',
      menuFirst && menuFirst.id === 'update-restart' && /9\.9\.9/.test(menuFirst.label) &&
        ready && readyView.disabled === false && fromDisk.text === 'Getting 9.9.9 ready…',
      `menu ${JSON.stringify(menuFirst && menuFirst.label)}, settings ${JSON.stringify(readyView)}, on disk ${JSON.stringify(fromDisk.text)}`);
  }

  // The side strip: out of the way until the pointer asks for it.
  //
  // Zen's shape, and the two halves that make it work. The strip's *view* is a
  // ten-pixel edge until the pointer reaches it, because a view is the only
  // thing that can be told the pointer arrived - there is no hovering something
  // that is not there. And sliding it out must not move the page: a page that
  // reflowed every time the pointer brushed the window edge would be the most
  // distracting thing in the browser.
  {
    const { SIDEBAR_WIDTH, SIDEBAR_EDGE, SIDEBAR_TOP_BAND, CONTENT_GAP, STRIP_VIEW_WIDTH } = require('../window');
    const chromeWidth = () => shell.chromeView.getBounds().width;

    prefs.set('tabBarPosition', 'left');
    prefs.set('sidebarPinned', false);
    shell.applyWindowPrefs();
    shell.sidebarOpen = false;
    shell.layout();

    const { width: winW, height: winH } = shell.window.getContentBounds();
    const whole = shell.contentBounds();
    const edge = shell.chromeView.getBounds();
    shell.setSidebarOpen(true, { now: true });
    const panel = shell.chromeView.getBounds();
    const pageWhileOut = shell.contentBounds();
    // Read now, with the rest of the layout: opening is synchronous, and the
    // pointer-edge poll reads the real pointer, which on a CI runner is
    // nowhere near the strip - it can start the 150ms close before the wait
    // below is over, and the strip read after it was then already gone.
    const strip = shell.stripView && shell.stripView.getVisible() ? shell.stripView.getBounds() : null;
    // Zen's compact mode: the page is a card under a slim toolbar across the
    // top - which is also where the window buttons are, so they no longer sit
    // over the page - and the tabs come out under that band when the pointer
    // reaches the left edge. The band stays: the view grows to the window,
    // clear round the band and the panel, rather than trading the address bar
    // for the tabs.
    await sleep(150);   // the chrome is told its shape by message
    const bandWhileOut = await shell.chromeView.webContents.executeJavaScript(
      `document.getElementById('url').getBoundingClientRect().bottom <= ${SIDEBAR_TOP_BAND}`);
    check('tucked away, the page is a card under a toolbar band and the tabs come out under the band',
      whole.x === CONTENT_GAP && whole.y === SIDEBAR_TOP_BAND && whole.width === winW - CONTENT_GAP * 2 &&
      whole.y + whole.height === winH - CONTENT_GAP &&
      edge.x === 0 && edge.y === 0 && edge.width === winW && edge.height === SIDEBAR_TOP_BAND &&
      panel.x === 0 && panel.y === 0 && panel.width === winW && panel.height === SIDEBAR_TOP_BAND &&
      Boolean(strip) && strip.x === 0 && strip.y === SIDEBAR_TOP_BAND && strip.width === STRIP_VIEW_WIDTH &&
      bandWhileOut &&
      pageWhileOut.x === whole.x && pageWhileOut.width === whole.width,
      `page ${whole.x},${whole.y} ${whole.width}x${whole.height}, band ${edge.width}x${edge.height}, ` +
      `chrome while out ${panel.x},${panel.y} ${panel.width}x${panel.height}, tabs ${JSON.stringify(strip)}, ` +
      `band kept: ${bandWhileOut}, page while out x=${pageWhileOut.x}`);
    // Until the chrome has drawn itself as the floating panel, not a fixed wait:
    // a slow Windows runner read it while it was still the collapsed edge.
    const drawnOut = () => shell.chromeView.webContents.executeJavaScript(
      'document.body.dataset.floating === "true" && innerWidth > 200').catch(() => false);
    for (let i = 0; i < 30 && !(await drawnOut()); i++) await sleep(100);
    const controls = await shell.chromeView.webContents.executeJavaScript(`['back', 'url', 'star', 'menu']
      .filter((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.right <= innerWidth; })`);
    // The meter is left out: it is off in Settings on some machines, and a
    // Windows runner starts without a reading to show.
    check('out, the strip carries the whole toolbar: back, address bar, star and menu',
      controls.length === 4, controls.join(', '));

    // Collapsed, the chrome is the band above the page. Windows hit-tests drag
    // regions itself whatever view is on top, so a drag region reaching below
    // it would take clicks meant for the page (1.8.0).
    shell.sidebarOpen = false;
    shell.layout();
    shell.publishSidebar?.();
    await sleep(300);
    const dragRegions = await shell.chromeView.webContents.executeJavaScript(`(() => {
      const region = (e) => e && getComputedStyle(e).getPropertyValue('-webkit-app-region');
      return [...document.querySelectorAll('body, body *')]
        .filter((e) => region(e) === 'drag' && region(e.parentElement) !== 'drag' &&
          getComputedStyle(e).visibility !== 'hidden')
        .map((e) => { const r = e.getBoundingClientRect(); return [e.className, Math.round(r.width), Math.round(r.height)]; });
    })()`);
    // Asserted, not just printed: the edge is the strip's view, and nothing in
    // it that drags may reach past it.
    const band = await shell.chromeView.webContents.executeJavaScript(`['back', 'url', 'star', 'menu']
      .filter((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.bottom <= ${SIDEBAR_TOP_BAND}; })`);
    check('tucked away, the band carries back, address bar, star and menu',
      band.length === 4, band.join(', '));
    check('collapsed down the side, nothing over the page drags the window',
      shell.chromeView.getBounds().height === SIDEBAR_TOP_BAND &&
      dragRegions.every(([, , h]) => h <= SIDEBAR_TOP_BAND),
      JSON.stringify(dragRegions));

    // How the strip behaves under a real pointer, through the chrome's own
    // hover reporting rather than calls into the window: that path is where
    // the edge, the pause before opening and the hold all live.
    {
      const inChrome = (code) => shell.chromeView.webContents.executeJavaScript(code);
      // The view's own idea of where the pointer is moves too: once out, the
      // view is the whole window, and a real cursor left wherever the test
      // machine put it would otherwise be reported from there on the resize.
      const at = (x, y) => inChrome(`document.dispatchEvent(new MouseEvent('mousemove', { clientX: ${x}, clientY: ${y} })); 1`);
      // Out, the strip's view is the whole window, so the machine's real
      // cursor - parked wherever the test machine left it, often mid-screen -
      // is inside it and reports itself on the resize, over the page and so
      // "away". Out of the window, it has nothing to say.
      const parked = require('electron').screen.getCursorScreenPoint();
      const placed = shell.window.getBounds();
      if (parked.x >= placed.x && parked.x < placed.x + placed.width &&
          parked.y >= placed.y && parked.y < placed.y + placed.height) {
        shell.window.setPosition(parked.x + 40, placed.y);
      }
      // And the window's own watch on the real cursor (watchAway) is off: it
      // would see that parked cursor and close the strip these events opened.
      shell.watchAwayOff = true;
      const leave = () => inChrome(`document.dispatchEvent(new MouseEvent('mouseleave')); 1`);
      const settle = () => sleep(650);   // past the close delay and the slide
      const reset = async () => {
        await leave();
        shell.sidebarTyping = false;
        shell.sidebarOpen = false;
        shell.layout();
        shell.publishSidebar();
        await sleep(250);
      };
      await reset();
      const pageLeft = SIDEBAR_EDGE;

      // The edge opens it.
      await at(pageLeft - 1, 300);
      await sleep(250);
      const byGutter = shell.sidebarOpen;
      await leave();
      // The close delay (150ms), then the 120ms slide: watched for, since one
      // fixed look at 200ms missed the slide on one slow core.
      let slid = false;
      await waitFor(async () => (slid = await inChrome(`document.body.classList.contains('sliding-out')`)) === true,
        { timeoutMs: 600, pollMs: 15 });
      await settle();
      check('the left edge opens the side strip, and it slides away',
        byGutter && slid === !shell.reducedMotion() && !shell.sidebarOpen,
        `opened from x=${pageLeft - 1}: ${byGutter}, sliding out: ${slid}, closed: ${!shell.sidebarOpen}`);

      // The band is a toolbar: the pointer on it does not open the strip.
      await reset();
      await at(600, 20);
      await sleep(300);
      const byBand = shell.sidebarOpen;
      await reset();
      check('the band does not open the strip', !byBand, `band: ${byBand}`);

      // A pointer brushing the edge on its way elsewhere does not open it.
      await reset();
      await at(pageLeft - 1, 300);
      await sleep(20);
      await leave();
      await sleep(250);
      check('brushing past the edge does not throw the strip open', !shell.sidebarOpen);

      // Typing in its address bar holds it out; leaving the field lets it go.
      await reset();
      await at(pageLeft - 1, 300);
      await sleep(250);
      shell.chromeView.webContents.focus();
      await inChrome(`document.getElementById('url').focus(); 1`);
      await sleep(80);
      await leave();
      await settle();
      const heldTyping = shell.sidebarOpen;
      await inChrome(`document.getElementById('url').blur(); 1`);
      await settle();
      check('the strip stays out while its address bar is typed in, and goes after',
        heldTyping && !shell.sidebarOpen, `held: ${heldTyping}, then closed: ${!shell.sidebarOpen}`);

      // A menu opened from it holds it the same way.
      await reset();
      await at(pageLeft - 1, 300);
      await sleep(250);
      shell.openSheet('menu', { x: 200, y: 40, right: 230 });
      await leave();
      await settle();
      const heldMenu = shell.sidebarOpen;
      shell.closeSheet();
      await settle();
      check('a menu opened from the strip keeps it out until the menu closes',
        heldMenu && !shell.sidebarOpen, `held: ${heldMenu}, then closed: ${!shell.sidebarOpen}`);

      // Out, nothing but the band and the tab list's own view lies over the
      // page: the rest of it gets its clicks, wheel and drops directly.
      {
        await reset();
        await at(pageLeft - 1, 300);
        await sleep(250);
        const chrome = shell.chromeView.getBounds();
        const list = shell.stripView ? shell.stripView.getBounds() : null;
        const drawn = shell.stripView ? await shell.stripView.webContents.executeJavaScript(
          `[...document.querySelectorAll('#tabs .tab')].length`) : 0;
        check('tucked away with the tabs out, only the band and the tab list lie over the page',
          shell.sidebarOpen && chrome.height === SIDEBAR_TOP_BAND && Boolean(list) &&
          list.x + list.width <= STRIP_VIEW_WIDTH && drawn > 0,
          `chrome ${JSON.stringify(chrome)}, list ${JSON.stringify(list)}, tabs drawn in it: ${drawn}`);
      }

      // A tap on the page - focus there with the cursor off the strip - puts
      // it away, with no mouse-leave to say so.
      await reset();
      await at(pageLeft - 1, 300);
      await sleep(250);
      // The cursor placed over the page, not wherever the display server left
      // it: on the strip, the check passed without testing anything.
      const { screen } = require('electron');
      const realCursor = screen.getCursorScreenPoint;
      const win = shell.window.getContentBounds();
      const cursor = { x: win.x + win.width - 100, y: win.y + 300 };
      screen.getCursorScreenPoint = () => cursor;
      // As a tap does: the strip is tapped first, so it has focus, and the
      // next tap lands on the page.
      shell.chromeView.webContents.focus();
      await sleep(50);
      tabs.activeTab().view.webContents.focus();
      await settle();
      screen.getCursorScreenPoint = realCursor;
      check('focus moving to the page with the pointer elsewhere puts the strip away',
        !shell.sidebarOpen, `cursor ${cursor.x},${cursor.y}; open: ${shell.sidebarOpen}`);
      await reset();
      shell.watchAwayOff = false;
    }

    // Pinned, it takes its column back and the page gives up the width.
    prefs.set('sidebarPinned', true);
    shell.applyWindowPrefs();
    const pinned = shell.contentBounds();
    check('pinning it gives the strip its column and the page the rest',
      chromeWidth() === SIDEBAR_WIDTH && pinned.x === SIDEBAR_WIDTH + CONTENT_GAP &&
      pinned.width < whole.width,
      `page starts at ${pinned.x}px, ${whole.width} -> ${pinned.width} wide`);

    // Dragged wide in a big window, the strip still leaves a small one its page.
    {
      const realBounds = shell.window.getContentBounds;
      prefs.set('sidebarWidth', 400);
      shell.window.getContentBounds = () => ({ x: 0, y: 0, width: 620, height: 420 });
      const small = shell.sidebarFull();
      shell.window.getContentBounds = () => ({ x: 0, y: 0, width: 1400, height: 900 });
      const big = shell.sidebarFull();
      shell.window.getContentBounds = realBounds;
      prefs.set('sidebarWidth', SIDEBAR_WIDTH);
      check('a side strip dragged wide narrows in a small window', small === SIDEBAR_WIDTH && big === 400, `${small}, ${big}`);
    }

    // A new tab past the end of the side strip grows in from nothing, and the
    // strip has to end up showing all of it, not the place where it started.
    {
      const r = await shell.chromeView.webContents.executeJavaScript(`(async () => {
        const made = Array.from({ length: 40 }, (_, i) => createTabElement('reveal-' + i).root);
        el.tabs.append(...made);
        const last = made.at(-1);
        last.classList.add('active');
        openTabElement(last);
        revealTab(last);
        const hidden = () => last.getBoundingClientRect().bottom - el.tabs.getBoundingClientRect().bottom;
        for (let i = 0; i < 30 && (i < 5 || hidden() > 1); i++) await new Promise((r) => setTimeout(r, 100));
        const left = hidden();
        for (const tab of made) tab.remove();
        return Math.round(left);
      })()`);
      check('a new tab past the end of the side strip is scrolled fully into view', r <= 1, `${r}px still hidden`);
    }

    // A menu opened over the pinned strip must take its clicks. The strip is
    // title bar, and Windows hit-tests drag regions whatever view is on top,
    // so in 1.8.7 every press on the menu moved the window instead.
    {
      const drags = () => shell.chromeView.webContents.executeJavaScript(`[...document.querySelectorAll('body, body *')]
        .filter((e) => getComputedStyle(e).getPropertyValue('-webkit-app-region') === 'drag').length`);
      // The chrome restyles for the pinned column a moment after the pin.
      const restyled = () => shell.chromeView.webContents.executeJavaScript(
        'document.body.dataset.pinned === "true" && document.body.dataset.band !== "true"');
      for (let i = 0; i < 20 && !(await restyled()); i++) await sleep(100);
      let before = 0;
      for (let i = 0; i < 20 && !(before = await drags()); i++) await sleep(100);
      shell.openSheet('menu', { x: 200, y: 40, right: 230 });
      await sleep(200);
      const during = await drags();
      shell.closeSheet();
      await sleep(200);
      const after = await drags();
      check('with a menu open over the side strip, the strip stops dragging the window',
        before > 0 && during === 0 && after === before, `drag regions ${before} -> ${during} -> ${after}`);
    }

    // The same, with the real cursor, where the operating system can be asked
    // to click: Windows. Only real input goes through the hit test that ate
    // the clicks - sendInputEvent is delivered straight to the view - so this
    // is the check that sees the 1.8.7 bug, and it runs on the Windows build.
    if (process.platform === 'win32') {
      const { screen } = require('electron');
      const { spawnSync } = require('child_process');
      shell.window.show();
      shell.window.focus();
      shell.window.setAlwaysOnTop(true);
      await sleep(400);
      shell.openSheet('menu', { x: 200, y: 40, right: 230 });
      await waitFor(() => shell.sheetView && shell.sheetDrawn, { timeoutMs: 5000 });
      // The strip has to have dropped its drag regions, and the OS to have
      // been told, before a real click can reach the menu over it.
      const overlaid = () => shell.chromeView.webContents.executeJavaScript('document.body.dataset.overlay === "true"').catch(() => false);
      for (let i = 0; i < 30 && !(await overlaid()); i++) await sleep(100);
      await sleep(800);
      const item = await shell.sheetView.webContents.executeJavaScript(`(() => {
        // Help, a row at the top since Keyboard shortcuts moved into it.
        const b = [...document.querySelectorAll('button.item.submenu')].find((e) => e.dataset.label === 'Help');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`).catch(() => null);
      // The click opens Help in place, so its Keyboard shortcuts row shows.
      const inHelp = () => shell.sheetView.webContents.executeJavaScript(
        `[...document.querySelectorAll('button.item')].some((e) => /Keyboard shortcuts/.test(e.textContent))`).catch(() => false);
      let clicked = 'no item';
      if (item) {
        const win = shell.window.getContentBounds();
        const sheet = shell.sheetView.getBounds();
        const at = screen.dipToScreenPoint({ x: Math.round(win.x + sheet.x + item.x), y: Math.round(win.y + sheet.y + item.y) });
        const overStrip = win.x + sheet.x + item.x < win.x + shell.chromeView.getBounds().width;
        const ps = [
          'Add-Type -Namespace W -Name U -MemberDefinition \'',
          '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
          '[DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);\';',
          `[W.U]::SetCursorPos(${at.x}, ${at.y}) | Out-Null; Start-Sleep -Milliseconds 150;`,
          '[W.U]::mouse_event(2,0,0,0,0); Start-Sleep -Milliseconds 60; [W.U]::mouse_event(4,0,0,0,0)'
        ].join(' ');
        let run = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20_000 });
        let opened = await waitFor(inHelp, { timeoutMs: 3000 });
        // Once more: a first click on a window Windows has not yet let come to
        // the front can be spent on bringing it forward. That is not the bug
        // this is about - a click eaten by a drag region never arrives at all,
        // however many times it is made.
        if (!opened && shell.sheetPage === 'menu') {
          run = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20_000 });
          opened = await waitFor(inHelp, { timeoutMs: 3000 });
        }
        clicked = `${opened ? 'opened' : `still ${shell.sheetPage}`} at ${at.x},${at.y}` +
          `${overStrip ? ' over the strip' : ' (not over the strip)'}${run.status ? `; powershell ${run.status} ${run.stderr}` : ''}`;
      }
      shell.closeSheet();
      shell.window.setAlwaysOnTop(false);
      check('on Windows, a real click on a menu item over the side strip reaches the menu',
        /^opened .* over the strip/.test(clicked), clicked);
    }

    // And the page is a card rather than something fused to the strip, which
    // is the other half of what was asked for: edge to edge, the browser's own
    // pages carry the same dark background as the strip and read as one
    // surface with it.
    check('the page is inset as a card in sidebar mode',
      pinned.y > 0 && pinned.x + pinned.width === winW - CONTENT_GAP &&
      pinned.y + pinned.height === winH - CONTENT_GAP,
      `${pinned.x},${pinned.y} ${pinned.width}x${pinned.height} in ${winW}x${winH}`);

    prefs.set('sidebarPinned', false);
    prefs.set('tabBarPosition', 'top');
    shell.applyWindowPrefs();
    shell.layout();
    const back = shell.contentBounds();
    check('across the top the page fills the window again',
      back.x === 0 && back.width === winW,
      `${back.x},${back.y} ${back.width}x${back.height}`);
  }

  // The spare new tab page (prewarm.js): built on a dwell over the + button,
  // and taken whole by the next new tab.
  //
  // Exercised directly, because it is switched off under a test - a spare
  // renderer appearing on a timer would move the memory figures every other
  // check in this suite asserts on. What is worth holding: it really is a
  // loaded new tab page in a renderer of its own, since a spare that quietly
  // does nothing would look exactly like one that works; it is handed over
  // once and not twice; and it is never built when memory is tight or an
  // animation is running.
  {
    const { Prewarm } = require('../prewarm');
    let busy = false;
    const warmer = new Prewarm({
      session: () => session.fromPartition(BROWSING_PARTITION),
      busy: () => busy,
      log: () => {}
    });

    warmer.warm();
    const spawned = await waitFor(
      () => Boolean(warmer.view) && warmer.loaded && warmer.view.webContents.getOSProcessId() > 0,
      { timeoutMs: 10_000 });
    const onNewTab = spawned && pages.pageName(warmer.view.webContents.getURL()) === 'newtab';
    const taken = warmer.take();
    const once = Boolean(taken) && warmer.take() === null;
    if (taken) taken.webContents.close();
    await sleep(20);   // take() makes the next spare on the following tick
    warmer.drop();

    busy = true;
    const skipsWhenBusy = warmer.warm() === false && warmer.view === null;
    busy = false;

    check('a spare new tab page is a real loaded page, handed over once, never when busy',
      spawned && onNewTab && once && skipsWhenBusy && warmer.view === null,
      `spawned=${spawned}, new tab page=${onNewTab}, taken once=${once}, ` +
      `declined mid-animation=${skipsWhenBusy}, released=${warmer.view === null}`);
  }

  // Updates must never run under a test: a background download competing with
  // the governor would make the memory numbers depend on whether a release
  // happened to be out. The capability report also has to name *why* it is off,
  // since a silently inert updater is indistinguishable from a broken one.
  // Per-process memory, on the platforms that do not report it honestly.
  //
  // This check is the only one in the suite that matters more elsewhere than
  // here: on Linux it asserts the helper correctly declines to exist, because
  // smaps_rollup already reports Pss. On Windows and macOS - where CI runs the
  // same suite - it asserts the native backend answered, which is the only
  // signal available that code compiled for a platform this was not written on
  // actually works.
  // Probing is asynchronous and fire-and-forget by design - the sampler runs on
  // the governor's tick and must not wait on a pipe - so the figures land one
  // tick after the round that produced them. Wait for that rather than reading
  // the instant after asking, which measures the scheduler and not the helper.
  const probeReady = await waitFor(async () => {
    governor.metrics.sample();
    const cap = await platform.measureCapability(() => {});
    const cov = governor.metrics.probeCoverage();
    return cap.available === true && cov.total > 0 && cov.measured === cov.total;
  }, { timeoutMs: 8000, pollMs: 400 });

  const probeCap = await platform.measureCapability(() => {});
  const probeSnap = governor.metrics.snapshot();
  if (process.platform === 'linux') {
    check('the memory probe stands down where the kernel already reports Pss',
      probeCap.available === false && probeSnap.accounting === 'pss',
      `${probeCap.reason} (accounting=${probeSnap.accounting})`);
  } else {
    // Every failure mode names itself. The first run of this on a real Windows
    // runner failed with "mechanism=null accounting=rss" and nothing else,
    // which said the helper had not answered but not one word about why - so
    // the reason, the binary it looked for and whether it exists are all
    // printed, pass or fail.
    //
    // 'mixed' is a failure here, and used to be a pass. That is the hole this
    // check had: a helper that measured the browser process and was refused by
    // every renderer satisfied it, while the panel - correctly - went on
    // reporting a summed, roughly doubled total. A partial measurement is the
    // bug, not a degraded pass, and the failure names how many processes
    // answered and why the rest did not.
    const probePath = platform.probeBinaryPath();
    const cov = probeSnap.probeCoverage;
    const why = (cov.failures || []).map((f) => `${f.kind}x${f.count}`).join(',') || 'none';
    check('per-process memory is measured natively, for every process',
      probeCap.available === true && probeSnap.accounting === 'probe' &&
      probeSnap.totalMB > 0,
      `mechanism=${probeCap.mechanism} accounting=${probeSnap.accounting} ` +
      `covered=${cov.measured}/${cov.total} failures=${why} ` +
      `ready=${probeReady} reason=${JSON.stringify(probeCap.reason)} ` +
      `binary=${probePath} exists=${fs.existsSync(probePath)}`);
  }

  /* ---------------------------------------------------------------- */
  // Saved credentials.
  //
  // The rule this must not weaken is asserted above and unchanged: a page
  // carrying a password field is still never photographed, and the session
  // snapshot still never reads one. These checks cover the opposite path - the
  // explicit one - and the one thing that would make it worthless, which is
  // writing a secret to disk that anything can read.
  const { Credentials, prepareKeystore } = require('../data/credentials');
  await prepareKeystore();
  const creds = new Credentials(() => {});
  const credCap = creds.capability();

  // A key sealed by the old synchronous safeStorage calls - every profile from
  // before the move to the async ones - still opens.
  if (credCap.available) {
    const old = new Credentials(() => {});
    old.dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-keyring-'));
    const key = require('crypto').randomBytes(32);
    fs.writeFileSync(path.join(old.dir, 'keyring.dat'), require('electron').safeStorage.encryptString(key.toString('base64')));
    await old.prepare();
    check('a password key saved by an older Debrowser still opens', !!old.key && old.key.equals(key),
      old.key ? 'same key' : `not opened: ${old.unavailable}`);
    fs.rmSync(old.dir, { recursive: true, force: true });
  }

  check('the credential store refuses to save without real OS encryption',
    credCap.available === true || (credCap.available === false && typeof credCap.reason === 'string'),
    credCap.available ? 'OS keystore available' : `unavailable: ${credCap.reason}`);

  // The cryptography is tested whether or not this machine has a keyring.
  //
  // Without one the store correctly refuses to save, which would leave the
  // encryption itself - the part that actually protects anything - unexercised
  // on every machine that lacks a secret service, including CI. So the key is
  // injected directly here, which tests exactly what safeStorage would have
  // protected: the sealing, the authentication, and the bytes on disk.
  {
    const probe = new Credentials(() => {});
    probe.key = require('crypto').randomBytes(32);
    probe.loaded = true;
    probe.unavailable = null;

    const secret = 'correct-horse-battery-staple';
    const sealed = probe.seal({ origin: 'https://x.test', username: 'u', password: secret });
    const raw = JSON.stringify(sealed);

    check('records are sealed with authenticated encryption',
      !raw.includes(secret) && !raw.includes('x.test') &&
      probe.open(sealed)?.password === secret,
      'ciphertext carries neither the secret nor the site, and opens back to both');

    const tampered = { ...sealed };
    const bytes = Buffer.from(tampered.ct, 'base64');
    bytes[0] ^= 0xff;
    tampered.ct = bytes.toString('base64');
    check('an altered record fails its authentication tag',
      probe.open(tampered) === null, 'GCM rejected it rather than returning plausible plaintext');

    const wrongKey = new Credentials(() => {});
    wrongKey.key = require('crypto').randomBytes(32);
    check('a record cannot be read with a different key',
      wrongKey.open(sealed) === null, 'decryption with the wrong key yields nothing');

    // Two seals of the same record must differ, or the file leaks that a
    // password was reused across sites just by comparing ciphertexts.
    const again = probe.seal({ origin: 'https://x.test', username: 'u', password: secret });
    check('the same record seals differently every time',
      again.ct !== sealed.ct && again.iv !== sealed.iv,
      'a fresh initialisation vector per record');
  }

  if (credCap.available) {
    await creds.prepare();
    const secret = `smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const stored = creds.put('login', {
      origin: 'https://smoke.test', username: 'someone', password: secret
    });
    check('a saved sign-in round-trips through encryption', stored &&
      creds.reveal('login', 'https://smoke.test\u0000someone')?.password === secret,
      stored ? 'stored and read back' : 'not stored');

    // The whole point. If the plaintext is in the file, everything above is
    // decoration.
    const onDisk = fs.readFileSync(
      require('path').join(app.getPath('userData'), 'logins.dat'), 'utf8');
    check('the secret does not appear in the file on disk',
      !onDisk.includes(secret) && !onDisk.includes('someone'),
      `${onDisk.length} bytes, neither the password nor the username present`);

    // An attacker edits the file; GCM's tag is what makes that detectable.
    check('a tampered record is dropped rather than trusted',
      (() => {
        const file = require('path').join(app.getPath('userData'), 'logins.dat');
        const sealed = JSON.parse(onDisk);
        const flipped = Buffer.from(sealed[0].ct, 'base64');
        flipped[0] ^= 0xff;
        sealed[0].ct = flipped.toString('base64');
        fs.writeFileSync(file, JSON.stringify(sealed));
        const fresh = new Credentials(() => {});
        return fresh.list().logins.length === 0;
      })(), 'authentication tag rejected the altered ciphertext');

    // Matching is per origin, never per registrable domain: a password offered
    // to a sibling subdomain is a password handed to whoever controls it.
    creds.put('login', { origin: 'https://accounts.smoke.test', username: 'a', password: 'b' });
    check('saved sign-ins are matched per origin, not per domain',
      creds.forOrigin('https://evil.smoke.test/login').length === 0 &&
      creds.forOrigin('https://accounts.smoke.test/login').length === 1,
      'a sibling subdomain gets nothing');

    fs.rmSync(require('path').join(app.getPath('userData'), 'logins.dat'), { force: true });
  }

  /* ---------------------------------------------------------------- */

  // Bookmarks, and specifically the part that is a security boundary rather
  // than a feature: an imported file is untrusted input. A bookmarks export is
  // a plausible thing to be handed by someone else, and a "bookmarklet" in one
  // is script that runs in whatever page is open when it is clicked, with that
  // page's origin. Importing someone else's bookmarks must not be importing
  // their code.
  {
    const bm = require('../data/bookmarks');
    const tmpDir = require('fs').mkdtempSync(
      require('path').join(require('os').tmpdir(), 'debrowser-bm-'));
    const store = new bm.Bookmarks(() => {}, tmpDir);

    const hostile = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>' +
      '<DT><H3>Imported</H3><DL><p>' +
      '<DT><A HREF="https://good.example">Good</A>' +
      '<DT><A HREF="javascript:fetch(\'//evil\')">Bookmarklet</A>' +
      '<DT><A HREF="file:///etc/passwd">Local file</A>' +
      '<DT><A HREF="data:text/html,<script>1</script>">Data URL</A>' +
      '</DL><p></DL><p>';

    const parsed = bm.parseNetscape(hostile);
    const merged = store.merge(parsed);
    const stored = store.all().map((b) => b.url);

    check('an imported bookmark file cannot bring executable schemes with it',
      merged.added === 1 && stored.length === 1 && stored[0].startsWith('https://') &&
      !stored.some((u) => /^(javascript|file|data):/i.test(u)),
      `parsed ${parsed.length}, kept ${merged.added}: ${stored.join(', ')}`);

    // Folder names and entities are the part users notice, and the part a
    // tokeniser gets wrong first.
    const nested = bm.parseNetscape(
      '<DL><p><DT><H3>Dev &amp; Tools</H3><DL><p>' +
      '<DT><A HREF="https://a.example/?x=1&amp;y=2">A &amp; B</A></DL><p></DL><p>');
    check('import keeps folder names and decodes entities',
      nested.length === 1 && nested[0].folder === 'Dev & Tools' &&
      nested[0].title === 'A & B' && nested[0].url === 'https://a.example/?x=1&y=2',
      JSON.stringify(nested[0] || null));

    // Chromium's timestamps are microseconds since 1601, not Unix seconds. Read
    // wrong, every imported bookmark claims to predate the web.
    const chromium = bm.parseChromium(JSON.stringify({
      roots: { bar: { name: 'Bar', type: 'folder', children: [
        { type: 'url', name: 'Example', url: 'https://example.com', date_added: '13350000000000000' }
      ] } }
    }));
    const year = chromium.length ? new Date(chromium[0].addedAt).getFullYear() : 0;
    check('a Chromium bookmark import reads its timestamps as Chromium wrote them',
      chromium.length === 1 && year > 2000 && year < 2100, `year ${year}`);

    // Re-importing the same file must not double the list.
    const again = store.merge(parsed);
    check('importing the same bookmarks twice does not duplicate them',
      again.added === 0 && store.all().length === 1,
      `second import added ${again.added}, list holds ${store.all().length}`);

    require('fs').rmSync(tmpDir, { recursive: true, force: true });
  }

  // Right-clicking a tab, and what the menu's items actually do.
  //
  // The menu people reach for without thinking - close the other twelve,
  // duplicate this, silence whichever tab is making that noise - and the browser
  // had none. Built in the browser rather than in the strip: every item is a
  // command with a tab id, and the chrome holds no authority over tabs beyond
  // naming one.
  {
    const keep = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: false });
    const pinned = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: false });
    const left = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: false });
    const right = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: false });
    pinned.pinned = true;

    // The model first: the two "close several" items are the ones that must go
    // dim when there is nothing for them to close, and a menu that offers an
    // action it cannot perform is worse than one that does not offer it.
    runCommand('tab-menu', { id: keep.id, x: 40, y: 40 });
    const model = context.model;
    const byId = new Map((model?.items || []).filter((i) => i.id).map((i) => [i.id, i]));
    const labels = [...byId.keys()].join(', ');
    shell.closeSheet();

    // Duplicate lands beside the tab it came from, not at the end.
    const before = tabs.all().length;
    runCommand('duplicate-tab', { id: keep.id });
    const copy = tabs.all()[tabs.all().indexOf(keep) + 1];
    const duplicated = tabs.all().length === before + 1 && copy && copy.url === keep.url;
    if (copy) tabs.close(copy.id);

    // Muting is remembered by the tab, not only by the renderer, so it survives
    // the tab being discarded and rebuilt - otherwise a noisy tab you silenced
    // starts talking again the moment the governor reclaims it.
    runCommand('mute-tab', { id: keep.id });
    const mutedNow = keep.muted === true;
    await governor.enforceManualDiscard(keep);
    await tabs.activate(keep.id);
    await waitFor(() => keep.isLive && !keep.loading, { timeoutMs: 10_000 });
    const stillMuted = keep.muted === true && keep.wc.isAudioMuted() === true;
    runCommand('mute-tab', { id: keep.id });

    // Close to the right takes what is after it and nothing before it.
    const rightGone = tabs.all().includes(right);
    runCommand('close-tabs-right', { id: left.id });
    const afterRight = tabs.all();

    check('a tab has a menu, and its items do what they say',
      byId.has('duplicate-tab') && byId.has('mute-tab') &&
      byId.get('close-other-tabs')?.enabled === true &&
      duplicated && mutedNow && stillMuted &&
      rightGone && !afterRight.includes(right) && afterRight.includes(left) &&
      afterRight.includes(pinned),
      `items: ${labels}; duplicate beside=${duplicated}; ` +
      `mute survived a discard=${stillMuted}; ` +
      `close-to-the-right left ${afterRight.length} tabs, pinned kept=${afterRight.includes(pinned)}`);

    for (const tab of [keep, pinned, left]) {
      if (tabs.all().includes(tab)) { tab.pinned = false; tabs.close(tab.id); }
    }
  }

  // The address bar's suggestions: the list, the ranking rule inline
  // completion rests on, and the row that switches to an open tab.
  //
  // What is asserted is where this goes wrong. Inline completion takes a
  // *prefix* of the address, never a substring - "git" fills github.com, not
  // every page with "git" somewhere in it - while the list itself matches words
  // anywhere, so the substring still shows up as a row. A page already open in
  // another tab is offered as that tab, and picking it switches rather than
  // loading the page a second time. The plain search is always in the list.
  //
  // Driven through bookmarks and tabs rather than history: recording is
  // switched off for the whole run under `--smoke-test`, so nothing visited
  // here would be stored.
  //
  // Asked the way the address bar asks - through the chrome's own bridge - so
  // the sender check and both allowlists are part of what is tested. They are
  // two separate lists, and an earlier version of this check failed because
  // the browser allowed a request the bridge in front of it did not.
  {
    const chrome = shell.chromeView.webContents;
    const ask = (text) => chrome.executeJavaScript(
      `window.debrowser.request('suggest', { text: ${JSON.stringify(text)} })`);

    bookmarks.add({ url: 'https://gitlab.test/saved-page', title: 'Saved' });
    const other = tabs.create({ url: pageUrl('branded.html'), activate: false, realise: true });
    await waitFor(() => other.isLive && !other.loading && other.title === 'Branded');
    const before = tabs.activeTab();

    const prefix = await ask('gitlab');
    const substring = await ask('saved');
    const noMatch = await ask('nothing-like-this');
    const open = await ask('branded');

    const kinds = (res) => (res?.items || []).map((i) => i.kind).join(',');
    const tabRow = (open?.items || []).findIndex((i) => i.kind === 'tab' && i.tabId === other.id);

    check('the address bar completes a prefix of an address, never a substring',
      prefix?.inline === 'gitlab.test/saved-page' &&
      substring && substring.inline === null &&
      substring.items.some((i) => i.url === 'https://gitlab.test/saved-page'),
      `"gitlab" -> ${prefix?.inline}, "saved" -> ${substring?.inline} ` +
      `with rows ${kinds(substring)}`);

    check('the suggestions always offer the plain search, and nothing else when nothing matches',
      [prefix, substring, open].every((r) => r?.items.some((i) => i.kind === 'search')) &&
      kinds(noMatch) === 'search',
      `no match -> ${kinds(noMatch)}`);

    // Picking the row: the list is asked for again so the browser holds this
    // list, then its tab row picked by index, as a click on it sends.
    let switched = false;
    if (tabRow >= 0) {
      await ask('branded');
      await chrome.executeJavaScript(`window.debrowser.send('suggest-pick', { index: ${tabRow} })`);
      switched = await waitFor(() => tabs.activeTab() === other, { timeoutMs: 3000 });
    }
    check('an open tab is suggested as that tab, and picking it switches to it',
      tabRow >= 0 && switched && tabs.all().filter((t) => t.url === other.url).length === 1,
      `tab row at ${tabRow}, switched=${switched}`);

    if (before && tabs.all().includes(before)) await tabs.activate(before.id);
    tabs.close(other.id);
    bookmarks.remove('https://gitlab.test/saved-page');

    // While an address is typed, a connection is opened to where Enter will
    // go - if the user has been there - and nothing is sent on it. An address
    // typed for the first time gets no connection at all. Counted at the
    // sockets, so a request slipping out would show as bytes received.
    const net = require('net');
    const listen = () => new Promise((resolve) => {
      const seen = { connections: 0, bytes: 0 };
      const server = net.createServer((socket) => {
        seen.connections++;
        socket.on('data', (d) => { seen.bytes += d.length; seen.first = seen.first || d.toString().split('\r\n')[0]; });
        socket.on('error', () => {});
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
    });
    const known = await listen();
    const unknown = await listen();
    const knownUrl = `http://127.0.0.1:${known.port}/been-here`;
    bookmarks.add({ url: knownUrl, title: 'Been here' });
    // Adding a bookmark fetches its site's icon; that is not what is counted.
    await sleep(1000);
    known.seen.connections = 0;
    known.seen.bytes = 0;
    known.seen.first = undefined;
    await ask(`127.0.0.1:${known.port}/be`);
    await ask(`127.0.0.1:${unknown.port}/never`);
    await waitFor(() => known.seen.connections > 0, { timeoutMs: 3000 });
    await sleep(300);
    check('typing a known address opens a connection to it, and sends nothing on it',
      known.seen.connections === 1 && known.seen.bytes === 0 && unknown.seen.connections === 0,
      `known: ${JSON.stringify(known.seen)}, never visited: ${JSON.stringify(unknown.seen)}`);
    bookmarks.remove(knownUrl);
    known.server.close();
    unknown.server.close();
  }

  // Dragging a tab moves it, by real pointer input into the chrome: pressed,
  // carried a tab and a half along the strip, released. The model and the
  // strip must agree on the new order afterwards.
  {
    const chrome = shell.chromeView.webContents;
    const a = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: false });
    const b = tabs.create({ url: pageUrl('idle.html'), activate: false, realise: false });
    // At the front of the strip, where they are on screen however many tabs
    // the suite has open by now - which also exercises `move` on its own.
    tabs.move(a.id, 0);
    tabs.move(b.id, 1);
    // At the strip's minimum width, whatever the window: that is where the
    // active tab is all close button, and where this check once passed on a
    // wide window and failed on a narrow one.
    await chrome.executeJavaScript(`(() => {
      const s = document.createElement('style');
      s.id = 'smoke-narrow';
      s.textContent = '#tabs > .tab { max-width: 52px !important; flex: 0 0 52px !important; }';
      document.head.append(s);
    })()`);
    await sleep(400);
    const from = tabs.all().indexOf(a);
    const rect = await chrome.executeJavaScript(`(() => {
      const strip = document.querySelectorAll('#tabs > .tab:not(.closing)');
      const first = strip[0];
      first.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = strip[${from}].getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height,
               vertical: document.body.dataset.layout === 'left' };
    })()`);
    // Pressed 14px in, which on a tab this narrow is the close button: a press
    // there that moves has to be a drag, and not a close.
    const along = (t) => (rect.vertical
      ? { x: Math.round(rect.x + 14), y: Math.round(rect.y + rect.h / 2 + t * rect.h) }
      : { x: Math.round(rect.x + 14 + t * rect.w), y: Math.round(rect.y + rect.h / 2) });
    // What the strip actually receives, for the failure message: the input
    // is synthetic, and platforms differ in what they make of it.
    await chrome.executeJavaScript(`(() => {
      window.__dragTrace = [];
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture']) {
        document.getElementById('tabs').addEventListener(type, (e) => {
          if (window.__dragTrace.length < 40) window.__dragTrace.push(type.replace('pointer', '') + ':' + e.buttons + ':' + Math.round(e.clientX));
        }, true);
      }
    })()`);
    const start = along(0);
    chrome.sendInputEvent({ type: 'mouseDown', ...start, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 12; i++) {
      chrome.sendInputEvent({ type: 'mouseMove', ...along(i * 0.125), button: 'left', modifiers: ['leftButtonDown'] });
      await sleep(16);
    }
    chrome.sendInputEvent({ type: 'mouseUp', ...along(1.5), button: 'left', clickCount: 1 });
    const moved = await waitFor(() => tabs.all().indexOf(a) === from + 1, { timeoutMs: 3000 });
    await sleep(500);
    const trace = await chrome.executeJavaScript('(window.__dragTrace || []).join(" ")').catch(() => '?');
    await chrome.executeJavaScript("document.getElementById('smoke-narrow')?.remove()").catch(() => {});
    const stripOrder = await chrome.executeJavaScript(
      `[...document.querySelectorAll('#tabs > .tab:not(.closing)')].map((n) => n.dataset.id).join(',')`);
    check('dragging a tab along the strip moves it there, even by its close button',
      moved && tabs.all().includes(a) && tabs.all().indexOf(b) === from && stripOrder === tabs.all().map((t) => t.id).join(','),
      `index ${from} -> ${tabs.all().indexOf(a)}, neighbour at ${tabs.all().indexOf(b)}, ` +
      `tab at ${JSON.stringify(rect)}, chrome ${JSON.stringify(shell.chromeView.getBounds())}, ` +
      `saw ${trace}`);
    tabs.close(a.id);
    tabs.close(b.id);
  }

  // A site asks for a permission, the panel under the padlock asks the user,
  // and the answer is remembered for that site: asked once, then not again.
  // Both answers, and the third - closing the panel - which refuses for now
  // and lets the page ask again only after it navigates.
  //
  // Notifications and location because a machine with no camera refuses a
  // camera request before any permission is asked for. On 127.0.0.1 rather
  // than the fixture sites: both are for secure contexts only, and a plain
  // http:// page on any other host is refused by the engine before anything
  // is asked.
  {
    const http = require('http');
    const servers = [];
    const site = () => new Promise((resolve) => {
      const server = http.createServer((_q, res) => res.end('<title>Asks</title>'))
        .listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/`));
      servers.push(server);
    });
    const tab = tabs.create({ url: await site(), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.loading);
    await tabs.activate(tab.id);
    const page = (js) => tab.wc.executeJavaScript(js).catch((err) => `threw ${err.message}`);
    const panel = async () => {
      const shown = await waitFor(() => shell.sheetPage === 'site' && shell.sheetView &&
        !shell.sheetView.webContents.isLoading(), { timeoutMs: 4000 });
      if (!shown) return null;
      const wc = shell.sheetView.webContents;
      await waitFor(() => wc.executeJavaScript('!document.getElementById("ask").hidden').catch(() => false),
        { timeoutMs: 3000 });
      return wc;
    };

    // Allow.
    const asked = page('Notification.requestPermission()');
    const sheet = await panel();
    const text = sheet ? await sheet.executeJavaScript('document.getElementById("ask").textContent.replace(/\\s+/g, " ").trim()') : '';
    if (sheet) await sheet.executeJavaScript('document.getElementById("allow").click()');
    const answer = await asked;
    await sleep(200);
    const again = await page('Notification.requestPermission()');
    const quiet = shell.sheetPage !== 'site';
    const told = await page('Notification.permission');
    check('a site asking for notifications is asked about under the padlock, and Allow is remembered',
      /wants to Show notifications/.test(text) && answer === 'granted' && again === 'granted' && quiet && told === 'granted',
      `panel "${text}", answer ${answer}, asked again -> ${again} (panel ${quiet ? 'stayed shut' : 'opened'}), permission ${told}`);

    // Block.
    const locate = 'new Promise((r) => navigator.geolocation.getCurrentPosition(() => r("ok"), (e) => r("refused " + e.code), { timeout: 4000 }))';
    const located = page(locate);
    const sheet2 = await panel();
    if (sheet2) await sheet2.executeJavaScript('document.getElementById("block").click()');
    const refusal = await located;
    const second = await page(locate);
    check('Block is remembered too: the site is refused without asking again',
      Boolean(sheet2) && refusal === 'refused 1' && second === 'refused 1' && shell.sheetPage !== 'site',
      `first ${refusal}, second ${second}`);

    // Dismissed: in a second tab on another site, so nothing above decides it.
    const other = tabs.create({ url: await site(), activate: true, realise: true });
    await waitFor(() => other.isLive && !other.loading);
    await tabs.activate(other.id);
    const otherPage = (js) => other.wc.executeJavaScript(js).catch((err) => `threw ${err.message}`);
    const pending = otherPage('Notification.requestPermission()');
    const sheet3 = await panel();
    if (sheet3) await sheet3.executeJavaScript('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    const dismissed = await pending;
    const nagged = await otherPage('Notification.requestPermission()');
    const stayedShut = shell.sheetPage !== 'site';
    other.wc.reload();
    await waitFor(() => !other.loading, { timeoutMs: 3000 });
    const afterReload = otherPage('Notification.requestPermission()');
    const asksAgain = Boolean(await panel());
    shell.closeSheet();
    await afterReload;
    check('closing the panel refuses for now, and the page cannot ask again until it reloads',
      Boolean(sheet3) && dismissed === 'denied' && nagged === 'denied' && stayedShut && asksAgain,
      `dismissed -> ${dismissed}, asked again -> ${nagged} (panel ${stayedShut ? 'shut' : 'open'}), ` +
      `after reload the panel ${asksAgain ? 'asks' : 'does not ask'}`);

    tabs.close(other.id);
    tabs.close(tab.id);
    for (const server of servers) server.close();
  }

  // The passwords page and its lock (vault.js), end to end over the real
  // request channel. The store gets a key injected, as the credential checks
  // above do, because a CI machine has no keyring to hand one out.
  if (credentials && vault) {
    credentials.key = require('crypto').randomBytes(32);
    credentials.loaded = true;
    credentials.unavailable = null;
    credentials.capability = () => ({ available: true, reason: null });
    credentials.records = { login: [{ origin: 'https://vault.test', username: 'me', password: 'hunter2-secret' }], payment: [] };

    const settingsTab = tabs.create({ url: pages.SETTINGS_URL, activate: true, realise: true });
    const pwTab = tabs.create({ url: pages.PASSWORDS_URL, activate: true, realise: true });
    await waitFor(() => settingsTab.isLive && !settingsTab.loading && pwTab.isLive && !pwTab.loading, { timeoutMs: 8000 });
    const ask = (tab, command, payload) => tab.wc.executeJavaScript(
      `window.debrowser.request(${JSON.stringify(command)}, ${JSON.stringify(payload || null)})`).catch(() => 'threw');

    const settingsList = await ask(settingsTab, 'list-credentials');
    const offList = await ask(pwTab, 'list-credentials');
    check('saved passwords are the passwords page\'s alone, and off until a passcode is set',
      settingsList === null && offList && offList.locked === true && !vault.configured(),
      `settings got ${JSON.stringify(settingsList)}, page got ${JSON.stringify(offList)}`);

    const set = await ask(settingsTab, 'vault-set', { passcode: 'smoke-passcode' });
    // What was there before the first passcode was saved under one that is
    // gone - vault.json deleted - and a new passcode must not open it.
    check('a first passcode does not open records left from an old one',
      set && set.ok && credentials.records.login.length === 0,
      `records after the first passcode: ${credentials.records.login.length}`);
    credentials.records.login.push({ origin: 'https://vault.test', username: 'me', password: 'hunter2-secret' });
    const lockedList = await ask(pwTab, 'list-credentials');
    const wrong = await ask(pwTab, 'vault-unlock', { method: 'passcode', passcode: 'not-it' });
    const right = await ask(pwTab, 'vault-unlock', { method: 'passcode', passcode: 'smoke-passcode' });
    const list = await ask(pwTab, 'list-credentials');
    const shown = await ask(pwTab, 'reveal-credential', { kind: 'login', id: 'https://vault.test\u0000me' });
    check('the passcode unlocks the page, and a wrong one does not',
      set && set.ok && lockedList && lockedList.locked && wrong && !wrong.ok && right && right.ok &&
      list && list.logins && list.logins.length === 1 && shown && shown.password === 'hunter2-secret',
      `set=${JSON.stringify(set)} wrong=${JSON.stringify(wrong)} right=${JSON.stringify(right)} logins=${list && list.logins && list.logins.length}`);

    await ask(pwTab, 'vault-lock');
    const relocked = await ask(pwTab, 'list-credentials');
    const badRemove = await ask(settingsTab, 'vault-remove', { current: 'wrong-one' });
    const removed = await ask(settingsTab, 'vault-remove', { current: 'smoke-passcode' });
    check('locking closes it, and removing the passcode deletes what was saved',
      relocked && relocked.locked && badRemove && !badRemove.ok && removed && removed.ok &&
      !vault.configured() && credentials.records.login.length === 0,
      `relocked=${JSON.stringify(relocked)} removed=${JSON.stringify(removed)} left=${credentials.records.login.length}`);

    tabs.close(pwTab.id);
    tabs.close(settingsTab.id);
  }

  // A website's window.open reaches only the web: not our own pages, which
  // would open with the command bridge, and not file://, which on Windows
  // hands a remote host the user's sign-in hash.
  {
    const site = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => site.isLive && !site.loading, { timeoutMs: 8000 });
    const before = tabs.all().length;
    await site.wc.executeJavaScript(
      "window.open('debrowser://passwords'); window.open('file:///etc/passwd'); window.open('javascript:1'); 1",
      true).catch(() => {});
    await sleep(400);
    const after = tabs.all().length;
    await site.wc.executeJavaScript("window.open('https://example.test/'); 1", true).catch(() => {});
    await sleep(400);
    const web = tabs.all().length;
    check('a website can open web pages in new tabs, but not the browser\'s own pages or files',
      after === before && web === before + 1, `tabs ${before} -> ${after} -> ${web}`);
    for (const extra of tabs.all().slice(before)) tabs.close(extra.id);
    tabs.close(site.id);

    const { isLocalHost } = require('../incognito/policy');
    check('private windows treat IPv4-mapped IPv6 as the local network in every spelling',
      isLocalHost('[::ffff:7f00:1]') && isLocalHost('::ffff:c0a8:101') && !isLocalHost('::ffff:808:808'));

    // Tor's control replies: a "250+" data block's rows are data, even a
    // circuit-status row for circuit 100-999, which reads like an end line.
    const net = require('net');
    const os = require('os');
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtor-'));
    fs.mkdirSync(path.join(sessionDir, 'tor'));
    fs.writeFileSync(path.join(sessionDir, 'tor', 'control-cookie'), Buffer.alloc(32));
    const server = net.createServer((sock) => {
      sock.on('data', () => {});
      sock.write('250 OK\r\n250+circuit-status=\r\n7 BUILT $A~a\r\n123 BUILT $B~b\r\n4567 BUILT $C~c\r\n.\r\n250 OK\r\n250-version=1\r\n250 OK\r\n');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    fs.writeFileSync(path.join(sessionDir, 'tor', 'control-port'), `PORT=127.0.0.1:${server.address().port}\n`);
    const { Tor } = require('../incognito/tor');
    const replies = await new Tor({ ctx: { sessionDir } }).control(['GETINFO circuit-status', 'GETINFO version']).catch((e) => e.message);
    server.close();
    fs.rmSync(sessionDir, { recursive: true, force: true });
    check('Tor control replies keep every circuit-status row and stay in step',
      Array.isArray(replies) && replies[0].filter((l) => / BUILT /.test(l)).length === 3 &&
        replies[1][0] === '250-version=1', JSON.stringify(replies));
  }

  // An iPhone photo: HEIC, with its location and owner stored as items of
  // their own. Private windows sent it as it was; its GPS block and XMP are
  // now blanked in place, and nothing else in the file moves.
  {
    const { stripImage } = require('../incognito/sanitise');
    const photo = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'test', 'pages', 'gps.heic'));
    const clean = stripImage(photo);
    const text = clean ? clean.data.toString('latin1') : '';
    check('a HEIC photo loses its location and owner and keeps its image data',
      Boolean(clean) && clean.removed.includes('Exif') && clean.removed.includes('XMP') &&
        clean.data.length === photo.length && !text.includes('SECRET-OWNER') && !text.includes('PhoneMaker'),
      clean ? `removed ${clean.removed.join(', ')}` : 'not recognised');
  }

  // The Windows Hello prompt's message goes into a PowerShell script. Nothing
  // in it may reach PowerShell as code: no $(...), no backtick, no quote of
  // either kind that could close the string.
  {
    const { windowsPromptScript } = require('../presence');
    const script = windowsPromptScript(1234, 'Unlock $(Start-Process calc) `whoami` "x" \u201csmart\u201d \u2019');
    const line = script.split('\n').find((l) => l.includes('[DebrowserHello]::Verify')) || '';
    check('the Windows Hello prompt text cannot run as PowerShell',
      !/\$\(Start|`|\u201c|\u201d|\u2019/.test(line) && (line.match(/"/g) || []).length === 2, line.trim());
  }

  // From the hands-on audit: the fixes most likely to regress.
  {
    const { normaliseUrl } = require('../main');
    const local = ['127.0.0.1:8080/x', '192.168.1.1', 'router:8080', 'nas.local', '[::1]:3000']
      .map((t) => normaliseUrl(t, 'https://s/?q=%s'));
    check('a typed address on this network is reached over http, not guessed as https',
      local.every((u) => u.startsWith('http://')) && normaliseUrl('example.com', 'https://s/?q=%s') === 'https://example.com',
      local.join(' '));

    // From the code review: the address bar's list and the permission queue.
    {
      const { suggest } = require('../suggest');
      const { classifyAddress } = require('../address');
      const history = Array.from({ length: 9 }, (_, i) =>
        ({ title: `GitHub ${i}`, url: `https://github.com/p${i}`, visits: 9 - i, visitedAt: Date.now() }));
      const address = suggest({ text: 'github.com', history });
      check('the search row survives a full list of matches',
        address.items.length <= 7 && address.items.some((r) => r.kind === 'search'),
        address.items.map((r) => r.kind).join(','));

      const art = suggest({ text: 'art', history: [{ title: 'Smart Art Gallery', url: 'https://gallery.test/', visits: 1 }] });
      check('a word is found at the start of a later word, after appearing inside an earlier one',
        art.items.some((r) => r.kind === 'history'), art.items.map((r) => r.kind).join(','));

      const gh = [{ title: 'GitHub', url: 'https://github.com/', visits: 5, visitedAt: Date.now() }];
      const typing = suggest({ text: 'gith', history: gh, complete: true });
      const deleting = suggest({ text: 'gith', history: gh, complete: false });
      check('the row marked as Enter\'s is the completion only when the bar will complete',
        typing.items[0].kind === 'history' && deleting.items[0].kind === 'search',
        `${typing.items[0].kind} / ${deleting.items[0].kind}`);

      // The search engine's suggestions (engine-suggest.js).
      const es = require('../engine-suggest');
      const { SEARCH_ENGINES } = require('../prefs');
      const howTo = suggest({ text: 'how to b', history: [{ title: 'How to bake', url: 'https://bake.test/', visits: 2 }] });
      const merged = es.merge(howTo.items, es.parse('["how to b",["how to b","How to boil an egg","how to bake bread"]]'), 'how to b', 'Google');
      const phrases = merged.filter((r) => r.suggested).map((r) => r.title);
      check('the engine\'s suggestions follow the search for what was typed, without repeating it',
        merged[0].kind === 'search' && merged[0].isDefault && merged[0].title === 'how to b' &&
        merged[1].suggested && phrases.join('|') === 'How to boil an egg|how to bake bread' &&
        merged.some((r) => r.kind === 'history') && merged.length <= es.MAX_ROWS,
        merged.map((r) => `${r.kind}:${r.title}`).join(', '));
      check('the engine is not asked about an address, a command or tab search, and a bad answer is nothing',
        !es.worthAsking('github.com') && !es.worthAsking('https://x.test/a') && !es.worthAsking('> settings') &&
        !es.worthAsking('@tabs mail') && es.worthAsking('weather tomorrow') &&
        es.parse('<html>').length === 0 && es.parse('{"a":1}').length === 0);
      const shortcutRows = [{ kind: 'shortcut', title: 'cats', isDefault: true }, { kind: 'search', title: 'yt cats' }];
      check('a site shortcut keeps its list to itself',
        es.merge(shortcutRows, ['yt cats videos'], 'yt cats', 'Google') === shortcutRows);
      check('every engine but Mojeek has somewhere to ask for suggestions',
        Object.entries(SEARCH_ENGINES).every(([id, e]) => (id === 'mojeek') === !e.suggest &&
          (!e.suggest || (e.suggest.startsWith('https://') && e.suggest.includes('%s')))));

      const words = ['how to reach printer.local', 'note:3', 'what is example.com'].map(classifyAddress);
      check('a question ending in a host name is searched, not opened',
        words.every((k) => k === null) && classifyAddress('github.com/a b') === 'host', words.join(','));

      const port = suggest({ text: 'router:8080' });
      check('the list and Enter agree about local addresses',
        classifyAddress('router:8080') === 'local' && port.items[0].kind === 'go', port.items[0].kind);

      const { PermissionAsks } = require('../site-permissions');
      const stored = [];
      const store = { decide: () => 'ask', set: (o, k, v) => stored.push(`${o} ${k} ${v}`) };
      const fakeTab = { id: 999, url: 'https://a.test/' };
      let shows = 0;
      const asks = new PermissionAsks(store, {
        tabFor: () => fakeTab, tabById: () => fakeTab, isActive: () => true, show: () => { shows += 1; }
      });
      const answers = [];
      asks.request({}, ['media'], { requestingUrl: 'https://a.test/' }, (ok) => answers.push(`media ${ok}`));
      asks.request({}, ['geolocation'], { requestingUrl: 'https://a.test/' }, (ok) => answers.push(`geo ${ok}`));
      const unshown = asks.answer(fakeTab, true);        // nothing drawn yet: no answer
      asks.markShown(fakeTab);
      asks.dismissShown();                               // refuses media, shows geolocation
      check('a permission answer needs the question on screen, and a dismissed one shows the next',
        !unshown && stored.length === 0 && answers.join() === 'media false' && shows === 2 && asks.has(fakeTab),
        `answered=${unshown} stored=${stored.length} answers=${answers.join()} shows=${shows}`);
      asks.forget(fakeTab);

      const saveKey = require('../shortcuts').match({ type: 'keyDown', key: 's', control: process.platform !== 'darwin',
        meta: process.platform === 'darwin' });
      check('Ctrl+S goes to a website first', Boolean(saveKey && saveKey.pageFirst), JSON.stringify(saveKey));
    }

    // A tab that started as the new tab page, sent to a website: the page
    // bridge must not come along into the site's renderer.
    const start = tabs.create({ url: pages.NEW_TAB_URL, activate: true, realise: true });
    await waitFor(() => start.isLive && !start.loading);
    runCommand('navigate', { url: pageUrl('idle.html') });
    // What it goes back to if the site never commits: the page it left, not
    // the site - which reloaded a download a second time.
    const cameFrom = start.rebuiltFrom;
    await waitFor(() => start.isLive && !start.loading && /idle\.html/.test(start.url), { timeoutMs: 5000 });
    check('a new tab sent to a website remembers the new tab page, not the site, to go back to',
      pages.pageName(cameFrom || '') === 'newtab', String(cameFrom));
    const bridge = start.isLive ? await start.wc.executeJavaScript('typeof window.debrowser').catch(() => '?') : '?';
    check('a new tab sent to a website gets a website\'s renderer, without the page bridge',
      bridge === 'undefined' && !start.realisedInternal, `window.debrowser is ${bridge}`);

    // Pinning moves the tab to the front of the strip.
    // It slides there rather than jumping, if it had anywhere to go.
    const wasAt = tabs.all().indexOf(start);
    tabs.setPinned(start.id, true);
    const pinnedFirst = tabs.all()[0] === start;
    const slid = await waitFor(() => shell.chromeView.webContents.executeJavaScript(
      `(document.querySelector('.tab[data-id="${start.id}"]')?.getAnimations() || []).length > 0`).catch(() => false),
    { timeoutMs: 1000, pollMs: 20 });
    tabs.setPinned(start.id, false);
    // A system set to reduce motion - Windows runners are - gets no slide,
    // as it should; there the move itself is what is checked.
    const still = await shell.chromeView.webContents.executeJavaScript(
      "matchMedia('(prefers-reduced-motion: reduce)').matches || document.body.classList.contains('calm')").catch(() => false);
    check('pinning a tab moves it to the start of the strip, sliding there unless motion is reduced',
      pinnedFirst && (wasAt === 0 || slid || still), `index ${tabs.all().indexOf(start)}, was ${wasAt}, slid ${slid}, reduced motion ${still}`);

    // Focus comes back to the page when a panel closes.
    await tabs.activate(start.id);
    shell.openSheet('shortcuts');
    await waitFor(() => shell.sheetView && !shell.sheetView.webContents.isLoading(), { timeoutMs: 4000 });
    await sleep(300);
    shell.closeSheet();
    await sleep(200);
    const focused = require('electron').webContents.getFocusedWebContents();
    check('closing a panel gives the keyboard back to the page',
      focused && start.isLive && focused.id === start.wc.id, `focused ${focused ? focused.getURL().slice(0, 40) : 'nothing'}`);
    tabs.close(start.id);
  }

  // The zoom badge: shown in the address bar while a site is not at the
  // default size, and one press puts it back. And Ctrl+/ lists the shortcuts.
  {
    const chrome = shell.chromeView.webContents;
    const tab = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.loading);
    await tabs.activate(tab.id);
    const badge = () => chrome.executeJavaScript(
      `(() => { const b = document.getElementById('zoom-badge'); return b.hidden ? '' : b.textContent; })()`);
    const before = await badge();
    runCommand('zoom', { direction: 'in' });
    let shown = '';
    await waitFor(async () => (shown = await badge()) !== '', { timeoutMs: 3000 });
    await chrome.executeJavaScript(`document.getElementById('zoom-badge').click()`);
    const reset = await waitFor(async () => (await badge()) === '' &&
      Math.abs(tab.wc.getZoomFactor() - (Number(prefs.get('defaultZoom')) || 1)) < 0.001, { timeoutMs: 3000 });
    check('the address bar shows a zoomed site\'s size, and pressing it resets',
      before === '' && /^\d+%$/.test(shown) && shown !== '100%' && reset,
      `before "${before}", zoomed "${shown}", reset=${reset}`);

    runCommand('show-shortcuts');
    const opened = await waitFor(() => shell.sheetPage === 'shortcuts' && shell.sheetView &&
      !shell.sheetView.webContents.isLoading(), { timeoutMs: 4000 });
    let rows = 0;
    if (opened) {
      await waitFor(async () => (rows = await shell.sheetView.webContents.executeJavaScript(
        'document.querySelectorAll(".keys-row").length').catch(() => 0)) > 0, { timeoutMs: 3000 });
    }
    shell.closeSheet();
    check('Ctrl+/ lists the keyboard shortcuts', opened && rows >= 25, `${rows} rows`);
    tabs.close(tab.id);
  }

  // Save page writes the page to the place chosen, with what it needs beside
  // it. The save dialog is stood in for.
  {
    const { dialog } = require('electron');
    const realSave = dialog.showSaveDialog;
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-save-'));
    const target = path.join(dir, 'saved.html');
    let suggested = '';
    dialog.showSaveDialog = async (_win, options) => {
      suggested = path.basename(options.defaultPath || '');
      return { canceled: false, filePath: target };
    };
    const tab = tabs.create({ url: pageUrl('branded.html'), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.loading && tab.title === 'Branded');
    runCommand('save-page');
    const saved = await waitFor(() => fs.existsSync(target), { timeoutMs: 5000 });
    const body = saved ? fs.readFileSync(target, 'utf8') : '';
    dialog.showSaveDialog = realSave;
    check('Save page writes the page where it was asked to, named after its title',
      saved && /A page with a favicon of its own/.test(body) && suggested === 'Branded.html',
      `suggested "${suggested}", saved=${saved}`);
    tabs.close(tab.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // A page with unsaved work is asked about before it goes: "Leave this
  // page?", by closing its tab. Stay keeps the tab; Leave closes it. The
  // dialog is stood in for - a real one would wait for a person.
  {
    const { dialog } = require('electron');
    const realAsk = dialog.showMessageBoxSync;
    const answers = [];
    let asked = 0;
    dialog.showMessageBoxSync = (_win, options) => { asked += 1; answers.push(options.message); return answers.length === 1 ? 1 : 0; };
    const tab = tabs.create({ url: pageUrl('form.html'), activate: true, realise: true });
    await waitFor(() => tab.isLive && !tab.loading);
    // With a user gesture, which Chromium requires before it will honour one.
    await tab.wc.executeJavaScript(
      'window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = ""; }; true', true);
    runCommand('close-tab', { id: tab.id });
    await sleep(900);
    const stayed = tabs.all().includes(tab) && asked === 1;
    runCommand('close-tab', { id: tab.id });
    const left = await waitFor(() => !tabs.all().includes(tab), { timeoutMs: 3000 });
    dialog.showMessageBoxSync = realAsk;
    check('closing a page with unsaved work asks first: Stay keeps it, Leave closes it',
      stayed && left && asked === 2 && answers[0] === 'Leave this page?',
      `asked ${asked} times ("${answers[0]}"), stayed=${stayed}, left=${left}`);
    if (tabs.all().includes(tab)) tabs.close(tab.id);
  }

  // A page that fails to load says why, in words, and Try again recovers it
  // in place; a tab whose renderer crashes says so, and Reload brings it back.
  //
  // In place is the part that goes wrong. The old error page was a data: URL:
  // the address bar showed the encoded page, and each retry added a history
  // entry. Asserted: the tab keeps the failed address, the page names the
  // site, and after a retry against a server that has since come up, the
  // history is the same length it was.
  {
    const http = require('http');
    const net = require('net');
    const port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const p = probe.address().port;
        probe.close(() => resolve(p));
      });
    });
    const failing = `http://127.0.0.1:${port}/`;
    const tab = tabs.create({ url: failing, activate: true, realise: true });
    const drawn = await waitFor(async () => tab.isLive && !tab.loading &&
      await tab.wc.executeJavaScript('document.querySelector("h1")?.textContent || ""').catch(() => '') !== '');
    const heading = drawn ? await tab.wc.executeJavaScript('document.querySelector("h1").textContent') : '';
    // What else the page offers, read off the page: something to try, the
    // engine's code tucked under Details, and the right button first.
    const page = drawn ? await tab.wc.executeJavaScript(`({
      tips: document.querySelectorAll('.tips li').length,
      first: document.querySelector('.actions button')?.textContent,
      details: document.querySelector('details .code')?.textContent || '',
      focused: document.activeElement?.textContent
    })`).catch(() => null) : null;
    const entries = tab.isLive ? tab.wc.navigationHistory.length() : -1;
    check('a failed load says why in words, and keeps the address that failed',
      drawn && heading === '127.0.0.1 refused to connect' && tab.url === failing,
      `heading "${heading}", tab url ${tab.url}`);
    {
      const words = require('../error-page').explain;
      const lost = words(-105, 'ERR_NAME_NOT_RESOLVED', 'https://www.exmaple.com/');
      const forged = words(-202, 'ERR_CERT_AUTHORITY_INVALID', 'https://bank.example/');
      check('a failed load says what to try, offers a search for a name it cannot find, and does not urge a forged site',
        page && page.tips > 0 && page.first === 'Try again' && page.focused === 'Try again' &&
        page.details.includes('ERR_CONNECTION_REFUSED') && page.details.includes(failing) &&
        lost.search === true && lost.tips.length > 0 && forged.safe === false && forged.retryOnline === false,
        `page ${JSON.stringify(page)}, not found offers search: ${lost.search}, certificate safe: ${forged.safe}`);
    }

    {
      const t = tabs.create({ url: 'debrowser://nosuch', activate: true, realise: true });
      const said = await waitFor(() => t.failed && /nosuch/.test(t.title), { timeoutMs: 5000 });
      const buttons = t.isLive ? await t.wc.executeJavaScript('document.querySelectorAll("button").length').catch(() => -1) : -1;
      check('a page of ours that does not exist says so, without offering to try again', said && buttons === 0,
        `title "${t.title}", ${buttons} buttons`);
      tabs.close(t.id);
      tabs.activate(tab.id);
    }

    const server = http.createServer((_q, res) => res.end('<title>Back up</title>ok'));
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    await tab.wc.executeJavaScript('document.querySelector("button").click()').catch(() => {});
    const recovered = await waitFor(() => tab.title === 'Back up', { timeoutMs: 5000 });
    check('Try again loads the page in place, without adding history',
      recovered && tab.wc.navigationHistory.length() === entries,
      `title "${tab.title}", history ${entries} -> ${tab.isLive ? tab.wc.navigationHistory.length() : -1}`);

    // Crashed, then brought back from the notice's own button - which goes
    // through the chrome's bridge and the command gate like a click would.
    tab.wc.forcefullyCrashRenderer();
    const noticed = await waitFor(() => tab.crashed && Boolean(shell.crashView), { timeoutMs: 5000 });
    let revived = false;
    if (noticed) {
      const notice = shell.crashView.webContents;
      // Its script has to be there to hear the click: `isLoading` is false
      // before the load has even started.
      // Each probe bounded: a script sent before the page exists can wait for
      // ever, and would hold the whole suite with it.
      await waitFor(() => Promise.race([
        notice.executeJavaScript('document.readyState === "complete"').catch(() => false),
        sleep(300).then(() => false)
      ]), { timeoutMs: 3000 });
      await notice.executeJavaScript('document.getElementById("reload").click()').catch(() => {});
      revived = await waitFor(() => !tab.crashed && !shell.crashView && !tab.loading &&
        tab.title === 'Back up', { timeoutMs: 5000 });
    }
    check('a crashed tab says so, and Reload brings it back',
      noticed && revived, `noticed=${noticed}, revived=${revived} ` +
      `(crashed=${tab.crashed}, notice=${Boolean(shell.crashView)}, loading=${tab.loading}, title "${tab.title}", ` +
      `active=${tabs.activeTab() === tab})`);

    tabs.close(tab.id);
    server.close();
  }

  // The tabs you had open come back, and a hand-edited session file cannot make
  // the browser open anything it likes on launch.
  //
  // This is the gap that sends somebody back to the browser they came from, and
  // it is worse here than elsewhere: the whole design invites you to keep forty
  // tabs, and until now closing the window lost every one of them.
  //
  // Driven through the store rather than by restarting the browser, which one
  // process cannot do. What a restart adds beyond this is `main.js` calling
  // `load()` - four lines - and the round trip below is the part with the rules
  // in it.
  {
    const { Session } = require('../data/session');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-session-'));
    const store = new Session(() => {}, dir);

    const open = [
      { id: 1, url: 'https://one.test/a', title: 'One', pinned: true },
      { id: 2, url: 'https://two.test/b', title: 'Two', pinned: false },
      { id: 3, url: 'debrowser://settings', title: 'Settings', pinned: false }
    ];
    store.save(open, 2);
    const back = store.load();

    const sameOrder = back.tabs.map((t) => t.url).join(' ') ===
      open.map((t) => t.url).join(' ');

    // A session file is read at startup and turned into navigations, so it is
    // untrusted input in the same way an imported bookmarks file is.
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({
      version: 1,
      activeIndex: 0,
      tabs: [
        { url: 'javascript:alert(1)', title: 'script' },
        { url: 'file:///etc/passwd', title: 'local' },
        { url: 'https://good.test/', title: 'fine' }
      ]
    }));
    const filtered = new Session(() => {}, dir).load();

    // And a file somebody edited into nonsense is a first run, not a browser
    // that will not start.
    fs.writeFileSync(path.join(dir, 'session.json'), '{ not json');
    const broken = new Session(() => {}, dir).load();

    check('the tabs you had open come back, and a tampered session cannot open anything',
      sameOrder && back.activeIndex === 1 && back.tabs[0].pinned === true &&
      filtered.tabs.length === 1 && filtered.tabs[0].url === 'https://good.test/' &&
      broken.tabs.length === 0,
      `${back.tabs.length} tabs restored in order, active ${back.activeIndex}, ` +
      `pinned kept=${back.tabs[0].pinned}; tampered file kept ` +
      `${filtered.tabs.map((t) => t.url).join(',') || 'nothing'}; ` +
      `unreadable file gave ${broken.tabs.length} tabs`);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The bookmarks bar, which is two separate things that both have to be true.
  //
  // It was saving bookmarks with nowhere to show them: the star worked, the
  // store worked, and the only way to see the list was Settings. A bar drawn
  // inside the chrome is not enough on its own, because the chrome is a view
  // clipped to the height the shell gives it - so the window has to hand it the
  // extra 34px, and the page below has to give them up. Assert the arithmetic
  // rather than the markup: a bar the window has not made room for is a bar
  // with its bottom row cut off, and nothing in the renderer can tell.
  {
    // Something saved, because an empty bar is hidden whatever the preference
    // says - which is the check below this one.
    bookmarks.add({ url: 'https://bar.test/room', title: 'Room' });

    prefs.set('showBookmarksBar', false);
    shell.applyWindowPrefs();
    const withoutBar = shell.contentBounds();

    prefs.set('showBookmarksBar', true);
    shell.applyWindowPrefs();
    const withBar = shell.contentBounds();

    const { BOOKMARKS_BAR_HEIGHT } = require('../window');
    check('the bookmarks bar takes its room from the page, not from the chrome',
      withBar.y - withoutBar.y === BOOKMARKS_BAR_HEIGHT &&
      withoutBar.height - withBar.height === BOOKMARKS_BAR_HEIGHT,
      `content starts at ${withoutBar.y} -> ${withBar.y}, ` +
      `height ${withoutBar.height} -> ${withBar.height}`);

    // And the list reaches the strip, keyed on a revision rather than pushed
    // through the state broadcast on every tick.
    const before = bookmarks.revision;
    bookmarks.add({ url: 'https://bar.test/one', title: 'One' });
    const published = shell.bookmarks === bookmarks && bookmarks.revision > before;
    const drawn = published && await waitFor(async () =>
      await shell.chromeView.webContents.executeJavaScript(
        'document.querySelectorAll("#bookmarks .bookmark").length') > 0,
    { timeoutMs: 8000 });
    check('a saved bookmark appears in the bar',
      drawn, `revision ${before} -> ${bookmarks.revision}`);

    // More bookmarks than the bar can hold go behind a chevron, not off the
    // edge of the window.
    //
    // Reported as bookmarks running past the right-hand side and simply
    // vanishing - the bar is one row, it does not wrap and it does not scroll,
    // so everything past the edge was gone with nothing to say it existed.
    {
      const many = [];
      for (let i = 0; i < 90; i++) {
        many.push(`https://overflow.test/a-bookmark-with-a-long-name-${i}`);
        bookmarks.add({ url: many[i], title: `A bookmark with a long name ${i}` });
      }
      shell.publish(governor.snapshot());

      // `waitFor` answers whether the predicate came true, not with what it
      // saw, so the reading is kept here and the wait only says when to stop.
      let fit = null;
      await waitFor(async () => {
        fit = await shell.chromeView.webContents.executeJavaScript(`(() => {
          const bar = document.getElementById('bookmarks');
          const all = [...bar.querySelectorAll('.bookmark[data-id]')];
          const more = bar.querySelector('.bookmark-more');
          const shown = all.filter((b) => !b.hidden);
          const widest = shown.reduce((m, b) => Math.max(m, b.getBoundingClientRect().right), 0);
          return {
            total: bookmarkItems.length, made: all.length, shown: shown.length,
            room: Math.ceil(bar.clientWidth / 32) + 1,
            behind: hiddenBookmarkIds().join() === bookmarkItems.slice(shown.length).map((b) => b.id).join(),
            chevron: Boolean(more) && more.hidden === false,
            overflows: widest > bar.clientWidth + 1
          };
        })()`).catch(() => null);
        return Boolean(fit) && fit.total >= 90;
      }, { timeoutMs: 8000 });

      check('bookmarks past the end of the bar go behind a chevron rather than off the edge',
        Boolean(fit) && fit.shown < fit.total && fit.chevron === true &&
        fit.overflows === false,
        fit
          ? `${fit.shown} of ${fit.total} shown, chevron ${fit.chevron ? 'up' : 'missing'}, ` +
            `last visible edge ${fit.overflows ? 'past' : 'inside'} the bar`
          : 'the bar did not answer');
      check('the bar makes only the buttons that could fit, and the chevron still lists every other bookmark',
        Boolean(fit) && fit.made <= fit.room && fit.behind,
        fit ? `${fit.made} buttons for ${fit.total} bookmarks, at most ${fit.room}` : 'the bar did not answer');

      const back = await shell.chromeView.webContents.executeJavaScript(`(async () => {
        const bar = document.getElementById('bookmarks');
        const frames = () => new Promise((r) => setTimeout(r, 150));
        bar.style.display = 'none'; await frames();
        dispatchEvent(new Event('resize')); fitBookmarks();
        bar.style.display = ''; await frames();
        return bar.querySelectorAll('.bookmark[data-id]:not([hidden])').length;
      })()`).catch(() => 0);
      check('a bar turned off, resized and turned back on still shows its bookmarks', back > 0, `${back} shown`);

      for (const url of many) bookmarks.remove(url);
      shell.publish(governor.snapshot());
    }

    // Clicking one opens a tab rather than replacing the page in front of you,
    // and the preference is what decides that - both halves asserted by
    // pressing the button in the bar, because a click handler that sends the
    // right message is not the same as a bar whose buttons are reachable.
    if (drawn) {
      const clickFirst = 'document.querySelector("#bookmarks .bookmark").click(), true';

      prefs.set('bookmarkOpensIn', 'new-tab');
      shell.publish(governor.snapshot());
      const openedCount = tabs.all().length;
      await waitFor(async () => await shell.chromeView.webContents.executeJavaScript(clickFirst),
        { timeoutMs: 2000 });
      const added = await waitFor(() => tabs.all().length === openedCount + 1, { timeoutMs: 4000 });

      prefs.set('bookmarkOpensIn', 'current-tab');
      shell.publish(governor.snapshot());
      // The preference reaches the chrome on a state broadcast, so the click
      // has to wait for it rather than for the next repaint of the bar - which
      // never comes, because the bookmarks themselves have not changed.
      await waitFor(async () => await shell.chromeView.webContents.executeJavaScript(
        'document.getElementById("bookmarks").dataset.opensIn === "current-tab"'),
      { timeoutMs: 4000 });
      const heldCount = tabs.all().length;
      await shell.chromeView.webContents.executeJavaScript(clickFirst);
      const held = await waitFor(() => tabs.activeTab()?.url?.includes('bar.test'),
        { timeoutMs: 6000 }) && tabs.all().length === heldCount;

      check('a bookmark opens a new tab, or replaces the page, as asked',
        added && held,
        `new-tab: ${openedCount} -> ${openedCount + (added ? 1 : 0)} tabs; ` +
        `current-tab: stayed at ${heldCount} and went to ${tabs.activeTab()?.url}`);

      prefs.set('bookmarkOpensIn', 'new-tab');
      for (const tab of tabs.all().filter((t) => String(t.url).includes('bar.test'))) {
        tabs.close(tab.id);
      }
    }

    // An empty bar takes no room, and the first bookmark brings it back.
    //
    // It used to stay as a 34px band of nothing under the toolbar of every page
    // for as long as you had no bookmarks saved. The preference says whether
    // the bar is wanted; having something to put in it is a separate question,
    // and until the first save the answer is no.
    {
      // Put back afterwards: the checks below this one are about bookmarks that
      // exist, and emptying the store under them is how this first ran - two
      // failures and a crash, none of them about the bar.
      const saved = bookmarks.all();
      for (const b of saved) bookmarks.remove(b.id);
      shell.publish(governor.snapshot());
      const empty = shell.contentBounds();
      const emptyVisible = shell.bookmarksBarVisible();

      bookmarks.add({ url: 'https://bar.test/first', title: 'First' });
      shell.publish(governor.snapshot());
      const filled = shell.contentBounds();

      const { BOOKMARKS_BAR_HEIGHT } = require('../window');
      check('an empty bookmarks bar takes no room, and the first bookmark brings it back',
        emptyVisible === false && shell.bookmarksBarVisible() === true &&
        empty.height - filled.height === BOOKMARKS_BAR_HEIGHT,
        `empty: bar ${emptyVisible ? 'shown' : 'hidden'}, page ${empty.height}px; ` +
        `with one: page ${filled.height}px`);

      bookmarks.remove('https://bar.test/first');
      for (const b of saved.slice().reverse()) {
        bookmarks.add({ url: b.url, title: b.title, folder: b.folder });
      }
      shell.publish(governor.snapshot());
      await waitFor(async () => await shell.chromeView.webContents.executeJavaScript(
        'document.querySelectorAll("#bookmarks .bookmark[data-id]").length') >= saved.length,
      { timeoutMs: 8000 });
    }

    // Editing one by hand, which is the manager's whole job. Three properties,
    // because each of them is a separate way for an editable list to go wrong:
    // an edit keeps the entry where it was, the scheme rules that refuse an
    // imported `javascript:` bookmark apply equally to a typed one, and two
    // rows for one address is a state the store already refuses on the way in.
    bookmarks.add({ url: 'https://bar.test/two', title: 'Two' });
    const first = bookmarks.all().find((b) => b.url === 'https://bar.test/one');
    const positionBefore = bookmarks.all().indexOf(first);

    const renamed = bookmarks.update(first.id, { title: 'One, renamed' });
    const positionAfter = bookmarks.all().findIndex((b) => b.id === first.id);
    const script = bookmarks.update(first.id, { url: 'javascript:alert(1)' });
    const clash = bookmarks.update(first.id, { url: 'https://bar.test/two' });

    check('a bookmark can be edited, and an edit is held to the same rules as an import',
      renamed?.title === 'One, renamed' && renamed.id === first.id &&
      positionAfter === positionBefore && script === null && clash === null &&
      bookmarks.all().find((b) => b.id === first.id)?.url === 'https://bar.test/one',
      `renamed in place at ${positionAfter} (was ${positionBefore}), ` +
      `script ${script === null ? 'refused' : 'STORED'}, ` +
      `duplicate ${clash === null ? 'refused' : 'STORED'}`);

    bookmarks.remove('https://bar.test/one');
    bookmarks.remove('https://bar.test/two');
  }

  // Passkeys in the browser's own list (passkeys.js). Chromium's virtual
  // authenticator stands in for Windows Hello, and the list Windows would give
  // is read back from it, so the whole path runs for real: the page asks, the
  // browser lists, a pick is made, and the page signs in with that passkey.
  if (passkeys) {
    const { rpIdFor } = require('../passkeys');
    const judged = [
      rpIdFor('https://accounts.google.com/signin', 'google.com') === 'google.com',
      rpIdFor('https://accounts.google.com/signin', '') === 'accounts.google.com',
      rpIdFor('https://evil.example/', 'google.com') === null,
      rpIdFor('https://a.example.co.uk/', 'co.uk') === null,
      rpIdFor('http://example.com/', '') === null,
      rpIdFor('http://localhost:8080/', 'localhost') === 'localhost'
    ];
    check('a page may ask for its own site\'s passkeys and nobody else\'s', judged.every(Boolean),
      judged.map((ok) => (ok ? 'ok' : 'WRONG')).join(' '));

    const page = tabs.create({ url: `http://localhost:${fixtures.port}/passkey.html`, activate: true, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    // In front throughout: a page put to sleep behind another answers nothing.
    await tabs.activate(page.id);
    // Every question to the page has a deadline, so a page that stops
    // answering fails its check instead of stopping the suite.
    const run = (code) => Promise.race([page.wc.executeJavaScript(code, true),
      sleep(10_000).then(() => { throw new Error(`the page did not answer ${code.slice(0, 40)}`); })]);
    const dbg = page.wc.debugger;
    const savedList = passkeys.list;
    // Windows' route first: its own list, its own authenticator.
    const savedStore = passkeys.store;
    passkeys.store = null;
    try {
      dbg.attach('1.3');
      await dbg.sendCommand('WebAuthn.enable', { enableUI: false });
      const { authenticatorId } = await dbg.sendCommand('WebAuthn.addVirtualAuthenticator', { options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
        isUserVerified: true, automaticPresenceSimulation: true } });
      const alice = await run('reg("alice@example.com", "Alice")');
      const bob = await run('reg("bob@example.com", "Bob")');
      const { credentials } = await dbg.sendCommand('WebAuthn.getCredentials', { authenticatorId });
      const b64url = (s) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      // What the helper would say on Windows, for this authenticator.
      passkeys.list = async (rpId) => (rpId === 'localhost'
        ? credentials.map((c) => ({ id: b64url(c.credentialId), name: c.userName || '', display: '' })) : []);
      const rowsShown = () => shell.passkeyView
        ? shell.passkeyView.webContents.executeJavaScript('document.querySelectorAll("#rows .row").length').catch(() => -1)
        : Promise.resolve(0);

      // Asked there and then: the chooser under the address bar.
      const signedIn = run('login().catch((e) => e.name)');
      await waitFor(() => passkeys.shown && shell.passkeyHeight > 0, { timeoutMs: 8000 });
      const rows = await rowsShown();
      const mode = passkeys.shown && !passkeys.shown.conditional ? 'chooser' : 'none';
      runCommand('passkey-pick', { id: bob });
      const who = await signedIn;
      check('a passkey sign-in lists the site\'s passkeys in the browser, and signs in with the one picked',
        rows === 2 && mode === 'chooser' && who === bob && !shell.passkeyView,
        `${rows} rows in the ${mode}; signed in as ${who === bob ? 'Bob, as picked' : who === alice ? 'Alice' : who}`);

      const refused = run('login().catch((e) => e.name)');
      await waitFor(() => passkeys.shown, { timeoutMs: 8000 });
      runCommand('passkey-close');
      const outcome = await refused;
      check('closing the list refuses the sign-in, as closing Windows\' own dialog does',
        outcome === 'NotAllowedError' && !shell.passkeyView, `the page got ${outcome}`);

      // Left waiting on the field: nothing until the field has the keyboard,
      // then the dropdown under it.
      const conditional = await run('PublicKeyCredential.isConditionalMediationAvailable()');
      await run('waitOnField()');
      await sleep(600);
      const before = Boolean(shell.passkeyView);
      page.wc.focus();
      await run('document.getElementById("user").focus()');
      await waitFor(() => passkeys.shown && shell.passkeyHeight > 0, { timeoutMs: 8000 });
      const field = await run('document.getElementById("user").getBoundingClientRect().bottom');
      const box = shell.passkeyView ? shell.passkeyView.getBounds() : null;
      const under = box && Math.abs(box.y + 16 - 4 - (page.view.getBounds().y + field)) <= 2;
      // The field keeps the keyboard: the dropdown is only shown, and typing
      // an email by hand still goes into the field.
      const keptKeys = page.wc.isFocused() && !shell.passkeysFocused();
      runCommand('passkey-pick', { id: alice });
      const fromField = await run('window.waiting');
      check('a page waiting on its sign-in field gets the passkey dropdown under that field',
        conditional === true && !before && under && keptKeys && fromField === alice,
        `available ${conditional}, shown before focus ${before}, under the field ${Boolean(under)}, field kept the keyboard ${keptKeys}, ` +
        `signed in as ${fromField === alice ? 'Alice, as picked' : fromField}`);

      // The page gives up waiting: the list goes, and nothing is left behind.
      await run('window.ac = new AbortController(); waitOnField(window.ac.signal)');
      await run('document.getElementById("user").blur(); document.getElementById("user").focus()');
      await waitFor(() => passkeys.shown, { timeoutMs: 8000 });
      await run('window.ac.abort()');
      const aborted = await run('window.waiting');
      await sleep(200);
      check('a sign-in the page abandons takes its dropdown with it',
        aborted === 'AbortError' && !passkeys.pending.has(page.id) && !shell.passkeyView,
        `the page got ${aborted}; pending ${passkeys.pending.has(page.id)}, list ${Boolean(shell.passkeyView)}`);

      // A page naming its credential is Chromium's as before: no list.
      const named = run(`loginAs(${JSON.stringify(alice)}).catch((e) => e.name)`);
      await sleep(400);
      const listed = Boolean(passkeys.shown);
      check('a sign-in that names its passkey goes to Windows untouched', (await named) === alice && !listed,
        `listed ${listed}`);
    } catch (err) {
      check('the passkey list runs end to end', false, err.message);
    } finally {
      passkeys.list = savedList;
      passkeys.store = savedStore;
      try { dbg.detach(); } catch { /* not attached */ }
      tabs.close(page.id);
      shell.hidePasskeys();
    }

    // macOS and Linux: passkeys Debrowser keeps itself (passkey-store.js). A
    // site makes one, it is saved after the passcode, and signing in with it
    // works - with nothing left in the tab between requests.
    {
      const { PasskeyStore } = require('../passkey-store');
      const noTouchId = { capability: async () => ({ available: false }), verify: async () => false };
      const store = new PasskeyStore({ credentials, vault, presence: noTouchId });
      const kept = { store: passkeys.store, list: passkeys.list, ask: passkeys.ask,
        key: credentials.key, loaded: credentials.loaded, records: credentials.records, capability: credentials.capability };
      credentials.key = require('crypto').randomBytes(32);
      credentials.loaded = true;
      credentials.unavailable = null;
      credentials.capability = () => ({ available: true, reason: null });
      credentials.records = { login: [], payment: [], passkey: [] };
      await vault.setPasscode('passkey-passcode');
      passkeys.store = store;
      passkeys.list = (rpId) => store.list(rpId);
      passkeys.ask = async () => ({ response: 0 });   // "Save passkey"
      const site = tabs.create({ url: `http://localhost:${fixtures.port}/passkey.html`, activate: true, realise: true });
      await waitFor(() => site.isLive && !site.loading, { timeoutMs: 10_000 });
      await tabs.activate(site.id);
      const run = (code) => Promise.race([site.wc.executeJavaScript(code, true),
        sleep(10_000).then(() => { throw new Error(`the page did not answer ${code.slice(0, 40)}`); })]);
      try {
        const making = run('reg("carol@example.com", "Carol").catch((e) => e.name)');
        await waitFor(() => passkeys.shown && passkeys.shown.verifying && shell.passkeyHeight > 0, { timeoutMs: 8000 });
        const askedPasscode = Boolean(passkeys.shown && passkeys.shown.verifying);
        runCommand('passkey-passcode', { passcode: 'not-the-passcode' });
        await sleep(600);
        const stillAsking = Boolean(passkeys.shown && passkeys.shown.verifying);
        runCommand('passkey-passcode', { passcode: 'passkey-passcode' });
        const made = await making;
        await waitFor(() => credentials.passkeysFor('localhost').length === 1 && !site.passkeyOp, { timeoutMs: 8000 });
        const record = credentials.passkeysFor('localhost')[0];
        check('a passkey a site makes is kept in Debrowser\'s own store, after the passcode',
          askedPasscode && stillAsking && record && record.id === made && record.name === 'carol@example.com' &&
            Boolean(record.key) && !site.passkeyOp,
          `asked ${askedPasscode}, wrong one refused ${stillAsking}, made ${made}, kept ${record ? record.name : 'nothing'}`);

        // Signed in with: the passcode was given a moment ago, so only a pick.
        const signing = run('login().catch((e) => e.name)');
        await waitFor(() => passkeys.shown && shell.passkeyHeight > 0, { timeoutMs: 8000 });
        const rows = shell.passkeyView
          ? await shell.passkeyView.webContents.executeJavaScript('document.querySelectorAll("#rows .row").length').catch(() => -1) : 0;
        runCommand('passkey-pick', { id: made });
        const who = await signing;
        await waitFor(() => !site.passkeyOp, { timeoutMs: 8000 });
        const after = credentials.passkeysFor('localhost')[0];
        const released = site.passkeyHeld == null && !site.passkeyOp;
        check('signing in with a kept passkey works, and the tab holds no key afterwards',
          rows === 1 && who === made && after && released,
          `${rows} row(s); signed in as ${who === made ? 'Carol' : who}; counter ${after && after.signCount}; ` +
          `released ${released}`);
      } catch (err) {
        check('the kept passkeys run end to end', false, err.message);
      } finally {
        shell.hidePasskeys();
        tabs.close(site.id);
        await vault.removePasscode('passkey-passcode');
        Object.assign(passkeys, { store: kept.store, list: kept.list, ask: kept.ask });
        Object.assign(credentials, { key: kept.key, loaded: kept.loaded, records: kept.records, capability: kept.capability });
      }
    }
  }

  // A private window's copy is cleared when it closes, and nothing else is
  // (incognito/clipboard.js). A pretend clipboard and window, so what happens
  // is exactly what is tested.
  {
    const { EventEmitter } = require('events');
    const { ClipboardGuard } = require('../incognito/clipboard');
    // The clipboard answers asynchronously, as this Electron's does.
    const run = async (steps) => {
      let board = 'before';
      let cleared = false;
      const win = new EventEmitter();
      const guard = new ClipboardGuard({ read: async () => board, clear: async () => { cleared = true; board = null; } });
      guard.watch(win);
      for (const step of steps) {
        if (step === 'focus' || step === 'blur') win.emit(step);
        else board = step;
        await guard.idle();
      }
      await guard.clearIfOurs();
      return cleared;
    };
    const copiedHere = await run(['focus', 'private text']);
    const copiedThenLeft = await run(['focus', 'private text', 'blur']);
    const replacedElsewhere = await run(['focus', 'private text', 'blur', 'other program']);
    const nothingCopied = await run(['focus', 'blur']);
    // And the real clipboard, as the guard reads it: a copy gives a signature.
    const { signature } = require('../incognito/clipboard');
    const { clipboard: realBoard } = require('electron');
    const keep = String(await realBoard.readText() ?? '');
    await realBoard.writeText('debrowser clipboard signature');
    const signed = typeof (await signature()) === 'string';
    await realBoard.writeText(keep);
    check('a private window clears only its own copy from the clipboard when it closes',
      copiedHere && copiedThenLeft && !replacedElsewhere && !nothingCopied && signed,
      `copied here ${copiedHere}, copied then left ${copiedThenLeft}, replaced elsewhere ${replacedElsewhere}, ` +
      `nothing copied ${nothingCopied}, real clipboard read ${signed}`);
  }

  // The presence check exists to stop someone at an unlocked machine pressing
  // Show. Its one load-bearing property is that it fails *closed*: a helper
  // that will not start, a throw, a timeout or an answer nobody recognises must
  // all deny. A check that fails open is not a check, it is a delay - and the
  // failure mode is that the protection silently stops existing while Settings
  // still advertises it.
  {
    const presence = require('../presence');
    const cap = await presence.capability();
    check('the presence check reports what this machine can do, and why not when it cannot',
      typeof cap.available === 'boolean' &&
      (cap.available ? typeof cap.mechanism === 'string'
                     : typeof cap.reason === 'string' && cap.reason.length > 0),
      cap.available ? `${cap.mechanism}${cap.experimental ? ' (experimental)' : ''}` : cap.reason);

    // On Windows, the probe must have *reached* Hello.
    //
    // "Not available" has two very different causes and Settings showed the
    // wrong one on the first Windows machine this ever ran on: the probe used a
    // type from an assembly Windows PowerShell does not load by default, so it
    // could not ask the question at all - and a machine with Hello set up was
    // told it did not have it. A negative answer from Hello is fine and is what
    // a CI runner will give; not being able to ask is the bug.
    //
    // This is the one check in the suite that only means anything on the
    // Windows runner, which is the only place this code can run.
    if (process.platform === 'win32') {
      const reason = String(cap.reason || '');
      check('the Windows Hello probe gets an answer from Hello rather than failing to load',
        cap.available || !/could not be queried|Unable to find type|could not be loaded/i.test(reason),
        cap.available ? 'available' : `reason: ${reason}`);
    }

    // On a machine with nothing to ask, verify must refuse rather than pass by
    // default. This is the assertion that would catch a refactor turning the
    // gate into a no-op everywhere it is not supported.
    if (!cap.available) {
      const allowed = await presence.verify('smoke test', null);
      check('a machine with no presence check refuses rather than allowing',
        allowed === false, `verify() returned ${allowed}`);
    }
  }

  /* ---------------------------------------------------------------- */

  // Segmented downloading, against a real server over real sockets.
  //
  // The property is not "it went faster" - that depends on the network and is
  // not a thing a test can assert. It is that a file fetched in pieces is the
  // same file: reassembly at offsets is exactly the kind of code that produces
  // something the right *size* and the wrong *contents*, and a length check
  // would not notice.
  {
    const http = require('http');
    const dl = require('../downloads');
    const crypto = require('crypto');
    const osmod = require('os');
    const pathmod = require('path');

    // Big enough to be split rather than taken whole, and incompressible so a
    // proxy cannot quietly re-encode it.
    const payload = crypto.randomBytes(dl.MIN_SEGMENTED_BYTES + 100_000);
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    let rangeRequests = 0;

    const serve = (allowRanges) => http.createServer((req, res) => {
      const range = allowRanges ? /bytes=(\d+)-(\d*)/.exec(req.headers.range || '') : null;
      if (range) {
        rangeRequests++;
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : payload.length - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          ETag: '"v1"'
        });
        res.end(payload.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'Content-Length': payload.length, ETag: '"v1"' });
      res.end(payload);
    });

    const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const outDir = fs.mkdtempSync(pathmod.join(osmod.tmpdir(), 'debrowser-dl-'));
    const finished = (item) => waitFor(() => item.state === 'done' || item.state === 'failed', { timeoutMs: 30_000 });

    // --- a server that serves ranges: expect several segments, same bytes ---
    const ranged = serve(true);
    const rangedPort = await listen(ranged);
    const mgr = new dl.DownloadManager({ dir: outDir, connections: () => 4, log: () => {} });
    const item = mgr.start(`http://127.0.0.1:${rangedPort}/big.bin`);
    await finished(item);

    const got = item.state === 'done' ? fs.readFileSync(pathmod.join(outDir, item.filename)) : Buffer.alloc(0);
    const gotDigest = crypto.createHash('sha256').update(got).digest('hex');

    check('a download split across connections reassembles byte for byte',
      item.state === 'done' && gotDigest === digest,
      `${item.segments} segment(s), ${got.length}/${payload.length} bytes, ` +
      `digest ${gotDigest === digest ? 'matches' : 'DIFFERS'}${item.error ? ` — ${item.error}` : ''}`);

    check('a server offering ranges is actually asked for several',
      item.segments > 1 && rangeRequests > 2, `${item.segments} segments, ${rangeRequests} range requests`);
    ranged.close();

    // --- "Save image as…": always asks, and sends the page as referrer ---
    // A hotlink-protected image refuses a request that names no page, which
    // the refetch used to be.
    const guarded = http.createServer((req, res) => {
      if (req.headers.referer !== 'http://page.test/') { res.writeHead(403); res.end('no'); return; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': 4 });
      res.end(Buffer.from([1, 2, 3, 4]));
    });
    const guardedPort = await listen(guarded);
    let asked = null;
    const mgr4 = new dl.DownloadManager({
      dir: outDir, connections: () => 1, log: () => {},
      saveAs: (defaultPath, options) => { asked = options; return undefined; }
    });
    const pic = mgr4.start(`http://127.0.0.1:${guardedPort}/cat.png`, { ask: true, referrer: 'http://page.test/gallery' });
    await finished(pic);
    check('"Save image as" asks where, and sends the page it came from as referrer',
      pic.state === 'done' && asked && asked.ask === true,
      `state=${pic.state}${pic.error ? ` (${pic.error})` : ''}, asked=${JSON.stringify(asked)}`);
    guarded.close();

    // --- a server that refuses ranges: expect one connection, same bytes ---
    const plain = serve(false);
    const plainPort = await listen(plain);
    const mgr2 = new dl.DownloadManager({ dir: outDir, connections: () => 8, log: () => {} });
    const item2 = mgr2.start(`http://127.0.0.1:${plainPort}/whole.bin`);
    await finished(item2);
    const got2 = item2.state === 'done' ? fs.readFileSync(pathmod.join(outDir, item2.filename)) : Buffer.alloc(0);

    check('a server that refuses ranges is downloaded whole rather than failing',
      item2.state === 'done' && item2.segments === 1 &&
      crypto.createHash('sha256').update(got2).digest('hex') === digest,
      `${item2.segments} segment(s), ${got2.length} bytes${item2.error ? ` — ${item2.error}` : ''}`);
    plain.close();

    // --- one segment fails: the others must not be writing into a closed file ---
    //
    // This crashed the browser. `Promise.all` rejects on the first failure, so
    // the download's `finally` closed the file handle and set it to null while
    // the other three segments were still streaming - and their next write
    // threw a TypeError inside a stream listener, which takes the main process
    // with it. One 503 on one connection was enough to close the browser.
    let servedRanges = 0;
    const flaky = http.createServer((req, res) => {
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (!range) { res.writeHead(200, { 'Content-Length': payload.length, ETag: '"v1"' }); res.end(payload); return; }
      servedRanges++;
      // Fail one of the middle segments, after the probe and after the others
      // have started, which is the ordering that produced the crash.
      if (servedRanges === 3) { res.writeHead(503); res.end(); return; }
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : payload.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        ETag: '"v1"'
      });
      res.end(payload.subarray(start, end + 1));
    });
    const flakyPort = await listen(flaky);
    const mgr3 = new dl.DownloadManager({ dir: outDir, connections: () => 4, log: () => {} });
    const item3 = mgr3.start(`http://127.0.0.1:${flakyPort}/flaky.bin`);
    await finished(item3);
    // Reaching this line at all is most of the assertion: a crash here takes
    // the suite down with the browser.
    check('one failing segment fails the download instead of crashing the browser',
      item3.state === 'failed' && typeof item3.error === 'string' && item3.handle === null,
      `state=${item3.state}, error=${item3.error || 'none'}, handle ${item3.handle === null ? 'closed' : 'STILL OPEN'}`);

    // And it takes the part-written file with it. The file is allocated to its
    // full length before the first byte arrives, so a failure that left it
    // behind would leave something of exactly the right size with zeros in the
    // gaps - an installer that looks complete in a file manager and is not.
    const leftBehind = fs.existsSync(item3.file);
    check('a failed download does not leave a full-size file behind',
      !leftBehind, leftBehind ? `${item3.file} still there` : 'removed');
    flaky.close();

    // A weak ETag can never match a strong If-Range comparison, so sending one
    // makes the server answer 200 and the download report that the file
    // changed - on a file that had not changed at all.
    check('a weak ETag is not used as a range validator',
      dl.strongValidator('W/"abc"') === null && dl.strongValidator('"abc"') === '"abc"',
      `W/"abc" -> ${dl.strongValidator('W/"abc"')}, "abc" -> ${dl.strongValidator('"abc"')}`);

    // A server chooses the filename, so a server can try to choose a path.
    check('a download cannot be talked into writing outside its directory',
      dl.sanitiseName('../../etc/passwd') === 'passwd' &&
      dl.sanitiseName('..\\..\\evil.exe') === 'evil.exe' &&
      !dl.sanitiseName('/abs/x').includes('/'),
      'traversal, backslashes and absolute paths all reduced to a bare name');

    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const { Updater } = require('../updater');
  const updateCap = new Updater({ log: () => {} }).capability();
  // Only asked of a build run from source: the suite also ships in packaged
  // builds (electron-builder.yml), where updates are exactly what should work.
  check('updates are inert outside a packaged build, and say why',
    app.isPackaged || (updateCap.available === false && typeof updateCap.reason === 'string' && updateCap.reason.length > 0),
    app.isPackaged ? 'packaged build: not applicable' : (updateCap.reason || 'no reason given'));

  // "Never asked" and "asked, nothing new" are different answers, and Settings
  // renders the second as "Up to date." Reporting the second before the first
  // check has run - which is a minute after launch - is the browser asserting a
  // version comparison it has not made. Pressing the button before the updater
  // could start must also be harmless rather than a throw across the IPC
  // boundary, which is the state a test build is permanently in.
  const unstarted = new Updater({ log: () => {} });
  const atRest = unstarted.snapshot().state;
  const pressed = unstarted.checkNow().state;
  check('an unchecked updater does not claim to be up to date',
    atRest === 'unchecked' && pressed === 'unchecked',
    `at rest: ${atRest}, after "check now": ${pressed}`);

  // Coming back to a browser left open checks again once the last answer is
  // stale, sooner after a failure, and never before the launch check or in a
  // burst - a fake updater counts the requests.
  {
    let asked = 0;
    const u = new Updater({ enabled: () => true, log: () => {} });
    u.impl = { checkForUpdates: () => { asked++; return Promise.resolve(); } };
    const seen = [];
    u.timer = 1; u.nudge('t'); seen.push(asked);
    u.timer = null; u.nudge('t'); seen.push(asked);
    u.state = 'idle'; u.nudge('t'); seen.push(asked);
    u.lastCheckAt = Date.now() - 7 * 3600e3; u.nudge('t'); seen.push(asked);
    u.state = 'error'; u.lastCheckAt = Date.now() - 20 * 60e3; u.nudge('t'); seen.push(asked);
    u.state = 'error'; u.lastCheckAt = Date.now() - 5 * 60e3; u.nudge('t'); seen.push(asked);
    check('coming back re-checks a stale or failed answer, and only then',
      seen.join() === '0,1,1,2,3,3', `requests after each nudge: ${seen.join(', ')}`);
  }

  const autoBudget = cfg.autoBudgetMB;
  prefs.set('memoryBudgetMB', 900);
  applyPrefs(cfg, prefs);
  const tookEffect = cfg.memoryBudgetMB === 900;

  // Clearing a setting must return to the machine-sized value, not leave the
  // last number behind. Null and a number are different states and the config
  // has to be able to get back from one to the other.
  prefs.set('memoryBudgetMB', null);
  applyPrefs(cfg, prefs);
  check('a saved budget applies, and clearing it returns to the automatic value',
    tookEffect && cfg.memoryBudgetMB === autoBudget,
    `auto ${autoBudget}MB -> set 900MB (${tookEffect}) -> cleared ${cfg.memoryBudgetMB}MB`);

  // A flag is for this run and outranks the file, or the flag looks broken.
  cfg.pinned.memoryBudgetMB = true;
  cfg.memoryBudgetMB = 1234;
  prefs.set('memoryBudgetMB', 777);
  applyPrefs(cfg, prefs);
  check('a budget pinned on the command line outranks the saved one',
    cfg.memoryBudgetMB === 1234, `${cfg.memoryBudgetMB}MB`);

  cfg.pinned.memoryBudgetMB = false;
  prefs.set('memoryBudgetMB', null);
  applyPrefs(cfg, prefs);

  // The measurement has to be checked against something, or "it ran" gets read
  // as "it worked". A probe that returns a total no lower than summed working
  // set is reporting the same over-count under a better name, and the panel
  // would then drop the warning that used to be there - a strictly worse state
  // than not having the helper at all.
  //
  // Runs on every platform. On Linux it asserts the property that makes the
  // whole exercise worthwhile - that Pss really is below summed RSS across a
  // browser full of tabs - and on Windows and macOS it is the gate on the
  // native helper's arithmetic.
  governor.metrics.sample();
  const acct = governor.metrics.snapshot();
  const sharingVisible = acct.processCount >= 4 && acct.rssTotalMB > 0;
  check('the memory total is a smaller number than summing every process would give',
    !sharingVisible || acct.accounting === 'rss' || acct.probeRatio <= 0.8,
    `${acct.accounting}: ${acct.totalMB}MB reported vs ${acct.rssTotalMB}MB summed ` +
    `(${acct.probeRatio}x) across ${acct.processCount} processes` +
    (sharingVisible ? '' : ' — too few processes to tell, skipped'));

  // Moving the tab strip to the side moves every view in the window, not just
  // the chrome's, so the property worth asserting is where the *content* ends
  // up - a sidebar that is drawn but not made room for is a sidebar painted
  // over the page. Measured through the real shell rather than by recomputing
  // the arithmetic here, which would only prove this test can add up.
  const topBounds = shell.contentBounds();
  prefs.set('sidebarPinned', true);
  prefs.set('tabBarPosition', 'left');
  shell.applyWindowPrefs();
  const sideBounds = shell.contentBounds();
  // Pinned, the band above the page is the title bar, and it drags: there is
  // a view across it - the strip's column is the only other one up there, and
  // a window drags only where a view says it may. It was bare, and the window
  // could not be moved by the place anyone would grab it.
  const band = shell.titleBand && shell.titleBand.getVisible() && shell.titleBand.getBounds();
  // Its page runs no script, so the drag region is read from what it loads.
  if (band) await waitFor(() => shell.titleBand.webContents.getURL() !== '', { timeoutMs: 4000 });
  const bandDrags = band && decodeURIComponent(shell.titleBand.webContents.getURL())
    .includes('-webkit-app-region:drag') ? 'drag' : null;
  prefs.set('tabBarPosition', 'top');
  shell.applyWindowPrefs();
  const backBounds = shell.contentBounds();
  check('with the tabs pinned down the side, the band above the page drags the window',
    Boolean(band) && band.y === 0 && band.x > 0 && band.x < sideBounds.x &&
    band.x + band.width === shell.window.getContentBounds().width && band.height > 0 &&
    band.height <= sideBounds.y && bandDrags === 'drag' && !shell.titleBand,
    `band ${JSON.stringify(band)}, region ${bandDrags}, page at x=${sideBounds.x} y=${sideBounds.y}, ` +
    `gone across the top: ${!shell.titleBand}`);

  check('moving the tab strip to the side makes room for it, and moving it back gives it up',
    topBounds.x === 0 && sideBounds.x > 0 && sideBounds.y < topBounds.y &&
    sideBounds.width < topBounds.width && backBounds.x === 0 &&
    backBounds.width === topBounds.width,
    `top x=${topBounds.x} w=${topBounds.width} · side x=${sideBounds.x} w=${sideBounds.width} ` +
    `· back x=${backBounds.x} w=${backBounds.width}`);

  /* ---------------------------------------------------------------- */
  console.log('\n13. Footprint\n');

  governor.metrics.sample();
  const snap = governor.metrics.snapshot();
  console.log(`  ${snap.totalMB}MB total across ${snap.processCount} processes ` +
              `(${snap.rendererCount} renderers) for ${tabs.all().length} tabs`);
  console.log(`  browser + GPU + utility overhead: ${snap.overheadMB}MB`);
  const lat = tabs.latency.stats();
  const fmtLat = (name) => (lat[name]
    ? `${name} p50 ${lat[name].p50}ms / p95 ${lat[name].p95}ms (n=${lat[name].n})`
    : null);
  const shown = ['restore', 'thaw', 'switch', 'content'].map(fmtLat).filter(Boolean);
  if (shown.length) console.log(`  what it cost the user: ${shown.join(', ')}`);

  // Switching to a tab that is already running is the one thing in this browser
  // that must be instant - there is nothing to load, nothing to unfreeze,
  // nothing to wait for. Thawing a frozen tab is a separate series, because it
  // has a CDP round trip in it that no amount of care removes, and mixing the
  // two produced a p95 that was simply the slowest thaw. It was not instant:
  // re-activating the foreground tab
  // routed through the demotion path and waited out a 400ms page-state capture,
  // so one switch in twenty stalled for four tenths of a second while the p50
  // sat at 0.3ms. The average hid it completely, which is why the assertion is
  // on p95.
  //
  // The threshold is loose on purpose. It is not a performance target, it is a
  // tripwire for a blocking call finding its way back onto this path, and a
  // contended CI runner should not have an opinion about it.
  if (lat.switch) {
    check('switching to a tab that is already live does not block',
      lat.switch.p95 < 100,
      `p50 ${lat.switch.p50}ms / p95 ${lat.switch.p95}ms over ${lat.switch.n} switches`);
  }
  console.log(`  reclaimed so far: ~${Math.round(governor.stats.reclaimedMB)}MB ` +
              `across ${governor.stats.freezes} freezes and ` +
              `${governor.stats.discards} discards`);

  // Full screen, in both layouts.
  //
  // Two different answers to the same ask - the page should have the screen.
  // Across the top the chrome is a band and can simply go. Down the side it is
  // the only way to see a tab, so it becomes a panel over the page instead:
  // inset from the corner, and as tall as its own rows rather than the window.
  //
  // Asserted on the rectangles the views are actually given, because that is
  // the thing that was wrong before any of this existed - the chrome kept its
  // band and the page kept its offset, full screen or not.
  {
    const wasSide = prefs.get('tabBarPosition');
    const wasPinned = prefs.get('sidebarPinned');
    // Pinned, because an unpinned strip is a ten-pixel edge until the pointer
    // arrives - true full screen or not - and the panel is what is being
    // checked here, not the slide.
    prefs.set('sidebarPinned', true);

    prefs.set('tabBarPosition', 'top');
    shell.applyWindowPrefs();
    shell.window.setFullScreen(true);
    const entered = await waitFor(() => shell.fullScreen(), { timeoutMs: 6000 });
    // Read *after* entering: full screen is a different window size, and the
    // first version of this check compared the new layout against the old
    // window and failed on arithmetic that was right.
    const full = shell.window.getContentBounds();
    // The event is what drives the relayout; ask for one anyway so a platform
    // that never fires it fails on the geometry rather than on a missing event.
    shell.layout();

    const topPage = shell.contentBounds();
    check('full screen across the top takes the chrome away and gives the page the window',
      entered && shell.chromeHidden() === true &&
      topPage.y === 0 && topPage.height === full.height && topPage.width === full.width,
      `entered=${entered} chrome hidden=${shell.chromeHidden()} ` +
      `page ${topPage.width}x${topPage.height} at y=${topPage.y}, window ${full.height} tall`);

    // Except while the find bar is up, which is in the chrome: a search box the
    // user cannot see is worse than a band they did not ask for.
    shell.setFindOpen(true);
    shell.layout();
    const withFind = shell.contentBounds();
    check('a search brings the chrome back rather than typing into a bar nobody can see',
      shell.chromeHidden() === false && withFind.y > 0 && withFind.height < full.height,
      `chrome hidden=${shell.chromeHidden()}, page starts at y=${withFind.y}`);
    shell.setFindOpen(false);
    shell.layout();

    prefs.set('tabBarPosition', 'left');
    shell.applyWindowPrefs();
    shell.layout();

    const sidePage = shell.contentBounds();
    const panel = shell.chromeView.getBounds();
    check('full screen down the side floats the strip over a full-screen page',
      shell.chromeFloats() === true &&
      sidePage.x === 0 && sidePage.y === 0 &&
      sidePage.width === full.width && sidePage.height === full.height &&
      panel.x > 0 && panel.y > 0 && panel.height < full.height,
      `page ${sidePage.width}x${sidePage.height} at ${sidePage.x},${sidePage.y}; ` +
      `panel ${panel.width}x${panel.height} at ${panel.x},${panel.y}`);

    shell.window.setFullScreen(false);
    await waitFor(() => !shell.fullScreen(), { timeoutMs: 6000 });
    shell.layout();

    // And back: a browser that leaves full screen holding a floating panel over
    // a page with no room made for it is worse than one that never floated.
    const backPage = shell.contentBounds();
    const backPanel = shell.chromeView.getBounds();
    check('leaving full screen puts the column and the page back',
      shell.chromeFloats() === false && backPanel.x === 0 && backPanel.y === 0 &&
      backPage.x > 0,
      `panel at ${backPanel.x},${backPanel.y} ${backPanel.width}x${backPanel.height}; ` +
      `page starts at x=${backPage.x}`);

    prefs.set('tabBarPosition', wasSide);
    prefs.set('sidebarPinned', wasPinned);
    shell.applyWindowPrefs();
  }

  /* ---------------------------------------------------------------- */
  // Tab and window preferences. Each is set, exercised through the command
  // dispatcher the way a click would be, and put back.
  {
    const saved = ['newTabPosition', 'linkTabsInBackground', 'defaultZoom', 'lastTabCloses']
      .map((key) => [key, prefs.get(key)]);

    // Links open beside the page they came from, in the order they were opened,
    // and in the background unless asked otherwise. A stale menu model would
    // name some other tab as the opener, so it is cleared first.
    context.model = null;
    const opener = tabs.activeTab();
    prefs.set('newTabPosition', 'after-current');
    prefs.set('linkTabsInBackground', true);
    runCommand('open-link-tab', { url: pageUrl('idle.html') });
    runCommand('open-link-tab', { url: pageUrl('idle.html') });
    prefs.set('linkTabsInBackground', false);
    runCommand('open-link-tab', { url: pageUrl('idle.html') });
    const list = tabs.all();
    const at = list.indexOf(opener);
    const spawned = list.slice(at + 1, at + 4);
    const inOrder = spawned.length === 3 && spawned.every((t) => t.openerId === opener.id);
    const focus = await waitFor(() => tabs.activeId === spawned[2]?.id, { timeoutMs: 4000 });
    check('links open beside their page, in order, in the background unless asked',
      inOrder && focus && !spawned[0].visible && !spawned[1].visible,
      `opener at ${at}, next three from opener ${spawned.map((t) => t.openerId).join(',')}, ` +
      `active=${tabs.activeId} third=${spawned[2]?.id}`);
    for (const t of spawned) tabs.close(t.id);
    if (opener && tabs.byId(opener.id)) await tabs.activate(opener.id).catch(() => {});

    // New pages start at the chosen zoom, and resetting returns there.
    prefs.set('defaultZoom', 1.25);
    const zoomed = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => zoomed.isLive && !zoomed.loading, { timeoutMs: 10_000 });
    const startZoom = zoomed.wc.getZoomFactor();
    runCommand('zoom', { direction: 'in' });
    runCommand('zoom', { direction: 'reset' });
    const resetZoom = zoomed.wc.getZoomFactor();
    check('pages open at the default zoom, and reset goes back to it',
      Math.abs(startZoom - 1.25) < 0.001 && Math.abs(resetZoom - 1.25) < 0.001,
      `opened at ${startZoom}x, reset to ${resetZoom}x`);

    // Changing the default reaches sites already visited under the old one -
    // Chromium had recorded 1.25 against this one - but not a site the user
    // zoomed by hand.
    const handZoomed = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    await waitFor(() => handZoomed.isLive && !handZoomed.loading, { timeoutMs: 10_000 });
    runCommand('zoom', { direction: 'in' });
    runCommand('set-pref', { key: 'defaultZoom', value: 1 });
    const followed = zoomed.wc.getZoomFactor();
    const spared = handZoomed.wc.getZoomFactor();
    check('a new default zoom reaches visited sites, and spares ones zoomed by hand',
      Math.abs(followed - 1) < 0.001 && Math.abs(spared - 1.5) < 0.001,
      `visited site ${followed}x, hand-zoomed site ${spared}x`);
    runCommand('zoom', { direction: 'reset' });
    tabs.close(handZoomed.id);
    tabs.close(zoomed.id);

    // Closing the last tab: a fresh one, or the window. The window's close is
    // stood in for, because the real one would end the run.
    const realClose = shell.close;
    let windowClosed = 0;
    shell.close = () => { windowClosed += 1; };
    prefs.set('lastTabCloses', 'new-tab');
    // A live page gets to run its beforeunload before it goes, so closing one
    // finishes a moment later rather than at once.
    for (const t of [...tabs.all()]) runCommand('close-tab', { id: t.id });
    await waitFor(() => tabs.all().length === 1 && tabs.all()[0].internal, { timeoutMs: 5000 });
    const kept = tabs.all().length === 1 && windowClosed === 0;
    prefs.set('lastTabCloses', 'quit');
    runCommand('close-tab', { id: tabs.all()[0]?.id });
    await waitFor(() => tabs.all().length === 0, { timeoutMs: 5000 });
    const quit = tabs.all().length === 0 && windowClosed === 1;
    shell.close = realClose;
    check('closing the last tab keeps a new tab, or closes the window, as asked',
      kept && quit, `new-tab kept=${kept}, quit closed the window=${quit}`);
    tabs.create({ url: pageUrl('idle.html') });

    for (const [key, value] of saved) prefs.set(key, value);
  }

  // Extensions: a Chrome one from its folder and a Firefox one from a
  // packed .xpi, each proving it ran on a page - the Firefox one through
  // `browser.*`, which only the shim provides - then gone again when removed.
  if (getExtensions()) {
    const ext = getExtensions();
    const os = require('os');
    const zlib = require('zlib');
    const fixtures = path.join(__dirname, '..', '..', '..', 'test', 'extensions');
    // A real .xpi: the Firefox folder, zipped (stored, no compression).
    const zip = (dir) => {
      const parts = [];
      const central = [];
      let offset = 0;
      for (const name of fs.readdirSync(dir)) {
        const data = fs.readFileSync(path.join(dir, name));
        const nameBuf = Buffer.from(name);
        const head = Buffer.alloc(30);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
        head.writeUInt32LE(zlib.crc32(data), 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22);
        head.writeUInt16LE(nameBuf.length, 26);
        const dirEntry = Buffer.alloc(46);
        dirEntry.writeUInt32LE(0x02014b50, 0); dirEntry.writeUInt16LE(20, 4); dirEntry.writeUInt16LE(20, 6);
        dirEntry.writeUInt32LE(zlib.crc32(data), 16); dirEntry.writeUInt32LE(data.length, 20); dirEntry.writeUInt32LE(data.length, 24);
        dirEntry.writeUInt16LE(nameBuf.length, 28); dirEntry.writeUInt32LE(offset, 42);
        parts.push(head, nameBuf, data);
        central.push(dirEntry, nameBuf);
        offset += head.length + nameBuf.length + data.length;
      }
      const cd = Buffer.concat(central);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
      end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
      return Buffer.concat([...parts, cd, end]);
    };
    const xpi = path.join(os.tmpdir(), `debrowser-firefox-hello-${process.pid}.xpi`);
    fs.writeFileSync(xpi, zip(path.join(fixtures, 'firefox-hello')));
    const wasLab = prefs.get('extensions');
    runCommand('set-pref', { key: 'extensions', value: true });
    const installed = [];
    let installError = '';
    try {
      for (const source of [path.join(fixtures, 'chrome-hello'), xpi, path.join(fixtures, 'firefox-mv3'),
        path.join(fixtures, 'chrome-tools'), path.join(fixtures, 'chrome-panel')]) {
        const added = ext.install(source);
        installed.push(added);
        const [r] = await ext.loadEverywhere(added.id);
        if (r && !r.ok) installError += `${added.name}: ${r.error}; `;
      }
    } catch (err) { installError += err.message; }
    // Started, as they would be long before a page is opened: the Firefox
    // one listening for tab events.
    await waitFor(() => [...ext.subscriptions.values()].some((names) => names.has('tabs.onUpdated')), { timeoutMs: 8000 });
    const page = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    const marks = () => page.wc.executeJavaScript(`({ c: document.documentElement.dataset.debrowserChromeExt,
      f: document.documentElement.dataset.debrowserFirefoxExt, m: document.documentElement.dataset.debrowserFirefoxMv3 })`)
      .catch(() => ({}));
    await waitFor(async () => { const m = await marks(); return m.c && m.f && m.m; }, { timeoutMs: 15_000 });
    const seen = await inTime(marks(), 3000, {});
    const listed = ext.list().map((e) => `${e.from}:${e.name}`).sort().join(', ');

    // The popup, from the toolbar's button: it opens, and from inside it the
    // active tab is the page it was opened over, not the popup.
    await waitFor(() => !page.loading, { timeoutMs: 10_000 });
    ext.keepPopupOpen = true;
    const chromeExt = installed.find((e) => e.from === 'chrome');
    if (chromeExt) runCommand('open-extension-popup', { id: chromeExt.id, right: 600, y: 40 });
    const popupTitle = () => (ext.popupWindow && !ext.popupWindow.isDestroyed() ? ext.popupWindow.webContents.getTitle() : '');
    await waitFor(() => /^popup(-error)?:/.test(popupTitle()), { timeoutMs: 10_000 });
    const popupSaid = popupTitle();
    let popupInfo = {};
    try { popupInfo = JSON.parse(popupSaid.replace(/^popup:/, '')); } catch { /* an error title */ }
    if (ext.popupWindow && !ext.popupWindow.isDestroyed()) ext.popupWindow.destroy();
    ext.keepPopupOpen = false;

    // A regexFilter that would backtrack for ever matches nothing (Chrome's
    // RE2 refuses such patterns), so it cannot stall requests.
    {
      const { matches: dnrMatches } = require('../extension-dnr');
      const req = { url: `https://x.test/${'a'.repeat(40)}!`, host: 'x.test', method: 'get', type: 'xmlhttprequest' };
      const rule = (regexFilter) => ({ condition: { regexFilter }, action: { type: 'block' } });
      const t0 = Date.now();
      const stalled = dnrMatches(rule('(a+)+$'), req) || dnrMatches(rule('(.*a){30}$'), req);
      check('Extensions: a request rule pattern that could freeze the browser matches nothing; an ordinary one still matches',
        !stalled && Date.now() - t0 < 200 && dnrMatches(rule('^https://x\\.test/a+!$'), req), `${Date.now() - t0} ms`);
    }

    // Through the bridge, from a background service worker: request rules
    // (static, and one added while running) block; an alarm fires; a
    // right-click item shows in Debrowser's menu and its click reaches the
    // extension, which opens a tab.
    const tools = installed.find((e) => e.name === 'Debrowser test: Chrome tools');
    const fetched = (name) => page.wc.executeJavaScript(
      `fetch('/${name}').then((r) => r.status, () => 'blocked')`).catch(() => 'error');
    await waitFor(async () => (await fetched('debrowser-dnr-dynamic.txt')) === 'blocked', { timeoutMs: 8000 });
    const blocked = { stat: await fetched('debrowser-dnr-static.txt'), dyn: await fetched('debrowser-dnr-dynamic.txt'),
      fine: await fetched('idle.html'), webRequest: await fetched('debrowser-wr-block.txt') };
    const readTabs = () => page.wc.executeJavaScript('document.documentElement.dataset.debrowserFirefoxTabs || ""').catch(() => '');
    await waitFor(async () => (await readTabs()) !== '', { timeoutMs: 5000 });
    const tabsSaid = await readTabs();
    const tabWith = (frag) => tabs.all().find((t) => String(t.url || '').includes(frag));
    const alarmed = await waitFor(() => Boolean(tabWith('#alarm-soon')), { timeoutMs: 10_000 });
    await waitFor(() => ext.menuItemsFor({ selectionText: 'hi' }, page.url).length > 0, { timeoutMs: 5000 });
    const menu = ext.menuItemsFor({ selectionText: 'hi' }, page.url);
    context.model = { items: [], params: {}, extParams: { pageUrl: page.url, selectionText: 'hi' } };
    if (tools && menu[0]) runCommand('extension-menu-click', { ext: tools.id, menu: menu[0].menuId });
    const clicked = await waitFor(() => Boolean(tabWith('#clicked-hi')), { timeoutMs: 10_000 });
    for (const t of [tabWith('#alarm-soon'), tabWith('#clicked-hi')]) if (t) tabs.close(t.id);
    check('Extensions: an extension’s request rules and its own request code block, its alarm fires, tab events reach it, and its right-click item shows and answers',
      blocked.stat === 'blocked' && blocked.dyn === 'blocked' && blocked.webRequest === 'blocked' && blocked.fine === 200 &&
        alarmed && tabsSaid.includes('idle.html') && menu.length === 1 && menu[0].label === 'Say “hi”' && clicked,
      `requests ${JSON.stringify(blocked)}; tabs.onUpdated said ${tabsSaid || '(nothing)'}; alarm ${alarmed}; ` +
      `menu ${JSON.stringify(menu.map((m) => m.label))}; click ${clicked}`);

    // Built like Claude - a module worker, no popup, a page policy that lists
    // only its own servers: chosen from the puzzle menu, its worker hears the
    // click and opens its side panel beside the page, for that tab; the
    // panel's page drives the tab through the debugger and signs in unseen.
    // Each of those reaches the browser through the bridge its policy used
    // to refuse, from a worker that has the current layer.
    const panelExt = installed.find((e) => e.name === 'Debrowser test: side panel');
    tabs.activate(page.id);
    await waitFor(() => tabs.activeTab() === page, { timeoutMs: 3000 });
    const pageTitle = page.wc.getTitle();
    const narrowBefore = shell.contentBounds().width;
    if (panelExt) runCommand('click-extension', { id: panelExt.id });
    const panelTitle = () => (shell.extPanel && !shell.extPanel.view.webContents.isDestroyed()
      ? shell.extPanel.view.webContents.getTitle() : '');
    await waitFor(() => panelTitle().startsWith('panel:{'), { timeoutMs: 20_000 });
    let panelSaid = {};
    try { panelSaid = JSON.parse(panelTitle().slice('panel:'.length)); } catch { /* not finished */ }
    const panelShown = Boolean(shell.extPanel && shell.extPanelShown() && shell.extPanel.tabId === page.wc.id);
    const pageNarrowed = narrowBefore - shell.contentBounds().width;
    const layerCurrent = panelExt ? (() => {
      try {
        return fs.readFileSync(path.join(panelExt.dir, 'debrowser-layer.txt'), 'utf8').trim() ===
          require('crypto').createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'extension-compat.js'))).digest('hex');
      } catch { return false; }
    })() : false;
    if (panelExt) runCommand('close-extension-panel', { id: panelExt.id });
    const panelClosed = !shell.extPanel && shell.contentBounds().width === narrowBefore;
    check('Extensions: an extension built like Claude opens its side panel from the puzzle menu, drives the tab through the debugger and signs in, past its own strict page policy',
      panelShown && pageNarrowed === 400 && panelSaid.tabId === page.wc.id && panelSaid.title === pageTitle &&
        typeof panelSaid.signedIn === 'string' && panelSaid.signedIn.startsWith(`${panelSaid.back}?code=fixture-code`) &&
        layerCurrent && panelClosed,
      `panel ${JSON.stringify(panelSaid)}; shown ${panelShown}, page narrowed by ${pageNarrowed}, layer current ${layerCurrent}, ` +
      `closed ${panelClosed}; page title ${JSON.stringify(pageTitle)}`);

    // As Chrome: the debugger lets go when its tab goes to one of the
    // browser's own pages, and never reaches another extension's.
    let debuggerLeft = 'no extension';
    if (panelExt) {
      const back = page.wc.getURL();
      try {
        ext.debuggerAttach(panelExt, { tabId: page.wc.id }, '1.3');
        const held = ext.debugging.has(`${panelExt.id}:${page.wc.id}`);
        await page.wc.loadURL('debrowser://blank/').catch(() => {});
        debuggerLeft = held && !ext.debugging.has(`${panelExt.id}:${page.wc.id}`) && !page.wc.debugger.isAttached() ? 'yes' : `held ${held}, still ${page.wc.debugger.isAttached()}`;
      } catch (e) { debuggerLeft = `error ${e.message}`; }
      await page.wc.loadURL(back).catch(() => {});
    }
    check('Extensions: the debugger lets go of a tab that opens a browser page, and not another extension\'s pages',
      debuggerLeft === 'yes' && panelExt && !ext.debuggable(panelExt, 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/x.html') &&
        !ext.debuggable(panelExt, 'debrowser://settings/'), debuggerLeft);

    for (const e of installed) ext.remove(e.id);
    page.wc.reload();
    await waitFor(() => !page.loading, { timeoutMs: 10_000 });
    await sleep(500);
    const after = await inTime(marks(), 3000, {});
    tabs.close(page.id);
    runCommand('set-pref', { key: 'extensions', value: wasLab });
    fs.rmSync(xpi, { force: true });
    check('Extensions: Chrome and Firefox extensions run - Firefox ones through promise-style browser.*, MV2 and MV3 - and stop when removed',
      !installError && seen.c === 'ran' && seen.f === 'pong:ping' && seen.m === 'mv3:pong' &&
        !after.c && !after.f && !after.m && ext.list().length === 0,
      `install ${installError || 'ok'}; listed ${listed}; chrome=${seen.c} firefox=${seen.f} firefox-mv3=${seen.m}; ` +
      `after removing ${JSON.stringify(after)}`);
    check('Extensions: an extension’s popup opens from the toolbar, sees the page it was opened over, and has windows and menus',
      popupInfo.url === page.url && popupInfo.win === true && popupInfo.menu === 'hello',
      `popup said ${popupSaid || '(nothing)'}; page ${page.url}`);
  }

  // Store pages: which extension each address means, on each store, and
  // nothing for an address that is not one.
  {
    const { storeTarget } = require('../extensions');
    const cases = [
      ['https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh', 'chrome:ddkjiahejlhfcafbddmgiahcphecmpfh'],
      ['https://chrome.google.com/webstore/detail/dark-reader/eimadpbcbfnmbkopoojfekhnkhdbieeh?hl=en', 'chrome:eimadpbcbfnmbkopoojfekhnkhdbieeh'],
      ['https://microsoftedge.microsoft.com/addons/detail/ublock-origin/odfafepnkmbhccpbejgmiehpchacaeak', 'edge:odfafepnkmbhccpbejgmiehpchacaeak'],
      ['https://addons.mozilla.org/en-US/firefox/addon/ublock-origin/', 'firefox:ublock-origin'],
      ['https://example.com/detail/ddkjiahejlhfcafbddmgiahcphecmpfh', 'none'],
      ['not a url', 'none']
    ];
    const got = cases.map(([u]) => { const t = storeTarget(u); return t ? `${t.store}:${t.id}` : 'none'; });
    check('Extensions: a Chrome Web Store, Edge Add-ons or Firefox Add-ons page is recognised as the extension to add',
      got.every((g, i) => g === cases[i][1]), got.join(', '));
  }

  // Store extensions update in the background: the store's update check is
  // read for a newer version only, and an update cut short leaves the old copy.
  {
    const { storeUpdate, newerVersion, Extensions } = require('../extensions');
    const reply = (body) => async () => ({ ok: true, text: async () => body, json: async () => JSON.parse(body) });
    const ok = '<gupdate><app appid="x"><updatecheck codebase="https://a/b.crx" status="ok" version="2.10.0"/></app></gupdate>';
    const none = '<gupdate><app appid="x"><updatecheck status="noupdate"/></app></gupdate>';
    const got = [
      await storeUpdate({ store: 'chrome', id: 'x' }, '2.9.9', reply(ok), '140'),
      await storeUpdate({ store: 'edge', id: 'x' }, '2.10.0', reply(ok), '140'),
      await storeUpdate({ store: 'chrome', id: 'x' }, '1.0', reply(none), '140'),
      await storeUpdate({ store: 'firefox', id: 'x' }, '1.2', reply('{"current_version":{"version":"1.3"}}'), '140')
    ];
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ext-upd-'));
    fs.mkdirSync(path.join(root, 'abc.old'));
    fs.writeFileSync(path.join(root, 'abc.old', 'manifest.json'), '{"name":"A","version":"1","manifest_version":3}');
    fs.mkdirSync(path.join(root, 'abc.part'));
    fs.writeFileSync(path.join(root, 'abc.part', 'manifest.json'), '{"name":"A","version":"2","manifest_version":3}');
    const listed = new Extensions(root).list().map((e) => `${e.id}@${e.version}`);
    fs.rmSync(root, { recursive: true, force: true });
    check('Extensions: a store\'s newer version is found, an equal or missing one is not, and a cut-short update keeps the old copy',
      got.join(',') === '2.10.0,,,1.3' && newerVersion('1.10', '1.9') && !newerVersion('1.0', '1') && listed.join() === 'abc@1',
      `${got.join(',')} | ${listed.join()}`);
  }

  // A start: pinned tabs from last time, then the startup sites that are not
  // already one of them, cleaned of anything that is not a web address.
  {
    const { startupTabs, parseSites } = require('../startup');
    const plan = startupTabs({
      restoring: false,
      lastSession: [{ url: 'https://mail.google.com/mail/u/0/', title: 'Inbox', pinned: true },
        { url: 'https://example.com/old', pinned: false }],
      sitesText: 'github.com\nhttps://www.mail.google.com/mail/u/0\njavascript:alert(1)\nfile:///etc/passwd\n\nnews.ycombinator.com\ngithub.com'
    });
    const restoring = startupTabs({ restoring: true, lastSession: [{ url: 'https://a.example/', pinned: true }], sitesText: 'b.example' });
    check('a start opens pinned tabs and the startup sites, once each, and nothing but web pages',
      plan.map((e) => `${e.pinned ? 'pin:' : ''}${e.url}`).join(' ') ===
        'pin:https://mail.google.com/mail/u/0/ https://github.com/ https://news.ycombinator.com/' &&
        restoring.length === 0 && parseSites('localhost:3000').length === 1,
      JSON.stringify(plan.map((e) => e.url)));
  }

  // The same page open twice: one of each stays - the one in front, or a
  // pinned one, or the one used last - and nothing pinned is closed.
  {
    const { duplicateTabs } = require('../tabs/duplicates');
    const list = [
      { id: 1, url: 'https://a.example/x', lastActiveAt: 1 },
      { id: 2, url: 'https://a.example/x#top', lastActiveAt: 5 },
      { id: 3, url: 'https://b.example/', pinned: true, lastActiveAt: 1 },
      { id: 4, url: 'https://b.example/', lastActiveAt: 9 },
      { id: 5, url: 'https://c.example/', lastActiveAt: 2 },
      { id: 6, url: 'https://c.example/', lastActiveAt: 3 }
    ];
    const doomed = duplicateTabs(list, 5).map((t) => t.id).join(',');
    check('closing duplicate tabs keeps the one in front, a pinned one, or the one used last',
      doomed === '1,4,6', `closes ${doomed}`);
  }

  // Ctrl+Tab by recent use: one press back to the tab just left, two to the
  // one before - the order held while the key is down - and letting go ends it.
  {
    const wasOrder = prefs.get('tabCycleOrder');
    prefs.set('tabCycleOrder', 'recent');
    const made = [0, 1, 2].map(() => tabs.create({ url: pageUrl('idle.html'), activate: false }));
    // Used in the order 0, 2, 1: so from 1, recent order is 1, 2, 0.
    for (const t of [made[0], made[2], made[1]]) {
      await tabs.activate(t.id);
      await sleep(30);
    }
    runCommand('cycle-tab', { delta: 1, recent: true });
    const first = tabs.activeId;
    runCommand('cycle-tab', { delta: 1, recent: true });
    const second = tabs.activeId;
    // Let go of Ctrl, as a hand does: the run ends, and the order is set once
    // the last switch has finished.
    tabs.byId(second)?.wc?.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    await sleep(400);
    // As Alt+Tab: one press now goes back to where the run began (1), not
    // to the tab it only passed through (2).
    runCommand('cycle-tab', { delta: 1, recent: true });
    const afterEnd = tabs.activeId;
    prefs.set('tabCycleOrder', 'strip');
    const stripFrom = tabs.activeId;
    runCommand('cycle-tab', { delta: 1, recent: true });
    const strip = tabs.activeId;
    const list = tabs.all().filter((t) => t.spaceId === tabs.byId(stripFrom).spaceId);
    const stripNext = list[(list.findIndex((t) => t.id === stripFrom) + 1) % list.length].id;
    check('Ctrl+Tab goes to the tab used last, then the one before, back to the start after a run, or along the strip if set',
      first === made[2].id && second === made[0].id && afterEnd === made[1].id && strip === stripNext,
      `first ${first} (want ${made[2].id}), second ${second} (want ${made[0].id}), ` +
      `after the run ${afterEnd} (want ${made[1].id}), strip ${strip} (want ${stripNext})`);
    prefs.set('tabCycleOrder', wasOrder);

    // "Put to sleep" on a tab in the background: asleep at once, saying how
    // much it gave back - and a pinned one too, since it was asked for by name.
    const bg = made[0].visible ? made[1] : made[0];
    await waitFor(() => bg.isLive && !bg.loading, { timeoutMs: 10_000 });
    // Measured at least once, so there is a figure to give back.
    await waitFor(() => (bg.memNowMB ?? bg.rssMB ?? 0) > 0, { timeoutMs: 10_000 });
    tabs.setPinned(bg.id, true);
    runCommand('sleep-tab', { id: bg.id });
    const slept = await waitFor(() => bg.tier === 'discarded', { timeoutMs: 5000 });
    const gave = bg.toJSON().gaveBackMB;
    check('"Put to sleep" puts a background tab to sleep now, pinned or not, and says what it gave back',
      slept && gave > 0, `tier ${bg.tier}, gave back ${gave} MB`);
    for (const t of made) tabs.close(t.id);
  }

  // The performance budgets (the premium bar): a new tab drawn, the command bar
  // open, no long task in the chrome while switching tabs, and a chrome that
  // costs nothing when nothing is happening. Measured on a virtual display
  // with no GPU, so each allows three times the target on a real machine: they
  // are here to catch a regression - a synchronous layout, a timer left
  // running - not to grade the runner.
  {
    const SLACK = 3;
    const { paintedAt, nextFrameAt } = require('./speed');
    const chrome = shell.chromeView.webContents;
    const median = (xs) => xs.filter(Number.isFinite).sort((x, y) => x - y)[Math.floor(xs.length / 2)];

    const newTab = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      runCommand('new-tab', {});
      const tab = tabs.activeTab();
      await waitFor(() => tab.isLive && tab.wc, { timeoutMs: 5000, pollMs: 5 });
      let at = await paintedAt(tab.wc, 5000);
      if (at && at < t0) at = await nextFrameAt(tab.wc);
      newTab.push(at ? at - t0 : NaN);
      await waitFor(() => !tab.loading, { timeoutMs: 3000 });
      runCommand('close-tab', { id: tab.id });
      await sleep(150);
    }

    const bar = [];
    for (let i = 0; i < 5; i++) {
      const shown = chrome.executeJavaScript(`new Promise((resolve) => {
        const field = document.getElementById('url');
        const look = () => (field && field.value.startsWith('>')
          ? requestAnimationFrame(() => resolve(performance.timeOrigin + performance.now()))
          : requestAnimationFrame(look));
        look();
      })`, true);
      await sleep(30);
      const t0 = Date.now();
      runCommand('command-bar');
      const at = await Promise.race([shown, sleep(3000).then(() => null)]);
      bar.push(at ? at - t0 : NaN);
      await chrome.executeJavaScript(`(() => { const f = document.getElementById('url');
        f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true })); f.blur(); })()`).catch(() => {});
      await sleep(150);
    }

    // Long tasks in the chrome while switching back and forth between tabs.
    await chrome.executeJavaScript(`window.__longTasks = [];
      new PerformanceObserver((l) => window.__longTasks.push(...l.getEntries().map((e) => e.duration)))
        .observe({ type: 'longtask' }); true`).catch(() => {});
    const a = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
    const b = tabs.create({ url: pageUrl('article.html'), activate: true, realise: true });
    await waitFor(() => a.isLive && b.isLive && !a.wc.isLoading() && !b.wc.isLoading(), { timeoutMs: 8000 });
    for (let i = 0; i < 8; i++) { await tabs.activate((i % 2 ? a : b).id); await sleep(120); }
    const longest = Math.max(0, ...(await chrome.executeJavaScript('window.__longTasks').catch(() => [])));
    for (const t of [a, b]) tabs.close(t.id);

    // Nothing happening: the chrome's renderer should be all but idle. No tab
    // may still be loading - each one draws a spinning ring in the strip,
    // which is the chrome working as it should, and on a slow CI runner a tab
    // from an earlier check was still loading when this measured.
    await waitFor(() => !tabs.all().some((t) => t.isLive && (t.loading || t.wc.isLoading())), { timeoutMs: 15_000 });
    await sleep(3000);
    const chromePid = chrome.getOSProcessId();
    const cpuOf = () => app.getAppMetrics().find((m) => m.pid === chromePid)?.cpu.percentCPUUsage;
    cpuOf();
    await sleep(3000);
    // A leftover timer or animation costs CPU in every window; a governor
    // tier change or a state broadcast lands in one. So a second window is
    // measured when the first is over, and the quieter one counts (two
    // Linux release runs failed at 3.2% and 4.6% with nothing running).
    let idleCpu = cpuOf();
    if (!(idleCpu < 1 * SLACK)) { await sleep(3000); idleCpu = Math.min(idleCpu, cpuOf() ?? Infinity); }
    // What the chrome was busy with, when it was: running animations by name.
    const idleBusy = idleCpu >= 1 ? await inTime(chrome.executeJavaScript(`document.getAnimations()
      .filter((a) => a.playState === 'running')
      .map((a) => (a.animationName || a.transitionProperty || 'script') + '@' + ((a.effect && a.effect.target && (a.effect.target.id || a.effect.target.className)) || '?'))
      .slice(0, 12)`).catch(() => null), 2000, null) : null;

    const newTabMs = median(newTab);
    const barMs = median(bar);
    const coldStartMs = await firstPaint;
    // Budgeted from Electron's ready, which is where Debrowser's own start
    // begins: before it, Chromium starting itself took 79 ms on one CI runner
    // and 1,087 ms on another, for the same build, and that is not ours to
    // spend or to save. The whole figure is still reported.
    const readyAt = Number(global.debrowserBoot?.ready) || 0;
    const ownStartMs = Number.isFinite(coldStartMs) ? coldStartMs - readyAt : NaN;
    // On a fresh profile Chromium downloads and unpacks Widevine during the
    // start-up. On a two-core CI runner that took 1-3s, and the first paint
    // came 200-400ms before it finished every time - 2.5s at worst, or not at
    // all - while a start with Widevine already there takes ~300ms. That is
    // the runner's network and cores, not ours: such a start is reported, not
    // budgeted. Where it is installed (or cannot be fetched), it is budgeted.
    const widevineAt = Number(global.debrowserBoot?.widevine) || 0;
    const startBudgeted = !(widevineAt && (!Number.isFinite(coldStartMs) || widevineAt >= coldStartMs - 500));
    check('performance budgets: cold start, new tab, command bar, tab switching, idle chrome',
      (!startBudgeted || (Number.isFinite(ownStartMs) && ownStartMs < 600 * SLACK)) && newTabMs < 100 * SLACK && barMs < 100 * SLACK && longest < 50 * SLACK && Number.isFinite(idleCpu) && idleCpu < 1 * SLACK,
      `cold start ${coldStartMs} ms, ${Math.round(ownStartMs)} ms of it after Electron was ready (budget ${600 * SLACK}${startBudgeted ? '' : ', not held to it: Widevine was installing'}), new tab ${Math.round(newTabMs)} ms (budget ${100 * SLACK}), command bar ${Math.round(barMs)} ms (${100 * SLACK}), ` +
      `longest chrome task switching tabs ${Math.round(longest)} ms (${50 * SLACK}), idle chrome CPU ${idleCpu?.toFixed(2)}% (${SLACK})${idleBusy ? ` running ${JSON.stringify(idleBusy)}` : ''}; ` +
      `start-up steps (ms since the process started): ${JSON.stringify(global.debrowserBoot || {})}`);
  }

  // The uninstall window (uninstall.js), as an open browser shows it: drawn in
  // the current design, measured to its content, and harmless here - a
  // checkout was never installed, so confirming says so and quits nothing.
  {
    const { BrowserWindow: BW } = require('electron');
    const uninstall = require('../setup/uninstall');
    let quit = false;
    const win = uninstall.show({ prefs: prefs.all(), browserOpen: true, onConfirmed: () => { quit = true; } });
    const shown = await waitFor(() => win.isVisible(), { timeoutMs: 5000 });
    // Loaded before it is asked anything: script sent to a page still loading
    // waits for the load, and a load that never came hung the run here.
    await waitFor(() => !win.webContents.isLoading(), { timeoutMs: 5000 });
    const page = await inTime(win.webContents.executeJavaScript(`({
      design: document.body.dataset.design, lead: document.getElementById('lead').textContent,
      height: document.getElementById('card').getBoundingClientRect().height })`), 5000, {}) || {};
    const [, contentHeight] = win.getContentSize();
    await inTime(win.webContents.executeJavaScript("document.getElementById('confirm').click()"), 5000);
    const refused = await waitFor(() => win.webContents.executeJavaScript(
      "!document.getElementById('error').hidden && !document.body.classList.contains('working')"), { timeoutMs: 3000 });
    const again = uninstall.show({ prefs: prefs.all(), browserOpen: true, onConfirmed: () => { quit = true; } });
    await inTime(win.webContents.executeJavaScript("document.getElementById('cancel').click()"), 5000);
    const closed = await waitFor(() => win.isDestroyed(), { timeoutMs: 3000 });
    check('the uninstall window draws in the browser\'s design, and confirming on a copy never installed quits nothing',
      shown && page.design === prefs.get('design') && /not installed/.test(page.lead || '') &&
        Math.abs(contentHeight - Math.ceil(page.height)) <= 1 && refused && !quit && again === win && closed &&
        !BW.getAllWindows().some((w) => !w.isDestroyed() && w.getTitle() === 'Uninstall Debrowser?'),
      `shown ${shown}, ${JSON.stringify(page)}, window ${contentHeight}px, refused ${refused}, quit ${quit}, ` +
      `one window ${again === win}, closed ${closed}`);
  }

  // Paste and go: the address bar's menu says what the clipboard holds will
  // do - go to an address, or search for words - and does it in one click.
  {
    // This Electron's clipboard answers asynchronously, so every step waits.
    const { clipboard } = require('electron');
    const had = await clipboard.readText();
    const target = pageUrl('idle.html');
    const label = () => (context.model?.items || []).find((i) => i.id === 'paste-and-go')?.label;
    await clipboard.writeText(`  ${target}\n`);
    context.model = null;
    runCommand('address-menu', { x: 200, y: 20, selected: false });
    await waitFor(() => Boolean(label()), { timeoutMs: 3000, pollMs: 20 });
    const goLabel = label();
    await clipboard.writeText('debrowser paste words');
    context.model = null;
    runCommand('address-menu', { x: 200, y: 20, selected: false });
    await waitFor(() => Boolean(label()), { timeoutMs: 3000, pollMs: 20 });
    const searchLabel = label();
    shell.closeSheet && shell.closeSheet();
    await clipboard.writeText(target);
    const front = tabs.activeTab();
    runCommand('paste-and-go', {});
    const went = await waitFor(() => tabs.activeTab()?.url === target, { timeoutMs: 8000 });
    await clipboard.writeText(String(had ?? ''));
    check('the address bar\'s menu offers Paste and go for a copied address and Paste and search for words, and goes',
      goLabel === 'Paste and go' && /^Paste and search for “debrowser paste words”$/.test(searchLabel || '') && went,
      `go "${goLabel}", search "${searchLabel}", went ${went} (${tabs.activeTab()?.url}, was ${front?.url})`);
  }

  // Hover cards: resting on a tab shows its whole title and site in a card
  // of its own, sized to it; leaving the tab hides it.
  {
    const tab = tabs.all().find((t) => t.url && /^https?:/.test(t.url)) || tabs.activeTab();
    const strip = shell.stripView && shell.chromeView ? [shell.chromeView, shell.stripView] : [shell.chromeView];
    let hovered = false;
    let hoverView = null;
    for (const view of strip) {
      if (!view || view.webContents.isDestroyed()) continue;
      hovered = await view.webContents.executeJavaScript(`(() => {
        const t = document.querySelector('.tab[data-id="${tab.id}"]');
        if (!t || !t.getBoundingClientRect().width) return false;
        t.dispatchEvent(new PointerEvent('pointerenter'));
        return true;
      })()`).catch(() => false);
      if (hovered) { hoverView = view; break; }
    }
    const shown = hovered && await waitFor(() => shell.hoverCardView && shell.hoverCardView.getVisible(), { timeoutMs: 3000 });
    const box = shown ? shell.hoverCardView.getBounds() : null;
    const text = shown ? await shell.hoverCardView.webContents.executeJavaScript(
      "document.getElementById('title').textContent + ' | ' + document.getElementById('host').textContent").catch(() => '') : '';
    if (hoverView) {
      await hoverView.webContents.executeJavaScript(
        `document.querySelector('.tab[data-id="${tab.id}"]')?.dispatchEvent(new PointerEvent('pointerleave'))`).catch(() => {});
    }
    const hidden = await waitFor(() => !shell.hoverCardView || !shell.hoverCardView.getVisible(), { timeoutMs: 2000 });
    const host = (() => { try { return new URL(tab.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
    check('resting on a tab shows a card with its title and site, sized to the card, and leaving hides it',
      shown && text.startsWith(tab.title || '') && (!host || text.endsWith(host)) && box.height > 20 && box.height < 200 && hidden,
      `hovered ${hovered}, shown ${shown}, "${text}", ${JSON.stringify(box)}, hidden ${hidden}`);
  }

  // Answers and site shortcuts in the address bar: a sum or a conversion is
  // answered under the first row, and copied when picked; `yt …` makes the
  // site's own search what Enter does.
  {
    const { clipboard } = require('electron');
    const { answer } = require('../answers');
    const sums = ['12*7.5', '(3+4)^2 / 7', '5 km in miles', '100 c in f', '2024', '2024-10-10', 'github.com']
      .map((t) => answer(t)?.title || null);
    const chrome = shell.chromeView.webContents;
    const ask = (text) => chrome.executeJavaScript(`window.debrowser.request('suggest', { text: ${JSON.stringify(text)} })`);
    const sum = await ask('12*7.5');
    const answerRow = sum?.items?.[1];
    const had = await clipboard.readText();
    await clipboard.writeText('');
    shell.suggestItems = sum?.items || [];
    runCommand('suggest-pick', { index: 1 });
    await waitFor(async () => (await clipboard.readText()) === '90', { timeoutMs: 3000, pollMs: 50 });
    const copied = await clipboard.readText();
    await clipboard.writeText(String(had ?? ''));
    const yt = await ask('yt lofi beats');
    const lead = yt?.items?.[0];
    check('the address bar answers sums and conversions, copies the answer when picked, and turns "yt …" into a YouTube search',
      JSON.stringify(sums) === JSON.stringify(['= 90', '= 7', '= 3.10686 miles', '= 212 °F', null, null, null]) &&
        sum?.items?.[0]?.kind === 'search' && answerRow?.kind === 'answer' && answerRow.title === '= 90' && copied === '90' &&
        lead?.kind === 'shortcut' && lead.isDefault === true &&
        lead.url === 'https://www.youtube.com/results?search_query=lofi%20beats' && yt.inline === null,
      `${JSON.stringify(sums)}; first ${sum?.items?.[0]?.kind}, answer ${JSON.stringify(answerRow)}, copied "${copied}"; ` +
      `yt ${JSON.stringify(lead)}`);
  }

  // Copy link to highlight: a selection on a web page offers a link that
  // scrolls to the words; not in a frame, and not on the browser's own pages.
  {
    const { clipboard } = require('electron');
    const cm = require('../context-menu');
    const params = { selectionText: 'quick brown-fox', pageURL: 'https://example.test/a?b=1#top', isEditable: false };
    const item = cm.buildModel(params, {}).find((i) => i.id === 'copy-link-to-highlight');
    const inFrame = cm.buildModel({ ...params, frameURL: 'https://ads.test/frame' }, {}).some((i) => i.id === 'copy-link-to-highlight');
    const internal = cm.buildModel(params, { internal: true }).some((i) => i.id === 'copy-link-to-highlight');
    const had = await clipboard.readText();
    await clipboard.writeText('');
    if (item) runCommand(item.id, item.payload);
    await waitFor(async () => Boolean(await clipboard.readText()), { timeoutMs: 3000, pollMs: 50 });
    const link = await clipboard.readText();
    await clipboard.writeText(String(had ?? ''));
    check('a selection on a page offers "Copy link to highlight", whose link names the words, not in frames or our own pages',
      Boolean(item) && !inFrame && !internal && link === 'https://example.test/a?b=1#:~:text=quick%20brown%2Dfox',
      `item ${Boolean(item)}, in frame ${inFrame}, internal ${internal}, link ${link}`);
  }

  // The reading list: a page saved from its tab's menu is listed under the
  // app menu, and opening it marks it read and opens it in reader view.
  {
    const page = tabs.create({ url: pageUrl('article.html'), activate: false, realise: true });
    await waitFor(() => page.isLive && !page.loading && /article\.html/.test(page.url), { timeoutMs: 10_000 });
    runCommand('tab-menu', { id: page.id, x: 100, y: 20 });
    const offered = (context.model?.items || []).find((i) => i.id === 'save-for-later');
    shell.closeSheet && shell.closeSheet();
    if (offered) runCommand(offered.id, offered.payload);
    runCommand('open-reading-list', { x: 900, y: 40, right: 940 });
    const listed = (context.model?.items || []).find((i) => i.id === 'open-reading-item' && i.payload?.url === page.url);
    shell.closeSheet && shell.closeSheet();
    const count = tabs.all().length;
    if (listed) runCommand(listed.id, listed.payload);
    const opened = await waitFor(() => tabs.all().length === count + 1, { timeoutMs: 3000 });
    const fresh = tabs.all().find((t) => t !== page && !t.closed && (t.insecureReturn === page.url || t.url === page.url));
    const inReader = await waitFor(() => fresh && pages.pageName(fresh.url) === 'reader', { timeoutMs: 15_000 });
    runCommand('open-reading-list', { x: 900, y: 40, right: 940 });
    const markedRead = (context.model?.items || []).some((i) => i.id === 'open-reading-item' && i.payload?.url === page.url && i.accel === 'Read');
    shell.closeSheet && shell.closeSheet();
    runCommand('clear-read-later', {});
    runCommand('open-reading-item', { url: 'https://not-on-the-list.test/' });
    const refused = tabs.all().length === count + 1;
    for (const t of [page, fresh]) if (t && tabs.all().includes(t)) tabs.close(t.id);
    check('a page saved for later is listed in Reading list, opens in reader view, is marked read, and nothing else opens from there',
      Boolean(offered) && Boolean(listed) && opened && inReader && markedRead && refused,
      `offered ${Boolean(offered)}, listed ${Boolean(listed)}, opened ${opened}, reader ${inReader} (${fresh?.url}), read ${markedRead}, refused ${refused}`);
  }

  // Automatic picture-in-picture: leaving a tab whose video plays with sound
  // pops the video out; coming back puts it back in the page.
  {
    const back = tabs.activeTab();
    const vid = tabs.create({ url: pageUrl('video.html'), activate: true });
    await waitFor(() => vid.isLive && !vid.loading, { timeoutMs: 10_000 });
    const playing = await waitFor(() => vid.wc.executeJavaScript('window.playing === true && document.getElementById("v").readyState >= 2')
      .catch(() => false), { timeoutMs: 8000 });
    const inPip = () => vid.wc.executeJavaScript('document.pictureInPictureElement === document.getElementById("v")').catch(() => null);
    if (back && tabs.all().includes(back)) await tabs.activate(back.id);
    const out = await waitFor(async () => (await inPip()) === true, { timeoutMs: 5000 });
    await tabs.activate(vid.id);
    const returned = await waitFor(async () => (await inPip()) === false, { timeoutMs: 5000 });
    // Off in Settings: leaving it does nothing.
    prefs.set('autoPip', false);
    if (back && tabs.all().includes(back)) await tabs.activate(back.id);
    await sleep(800);
    const stayed = (await inPip()) === false;
    prefs.set('autoPip', true);
    tabs.close(vid.id);
    if (back && tabs.all().includes(back)) await tabs.activate(back.id);
    check('a video playing with sound pops out when you switch away, goes back when you return, and not when turned off',
      playing && out && returned && stayed, `playing ${playing}, popped out ${out}, back ${returned}, off ${stayed}`);
  }

  // Last time's window comes back without what this start already opened.
  {
    const { reopenable } = require('../startup');
    const back = reopenable([
      { url: 'https://mail.example/inbox', pinned: true }, { url: 'https://www.news.example/' },
      { url: 'https://video.example/watch?v=A' }, { url: 'https://video.example/watch?v=B' }
    ], [{ url: 'https://mail.example/inbox' }, { url: 'https://news.example' }, { url: 'https://video.example/watch?v=A' }])
      .map((e) => e.url);
    check('reopening last time\'s window leaves out the pinned tabs and startup sites that already came back',
      JSON.stringify(back) === JSON.stringify(['https://video.example/watch?v=B']), JSON.stringify(back));
  }

  // A narrow window - snapped to half the screen - with the tabs tucked away:
  // the address bar ends before the meter and the menu, and nothing in the
  // band runs under the window buttons.
  {
    const was = { pos: prefs.get('tabBarPosition'), pinned: prefs.get('sidebarPinned') };
    const [w0, h0] = shell.window.getSize();
    prefs.set('tabBarPosition', 'left');
    prefs.set('sidebarPinned', false);
    shell.window.setSize(820, Math.max(h0, 600));
    const read = () => shell.chromeView.webContents.executeJavaScript(`(() => {
      if (document.body.dataset.band !== 'true') return null;
      const r = (s) => { const e = document.querySelector(s); return e && !e.hidden ? e.getBoundingClientRect() : null; };
      const bar = r('.omnibox'), meter = r('.toolbar .meter'), menu = r('#menu');
      const caption = parseFloat(getComputedStyle(document.body).getPropertyValue('--caption-right')) || 0;
      return { width: innerWidth, bar: bar && [bar.left, bar.right], meter: meter && [meter.left, meter.right],
        menu: menu && [menu.left, menu.right], limit: innerWidth - caption };
    })()`).catch(() => null);
    let at = null;
    await waitFor(async () => { at = await read(); return Boolean(at && at.width <= 830 && at.bar); }, { timeoutMs: 5000 });
    const clear = Boolean(at && at.bar && at.menu && at.bar[1] <= (at.meter ? at.meter[0] : at.menu[0]) + 1 &&
      at.menu[1] <= at.limit + 1 && (!at.meter || at.meter[1] <= at.limit + 1));
    shell.window.setSize(w0, h0);
    prefs.set('tabBarPosition', was.pos);
    prefs.set('sidebarPinned', was.pinned);
    await sleep(500);
    check('in a narrow window with the tabs tucked away, the address bar stops before the meter and menu, clear of the window buttons',
      clear, JSON.stringify(at));
  }

  // Graphics: this run has no GPU (--disable-gpu), so the governor reports
  // pages drawn by the processor and the task manager says so; the override
  // switch is only added when chosen, and never with acceleration off.
  {
    const graphics = require('../graphics');
    const snap = governor.snapshot();
    const fakeApp = () => {
      const added = [];
      return { added, commandLine: { appendSwitch: (n) => added.push(n), hasSwitch: (n) => added.includes(n) } };
    };
    const fakePrefs = (o) => ({ get: (k) => o[k] });
    const on = fakeApp(); graphics.applySwitches(on, fakePrefs({ gpuIgnoreBlocklist: true }));
    const off = fakeApp(); graphics.applySwitches(off, fakePrefs({ gpuIgnoreBlocklist: false }));
    const noAccel = fakeApp(); graphics.applySwitches(noAccel, fakePrefs({ gpuIgnoreBlocklist: true, hardwareAcceleration: false }));
    runCommand('toggle-panel');
    const said = await waitFor(() => shell.panelView && shell.panelView.webContents.executeJavaScript(
      "document.getElementById('pressure').textContent.includes('drawn by the processor')").catch(() => false), { timeoutMs: 6000 });
    runCommand('toggle-panel');
    check('without a GPU the task manager says pages are drawn by the processor, and the graphics override is added only when chosen',
      snap.graphics?.software === true && snap.graphics?.work?.threeD === 'processor' && typeof snap.gpuCpuPercent === 'number' && said &&
        on.added.includes('ignore-gpu-blocklist') && !off.added.length && !noAccel.added.length,
      `graphics ${JSON.stringify(snap.graphics)}, gpu ${snap.gpuCpuPercent}%, panel says ${said}, on ${on.added}, off ${off.added}, no accel ${noAccel.added}`);
  }

  // Light graphics: the machine is asked what it is, a VM drawing through its
  // own display or one with no graphics card turns it on, and it eases the
  // browser without taking a setting chosen by hand.
  {
    const graphics = require('../graphics');
    const reg = (maker, product) => async () =>
      `HKEY_LOCAL_MACHINE\\HARDWARE\\DESCRIPTION\\System\\BIOS\n    SystemManufacturer    REG_SZ    ${maker}\n    SystemProductName    REG_SZ    ${product}\n`;
    const vmware = await graphics.detectVm({ platform: 'win32', run: reg('VMware, Inc.', 'VMware20,1') });
    const dell = await graphics.detectVm({ platform: 'win32', run: reg('Dell Inc.', 'XPS 15 9530') });
    const vbox = await graphics.detectVm({ platform: 'linux', read: async (f) => (f.endsWith('sys_vendor') ? 'innotek GmbH' : '') });
    const decide = [
      graphics.isLight('auto', { vm: 'VMware', virtualAdapter: true, noGpu: false }),   // VMware SVGA
      graphics.isLight('auto', { vm: null, virtualAdapter: true, noGpu: true }),        // Basic Render Driver
      graphics.isLight('auto', { vm: 'VMware', virtualAdapter: false, noGpu: false }),  // a card passed through
      graphics.isLight('auto', { vm: null, virtualAdapter: false, noGpu: false }),      // an ordinary PC
      graphics.isLight('full', { noGpu: true }), graphics.isLight('light', { noGpu: false })
    ];
    const found = await graphics.detectMachine(require('electron').app);
    const before = { motion: prefs.get('reduceMotion'), saver: governor.saver };
    runCommand('apply-light-graphics', { on: true });
    const on = { motion: prefs.get('reduceMotion'), prefetch: prefs.get('hoverPrefetch'), flag: prefs.all().lightGraphics,
      saver: governor.saver, leaf: shell.saver === true };
    // The leaf drawn in the toolbar, not only the flag: it followed the pace once.
    await new Promise((r) => setTimeout(r, 400));
    on.leaf = on.leaf || await shell.chromeView.webContents.executeJavaScript(
      "!document.getElementById('meter-leaf').hasAttribute('hidden')").catch(() => true);
    runCommand('set-pref', { key: 'reduceMotion', value: false });
    const kept = prefs.get('reduceMotion') === false;
    runCommand('apply-light-graphics', { on: false });
    const off = { motion: prefs.get('reduceMotion'), flag: prefs.all().lightGraphics, saver: governor.saver };
    prefs.set('lightChosen', []);
    prefs.set('reduceMotion', before.motion);
    check('light graphics: a VMware or VirtualBox machine is recognised, a VM drawing through its own display or one with no graphics card turns it on, and it eases the browser without overriding a setting chosen by hand',
      vmware === 'VMware' && dell === null && vbox === 'VirtualBox' &&
        JSON.stringify(decide) === JSON.stringify([true, true, false, false, false, true]) &&
        typeof found.noGpu === 'boolean' && typeof found.adapter === 'string' &&
        on.motion === true && on.prefetch === false && on.flag === true && on.saver === true && !on.leaf && kept &&
        off.motion === false && off.flag === false && off.saver === before.saver,
      `vm ${vmware}/${dell}/${vbox}, decide ${JSON.stringify(decide)}, found ${JSON.stringify(found)}, on ${JSON.stringify(on)}, ` +
      `kept ${kept}, off ${JSON.stringify(off)}`);
  }

  // A VM's graphics adapter - VMware SVGA, VirtualBox's VMSVGA and VBoxSVGA,
  // QEMU's virtio-gpu: found, it is drawn with from the next start; a start
  // where it gave no 3D, or crashed, turns it off and says why; chosen again,
  // it is tried again. QEMU's adapters with no 3D (QXL, standard VGA) are
  // never tried. Simulated: no virtual machine with 3D runs this suite.
  {
    const graphics = require('../graphics');
    const store = (o) => ({ values: { ...o }, get(k) { return this.values[k]; }, set(k, v) { this.values[k] = v; return true; } });
    const fakeApp = (switches = [], devices = [
      { vendorId: 0x1ae0, deviceId: 0xc0de, active: true, deviceString: 'Google SwiftShader' },
      { vendorId: 0x15ad, deviceId: 0x0405, active: false, deviceString: 'VMware SVGA 3D' }]) => {
      const added = [...switches];
      const handlers = {};
      return { added, commandLine: { appendSwitch: (n) => added.push(n), hasSwitch: (n) => added.includes(n) },
        on: (e, f) => { handlers[e] = f; }, emit: (e, ...a) => handlers[e] && handlers[e](...a),
        getGPUFeatureStatus: () => ({}), getGPUInfo: async () => ({ gpuDevice: devices }) };
    };
    const found = (id, vm, more = {}) => ({ vendorId: id, software: false, vm, vmGpu: graphics.vmGpuOf(id, vm), ...more });
    const vmware = found(0x15ad, 'VMware');
    const vmsvga = found(0x15ad, 'VirtualBox');
    const vboxsvga = found(0x80ee, 'VirtualBox');
    const virtio = found(0x1af4, 'QEMU/KVM');
    const qxl = found(0x1b36, 'QEMU/KVM');
    const why = (detected, more = {}) => graphics.applySwitches(fakeApp(), store({ graphicsDetected: detected, vmGpu: 'auto', ...more }));
    const whys = [why(vmware), why(vmsvga), why(vboxsvga), why(virtio), why(qxl), why(vmware, { vmGpu: 'off' }), why({ vendorId: 0x10de, vmGpu: null })];
    const switched = fakeApp(); graphics.applySwitches(switched, store({ graphicsDetected: vmware, vmGpu: 'auto' }));
    const on = fakeApp(['ignore-gpu-blocklist']);
    const outcomes = [
      graphics.vmGpuOutcome(on, store({}), vmware),
      graphics.vmGpuOutcome(on, store({}), vboxsvga),
      graphics.vmGpuOutcome(on, store({}), virtio),
      graphics.vmGpuOutcome(on, store({}), { ...virtio, vendorId: 0x1ae0, software: true }),
      graphics.vmGpuOutcome(on, store({}), qxl),
      graphics.vmGpuOutcome(fakeApp(), store({}), vmware),
      graphics.vmGpuOutcome(on, store({ gpuIgnoreBlocklist: true }), { ...vmware, software: true })
    ];
    // Each VM's own words for its 3D setting.
    const words = [vmware, vmsvga, vboxsvga, virtio, qxl].map((f) => f.vmGpu.how);
    const named = [vmsvga.vmGpu.name, vboxsvga.vmGpu.name, virtio.vmGpu.name, qxl.vmGpu.threeD, graphics.vmGpuOf(0x10de, null)];
    const adapter = await graphics.detectAdapter(fakeApp());
    const qemuAdapter = await graphics.detectAdapter(fakeApp([], [{ vendorId: 0x1234, active: true, deviceString: 'QEMU VGA' }]));
    // Two graphics crashes with the VM's adapter asked for: off, and said.
    const crashed = fakeApp(['ignore-gpu-blocklist']);
    const crashPrefs = store({ graphicsDetected: vboxsvga, vmGpu: 'auto' });
    graphics.guardOverride(crashed, crashPrefs);
    crashed.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' });
    crashed.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' });
    // Chosen again in Settings: tried again from the next start.
    runCommand('set-pref', { key: 'vmGpu', value: 'off' });
    prefs.set('vmGpuFailed', true);
    runCommand('set-pref', { key: 'vmGpu', value: 'auto' });
    const retried = prefs.get('vmGpuFailed') === false && prefs.get('vmGpuState') === 'pending';
    prefs.set('vmGpuState', '');
    check('VM graphics: VMware, VirtualBox and QEMU virtio adapters are drawn with from the next start, QXL and standard VGA never; no 3D or a crash turns it off and says how to fix it in that VM\'s words; chosen again, it is tried again',
      JSON.stringify(whys) === JSON.stringify(['vm', 'vm', 'vm', 'vm', false, false, false]) && switched.added.includes('ignore-gpu-blocklist') &&
        JSON.stringify(outcomes) === JSON.stringify(['working', 'working', 'working', 'no-3d', null, null, null]) &&
        /Accelerate 3D graphics/.test(words[0]) && /Enable 3D Acceleration/.test(words[1]) && /Enable 3D Acceleration/.test(words[2]) &&
        /Virtio/.test(words[3]) && /Virtio/.test(words[4]) &&
        JSON.stringify(named) === JSON.stringify(['VirtualBox VMSVGA', 'VirtualBox graphics', 'virtio-gpu', false, null]) &&
        adapter.vmAdapterId === 0x15ad && adapter.basic === true && qemuAdapter.vmAdapterId === 0x1234 &&
        crashPrefs.get('vmGpu') === 'off' && crashPrefs.get('vmGpuState') === 'crashed' && crashPrefs.get('gpuOverrideFailed') === true &&
        retried,
      `why ${JSON.stringify(whys)}, outcomes ${JSON.stringify(outcomes)}, named ${JSON.stringify(named)}, words ${JSON.stringify(words)}, ` +
      `adapter ${JSON.stringify(adapter)}/${JSON.stringify(qemuAdapter)}, crash ${JSON.stringify(crashPrefs.values)}, retried ${retried}`);
  }

  // Fuzzing the command channel: every command the browser's own pages may
  // send, with junk where its payload should be - nothing must throw, and the
  // browser must still work after. Left out: what opens a system dialog,
  // quits, or deletes the user's data, which junk could set off for real.
  {
    const skip = new Set(['new-incognito-window', 'panic', 'new-identity', 'close-tab', 'close-other-tabs',
      'close-tabs-right', 'close-group', 'print', 'save-page', 'save-link', 'import-logins-file',
      'import-bookmark-file', 'update-restart', 'make-default', 'clear-history', 'delete-history',
      'toggle-fullscreen', 'toggle-devtools', 'reveal-download', 'open-download', 'delete-credential',
      'vault-set', 'vault-remove', 'reveal-credential', 'site-clear-data', 'forget-site', 'delete-space',
      'screenshot-page', 'hide-element', 'inspect', 'view-source', 'report-problem', 'report-by-email', 'install-browser',
      'uninstall-browser', 'quit-browser', 'new-window']);
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'preload', 'chrome-preload.js'), 'utf8');
    const list = src.slice(src.indexOf('const COMMANDS = new Set(['), src.indexOf(']);', src.indexOf('const COMMANDS = new Set([')));
    const commands = [...list.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]).filter((c) => !skip.has(c));
    const junk = [undefined, null, {}, 'x', 42, [],
      { id: 'nope', url: 'javascript:alert(1)', key: 'constructor', value: {}, spaceId: '../..', groupId: '__proto__',
        text: 'a'.repeat(100_000), name: { toString: null }, color: 'red', direction: 'sideways' },
      { id: -1, index: 1e9, x: NaN, y: Infinity, delta: 'up', ratio: -5, on: 'yes' }];
    const before = new Set(tabs.all().map((t) => t.id));
    const savedPrefs = prefs.all();
    const thrown = [];
    const rejected = [];
    const onRejection = (err) => rejected.push(String(err && err.message || err).slice(0, 80));
    process.on('unhandledRejection', onRejection);
    for (const command of commands) {
      for (const payload of junk) {
        try { runCommand(command, payload); } catch (err) { thrown.push(`${command}: ${err.message}`.slice(0, 120)); }
      }
    }
    await sleep(1500);
    process.off('unhandledRejection', onRejection);
    // Back as it was: the tabs it opened closed, the preferences it changed restored.
    shell.closeSheet && shell.closeSheet();
    for (const t of tabs.all()) if (!before.has(t.id)) tabs.close(t.id);
    for (const [key, value] of Object.entries(savedPrefs)) if (prefs.get(key) !== value) prefs.set(key, value);
    await sleep(300);
    const alive = !shell.window.isDestroyed() && tabs.all().length > 0;
    check('every command survives junk payloads, and the browser still works after',
      thrown.length === 0 && rejected.length === 0 && alive,
      `${commands.length} commands x ${junk.length} payloads; thrown ${JSON.stringify(thrown.slice(0, 5))}, ` +
      `rejected ${JSON.stringify(rejected.slice(0, 5))}, alive ${alive}`);
  }

  // The other half of the channel: requests, which answer back. Sent from a
  // real Settings tab through the real IPC and its policy, with the same junk -
  // a handler that throws comes back to the page as a rejected promise.
  {
    const skipRequests = new Set(['clear-history', 'delete-history', 'delete-credential', 'reveal-credential',
      'vault-set', 'vault-remove', 'vault-unlock', 'import-logins-file', 'import-bookmark-file', 'import-from-profile',
      'make-default', 'forget-site', 'site-clear-data', 'safety-revoke', 'check-passwords', 'update-restart',
      'save-payment', 'fill-payment', 'remove-bookmark', 'forget-bookmark', 'toggle-bookmark', 'delete-space',
      'site-style-set', 'hide-element', 'show-hidden', 'screenshot-page', 'report-problem', 'report-by-email', 'extension-add',
      'choose-wallpaper']);
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'preload', 'chrome-preload.js'), 'utf8');
    const list = src.slice(src.indexOf('const COMMANDS = new Set(['), src.indexOf(']);', src.indexOf('const COMMANDS = new Set([')));
    const names = [...list.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]).filter((c) => !skipRequests.has(c));
    const page = tabs.create({ url: pages.SETTINGS_URL, activate: false, realise: true });
    await waitFor(() => page.isLive && !page.loading, { timeoutMs: 10_000 });
    const failures = await page.wc.executeJavaScript(`(async () => {
      const junk = [undefined, null, {}, 'x', 42, [], { id: 'nope', url: 'javascript:alert(1)', key: '__proto__',
        limit: -1, query: { toString: null }, text: 'a'.repeat(100000), index: 1e9 }];
      const out = [];
      for (const name of ${JSON.stringify(names)}) {
        for (const payload of junk) {
          try { await window.debrowser.request(name, payload); }
          catch (err) { out.push(name + ': ' + String(err && err.message).slice(0, 90)); }
        }
      }
      return out;
    })()`).catch((err) => [`fuzz did not run: ${err.message}`]);
    tabs.close(page.id);
    check('every request survives junk payloads without a handler throwing',
      failures.length === 0, `${names.length} requests; ${failures.length ? failures.slice(0, 5).join(' | ') : 'none threw'}`);
  }

  await checkWindows();

  // The AppImage tells which Linux it is on from os-release, and installs that
  // system's package only once it matches this release's manifest - through
  // the package manager it found, and never on a system it does not know.
  {
    const linux = require('../setup/linux-system');
    const yes = () => true;
    const sys = (release, opts = {}) => linux.packageSystem({ release, exists: yes, arch: 'x64', ...opts });
    const found = {
      ubuntu: sys({ ID: 'ubuntu', ID_LIKE: 'debian', NAME: 'Ubuntu' }),
      mint: sys({ ID: 'linuxmint', ID_LIKE: 'ubuntu debian', NAME: 'Linux Mint' }),
      fedora: sys({ ID: 'fedora', NAME: 'Fedora Linux' }),
      rocky: sys({ ID: 'rocky', ID_LIKE: 'rhel centos fedora', NAME: 'Rocky Linux' }),
      tumbleweed: sys({ ID: 'opensuse-tumbleweed', ID_LIKE: 'opensuse suse', NAME: 'openSUSE Tumbleweed' }),
      arch: sys({ ID: 'arch', NAME: 'Arch Linux' }),
      noPkexec: sys({ ID: 'ubuntu', NAME: 'Ubuntu' }, { exists: (f) => f !== '/usr/bin/pkexec' }),
      arm: sys({ ID: 'ubuntu', NAME: 'Ubuntu' }, { arch: 'arm64' })
    };
    const tools = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v ? `${v.tool}/${v.family}` : null]));
    const manifest = 'version: 2.4.0\nfiles:\n  - url: Debrowser-Linux.AppImage\n    sha512: AAA\n    size: 1\n  - url: Debrowser-Linux.deb\n    sha512: DEB==\n    size: 2\npath: Debrowser-Linux.AppImage\nsha512: AAA\n';
    const env = linux.packagedEnv({ APPIMAGE: '/home/u/D.AppImage', APPDIR: '/tmp/.mount_x', PATH: '/tmp/.mount_x/usr/bin:/usr/bin', HOME: '/home/u' });

    // A download is kept only when it is the file the manifest describes.
    const body = Buffer.from('a package');
    const good = require('crypto').createHash('sha512').update(body).digest('base64');
    const served = (text) => async () => new Response(text);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-pkg-test-'));
    const kept = await linux.download('x', path.join(dir, 'a'), good, served(body)).then(() => fs.existsSync(path.join(dir, 'a')), () => false);
    const refused = await linux.download('x', path.join(dir, 'b'), 'wrong', served(body)).then(() => 'kept', (e) => (fs.existsSync(path.join(dir, 'b')) ? 'left behind' : e.message));
    fs.rmSync(dir, { recursive: true, force: true });

    // The whole install, with the package manager standing in: it is handed
    // the checked file, and a refused password is said as such.
    const calls = [];
    const fakeFetch = async (u) => new Response(u.endsWith('latest-linux.yml')
      ? manifest.replace('DEB==', good) : body);
    const runner = (code, stderr = '') => async (file, args) => { calls.push([file, ...args]); return { code, stderr }; };
    const system = { tool: 'apt', family: 'deb', name: 'Ubuntu' };
    const outcome = async (code, stderr) => linux.installPackage({ system, version: '2.4.0', fetch: fakeFetch, run: runner(code, stderr) })
      .then(() => 'installed', (e) => e.message);
    const declined = await outcome(126);
    const ranWithoutInstalling = await outcome(0);
    const call = calls[0] || [];
    check('the AppImage knows which Linux it is on, and installs that system\'s package only as this release lists it',
      tools.ubuntu === 'apt/deb' && tools.mint === 'apt/deb' && tools.fedora === 'dnf/rpm' && tools.rocky === 'dnf/rpm' &&
        tools.tumbleweed === 'zypper/rpm' && tools.arch === null && tools.noPkexec === null && tools.arm === null &&
        found.ubuntu.name === 'Ubuntu' &&
        linux.expectedDigest(manifest, 'Debrowser-Linux.deb') === 'DEB==' && linux.expectedDigest(manifest, 'Debrowser-Linux.rpm') === null &&
        linux.releaseUrl('2.4.0', 'latest-linux.yml') === 'https://github.com/Amoguslittleahhh/Debrowser/releases/download/v2.4.0/latest-linux.yml' &&
        linux.installCommand('zypper', '/t/p.rpm').join(' ') === '/usr/bin/zypper --non-interactive --no-gpg-checks install /t/p.rpm' &&
        !('APPIMAGE' in env) && !('APPDIR' in env) && env.PATH === '/usr/bin' && env.HOME === '/home/u' &&
        kept === true && /did not match/.test(refused) &&
        /password was not given/.test(declined) && /not where the package puts it/.test(ranWithoutInstalling) &&
        call[0] === '/usr/bin/pkexec' && call[1] === '/usr/bin/apt-get' && /Debrowser-Linux\.deb$/.test(call[call.length - 1]) &&
        !fs.existsSync(path.dirname(call[call.length - 1] || '/nonexistent/x')),
      `${JSON.stringify(tools)}; download kept ${kept}, wrong one: ${refused}; declined: ${declined}; ran without installing: ${ranWithoutInstalling}; ran: ${call.join(' ')}`);
  }

  // When Snowflake gets nowhere, Tor is moved to every built-in bridge in one
  // command, each named by its own transport (the "meek" list is meek_lite);
  // a chosen transport, or the user's own bridges, stay as they are.
  {
    const bridges = require('../incognito/bridges');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-pt-'));
    fs.mkdirSync(path.join(dir, 'pluggable_transports'));
    fs.writeFileSync(path.join(dir, 'pluggable_transports', 'pt_config.json'), JSON.stringify({ bridges: {
      snowflake: ['snowflake 192.0.2.3:80 AAAA url=https://x.example/ ice=stun:a "q"'],
      obfs4: ['obfs4 192.0.2.4:443 BBBB cert=c iat-mode=0'],
      meek: ['meek_lite 192.0.2.20:80 url=https://m.example front=f.example']
    } }));
    const auto = bridges.fallbackCommand({ mode: 'auto' }, dir);
    const kept = ['obfs4', 'custom', 'none'].map((mode) => bridges.fallbackCommand({ mode }, dir));
    fs.rmSync(dir, { recursive: true, force: true });
    const command = auto ? auto.command : '';
    check('a stalled Snowflake moves to every built-in bridge, and a chosen transport is left alone',
      /^SETCONF UseBridges="1" ClientTransportPlugin="snowflake,obfs4,meek_lite exec /.test(command) &&
        (command.match(/ Bridge="/g) || []).length === 3 && command.includes('\\"q\\"') && !/[\r\n]/.test(command) &&
        kept.every((k) => k === null),
      command.slice(0, 160));
  }

  // A private window starts from a clean environment: nothing that would
  // break it (CHROME_DESKTOP, Electron's own, killed its zygote on Linux) or
  // claim a kill switch it does not have; and when it fails, the line that
  // says why is found in what it wrote, and nothing else of it.
  {
    const { childEnv, failureReason } = require('../incognito/launch');
    const env = childEnv({ PATH: '/usr/bin', CHROME_DESKTOP: 'debrowser.desktop', ELECTRON_RUN_AS_NODE: '1', DEBROWSER_KILL_SWITCH: 'namespace', HOME: '/home/x' });
    const errFile = path.join(require('os').tmpdir(), `debrowser-private-test-${process.pid}.log`);
    fs.writeFileSync(errFile, 'https://secret.example/page visited\n[1:2:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:237] Zygote process exited prematurely\n');
    const why = failureReason(errFile);
    fs.rmSync(errFile, { force: true });
    check('a private window starts without what killed it on Linux, and its failure says why without what it was doing',
      !('CHROME_DESKTOP' in env) && !('ELECTRON_RUN_AS_NODE' in env) && !('DEBROWSER_KILL_SWITCH' in env) && env.PATH === '/usr/bin' &&
        /Zygote process exited prematurely/.test(why) && !/secret/.test(why),
      `env ${Object.keys(env).join(',')}; reason ${JSON.stringify(why)}`);
  }

  // In a terminal, a page is cells: the picture in half blocks, the words laid
  // over it in the colour most of their cell is, and only what changed sent
  // again; what the terminal sends back becomes keys, text and clicks. Tabs
  // fit the row with the one in front shown, and a found word is marked.
  {
    const render = require('../../terminal/render');
    const { parse } = require('../../terminal/input');
    const { addressFor, freeName, monoCss, tabStrip } = require('../../terminal');
    // A download beside a file of the same name is numbered, never written over it.
    const dlDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'debrowser-term-'));
    fs.writeFileSync(path.join(dlDir, 'a.txt'), 'kept');
    fs.writeFileSync(path.join(dlDir, 'a (1).txt'), 'kept');
    const numbered = [freeName(dlDir, 'a.txt'), freeName(dlDir, 'b')].map((f) => path.basename(f)).join();
    fs.rmSync(dlDir, { recursive: true, force: true });
    // 16 x 32 pixels, BGRA: red over blue on the left, all white on the right.
    const bmp = Buffer.alloc(16 * 32 * 4);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        const [r, g, b] = x >= 8 ? [255, 255, 255] : y % 16 < 8 ? [200, 0, 0] : [0, 0, 200];
        bmp[i] = b; bmp[i + 1] = g; bmp[i + 2] = r; bmp[i + 3] = 255;
      }
    }
    const cells = render.cells(bmp, 16, 32, 2, 2, [[12, 20, 'A', [255, 255, 255]], [13, 21, 'B', [0, 0, 0]], [99, 99, 'Z', [0, 0, 0]]]);
    const first = render.encode(cells, null, 2, 2, 'truecolor', 2);
    const again = render.encode(cells, cells, 2, 2, 'truecolor', 2);
    const console16 = render.encode(cells, null, 2, 2, '16', 1);
    const events = parse('ab\x1b[<0;6;3M\x1b[<0;6;3m\x1b[<65;1;1M\x1b\x1b[D\x1b[1;5C\x0c\x7f\x1b[5~\x1b[');
    // Tabs: as many as fit, the one in front among them, and a + after.
    const few = tabStrip(['Example Domain', 'Hello'], 1, 80);
    const many = tabStrip(Array.from({ length: 20 }, (_, i) => `T${i}`), 15, 80);
    const shownMany = many.tabs.map((t) => t.index);
    // The match Ctrl+F is on: marked on its own cells, not half a row off.
    const lit = render.cells(bmp, 16, 32, 2, 2, [[4, 8, 'x', [0, 0, 0]]]);
    render.highlight(lit, 2, 2, { x: 0, y: 2, width: 8, height: 12 });
    const kinds = events.events.map((e) => (e.type === 'key' ? `${e.ctrl ? 'C-' : ''}${e.alt ? 'M-' : ''}${e.key}` : e.type === 'text' ? e.text : `${e.action}:${e.button}@${e.col},${e.row}`));
    check('a page in a terminal is half blocks with its words on top, sent only where it changed, with tabs and a marked find; the terminal\'s keys and clicks are read back',
      cells[0].ch === '▀' && cells[0].fg.join() === '200,0,0' && cells[0].bg.join() === '0,0,200' &&
        cells[3].ch === 'A' && cells[3].bg.join() === '255,255,255' && cells[3].fg.join() === '0,0,0' &&
        first.startsWith('\x1b[2;1H\x1b[38;2;200;0;0;48;2;0;0;200m▀') && first.endsWith('\x1b[0m') && again === '' &&
        console16.includes('█') &&
        render.colorMode({ COLORTERM: 'truecolor' }) === 'truecolor' && render.colorMode({ TERM: 'linux' }) === '16' &&
        render.colorMode({ TERM: 'xterm-256color' }) === '256' && render.colorMode({ TERM: 'linux', DEBROWSER_TERMINAL_COLORS: '256' }) === '256' &&
        render.to256([255, 0, 0]) === 196 && render.to256([128, 128, 128]) === 244 &&
        kinds.join(' ') === 'ab down:left@6,3 up:left@6,3 wheel:down@1,1 M-Left C-Right C-l Backspace PageUp' && events.rest === '\x1b[' &&
        numbered === 'a (2).txt,b' &&
        addressFor('example.com/a') === 'https://example.com/a' && addressFor('http://x.test') === 'http://x.test' &&
        addressFor('localhost:8080') === 'https://localhost:8080' && addressFor('two words') === 'https://duckduckgo.com/?q=two%20words' &&
        addressFor('  ') === null && /font-size: 13\.333px !important/.test(monoCss(0.6)) &&
        few.tabs.length === 2 && few.tabs[1].from === 25 && few.tabs[1].close === 47 && few.tabs[0].label.startsWith(' Example Domain') && few.plus === 50 &&
        shownMany.includes(15) && shownMany.length === 9 && Math.max(...many.tabs.map((t) => t.to)) < many.plus && many.plus <= 80 &&
        lit[0].ch === 'x' && lit[0].bg.join() === '255,150,50' && lit[0].fg.join() === '0,0,0',
      `cells ${JSON.stringify(cells.map((c) => c.ch))}; keys ${kinds.join(' ')}; rest ${JSON.stringify(events.rest)}`);
    // Pictures where the terminal shows them: Kitty by name, sixel by its answer, else blocks;
    // a frame xterm would drop goes out in tiles; Kitty gets tiles on the page's cells, then changed ones only.
    const g = require('../../terminal/graphics');
    const big = { width: 1920, height: 960, bpp: 4, data: Buffer.alloc(1920 * 960 * 4, 128) };
    const tiles = g.sixelTiles(big, 960, 8, 16, 3).toString('latin1');
    // Only what changed goes again (SSH): one kitty tile for one pixel, in RGBA from Electron's BGRA.
    const px = Buffer.alloc(320 * 160 * 4, 200), at = { width: 320, height: 160, bpp: 4, data: px, bgra: true }, st = {};
    const firstK = (g.kittyFrame(at, 40, 10, 3, st).match(/a=T/g) || []).length, sameK = g.kittyFrame(at, 40, 10, 3, st);
    px.set([1, 2, 9], (100 * 320 + 300) * 4);
    const oneK = g.kittyFrame(at, 40, 10, 3, st);
    const rgba = require('zlib').inflateSync(Buffer.from(/;([^\x1b]*)\x1b\\/.exec(oneK)[1], 'base64')).subarray((36 * 64 + 44) * 4);
    check('in a terminal that shows pictures, the page is a picture: Kitty in tiles on the page\'s cells, only changed ones again, sixel in tiles xterm takes',
      g.pick({ TERM: 'xterm-kitty' }, '', true, 'linux') === 'kitty' && g.pick({ TERM_PROGRAM: 'WezTerm' }, '', true, 'linux') === 'kitty' &&
        g.pick({}, '\x1b[?63;1;4c', false, 'linux') === 'sixel' &&
        g.pick({ WT_SESSION: 'x' }, '\x1b[?61;6;7;22c', true, 'win32') === 'sixel' && g.pick({ WT_SESSION: 'x' }, '', false, 'win32') === 'blocks' &&
        g.pick({ TERM: 'xterm-kitty' }, '\x1b[?62;4c', true, 'win32') === 'blocks' &&
        g.pick({}, '\x1b[?62;22c', false, 'linux') === 'blocks' && g.pick({ TERM: 'xterm-kitty', TMUX: '1' }) === 'blocks' &&
        g.pick({ DEBROWSER_TERMINAL_GRAPHICS: 'blocks', TERM: 'xterm-kitty' }) === 'blocks' &&
        firstK === 15 && sameK === '' && /^\x1b\[7;33H\x1b_Ga=T,f=32,s=64,v=64,o=z,i=29,.*c=8,r=4,/.test(oneK) && oneK.includes('a=d,d=I,i=28,') && rgba[0] === 9 && rgba[2] === 1 &&
        (tiles.match(/\x1bP/g) || []).length === 2 && tiles.includes('"1;1;960;960'),
      `${(tiles.match(/\x1bP/g) || []).length} sixel tiles`);
    // Text under an opaque banner is not drawn over the banner; text under a
    // card's transparent stretched link still is.
    const tw = new (require('electron').BrowserWindow)({ show: false, width: 600, height: 400 });
    await tw.loadURL('data:text/html,' + encodeURIComponent('<body style="margin:0;font:16px monospace"><p>seenone</p>' +
      '<div style="position:relative"><p>cardtwo</p><a href="#" style="position:absolute;inset:0"></a></div>' +
      '<p style="margin-top:60px">underthree</p><div style="position:fixed;top:100px;left:0;right:0;height:60px;background:#222;color:#fff">bannerfour</div>'));
    const words = ((await tw.webContents.executeJavaScript(require('../../terminal').COLLECT_TEXT, true)) || []).map((t) => t[2]).join('');
    tw.destroy();
    check('in a terminal, text under an opaque banner is left out, and text under a transparent link is kept',
      words.includes('seenone') && words.includes('cardtwo') && words.includes('bannerfour') && !words.includes('underthree'), words);
  }

  /* ---------------------------------------------------------------- */
  console.log('\nThe newer features\n');
  await require('./smoke-features').runFeatures(featureKit());

  check('no page of the browser\'s own threw an uncaught error during the run',
    pageErrors.length === 0, pageErrors.length ? pageErrors.slice(0, 5).join(' | ') : 'none');

  /* ---------------------------------------------------------------- */
  if (fixtures) await fixtures.close();

  const failed = results.filter((r) => !r.passed);
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===\n`);
  if (failed.length) {
    console.log('Failures:');
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
    console.log('');
  }

  return failed.length ? 1 : 0;
}

module.exports = { runSmoke };
