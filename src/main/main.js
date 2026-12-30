'use strict';

// Milliseconds since this process started, at each step of starting up. The
// smoke test reports them beside its cold-start budget, so a slow start on a
// release runner says which step it was spent in.
const boot = { main: Math.round(process.uptime() * 1000) };
global.debrowserBoot = boot;
const bootMark = (name) => { if (!(name in boot)) boot[name] = Math.round(process.uptime() * 1000); };

// `debrowser --terminal`: the browser in a terminal, and none of what follows.
if (require('../terminal/launch').launch()) return;

// V8's compiled code for the browser's own modules, kept between launches:
// compiling them was ~35ms of every start, all of it before the first window
// (the first launch after an update compiles once more). Not in a private
// window, which writes nothing. Nor in an installed Windows or macOS build:
// there the app's own files are integrity-checked (the ASAR fuse), and code
// cached in the profile, which anything running as the user can write, would
// be a way round that check. Linux checks neither, so it loses nothing.
if (!process.argv.includes('--incognito')) {
  try {
    const { app: electronApp } = require('electron');
    if (!electronApp.isPackaged || process.platform === 'linux') {
      require('module').enableCompileCache(require('path').join(
        process.env.DEBROWSER_TEST_PROFILE || electronApp.getPath('userData'), 'Compile Cache'));
    }
  } catch { /* a start without it is only slower */ }
}

/**
 * Debrowser entry point.
 *
 * Wires the four subsystems together and gets out of the way:
 *
 *   TabManager  owns tabs and the shared browsing session
 *   BrowserShell owns the window and view layout
 *   Governor     decides what every tab should be holding
 *   IpcHub       carries signals from pages and commands from the UI
 */

const { app, ipcMain, session, Menu, dialog, clipboard, screen, BaseWindow, BrowserWindow, powerMonitor,
        systemPreferences, nativeTheme, shell: electronShell, net: electronNet, nativeImage } = require('electron');
const { loadConfig, isStopped } = require('./config');
const platform = require('./platform');
const { TabManager, BROWSING_PARTITION } = require('./tabs/tab-manager');
const { sweepThumbnails, sweepThumbnailsSync, setLightVideo, setSiteSpare, setFirstPaintArgs } = require('./tabs/tab');
const { BrowserShell, WAYLAND, preloadArgs } = require('./window');
const { Prefs, applyPrefs, ZOOM_STEPS, SCHEMA } = require('./prefs');
const { Updater } = require('./updater');
const { SiteZoom } = require('./zoom');
const { SitePrefs } = require('./data/site-prefs');
const { ContentBlocker } = require('./protection/blocker');
const { HttpsFirst } = require('./protection/https-first');
const redirectHold = require('./redirect-hold');
const redirectGuard = require('./protection/redirect-guard');
const { ThirdPartyCookies } = require('./protection/third-party');
const clientHints = require('./client-hints');
const { LinkCleaner } = require('./protection/link-cleaner');
const { Threats } = require('./protection/threats');
const { Receipts } = require('./data/receipts');
const WhatsNew = require('./whats-new');
const { ReleaseFeed, compare: compareVersions } = require('./release-feed');
const { backupProfile } = require('./data/store-file');
const { StartupGuard } = require('./startup-guard');
const CrashReport = require('./crash-report');
const { TabGroups } = require('./tab-groups');
const { COLOURS: WINDOW_COLOURS } = require('./spaces');
/** What each of the spaces' colours is called, as a window's name. */
const WINDOW_COLOUR_NAMES = ['Teal', 'Green', 'Copper', 'Gold', 'Violet', 'Blue', 'Rose'];
const { commandList } = require('./commands');
const { Spaces, COLOURS, HOME: HOME_SPACE } = require('./spaces');
const { SiteStyles } = require('./site-styles');
const { Archive } = require('./data/archive');

const reader = require('./reader');
const readerStore = new reader.ReaderStore();
const { Credentials, originOf, keystoreCapability } = require('./data/credentials');
const { Sync, MIN_PASSPHRASE } = require('./data/sync');
const { Bookmarks, findProfiles, readProfile, parseExport } = require('./data/bookmarks');
const { Session, loadWindowState, saveWindowState } = require('./data/session');
const { startupTabs, placeKey, reopenable } = require('./startup');
const graphics = require('./graphics');
// What the machine was found to be this run (graphics.js), for Settings and the
// light graphics decision; set once the graphics process has answered.
let graphicsFound = null;
const { duplicateTabs } = require('./tabs/duplicates');
const { WebHooks } = require('./web-hooks');
const { Extensions, storeTarget, downloadFromStore } = require('./extensions');

// A Ctrl+Tab run in progress: the recent-use order it started with and where
// in it the keyboard is (`cycle-tab`). Ended by letting go of Ctrl.
let tabCycle = null;
let tabCycleTimer = null;
/**
 * The run is over. As Alt+Tab does: the tab it landed on is the one used
 * last, the one it started from the one before - so the next single press
 * goes back there - and tabs only passed through on the way keep the place
 * they had, rather than counting as used because they were on screen for a
 * keystroke.
 */

/*
 * The installer window's nine colours, as setup-ui.c's Palette orders them:
 * background, border, text, dim text, bar track, button, button hover, ghost
 * hover, and the mark (bar, dot, focus ring). Painted to a canvas to resolve
 * color-mix() and the like into hex. The button carries white text, so it is
 * --accent-fill and its hover goes darker; the mark is the accent as chosen,
 * pulled toward the text colour only as far as it takes to show at 3:1.
 */
const SETUP_LOOK = `(() => {
  const s = getComputedStyle(document.body);
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgb = (v, under) => {
    c.fillStyle = under || '#000'; c.fillRect(0, 0, 1, 1);
    c.fillStyle = v; c.fillRect(0, 0, 1, 1);
    return [...c.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  };
  const v = (n) => s.getPropertyValue(n).trim();
  const css = (n) => 'rgb(' + n.join(',') + ')';
  const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
  const lum = (n) => n.map((x) => x / 255).map((x) => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
    .reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const bg = rgb(v('--bg-raised'));
  const under = css(bg);
  const text = rgb(v('--text'), under);
  const track = rgb(v('--border-soft'), under);
  const button = rgb(v('--accent-fill') || v('--accent'), under);
  let mark = rgb(v('--accent'), under);
  for (let t = 0.1; t <= 1 && (ratio(mark, track) < 3 || ratio(mark, bg) < 3); t += 0.1) mark = mix(rgb(v('--accent'), under), text, t);
  return [bg, rgb(v('--border'), under), text, rgb(v('--text-dim'), under), track,
    button, mix(button, [0, 0, 0], 0.15), mix(bg, text, 0.06), mark]
    .map((n) => n.map((x) => x.toString(16).padStart(2, '0')).join('')).join(',');
})()`;

function endTabCycle() {
  clearTimeout(tabCycleTimer);
  const run = tabCycle;
  tabCycle = null;
  if (!run) return;
  // After the last switch has finished: a sleeping tab still waking would
  // otherwise stamp the one it replaced as used, after this had set it back.
  Promise.resolve(run.pending).finally(() => {
    const now = Date.now();
    run.order.forEach((id, i) => {
      const tab = run.lookup(id);
      if (!tab) return;
      // Landing back where it started still passed through the others.
      if (i === run.at) tab.lastActiveAt = now;
      else if (i === 0) tab.lastActiveAt = now - 1;
      else if (run.saved.has(id)) tab.lastActiveAt = run.saved.get(id);
    });
  });
}
const { History, arrivalsOf } = require('./data/history');
const { ReadingList } = require('./data/reading-list');
const icons = require('./icons');
const presence = require('./presence');
const { Vault } = require('./data/vault');
const { Speculation } = require('./speculation');
const { DownloadManager, sanitiseName, runsAsProgram } = require('./downloads');
const { Governor } = require('./governor');
const { Prewarm } = require('./prewarm');
const { IpcHub } = require('./ipc');
const { pageMergingStatus, processMergeable } = require('./memory');
const pages = require('./pages');
const shortcuts = require('./shortcuts');
const contextMenu = require('./context-menu');
const translate = require('./translate');
const darkPages = require('./dark-pages');

const fs = require('fs');
const path = require('path');
const incognito = require('./incognito/mode');
const { launchIncognito, sweepLogs: sweepIncognitoLogs } = require('./incognito/launch');
const { Tripwire } = require('./incognito/tripwire');
const { Tor, bundleDir: torBundleDir } = require('./incognito/tor');
const bridges = require('./incognito/bridges');
const torState = require('./incognito/torstate');
const { startRelays } = require('./incognito/relay');
const { Circuits } = require('./incognito/circuits');
const policy = require('./incognito/policy');
const { SlowJsHint } = require('./incognito/slowjs');
const { Camouflage } = require('./incognito/camouflage');
const { suggest, TAB_SCOPE } = require('./suggest');
const engineSuggest = require('./engine-suggest');
const { classifyAddress } = require('./address');
const { answer } = require('./answers');
const { resolveShortcut } = require('./site-shortcuts');
const palette = require('./palette');
const uninstall = require('./setup/uninstall');
const installer = require('./setup/install');
const { SitePermissions, PermissionAsks, KINDS: SITE_KINDS } = require('./site-permissions');
const { WebApps, describe: describeWebApp, appArg } = require('./web-apps');

const SMOKE_TEST = process.argv.includes('--smoke-test');

/*
 * Tests and benchmarks never touch the real profile.
 *
 * The smoke suite removes every saved password, rewrites the bookmarks and
 * leaves settings changed; run from a checkout or an installed build it did
 * that to the profile of whoever ran it. It gets a directory of its own,
 * removed when it exits, and hands it to the private windows it starts through
 * the environment, so they read the same one.
 */
if (!process.env.DEBROWSER_TEST_PROFILE &&
    (SMOKE_TEST || ['--speed-test', '--bench-test'].some((flag) => process.argv.includes(flag)))) {
  const tmp = require('os').tmpdir();
  // `exit` is not emitted when a run ends in app.exit, so earlier runs'
  // directories are swept here too.
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith('debrowser-test-')) continue;
    const old = path.join(tmp, name);
    try {
      if (Date.now() - fs.statSync(old).mtimeMs > 6 * 3600_000) fs.rmSync(old, { recursive: true, force: true });
    } catch { /* in use, or gone */ }
  }
  const dir = fs.mkdtempSync(path.join(tmp, 'debrowser-test-'));
  process.env.DEBROWSER_TEST_PROFILE = dir;
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the OS will */ }
  });
}
if (process.env.DEBROWSER_TEST_PROFILE) app.setPath('userData', process.env.DEBROWSER_TEST_PROFILE);

/*
 * Incognito decides where the profile lives, so it runs before anything reads
 * `userData`. A profile directory that is not provably ours alone is a refusal
 * to start, never a repair: see incognito/mode.js.
 */
let incognitoCtx = null;
if (incognito.INCOGNITO) {
  try {
    incognitoCtx = incognito.prepare(app);
  } catch (err) {
    console.error(`[debrowser] incognito cannot start: ${err.message}`);
    process.exit(78);
  }
}
const INCOGNITO = Boolean(incognitoCtx);
// A private window is a taskbar button of its own, with its own icon
// (private-icon.js): on Windows an app ID of its own, or it joins Debrowser's
// button and shows Debrowser's icon; on macOS, its Dock tile.
if (INCOGNITO) {
  if (process.platform === 'win32') app.setAppUserModelId('dev.debrowser.app.private');
  if (process.platform === 'darwin') {
    app.whenReady().then(() => {
      const file = require('./private-icon').privateIconPath('png');
      if (file && app.dock) app.dock.setIcon(file);
    });
  }
}
/**
 * A private window kept ready (Settings: "Keep a private window ready"):
 * started with the ordinary browser, Tor connecting, the window built but not
 * shown until Ctrl+Shift+N reaches it. It holds no browsing, only Tor.
 */
const WARM = INCOGNITO && process.argv.includes('--warm');

/** Incognito only: the Tor process every request goes through. */
let tor = null;
/** Every session this incognito process has made, so a port change reaches all of them. */
const incognitoSessions = new Set();
/** Set by main() once there is a window to tell. */
let onIncognitoChange = () => {};

/**
 * Incognito's panic: Tor killed, every window destroyed, the process gone -
 * without the goodbyes a normal quit makes (no Tor state sealed, no windows
 * asked). The exit handler deletes this run's files and the reaper takes what
 * the OS was still holding. From the panic key, and from the idle timer.
 */
function panic(reason) {
  if (!INCOGNITO) return;
  console.error(`[debrowser] private window closed at once: ${reason}`);
  if (tor) tor.kill();
  for (const win of BaseWindow.getAllWindows()) {
    try { win.destroy(); } catch { /* already gone */ }
  }
  app.exit(0);
}
const SPEED_TEST = process.argv.includes('--speed-test');
const OFFLINE_MODE = SMOKE_TEST || SPEED_TEST || process.argv.includes('--bench-test');
/** How long a space you left stays awake before its tabs go to sleep (short under a test). */
const SPACE_SLEEP_MS = SMOKE_TEST ? 1500 : 30_000;

// Tests and benchmarks must not depend on the network: they assert on memory
// behaviour, and a slow or blocked fetch would make them vary for reasons that
// have nothing to do with the governor.
const HOME_URL = OFFLINE_MODE
  ? `file://${path.join(__dirname, '..', '..', 'test', 'pages', 'idle.html')}`
  : pages.NEW_TAB_URL;

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(1);
const argValue = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : null;
};

const VERBOSE = argv.includes('--verbose') || SMOKE_TEST;

const overrides = {};
const budgetArg = Number(argValue('budget'));
if (Number.isFinite(budgetArg) && budgetArg > 0) overrides.memoryBudgetMB = budgetArg;

const cfg = loadConfig(argValue('profile') || 'balanced', overrides);

// What these two settings mean when nobody has chosen a value: sized to this
// machine rather than to a number chosen on someone else's hardware. Kept on
// cfg rather than applied and forgotten, because clearing the field in Settings
// has to come back here - see applyPrefs.
cfg.autoBudgetMB = cfg.profile === 'balanced' ? platform.recommendedBudgetMB() : cfg.memoryBudgetMB;
cfg.autoLiveTabs = cfg.profile === 'balanced' ? platform.recommendedLiveTabs() : cfg.maxLiveTabs;

// A value pinned on the command line is for this run and outranks anything
// saved. Recorded rather than just applied, so a later preference change cannot
// quietly overwrite it and make the flag look broken.
cfg.pinned = {
  memoryBudgetMB: overrides.memoryBudgetMB != null,
  maxLiveTabs: false
};

cfg.memoryBudgetMB = cfg.pinned.memoryBudgetMB ? cfg.memoryBudgetMB : cfg.autoBudgetMB;
cfg.maxLiveTabs = cfg.autoLiveTabs;

// Incognito keeps nothing on disk and shares nothing between sites.
//
// Hibernation hands page memory to the OS compressor, which on most machines
// can in turn write it to a swap file or pagefile - so the one tier that could
// put a page's contents on a disk is off. One renderer per site is off because
// incognito spends memory on isolation rather than saving it by sharing.
//
// And discarding is pushed back. A discarded private tab comes back by
// reloading through Tor - seconds rather than milliseconds, and a second visit
// the site can see - so incognito keeps more tabs alive and waits three times
// as long before taking one, and relies on freezing, which costs nothing to
// undo, in the meantime.
if (INCOGNITO) {
  cfg.hibernate.enabled = false;
  cfg.processPerSite = false;
  cfg.discardAfterMs *= 3;
  cfg.autoLiveTabs = Math.round(cfg.autoLiveTabs * 1.5);
  if (!cfg.pinned.maxLiveTabs) cfg.maxLiveTabs = cfg.autoLiveTabs;
}

// Benchmark switch: lets the per-tab memory flag be measured rather than
// assumed. Not something a user needs to touch.
if (argv.includes('--no-optimize-for-size')) cfg.optimizeForSize = false;
if (argv.includes('--heap-limit')) cfg.heapLimit.enabled = true;

// Note the presence check. `Number(null)` is 0, and 0 is a *meaningful* value
// here (it disables the cap), so testing the parsed number alone would silently
// turn the cap off whenever the flag was absent - which is exactly what it did.
const liveTabsRaw = argValue('max-live-tabs');
if (liveTabsRaw !== null) {
  const parsed = Number(liveTabsRaw);
  if (Number.isFinite(parsed) && parsed >= 0) {
    cfg.maxLiveTabs = Math.round(parsed);
    cfg.pinned.maxLiveTabs = true;
  }
}

// Say it loudly and unconditionally, not behind the verbose flag: running
// without site isolation is a security posture the user should be reminded of
// every time, not a quiet configuration detail.
if (cfg.siteIsolation === false) {
  console.warn(
    '[debrowser] WARNING: site isolation is DISABLED (profile: %s).\n' +
    '           Different sites may share a renderer process, so the browser\n' +
    '           cannot prevent a malicious page or embedded third-party frame\n' +
    '           from reading another site\'s data. Use this only for browsing\n' +
    '           you trust. Run without --profile=minimal to restore isolation.',
    cfg.profile);
}

// Page merging is a security-relevant choice, so its state is reported at every
// launch rather than left to be discovered in a panel.
{
  const merging = pageMergingStatus();
  if (merging.active) {
    console.warn(
      '[debrowser] WARNING: kernel same-page merging is ACTIVE for this process tree.\n' +
      '           Identical memory pages are shared between renderers, and between\n' +
      '           this browser and other programs. That saves memory (~12% measured)\n' +
      '           but deduplication is a known timing side channel: a write to a\n' +
      '           merged page is measurably slower, which lets code running in one\n' +
      '           page test whether specific content exists elsewhere in memory.\n' +
      '           A browser runs untrusted code by design. Use this only on a\n' +
      '           machine and workload where you accept that.');
  } else if (!merging.ksmRunning && process.platform === 'linux') {
    // Whether merging was asked for at all takes reading every mapping this
    // process has: after the first window, not before it.
    setTimeout(() => {
      if (processMergeable()) {
        console.warn('[debrowser] page merging requested, but KSM is not running system-wide ' +
                     '(root: echo 1 > /sys/kernel/mm/ksm/run). Running unmerged.');
      }
    }, 10000).unref();
  }
}

function log(...args) {
  if (VERBOSE) console.log('[debrowser]', ...args);
}

/* ------------------------------------------------------------------ */
/* Chromium switches - must be applied before `app` is ready           */
/* ------------------------------------------------------------------ */

// Tests and benchmarks give each tab its own site so the process model behaves
// as it would for real browsing, rather than collapsing a pile of same-site
// file:// URLs into one renderer. That needs `*.test` to resolve locally.
// Not in incognito, whose resolver refuses every name: its tests reach the
// fixtures through a stand-in for Tor, the same way a real page would.
if (!INCOGNITO && (SMOKE_TEST || SPEED_TEST || (argv.includes('--bench-test') && argv.includes('--distinct-origins')))) {
  const { HOST_RESOLVER_RULES } = require('./testing/fixture-server');
  app.commandLine.appendSwitch('host-resolver-rules', HOST_RESOLVER_RULES);
}

// Hardware acceleration has to be decided before the app starts - Chromium
// reads it once, at launch - so the preferences file is read here rather than
// in whenReady. `app.getPath('userData')` is available this early; nothing else
// about the app has to be.
// Incognito reads the normal profile's settings - theme, search engine, its own
// security level - and never writes them: a setting changed in incognito lasts
// until the window closes. Its own profile directory is empty by design.
const earlyPrefs = INCOGNITO
  ? new Prefs(log, { file: path.join(incognitoCtx.normalUserData, 'preferences.json'), readOnly: true, darkUnlessLight: true })
  : new Prefs(log);
// `--uninstall`: the uninstall window and nothing else (uninstall.js). It
// reads the preferences for the design and writes nothing in the profile - no
// backup, no start counted - so cancelling it leaves the profile as it was.
const UNINSTALL = !INCOGNITO && !OFFLINE_MODE && uninstall.requested(process.argv);
// Before this version writes to the profile for the first time, a copy of it
// as the last version left it (store-file.js): what an update that goes wrong
// can be rolled back to. Not in a private window, or a test run.
if (!INCOGNITO && !OFFLINE_MODE && !UNINSTALL) {
  const seen = earlyPrefs.get('seenVersion');
  if (seen && seen !== app.getVersion()) backupProfile(app.getPath('userData'), seen, log);
}
// Starts of this version that never got going (startup-guard.js).
const startupGuard = !INCOGNITO && !OFFLINE_MODE && !UNINSTALL ? new StartupGuard(app.getPath('userData'), app.getVersion(), log) : null;
const failedStarts = startupGuard ? startupGuard.begin() : 0;
// An error nothing caught: written down for the next start to offer as a
// report (crash-report.js), and logged. Electron's own response - a modal
// error box, and carrying on - would show the user a stack trace and keep it.
if (!INCOGNITO && !OFFLINE_MODE) {
  process.on('uncaughtException', (err) => {
    console.error('[debrowser] uncaught:', err && err.stack ? err.stack : err);
    CrashReport.record(app.getPath('userData'), err, app.getVersion());
  });
}
if (earlyPrefs.get('hardwareAcceleration') === false) {
  app.disableHardwareAcceleration();
  log('config', 'hardware acceleration disabled by preference');
}
// Not in a private window: the adapter's real name in WebGL is one more thing
// a site could tell this machine apart by, where the processor's is not.
const gpuOverride = INCOGNITO ? false : graphics.applySwitches(app, earlyPrefs);
if (gpuOverride === 'chosen') log('config', 'using the graphics adapter despite the GPU blocklist, by preference');
if (gpuOverride === 'vm') log('config', 'using the virtual machine\'s graphics adapter despite the GPU blocklist');
// Light graphics, from what the last start found (graphics.js): smooth
// scrolling animates every wheel step frame by frame, and without a graphics
// card each of those frames is drawn by the processor. Only decidable before
// Chromium starts, so it follows the machine one start behind.
if (!INCOGNITO && graphics.isLight(earlyPrefs.get('graphicsMode'), earlyPrefs.get('graphicsDetected'))) {
  app.commandLine.appendSwitch('disable-smooth-scrolling');
  log('config', 'light graphics: smooth scrolling off');
}

// After the preferences, which choose the ordinary browser's JavaScript
// hardening (platform.js); a private window has its own level.
if (!INCOGNITO) cfg.jsLevel = earlyPrefs.get('hardenJavaScript');
for (const [name, value] of platform.chromiumSwitches(cfg, incognitoCtx)) {
  if (value === undefined) app.commandLine.appendSwitch(name);
  else app.commandLine.appendSwitch(name, value);
}

// The browser's own pages live behind a real scheme, so they have origins,
// URLs and history like any other page. Registration has to happen before the
// app is ready; the handler is installed after it.
pages.registerScheme();

// The streaming-view test and probe (streamview-probe.js) open a window of
// their own and never start the browser, so they run beside a browser that is
// already open instead of handing it their arguments.
const STREAMVIEW_TEST = !INCOGNITO && require('./streamview/streamview-probe').run();

// One instance owns the profile directory; a second launch focuses the first.
// Incognito has a profile directory of its own, so it has a lock of its own,
// and a second incognito launch lands in the first incognito process.
if (STREAMVIEW_TEST) {
  // Nothing else to start.
} else if (UNINSTALL) {
  // The window, or - if the browser is open - handing it this launch.
  uninstall.run({ prefs: earlyPrefs.all(), log });
} else if (!app.requestSingleInstanceLock()) {
  // A private window is already open and gets a new tab instead. Anything the
  // launcher made for this run - its directory, a Tor already starting - goes
  // with this process: Tor exits on its own when its owning process does.
  if (INCOGNITO) incognito.wipe(incognitoCtx);
  app.quit();
} else {
  // A site asking for a client certificate during the handshake. Unanswered,
  // Electron sends the first one in the system store - a work, ID-card or
  // developer certificate carrying a real name - without a word to the user.
  // A private window never sends one: it would say exactly who is browsing.
  // The ordinary browser asks, and not sending is the default.
  app.on('select-client-certificate', (event, _wc, url, list, callback) => {
    event.preventDefault();
    if (INCOGNITO || !Array.isArray(list) || list.length === 0) { callback(); return; }
    let host = url;
    try { host = new URL(url).host; } catch { /* keep the raw address */ }
    const certs = list.slice(0, 5);
    const label = (c) => `${c.subjectName || 'Unnamed'}${c.issuerName ? ` (issued by ${c.issuerName})` : ''}`;
    Promise.resolve(ask(null, {
      type: 'question',
      message: `${host} is asking for a certificate`,
      detail: 'Sending one tells the site who you are. Only send it to a site you trust and expected this from.',
      buttons: ['Don’t send', ...certs.map(label)],
      defaultId: 0,
      cancelId: 0
    })).then(({ response }) => callback(response > 0 ? certs[response - 1] : undefined),
      () => callback());
  });
  // Web Bluetooth, likewise: unanswered, Electron connects the page to the
  // first device in range with no chooser shown. There is no chooser here, so
  // the request is cancelled, the way USB, HID and serial already are.
  app.on('web-contents-created', (_event, wc) => {
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault();
      callback('');
    });
  });
  // A private window's log left by a crash, or by this browser closing first.
  if (!INCOGNITO && !OFFLINE_MODE) sweepIncognitoLogs();

  if (INCOGNITO) {
    // Holding the lock is what makes this safe: whatever is left in the profile
    // belongs to an incognito process that is no longer running.
    incognito.sweep(incognitoCtx.root);
    app.on('session-created', (ses) => {
      incognitoSessions.add(ses);
      incognito.configureSession(ses, incognitoCtx);
    });
    // A certificate that does not check out is fatal, with no way past it. An
    // exit relay is exactly where someone would sit to intercept a connection,
    // and "proceed anyway" is the button that makes that work. Electron already
    // refuses when nothing answers this event; it is answered here so the rule
    // is written down, and cannot be undone by some later handler that allows.
    app.on('certificate-error', (event, _wc, _url, error, _cert, callback) => {
      event.preventDefault();
      // Not the address: this goes to a log file outside the private profile.
      console.error(`[debrowser] refused a certificate: ${error}`);
      callback(false);
    });
    // `exit` rather than `will-quit`: it also runs when something calls
    // `app.exit()` or `process.exit()`, which skip the quit events entirely.
    process.on('exit', (code) => {
      incognito.wipe(incognitoCtx);
      // A failure leaves the log for the browser that started this to read.
      if (code === 0) require('./incognito/launch').removeOwnLog();
    });
    incognito.startReaper(incognitoCtx,
      platform.helperPath(process.platform === 'win32' ? 'net-watch.exe' : 'net-watch'), log);

    // Inside the Linux kill switch, Tor is already running outside the
    // namespace and the only way to it is its Unix socket. Chromium gets a
    // loopback port that this process relays onto that socket; a port that is
    // taken moves, the same way a Tor that cannot bind does.
    if (incognitoCtx.killSwitch.available && process.env.DEBROWSER_TOR_DIR && !incognitoCtx.externalProxy) {
      const listen = (tries) => startRelays(incognitoCtx.poolPorts, process.env.DEBROWSER_TOR_DIR, log).catch((err) => {
        if (err.code === 'EADDRINUSE' && tries > 0) {
          incognito.movePort(incognitoCtx, incognitoSessions);
          return listen(tries - 1);
        }
        log('relay', `could not listen: ${err.message}`);
        return null;
      });
      listen(3);
    }

    // Tor starts now rather than when the window is up: bootstrapping takes
    // seconds, and every one of them is spent before a page can load. The
    // leak test brings its own stand-in on a port it chose, so no Tor then.
    if (!incognitoCtx.externalProxy) {
      let moves = 0;
      tor = new Tor({
        ctx: incognitoCtx,
        log,
        onStatus: (status) => {
          // Another program had a port. Pick again and restart - unless the
          // port is the one the command line points at, which cannot move:
          // requests only it reaches would go to that other program. Then
          // the window does not connect, and says so (see mode.movePort).
          const taken = /Could not bind to [^:]*:(\d+)/.exec(status.warning || '');
          if (status.state === 'failed' && taken && Number(taken[1]) === incognitoCtx.commandLinePort) {
            tor.stop?.();
            tor.set?.({ state: 'failed', warning: 'Another program is using the port this private window was set up with. Close it and open a new private window.' });
            onIncognitoChange();
            return;
          }
          if (status.state === 'failed' && /Could not bind/.test(status.warning || '') && moves < 3) {
            moves++;
            incognito.movePort(incognitoCtx, incognitoSessions);
            log('tor', `port taken; moving to ${incognitoCtx.proxyPort}`);
            tor.restart();
            return;
          }
          onIncognitoChange();
        }
      });
      // Bridges as set in the ordinary browser's Settings. The Linux launcher
      // is handed the same lines by the browser that starts it.
      tor.extraConfig = () => bridges.torrcLines({
        mode: earlyPrefs.get('incognitoBridges'),
        custom: earlyPrefs.get('incognitoBridgeLines')
      }, torBundleDir());
      tor.fallback = () => bridges.fallbackCommand({ mode: earlyPrefs.get('incognitoBridges') }, torBundleDir());
      // After ready rather than now, because unsealing Tor's kept state needs
      // the OS keystore, which on Linux is not reachable earlier. A Tor the
      // launcher started had its state put in place before it ran.
      app.whenReady().then(async () => {
        const keep = earlyPrefs.get('incognitoKeepTorState');
        if (!tor.attached && keep) {
          await torState.restore(incognitoCtx.normalUserData, path.join(tor.dir, 'data'), log);
        }
        // Off means no file, however Tor was started: under the Linux launcher
        // it was never deleted at all, and a sealed guard and consensus in the
        // ordinary profile is evidence of Tor use.
        if (!keep) torState.forget(incognitoCtx.normalUserData);
        tor.start();
      });

      // Sealed again on the way out, once Tor has stopped and written its
      // state - so the quit waits for it, briefly.
      let sealed = false;
      app.on('will-quit', (event) => {
        // Only a Tor that connected has state worth keeping.
        if (sealed || !earlyPrefs.get('incognitoKeepTorState') || !tor.everReady) return;
        event.preventDefault();
        sealed = true;
        tor.stopAndWait(3000)
          .then(() => torState.save(incognitoCtx.normalUserData, path.join(tor.dir, 'data'), log))
          .finally(() => app.quit());
      });
    }
  }
  main();
}

/* ------------------------------------------------------------------ */

function main() {
  // The dock's icon on Linux, whether or not Add to apps is taken up - before
  // the first window, which a Wayland dock matches to its entry as it opens.
  if (!INCOGNITO && !OFFLINE_MODE) {
    try { installer.ensureDockIcon(log); } catch (err) { log('install', `dock icon: ${err.message}`); }
  }
  /** @type {BrowserShell|null} */
  let shell = null;
  /** @type {Governor|null} */
  let governor = null;
  /** @type {TabManager|null} */
  let tabs = null;

  /*
   * The browser's windows, oldest first: each a shell and a tab manager of its
   * own, so a window's strip, its tab in front and its tab order are its own.
   * `shell` and `tabs` above are the window in use - the one focused, or the
   * one a command came from (`useWindow`) - which is what every command means
   * by "the window". What belongs to a tab - its view, its placeholder, its
   * menu - goes to that tab's own window (`shellOf`), wherever the focus is.
   */
  const windows = [];
  let windowSeq = 0;
  /** Builds a window's tab manager, once the browser is ready (see the ready handler). */
  let makeTabs = null;
  /** Builds a window's shell around its tabs; see the ready handler. */
  let makeShell = null;
  const winById = (id) => windows.find((w) => w.id === id) || null;
  const winOf = (tab) => (tab ? winById(tab.windowId) : null);
  const shellOf = (tab) => winOf(tab)?.shell || null;
  const tabsOf = (tab) => winOf(tab)?.tabs || null;
  const useWindow = (w) => {
    if (!w || !w.shell || w.shell.window.isDestroyed()) return;
    shell = w.shell;
    tabs = w.tabs;
    // The space in front is the one of this window's tab in front: two windows
    // can be in two spaces, and the commands mean the window's.
    const front = w.tabs.activeTab();
    if (spaces && !INCOGNITO && front && spaces.byId(front.spaceId)) spaces.activeId = front.spaceId;
  };
  /** The window a renderer belongs to: one of its own views, or one of its tabs. */
  const windowOfSender = (sender) => (sender ? windows.find((w) => w.shell && (w.shell.isChromeSender(sender) ||
    w.tabs.all().some((t) => t.isLive && t.wc.id === sender.id))) || null : null);
  /**
   * Every tab in every window, for what is the browser's rather than a
   * window's: the governor, the session, finding a tab by its page.
   */
  const allTabs = {
    all: () => (windows.length ? windows.flatMap((w) => w.tabs.all()) : (tabs ? tabs.all() : [])),
    byId: (id) => allTabs.all().find((t) => t.id === id) || null,
    activeTab: () => (tabs ? tabs.activeTab() : null),
    clearSpeculation: (tab) => { const owner = tabsOf(tab) || tabs; if (owner) owner.clearSpeculation(tab); },
    get latency() { return tabs ? tabs.latency : null; }
  };
  /**
   * `tabs` and `shell` as they are when used, not when handed over: for the
   * code outside this function that is given them once (the commands, the
   * requests, the test suite) and must follow the window in use as this does.
   */
  const following = (current) => new Proxy({}, {
    get(_target, key) {
      const target = current();
      if (!target) return undefined;
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(_target, key, value) { const target = current(); if (target) target[key] = value; return true; },
    has(_target, key) { const target = current(); return Boolean(target) && key in target; }
  });
  const tabsInUse = following(() => tabs);
  /** Each window as the session keeps it: its tab in front, and where it is. */
  const windowsInfo = () => windows.map((w) => {
    let bounds = null;
    try {
      if (!w.shell.window.isDestroyed()) bounds = { ...w.shell.window.getNormalBounds(), maximized: w.shell.window.isMaximized() };
    } catch { /* closing */ }
    return { id: w.id, activeId: w.tabs.activeId, bounds, color: w.color };
  });
  const shellInUse = following(() => shell);

  /**
   * Each window's colour, so that with several open you can tell which is
   * which: a band across its top, and a swatch beside its name wherever a tab
   * is sent to it. The spaces' colours, each named; the first not already
   * taken, and round again past seven windows.
   */
  const windowColour = (c) => WINDOW_COLOURS.indexOf(c);
  const freeWindowColour = () => {
    const used = new Set(windows.map((w) => w.color));
    return WINDOW_COLOURS.find((c) => !used.has(c)) || WINDOW_COLOURS[windows.length % WINDOW_COLOURS.length];
  };
  /** "the Teal window" - and "Teal 2" for the second of a colour, past seven windows. */
  const windowName = (w) => {
    const name = WINDOW_COLOUR_NAMES[windowColour(w.color)] || 'Other';
    const same = windows.filter((o) => o.color === w.color);
    return same.length > 1 ? `${name} ${same.indexOf(w) + 1}` : name;
  };

  // macOS hands a link to the default browser as an event, not an argument,
  // and can do so before the first window exists: held until there are tabs.
  const earlyUrls = [];
  /**
   * A link from another app. It goes to the space Settings names for them
   * (`externalLinksSpace`) - work links into Work, say - or, by default, the
   * space in front; Arc's Air Traffic Control, in its simplest form.
   */
  const openExternal = (url) => {
    const chosen = prefs && prefs.get('externalLinksSpace');
    const spaceId = spaces && chosen && chosen !== 'current' && spaces.byId(chosen) ? chosen : undefined;
    // The quick window (a Lab): a small window to read it in, not a tab.
    if (shell && prefs.get('labQuickWindow') === true) {
      const space = spaceId || (spaces && spaces.activeId);
      // Through sessionForNew, as a tab gets one: a container space's session
      // is set up - permissions asked, the blocker and the warnings on - the
      // first time it is used, and the quick window could be that first time.
      shell.openQuick(url, tabs.sessionForNew(null, space), space);
      return true;
    }
    tabs.create({ url, spaceId });
    return false;
  };
  if (!INCOGNITO) {
    app.on('open-url', (event, url) => {
      event.preventDefault();
      if (!/^https?:\/\//i.test(url)) return;
      if (!tabs) { earlyUrls.push(url); return; }
      // The quick window takes the focus itself; a tab needs the window in front.
      if (!openExternal(url) && shell && !shell.window.isDestroyed()) shell.window.focus();
    });
  }
  /** @type {Prefs|null} */
  let prefs = null;
  /** @type {Updater|null} */
  let updater = null;
  /** @type {ReleaseFeed|null} */
  let releaseFeed = null;
  /** @type {Credentials|null} */
  let credentials = null;
  /** The passcode lock in front of them; see vault.js. */
  let vault = null;
  let bookmarks = null;
  // `sessionStore`, not `session`: Electron's own `session` is imported at the
  // top of this file and used to reach the browsing partition a few lines
  // below. A local called `session` shadows it, and the first thing that
  // happens then is `null.fromPartition` at startup.
  let sessionStore = null;
  /** @type {Prewarm|null} */
  let prewarm = null;
  let downloads = null;
  /** @type {History|null} */
  let history = null;
  /** Camera, microphone, location and notifications, per site. Never in a private window. */
  let sitePermissions = null;
  let sitePrefs = null;
  let blocker = null;
  let extensions = null;
  /** Sites installed as apps (web-apps.js). Never in a private window. */
  let webApps = null;
  let receipts = null;
  /** What every ordinary browsing session gets (web-hooks, the blocker...), in order. */
  const browsingSetup = [];
  let browsingReady = false;
  let spaces = null;
  /** The system's accent colour, for Settings' "System" swatch; refreshed when it changes. */
  let systemAccentNow = systemAccent();
  // Tab groups (a Lab); saved with the session, through `TabGroups.current`.
  const tabGroups = new TabGroups();
  TabGroups.current = tabGroups;
  let siteStyles = null;
  let archive = null;
  let readingList = null;
  /** Sync through a folder the user already syncs (data/sync.js). Never in a private window. */
  let sync = null;
  // The tab last brought to the front, for automatic picture-in-picture.
  let lastPresented = null;

  /**
   * Out: the tab's playing video, with sound, into a picture-in-picture
   * window. Back: out of it again, if it was this that put it there - a video
   * the user popped out themselves stays where they put it.
   *
   * Run with a user gesture, which the page itself never has here: a site
   * cannot use this to open a window of its own.
   */
  const autoPictureInPicture = (tab, out) => {
    if (!tab.isLive || !prefs) return;
    // An extension's own page: its site settings first, then the browser's.
    const own = extensions && /^chrome-extension:/.test(String(tab.url)) ? extensions.siteChoice(tab.url, 'autoPip') : null;
    if (own === 'block' || (own !== 'allow' && prefs.get('autoPip') === false)) return;
    if (!out) tab.autoPip = false;
    const code = out ? `(() => {
      const v = [...document.querySelectorAll('video')].find((e) => !e.paused && !e.ended && e.readyState >= 2 &&
        e.videoWidth > 0 && !e.muted && e.volume > 0 && !e.disablePictureInPicture);
      if (!v || document.pictureInPictureElement) return false;
      return v.requestPictureInPicture().then(() => true, () => false);
    })()` : `(() => document.pictureInPictureElement ? document.exitPictureInPicture().then(() => true, () => false) : false)()`;
    tab.wc.executeJavaScriptInIsolatedWorld(1002, [{ code }], true)
      .then((done) => { if (out && done === true) tab.autoPip = true; })
      .catch(() => { /* gone, or nothing to do */ });
  };
  let permissionAsks = null;
  /** Passkeys in the browser's own list, where Windows can list them (passkeys.js). */
  let passkeys = null;
  /** Incognito only: the check, from outside Chromium, that nothing went around the proxy. */
  let tripwire = null;
  /** Incognito only: which Tor circuit each tab uses. */
  let circuits = null;
  /** Incognito: decoy loads, when the user has turned them on. */
  let camouflage = null;
  /** Incognito: what the fingerprint self-check found at startup, once it has run. */
  let fingerprintAudit = null;
  /** Incognito: the "this page wants faster JavaScript" hint. See incognito/slowjs.js. */
  const slowJs = INCOGNITO ? new SlowJsHint(incognitoCtx.jsLevel) : null;

  /**
   * Downloads are taken over from Chromium rather than added beside it.
   *
   * Electron's own download path is one connection, start to finish, and there
   * is no way to ask it for more - so `will-download` is cancelled and the URL
   * is handed to our manager, in the session it came from. Cancelled rather
   * than left running: two downloads of the same file would race for the same
   * name on disk. Per session, because incognito has one per tab.
   */
  const takeDownloads = (ses) => {
    // Pages this session sent something other than a GET to, briefly. Our
    // manager fetches by URL alone, so a form post that answers with a file -
    // an "Export CSV" button, a statement download - came back as a GET, and
    // the error or sign-in page it got was saved under the file's name.
    // Those stay with Chromium, which still has the request it made.
    const posted = new Map();
    WebHooks.for(ses).observe('onSendHeaders', (details) => {
      if (details.method === 'GET' || details.method === 'HEAD') return;
      if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return;
      posted.set(details.url, Date.now());
      if (posted.size > 64) posted.delete(posted.keys().next().value);
    });
    ses.on('will-download', (event, item, source) => {
      // An extension's page whose site settings block Automatic downloads.
      let from = '';
      try { from = source && !source.isDestroyed() ? source.getURL() : ''; } catch { from = ''; }
      if (extensions && from.startsWith('chrome-extension:') && extensions.siteChoice(from, 'downloads') === 'block') {
        event.preventDefault();
        return;
      }
      const url = item.getURL();
      // Only what a download can mean. A blob: or data: URL has no server to
      // ask for ranges and nothing for our manager to fetch, so Chromium keeps
      // those - taking them over would break them to no purpose.
      if (!/^https?:/i.test(url) || !downloads) return;
      let page = '';
      try { page = source && !source.isDestroyed() ? source.getURL() : ''; } catch { page = ''; }
      // Judged before the posted ones are left to Chromium: a hidden form
      // posted at a listed host went past the lists otherwise.
      const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : [url];
      const risk = INCOGNITO ? null : downloadRisk(url, page) || chain.map((u) => downloadRisk(u, '')).find(Boolean) || null;
      if (risk) { event.preventDefault(); downloads.refuse(url, risk, item.getFilename()); return; }
      if (chain.some((u) => Date.now() - (posted.get(u) || 0) < 60_000)) return;
      event.preventDefault();
      downloads.start(url, { session: ses });
    });
  };
  /** Set by the incognito test suite, which has to watch a trip rather than be closed by one. */
  let onTripForTest = null;

  /**
   * A connection went somewhere other than the proxy. Close everything first
   * and explain second: a private window that stays open while a dialog waits
   * for a click is a window that can keep making that connection.
   */
  const onEgressTrip = (violations) => {
    console.error(`[debrowser] TRIPWIRE: connection outside the proxy: ${violations.join(' ')}`);
    if (onTripForTest) { onTripForTest(violations); return; }
    for (const win of BaseWindow.getAllWindows()) {
      try { win.destroy(); } catch { /* already gone */ }
    }
    dialog.showErrorBox('Incognito was closed',
      'A connection that did not go through the private network was detected, ' +
      'so the window was closed before anything more could be sent.\n\n' +
      violations.slice(0, 4).join('\n'));
    app.exit(70);
  };

  /** The command dispatcher, once `wireCommands` has built it. */
  let runCommand = () => {};

  /**
   * Whether closing a window of several tabs has been agreed to. A close from
   * the window runs `close` then `before-quit`; a quit from the OS runs them
   * the other way round. Set once the user says yes, so the second never asks.
   */
  const quitState = { confirmed: false, asking: false, quitting: false };

  /** What rides on the state broadcast beside the governor's own snapshot. */
  const withExtras = (state, shell) => ({
    ...state,
    ...(receipts ? { receipt: receipts.today() } : {}),
    ...(spaces && !INCOGNITO ? { spaces: spaces.describe() } : {}),
    ...(prefs && prefs.get('labTabGroups') === true ? { groups: tabGroups.describe() } : {}),
    ...(!INCOGNITO && systemAccentNow ? { systemAccent: systemAccentNow } : {}),
    ...(!INCOGNITO ? { rustBlocker: require('./protection/rust-engine').present() } : {}),
    ...(shell && shell.split ? { split: { left: shell.split.left, right: shell.split.right } } : {}),
    // The toolbar's puzzle button, while extensions are on and something is installed.
    ...(extensions && prefs && prefs.get('extensions') === true ? { extensionCount: extensions.list().length,
      // The ones pinned beside it, each its own button; the logos are asked for once.
      pinnedExtensions: extensions.list().filter((e) => extensions.settingsOf(e.id).pinned && extensions.settingsOf(e.id).enabled)
        .map((e) => ({ id: e.id, name: e.name, popup: Boolean(e.popup) })) } : {})
  });

  /**
   * One window's share of a broadcast: its own tabs, in its own order, and the
   * space of its own tab in front - two windows can be in two spaces.
   */
  const stateFor = (w, state) => {
    const mine = new Set(w.tabs.all().map((t) => t.id));
    // The leaf is battery mode's alone: light graphics shares its pace
    // (governor.saver) but not its leaf.
    const out = { ...withExtras(state, w.shell), saver: w.shell.saver === true, windowCount: windows.length, windowColor: w.color, windowName: windowName(w) };
    if (Array.isArray(state.tabs)) out.tabs = state.tabs.filter((t) => mine.has(t.id));
    const front = w.tabs.activeTab();
    if (out.spaces && front && front.spaceId) out.spaces = { ...out.spaces, activeId: front.spaceId };
    return out;
  };
  /** The governor's state to every window, each with its own tabs. */
  const publishState = (state) => {
    for (const w of windows) {
      if (w.shell && !w.shell.window.isDestroyed()) w.shell.publish(stateFor(w, state));
    }
  };

  let publishQueued = false;
  const publish = () => {
    // Tab events can arrive in bursts (a load fires several in a row).
    // Coalesce them into one paint of the UI per frame.
    if (publishQueued || !shell || !governor) return;
    publishQueued = true;
    setImmediate(() => {
      publishQueued = false;
      if (shell && governor) publishState(governor.snapshot());
      // Tabs came or went: keep a spare new tab while it is cheap (prewarm.js).
      if (prewarm) prewarm.refresh();
    });
  };

  /**
   * Give a view the browser's keyboard shortcuts.
   *
   * `before-input-event` is the only hook that sees a keystroke before the page
   * does, and it is per-webContents - so every view that can hold focus is
   * bound here, the chrome included. Only keys in `shortcuts.TABLE` are taken;
   * everything else, including every shortcut a web application defines for
   * itself, is left alone.
   *
   * The chrome used to be the exception, because it ran a second table in its
   * own DOM. That is what made which shortcuts existed depend on where focus
   * happened to be, so the DOM table is gone and this is the only one.
   */
  const bindShortcuts = (wc, tab = null, { only = null, win = null } = {}) => {
    if (!wc || wc.isDestroyed()) return;
    wc.on('before-input-event', (event, input) => {
      // Letting go of Ctrl (Cmd on a Mac) ends a Ctrl+Tab run through recent tabs.
      if (input.type === 'keyUp' && (input.key === 'Control' || input.key === 'Meta')) endTabCycle();
      // Esc stops a page that is still loading, as in every browser - and
      // still reaches the page, which uses it to close its own dialogs.
      if (tab && input.type === 'keyDown' && input.key === 'Escape' && !input.control && !input.alt &&
          !input.meta && !input.shift && tab.loading && tab.isLive) {
        tab.wc.stop();
        return;
      }
      const hit = shortcuts.match(input, { incognito: INCOGNITO });
      if (!hit || (only && !only.has(hit.command))) return;
      // On a website, a key the page may want for itself goes to the page
      // first. See `awaitPageKey`.
      if (hit.pageFirst && tab && !tab.internal) {
        if (!input.isAutoRepeat) awaitPageKey(tab, hit.command);
        return;
      }
      event.preventDefault();
      // The window the key was pressed in, focused or not yet.
      useWindow(tab ? winOf(tab) : win);
      runCommand(hit.command, hit.payload);
    });
  };

  /*
   * Ctrl+S and Ctrl+/ on a website: the page's, if it uses them - an editor
   * saves its document, a code editor toggles a comment - and the browser's
   * otherwise.
   *
   * The page probe watches the key go through the page's own handlers and says
   * whether the page took it (`debrowser:page-key`). It runs in the top frame
   * and in frames of the same site. Where it cannot see - a frame from another
   * site, a PDF - nothing answers, and the browser acts after a moment, as it
   * did before the page was asked first. The cost of that is an editor inside
   * another site's frame getting both its own action and the browser's.
   */
  const PAGE_KEY_WAIT_MS = 250;
  const pageKeys = new Map();         // tab id -> { command, timer }
  const awaitPageKey = (tab, command) => {
    const had = pageKeys.get(tab.id);
    if (had) clearTimeout(had.timer);
    const timer = setTimeout(() => {
      pageKeys.delete(tab.id);
      if (tab === tabsOf(tab)?.activeTab()) { useWindow(winOf(tab)); runCommand(command, null); }
    }, PAGE_KEY_WAIT_MS);
    pageKeys.set(tab.id, { command, timer });
  };
  ipcMain.on('debrowser:page-key', (event, command, used) => {
    const tab = allTabs.all().find((t) => t.isLive && t.wc.id === event.sender.id);
    const pending = tab && pageKeys.get(tab.id);
    // Only an answer to a key the browser saw pressed: a page cannot open a
    // dialog by sending this on its own.
    if (!pending || pending.command !== command) return;
    clearTimeout(pending.timer);
    pageKeys.delete(tab.id);
    if (!used && tab === tabsOf(tab)?.activeTab()) { useWindow(winOf(tab)); runCommand(command, null); }
  });

  const bindPageShortcuts = (tab) => {
    if (!tab.isLive) return;
    bindShortcuts(tab.wc, tab);
    // A tab pressed in the strip and let go over the page: the strip never
    // sees that release, so it is told. See chrome.js, `pointer-released`.
    tab.wc.on('input-event', (_event, input) => {
      if (input.type === 'mouseUp' && shellOf(tab)) shellOf(tab).toChrome('pointer-released');
    });
  };

  /**
   * The model for the menu that is open, so the sheet can ask for it.
   *
   * Handed over on request rather than pushed into the view's URL: a menu
   * carries a link address and a slice of the selection, and a query string is
   * both length-limited and written into a renderer's own location.
   */
  const context = { model: null };

  /**
   * The last few tabs that were closed, newest last, for Ctrl+Shift+T.
   *
   * Addresses and titles only - a closed tab's renderer is gone and its session
   * state with it, so reopening one is a fresh load of the page it was on. That
   * is what the shortcut means in every browser; keeping more would mean
   * holding a discarded tab's suspended state alive indefinitely, which is the
   * one thing this browser is built not to do.
   */
  const closedTabs = [];
  const CLOSED_TABS_KEPT = 10;
  /**
   * The last run's tabs, when Restore tabs is off and it closed normally.
   *
   * The session is saved either way (crash recovery reads it), but with the
   * setting off a browser closed by accident - the wrong window's X, Ctrl+Q for
   * Ctrl+W - had its tabs gone for good. Kept here, read once at start before
   * this run's own saves overwrite the file, for Ctrl+Shift+T to bring back
   * while nothing has been closed yet: what Chrome does after a restart.
   */
  const previousSession = { tabs: [] };

  /**
   * What the find bar is looking for.
   *
   * Held here rather than in the chrome because F3 has to work while a page has
   * focus, and the page's renderer has no idea what was typed into a bar in
   * another process.
   */
  const find = { query: '' };

  /**
   * Spaces you leave go to sleep (spaces.js): half a minute after switching
   * away, each of their tabs still holding a renderer is put to sleep through
   * the governor, protections and all - unless you have come back by then.
   */
  const sleepTimers = new Map();
  const leftSpace = (nowIn) => {
    for (const [id, timer] of sleepTimers) if (id === nowIn) { clearTimeout(timer); sleepTimers.delete(id); }
    for (const space of spaces.list) {
      if (space.id === nowIn || sleepTimers.has(space.id)) continue;
      if (!allTabs.all().some((t) => t.spaceId === space.id && t.isLive)) continue;
      const timer = setTimeout(() => {
        sleepTimers.delete(space.id);
        if (spaces.activeId === space.id || !governor) return;
        for (const t of allTabs.all()) {
          if (t.spaceId !== space.id || !t.isLive || t.visible) continue;
          governor.enforceManualDiscard(t).catch((err) => log(`space sleep failed: ${err.message}`));
        }
      }, SPACE_SLEEP_MS);
      timer.unref?.();
      sleepTimers.set(space.id, timer);
    }
  };

  /**
   * "Forget this site when I close it" (the padlock): when the last tab on a
   * site so marked closes, what it stored goes - cookies, local storage,
   * caches - for every part of the site, as if it had never been visited.
   */
  const forgetIfLast = (tab) => {
    const host = SitePrefs.hostOf(tab.url);
    if (!host || sitePrefs.get(host, 'forget') !== true) return;
    const site = require('./protection/third-party').siteOf(tab.url);
    if (allTabs.all().some((t) => t !== tab && require('./protection/third-party').siteOf(t.url) === site)) return;
    forgetSite(tab.session || session.fromPartition(BROWSING_PARTITION), host, site)
      .then(() => log('site', `forgot ${site}`))
      .catch((err) => log(`forgetting ${site} failed: ${err.message}`));
  };

  const rememberClosed = (tab) => {
    // A new tab page that was never navigated is not worth reopening: it holds
    // nothing, and it would sit at the top of the stack in front of the page
    // the user actually wants back.
    if (!tab || !tab.url || tab.url === pages.NEW_TAB_URL || tab.url === 'about:blank') return;
    // Closed by the browser itself, reopened elsewhere at once (a move into or
    // out of a space with its own cookies): not a tab the user closed.
    if (tab.notClosedByUser) return;
    closedTabs.push({ url: tab.url, title: tab.title || '', index: tab.closedIndex ?? null, pinned: tab.pinned === true,
      spaceId: tab.spaceId || null, at: Date.now() });
    // Counted apart from the list, which stops growing at its cap.
    closedTabs.remembered = (closedTabs.remembered || 0) + 1;
    if (closedTabs.length > CLOSED_TABS_KEPT) closedTabs.shift();
  };

  /**
   * What extensions hear about this tab: its navigation as
   * webNavigation events and its state as tabs events, by its page id as
   * every other part of the extension API knows it - and only for the
   * extensions that listen, so with none listening this costs nothing.
   */
  // By the id the tab last had (`bindExtensionEvents`), never through `tab.wc`:
  // a page's last events can arrive after the tab has gone to sleep and let
  // its page go, and reading `tab.wc.id` then threw in the main process -
  // which Electron answers with a modal error box that stops the browser.
  const extensionTabInfo = (tab) => ({
    id: tab.extensionId ?? -1, index: (tabsOf(tab) || tabs).all().indexOf(tab), windowId: tab.windowId || 1, url: tab.url, title: tab.title, active: tab.visible,
    highlighted: tab.visible, pinned: tab.pinned, status: tab.loading ? 'loading' : 'complete', incognito: false,
    audible: Boolean(tab.audible), discarded: !tab.isLive, mutedInfo: { muted: Boolean(tab.muted) }
  });
  const bindExtensionEvents = (tab) => {
    if (INCOGNITO || !tab.isLive) return;
    const wc = tab.wc;
    const id = wc.id;
    const listening = () => Boolean(extensions && extensions.listening && prefs.get('extensions') === true);
    // Built only when someone is listening: a function in the arguments is
    // called then, so a browser with no extensions does no work per event.
    const send = (name, ...args) => {
      if (listening()) extensions.broadcast(name, args.map((a) => (typeof a === 'function' ? a() : a)));
    };
    const info = () => extensionTabInfo(tab);
    const nav = (extra) => ({ tabId: id, frameId: 0, parentFrameId: -1, timeStamp: Date.now(), ...extra });
    // A tab put to sleep and woken comes back with a new page, and so a new
    // id: to an extension that is one tab replaced, as Chrome says it after
    // discarding, not one closed and another opened - which lost whatever it
    // kept about the tab.
    const was = tab.extensionId;
    tab.extensionId = id;
    if (was != null && was !== id) send('tabs.onReplaced', id, was);
    else send('tabs.onCreated', info);
    wc.on('did-start-navigation', (d) => {
      if (d && d.isMainFrame && !d.isSameDocument) send('webNavigation.onBeforeNavigate', nav({ url: d.url }));
    });
    wc.on('did-navigate', (_e, url) => {
      send('webNavigation.onCommitted', nav({ url, transitionType: 'link', transitionQualifiers: [] }));
      send('tabs.onUpdated', id, { status: 'loading', url }, info);
    });
    wc.on('did-frame-navigate', (_e, url, _code, _status, isMainFrame, _pid, routingId) => {
      if (!isMainFrame) send('webNavigation.onCommitted', nav({ url, frameId: routingId, parentFrameId: 0, transitionType: 'auto_subframe', transitionQualifiers: [] }));
    });
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (!isMainFrame) return;
      send('webNavigation.onHistoryStateUpdated', nav({ url, transitionType: 'link', transitionQualifiers: [] }));
      send('tabs.onUpdated', id, { url }, info);
    });
    wc.on('dom-ready', () => send('webNavigation.onDOMContentLoaded', nav({ url: wc.getURL() })));
    wc.on('did-finish-load', () => {
      send('webNavigation.onCompleted', nav({ url: wc.getURL() }));
      send('tabs.onUpdated', id, { status: 'complete' }, info);
    });
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3) send('webNavigation.onErrorOccurred', nav({ url, error: description }));
    });
    wc.on('page-title-updated', (_e, title) => send('tabs.onUpdated', id, { title }, info));
    wc.once('destroyed', () => {
      // Asleep, not closed: onReplaced follows when it wakes.
      if (!tab.closed) return;
      send('tabs.onRemoved', id, { windowId: tab.windowId || 1, isWindowClosing: false });
    });
  };

  /**
   * Draw our own menu when a page is right-clicked.
   *
   * Bound per realisation, like the shortcut table above and for the same
   * reason: a discarded tab comes back with a new renderer, and the listener
   * died with the old one.
   */
  /** The saved cards and addresses a right-clicked field may be filled from, if any. */
  const fillOffer = (params, tab) => {
    if (!params.isEditable || INCOGNITO || tab.internal || !credentials || !vault || !vault.configured()) return null;
    // Only in the page itself. The fill goes to the top frame, where the
    // preload listens, so a field in a frame inside it - a payment
    // provider's, most often - was offered a card it never got.
    if (params.frame && params.frame.parent) return null;
    if (!credentials.capability().available) return null;
    const { payments, addresses } = credentials.list();
    return { locked: !vault.unlocked(), cards: payments || [], addresses: addresses || [] };
  };

  /** What "Translate page" would translate into, or null where it is not offered. */
  const translateOffer = (tab) => {
    if (INCOGNITO || tab.internal || !prefs) return null;
    const target = translate.targetLanguage(prefs.get('translateTo'), app.getLocale());
    return {
      target,
      name: translate.languageName(target),
      translated: translate.isTranslated(tab.url),
      possible: Boolean(translate.pageUrl(tab.url, target))
    };
  };

  const bindContextMenu = (tab) => {
    if (!tab.isLive) return;
    tab.wc.on('context-menu', (_event, params) => {
      const shell = shellOf(tab);
      if (!shell || shell.window.isDestroyed()) return;
      useWindow(winOf(tab));
      // Only for the tab in front. A background tab firing this - which a page
      // can cause by scripting a contextmenu event - must not put a menu over
      // the page the user is actually looking at.
      if (!tab.visible) return;

      context.model = {
        items: contextMenu.buildModel(params, {
          canGoBack: tab.wc.navigationHistory.canGoBack(),
          canGoForward: tab.wc.navigationHistory.canGoForward(),
          bookmarked: Boolean(bookmarks && tab.url && bookmarks.has(tab.url)),
          readingList: Boolean(readingList),
          savedForLater: Boolean(readingList && tab.url && readingList.has(tab.url)),
          internal: tab.internal,
          incognito: INCOGNITO,
          engineName: prefs ? prefs.engineName() : null,
          fill: fillOffer(params, tab),
          translate: translateOffer(tab),
          // Dark websites, while it is on: true on a page it darkened, false on
          // a site it was turned off for, and nothing on a page dark of its own.
          darkHere: !INCOGNITO && !tab.internal && prefs && prefs.get('darkWebsites') === true &&
            darkPages.hostOf(tab.url)
            ? (darkPages.wanted(prefs, sitePrefs, darkPages.hostOf(tab.url)) ? (tab.darkCssKey ? true : null) : false)
            : null
        }),
        // Kept beside the model rather than in it: an item's payload is what
        // the renderer may send back, and the page's own coordinates are not
        // something it should be able to restate.
        params: { x: Math.round(params.x || 0), y: Math.round(params.y || 0) },
        tabId: tab.id,
        // What an extension's menu item is told was clicked - kept here too,
        // so the item's payload names only which item.
        extParams: { pageUrl: tab.url, frameUrl: params.frameURL || tab.url, linkUrl: params.linkURL || undefined,
          srcUrl: params.srcURL || undefined, selectionText: params.selectionText || undefined,
          mediaType: params.mediaType && params.mediaType !== 'none' ? params.mediaType : undefined,
          editable: Boolean(params.isEditable) }
      };
      // Extensions' own items, after the browser's.
      if (extensions && !INCOGNITO && !tab.internal && prefs.get('extensions') === true) {
        const extra = extensions.menuItemsFor(params, tab.url);
        if (extra.length) {
          context.model.items.push({ kind: 'separator' }, ...extra.map((m) => ({
            id: 'extension-menu-click', label: m.label, icon: 'puzzle', enabled: m.enabled,
            payload: { ext: m.extId, menu: m.menuId }
          })));
        }
      }

      // The hit test is in page coordinates and the sheet is window-sized, so
      // the menu is placed where the content area starts. `right` is the same
      // point: a context menu hangs from the pointer rather than from a button,
      // so its two edges are one.
      const area = shell.contentBounds();
      const x = area.x + context.model.params.x;
      const y = area.y + context.model.params.y;
      shell.openSheet('context', { x, y, right: x });
    });
  };

  /**
   * Report match counts to the find bar.
   *
   * `found-in-page` fires once per search and again for each step through the
   * results, and it is the only source of the count - `findInPage` itself
   * returns a request id and nothing else.
   */
  const bindFind = (tab) => {
    if (!tab.isLive) return;
    tab.wc.on('found-in-page', (_event, result) => {
      const shell = shellOf(tab);
      if (!shell || shell.window.isDestroyed() || !tab.visible) return;
      shell.toChrome('find-result', {
        matches: result.matches || 0,
        active: result.activeMatchOrdinal || 0
      });
    });
  };

  /**
   * Incognito, after each page load: a site refusing Tor gets the tab moved
   * to another exit (circuits.checkBlocked), and a site offering an onion
   * address is either followed there - when the user chose to prefer onions -
   * or has the address shown as a button in the toolbar.
   */
  const onPrivateLoad = (tab) => {
    circuits.checkBlocked(tab).then((result) => {
      if (result !== 'ok') log('circuits', `tab ${tab.id} looks blocked: ${result}`);
      if (result === 'ok' && tab.isLive && prefs.get('incognitoPreferOnion')) {
        const onion = policy.onionFor(tab.wc.id);
        if (onion && !policy.isOnion(tab.wc.getURL())) tab.wc.loadURL(onion).catch(() => {});
      }
      publish();
    }).catch((err) => log('circuits', `block check failed: ${err.message}`));
  };

  const onTabEvent = (tab, event, payload) => {
    // The tab's own window, whichever one is in use: its view, its find bar
    // and its split are drawn there.
    const shell = shellOf(tab);
    const tabs = tabsOf(tab) || tabsInUse;
    switch (event) {
      case 'rebuild':
        if (shell) shell.detachTab(tab);
        break;
      case 'realised':
        if (shell) shell.attachTab(tab);
        if (shell && tab.visible && tabs.activeTab() === tab) tab.wc.focus();
        // Per realisation, not per tab: a discarded tab comes back with a new
        // renderer, and the listener died with the old one.
        bindPageShortcuts(tab);
        bindContextMenu(tab);
        bindExtensionEvents(tab);
        // Side by side, the half you click into becomes the tab in front, so
        // the address bar and the keyboard follow it.
        // Looked up as it happens: the tab may have moved window since.
        tab.wc.on('focus', () => {
          const shell = shellOf(tab);
          const tabs = tabsOf(tab);
          if (shell && tabs && shell.inSplit(tab) && tabs.activeId !== tab.id) {
            tabs.activate(tab.id).then(publish).catch(() => {});
          }
        });
        bindFind(tab);
        // Settings → "Follow redirects to other sites" off: ask first (redirect-hold.js).
        // Redirects and pop-ups against the user's will (redirect-guard.js).
        // With "Follow redirects" off, redirect-hold.js already holds every
        // move to another site, so the guard only looks at pop-ups then.
        redirectGuard.configure({ enabled: () => prefs?.get('labRedirectGuard') === true });
        // Off, nothing asks it: no walk through every bookmark as a tab opens.
        if (prefs?.get('labRedirectGuard') === true) seedRedirectGuard();
        redirectGuard.bind(tab.wc, {
          enabled: () => prefs?.get('labRedirectGuard') === true && prefs?.get('followRedirects') !== false,
          held: ({ from, to }, go) => {
            const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'This site'; } };
            runCommand.toast(`${host(from)} tried to send you to ${host(to)}`, 'Go there', go);
          }
        });
        redirectHold.bind(tab.wc, {
          follow: () => prefs?.get('followRedirects') !== false,
          ask: (from, to, go) => {
            const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'This site'; } };
            runCommand.toast(`${host(from)} tried to send you to ${host(to)}`, 'Go there', go);
          }
        });
        // A page objecting to being left - unsaved work, usually. Chrome's
        // question in Chrome's words; Leave is the default, as there. Answered
        // synchronously, because the event has to be.
        tab.wc.on('will-prevent-unload', (event) => {
          const shell = shellOf(tab);
          const tabs = tabsOf(tab);
          if (!shell || !tabs || shell.window.isDestroyed()) return;
          // Only for the tab in front, or one the user is closing. A tab out
          // of sight that navigates itself in a loop would otherwise block the
          // whole browser behind a modal about a page nobody can see; it just
          // stays where it is, which is what "Stay" would have done.
          if (tab.id !== tabs.activeId && !tab.closing) {
            tab.reconcileUrl();
            return;
          }
          const leave = dialog.showMessageBoxSync(shell.window, {
            type: 'question',
            buttons: ['Leave', 'Stay'],
            defaultId: 0,
            cancelId: 1,
            title: 'Leave this page?',
            message: 'Leave this page?',
            detail: 'Changes you made may not be saved.'
          }) === 0;
          if (leave) event.preventDefault();
          else {
            if (tab.closing) tab.closing.stayed();
            // Staying means the page in front is still this one.
            tab.reconcileUrl();
          }
        });
        // A new page has asked nothing yet, whatever the last one asked.
        if (permissionAsks) tab.wc.on('did-navigate', () => permissionAsks.forget(tab));
        // A real page starting to load: the moment a decoy has to start too.
        if (camouflage && !tab.internal) {
          tab.wc.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
            if (isMainFrame && !isInPlace) camouflage.onNavigation(tab, url);
          });
        }
        break;
      case 'loaded':
        // Is there an article here for reader view? Asked after the load, in
        // a world of its own; the answer shows the button in the address bar.
        if (!tab.internal && tab.isLive) {
          reader.readerable(tab.wc).then((yes) => {
            if (tab.readerable !== yes) { tab.readerable = yes; publish(); }
          });
        }
        // Fill on load, for passwords only. Payment details are never filled
        // without a click; see the note on fillSavedLogin.
        fillSavedLogin(tab, credentials, prefs, log, vault);
        if (circuits) onPrivateLoad(tab);
        break;
      case 'activated':
        // The space follows the tab: a tab from another space - picked in tab
        // search, say - brings its space with it.
        if (spaces && !INCOGNITO) {
          if (spaces.activate(tab.spaceId)) leftSpace(tab.spaceId);
          spaces.lastTab.set(tab.spaceId, tab.id);
        }
        if (shell) shell.attachTab(tab);
        if (shell && shell.split) showSplitFor(tabs, shell, tab);
        // The keyboard follows the tab: switching with Ctrl+Tab left no view
        // focused, and the next key went nowhere. A tab still being rebuilt
        // takes it when its page exists ('realised' below).
        if (shell && tab.isLive) tab.wc.focus();
        // A search belongs to the page it was run on. Carrying the bar over to
        // another tab would show a match count for a page nobody is looking at.
        if (shell && shell.findOpen) { find.query = ''; shell.setFindOpen(false); }
        // And its highlights go with it. Closing the bar on a tab switch left
        // every match lit on the page behind, with no bar left to clear them.
        if (find && find.tabId && find.tabId !== tab.id) {
          const searched = allTabs.byId(find.tabId);
          if (searched?.isLive) searched.wc.stopFindInPage('clearSelection');
          find.tabId = null;
        }
        // A question the page asked while it was in the background.
        if (permissionAsks && permissionAsks.has(tab) && shell) shell.toChrome('site-ask');
        break;
      // A page's `window.open`, or a link out of one of our pages. The same
      // test as the menu's "Open link in new tab", and our own pages only
      // from our own pages: a website that opened debrowser://passwords got it
      // with the command bridge, and file://host/share had Windows hand the
      // user's sign-in hash to that host - outside Tor, in a private window.
      case 'open-tab':
        if (tabs && payload?.url && openableUrl(payload.url) &&
            (!pages.isInternal(payload.url) || pages.isInternal(tab.url))) {
          openLinkTab(tabs, prefs, tab, payload.url);
        }
        break;
      case 'visited':
        if (!history || !payload?.url) break;
        {
          // An arrival when the tab was last on another site, or on none: a
          // reload or a step inside one site is a visit, not a return to it.
          let site = null;
          try { site = new URL(payload.url).origin; } catch { /* recorded or refused below */ }
          const arrived = tab.lastSite !== site;
          tab.lastSite = site;
          if (!history.record({ url: payload.url, title: tab.title, arrived, replaced: payload.replaced })) break;
          // Going back to a forgotten site brings its tile back through
          // history; the hidden entry would only be a record of the visit.
          unhideTile(prefs, payload.url);
        }
        break;
      case 'described':
        if (history && payload?.url) history.describe(payload.url, payload);
        // Remembered so the icon route will fetch it. An address Chromium
        // reported for a page the user loaded is the only kind that route will
        // touch beyond the well-known default path.
        if (payload?.favicon) icons.remember(payload.favicon);
        break;
      case 'dom-ready':
        if (siteStyles) siteStyles.apply(tab);
        if (!INCOGNITO) darkPages.apply(tab, prefs, sitePrefs, { newPage: true });
        break;
      // Google turned the sign-in away. Debrowser does not pretend to be
      // another browser to get past that check; it says what happened and
      // offers the site in the user's usual browser, where Google allows it.
      case 'sign-in-refused': {
        const site = tab.wc && !tab.wc.isDestroyed() ? tab.wc.getURL() : tab.url;
        const elsewhere = /^https?:/i.test(String(site || '')) && !/^https:\/\/accounts\.google\.com\//i.test(site);
        if (elsewhere) {
          runCommand.toast('Google doesn’t allow sign-in from Debrowser yet. Use another way to sign in, or open this site in your usual browser',
            'Open in usual browser', () => openInOtherBrowser(site, log));
        } else {
          runCommand.toast('Google doesn’t allow sign-in from Debrowser yet. Your usual browser can sign in to Google');
        }
        break;
      }
      case 'popup-blocked': {
        const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
        const from = host(tab.wc && !tab.wc.isDestroyed() ? tab.wc.getURL() : tab.url) || 'This site';
        const to = payload?.url && /^https?:/i.test(payload.url) ? payload.url : null;
        if (to) runCommand.toast(`Blocked a pop-up from ${from} to ${host(to)}`, 'Open it', () => openLinkTab(tabs, prefs, tab, to));
        else runCommand.toast(`Blocked a pop-up from ${from}`);
        break;
      }
      case 'peek':
        // Not in a private window: its tabs carry protections a bare view
        // would not, so a pop-up there is a tab as it always was.
        if (INCOGNITO || !shell) openLinkTab(tabs, prefs, tab, payload?.url);
        else if (payload?.webContents) payload.adopted = shell.openPeek(payload.url, tab.session, payload.webContents);
        else shell.openPeek(payload?.url, tab.session);
        break;
      case 'closed':
        // Half of a pair gone: the other has the window back.
        if (shell && shell.inSplit(tab)) shell.setSplit(null);
        if (sitePrefs && !INCOGNITO) forgetIfLast(tab);
        if (circuits) circuits.forgetTab(tab.id);
        if (permissionAsks) permissionAsks.forget(tab);
        if (shell) shell.detachTab(tab);
        rememberClosed(tab);
        break;
      default:
        break;
    }
    // The session is whatever is open right now, written a couple of seconds
    // later. Every one of the events above can change it - a tab created, a
    // page navigated, a tab closed - and a page that redirects twice fires
    // three of them in a second, which is why this is a debounce and not a
    // write. `tabs` is passed as a function because it does not exist yet when
    // this closure is built.
    if (sessionStore) sessionStore.schedule(() => allTabs.all(), windowsInfo);
    publish();
  };

  // Widevine, from castLabs' Electron: installed and kept up to date by the
  // component updater, in the background so the first window does not wait on
  // a download. Never in a private window (see incognito/mode.js), and not in
  // the speed and bench runs, where a download would be in the measurement.
  const widevine = !INCOGNITO && (!OFFLINE_MODE || SMOKE_TEST) ? startWidevine(log) : null;

  // Say Chrome, as the engine is, without the `Electron/…` and app tokens:
  // streaming sites turn away a browser they do not recognise before DRM is
  // even tried. Google's sign-in is the opposite, and gets the full string
  // (client-hints.js). A private window sets its own, uniform
  // string (incognito/fingerprint.js).
  if (!INCOGNITO) {
    app.userAgentFallback = app.userAgentFallback.replace(/ (?:Electron|debrowser|Debrowser)\/\S+/g, '');
  }

  app.whenReady().then(() => {
    bootMark('ready');
    // This version has failed to start twice running: the way back, before
    // anything else can fail the same way (startup-guard.js).
    if (startupGuard && startupGuard.troubled(failedStarts)) offerWayBack();
    if (startupGuard) startupGuard.settle();

    // No application menu.
    //
    // Electron installs a default File/Edit/View/Window menu on every app that
    // does not say otherwise. None of its items do anything this browser
    // defines - there is no File to open, and Window manages windows we do not
    // have - so it was a row of screen spent on a menu that leads nowhere. Every
    // shortcut worth having is bound in the chrome renderer.
    //
    // Except on a Mac, where the menu is not a row of the window but the bar at
    // the top of the screen, and where text editing goes through it: with no
    // Edit menu, Cmd+C, Cmd+V, Cmd+X, Cmd+A and Cmd+Z do nothing - in the
    // address bar and in every form on every page - and with no app menu
    // neither do Cmd+Q, Cmd+H or Cmd+M. So a Mac gets the three standard menus,
    // all roles, and nothing that duplicates the browser's own commands.
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen' }] }
    ]) : null);
    // `session-created` covers every session made from here on; the default one
    // may already exist, so it is configured by hand as well.
    if (INCOGNITO) {
      incognito.configureSession(session.defaultSession, incognitoCtx);
    }
    // Both the default session (chrome, panel) and the browsing partition that
    // tabs run in, which has a protocol registry of its own.
    pages.serve(log, [BROWSING_PARTITION]);
    wallpaper = require('./wallpaper').create(app.getPath('userData'));
    pages.setWallpaper(wallpaper);

    prefs = earlyPrefs;
    applyPrefs(cfg, prefs, log);

    // Page images must never outlive the session that took them, and a crash
    // cannot be relied upon to have run the per-tab cleanup.
    // Not from a private window, which writes none: the folder is the
    // ordinary browser's, and sweeping it took that browser's pictures.
    if (!INCOGNITO) sweepThumbnails();
    log('system', JSON.stringify(platform.systemInfo()));
    log('config', `profile=${cfg.profile} budget=${cfg.memoryBudgetMB}MB`);

    // Per-site choices: zoom, the blocker, sleep. Written down only for the
    // ordinary browser; a private window and a test keep them in memory.
    sitePrefs = new SitePrefs(INCOGNITO || OFFLINE_MODE ? null : app.getPath('userData'), log);
    const siteZoom = new SiteZoom(() => prefs.get('defaultZoom'), sitePrefs.view('zoom'));
    siteStyles = INCOGNITO ? null : new SiteStyles(sitePrefs);
    archive = INCOGNITO ? null : new Archive(OFFLINE_MODE ? null : path.join(app.getPath('userData'), 'archive.json'));
    readingList = INCOGNITO ? null : new ReadingList(OFFLINE_MODE ? null : path.join(app.getPath('userData'), 'reading-list.json'));
    // Incognito: a Tor circuit and a partition per tab. See incognito/circuits.js.
    circuits = INCOGNITO ? new Circuits(incognitoCtx) : null;
    if (circuits) circuits.onFreshSlot = (slot) => (tor && tor.closeSlot ? tor.closeSlot(slot) : null);
    // Incognito, opt-in: a decoy page load beside every real one. See
    // incognito/camouflage.js for what it buys and what it costs.
    camouflage = INCOGNITO ? new Camouflage({
      ctx: incognitoCtx, circuits, log,
      enabled: prefs.get('incognitoCamouflage'),
      // The leak test aims decoys at its own fixture, never at real sites.
      list: SMOKE_TEST && argValue('leak-decoys') ? argValue('leak-decoys').split(',') : undefined
    }) : null;
    // Incognito: every file picked for upload is handed to the page with its
    // image metadata - GPS, camera, owner - removed. See incognito/sanitise.js.
    if (INCOGNITO) {
      const uploads = path.join(incognitoCtx.sessionDir, 'uploads');
      const pick = async ({ multiple }) => {
        // The leak test picks its fixture the way the user would pick a file.
        const planned = SMOKE_TEST && process.env.DEBROWSER_TEST_UPLOAD;
        if (planned) return [planned];
        const res = await dialog.showOpenDialog(shell.window, {
          properties: ['openFile', ...(multiple ? ['multiSelections'] : [])]
        });
        return res.canceled ? [] : res.filePaths;
      };
      // A photo or video this cannot clean goes up only if the user says so.
      const confirm = async (name) => (await ask(shell, {
        type: 'warning',
        message: `${name} may show where and when it was taken`,
        detail: 'This browser can’t remove that from this kind of file. Upload it only if you don’t mind the site seeing it.',
        buttons: ['Don’t upload', 'Upload anyway'],
        defaultId: 0,
        cancelId: 0
      })).response === 1;
      require('./incognito/fingerprint').onCovered(
        (tab) => require('./incognito/sanitise').interceptUploads(tab, uploads, pick, log, confirm));
      // Files dropped or pasted into a page, from the page preload: images
      // come back without their metadata. Bytes in, bytes out; no paths.
      ipcMain.handle('debrowser:clean-files', (_event, files) => {
        if (!Array.isArray(files) || files.length > 100) return null;
        const { stripImage, carriesMetadata } = require('./incognito/sanitise');
        // One that cannot be cleaned refuses the whole drop: the preload then
        // delivers nothing, and the user is told how to send it on purpose.
        const stuck = files.find((f) => {
          const bytes = Buffer.from(f && f.bytes ? f.bytes : []);
          return !stripImage(bytes) && carriesMetadata(bytes, f && f.name);
        });
        if (stuck) {
          log('sanitise', `${String(stuck.name).slice(0, 80)}: not delivered, could not be cleaned`);
          ask(shell, {
            type: 'warning',
            message: `${String(stuck.name).slice(0, 80)} wasn’t added`,
            detail: 'It may show where and when it was taken, and this browser can’t remove that from this kind of file. To send it anyway, use the site’s upload button instead.',
            buttons: ['OK']
          });
          return null;
        }
        return files.map((f) => {
          const bytes = Buffer.from(f && f.bytes ? f.bytes : []);
          const result = stripImage(bytes);
          if (result && result.removed.length) log('sanitise', `${String(f.name).slice(0, 80)}: removed ${result.removed.join(', ')}`);
          return { bytes: result ? result.data : bytes };
        });
      });
    }
    if (circuits) {
      // The host, not the origin: a page upgraded to https still has its icon
      // guessed at http, and either way it is the same site's circuit.
      const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };
      icons.useSession((url) => {
        const host = hostOf(url);
        const tab = allTabs.all().find((t) => !t.closed && (t.favicon === url || hostOf(t.url) === host));
        return tab ? tab.session : null;
      });
    }

    spaces = new Spaces(INCOGNITO || OFFLINE_MODE ? null : app.getPath('userData'), BROWSING_PARTITION);
    // A window's tabs. Every window's manager is made here, alike: the first
    // now, the rest by `openWindow`. What is assigned to it afterwards - the
    // permission questions, the spare new tab page - goes through
    // `forEachManager`, so a later window's tabs have it too.
    const managerSetup = [];
    const forEachManager = (fn) => {
      managerSetup.push(fn);
      for (const w of windows) fn(w.tabs);
      if (tabs && !windows.some((w) => w.tabs === tabs)) fn(tabs);
    };
    makeTabs = (windowId) => {
      const made = new TabManager({
      cfg,
      windowId,
      shared: tabs ? tabs.shareWith() : null,
      // Private: a circuit per tab. Otherwise the tab's space decides - a
      // container space has a partition of its own (spaces.js).
      sessionFor: circuits ? () => circuits.newTabSession()
        : (spaceId) => session.fromPartition(spaces.partitionFor(spaceId)),
      spaceOf: () => (spaces ? spaces.activeId : 'home'),
      onNewSession: (ses) => {
        pages.serveSession(ses, log);
        takeDownloads(ses);
        if (!INCOGNITO && browsingReady) for (const setup of browsingSetup) setup(ses);
      },
      onEvent: onTabEvent,
      log,
      // Awaited before a tab is shown, so it is never presented while frozen.
      onPresent: async (tab) => {
        // A video playing in the tab just left pops out over everything, and
        // goes back into its page when you return - as Chrome does.
        const left = lastPresented;
        lastPresented = tab;
        const shell = shellOf(tab);
        if (left && left !== tab && !(shell && shell.inSplit(left) && shell.inSplit(tab))) autoPictureInPicture(left, true);
        if (tab.autoPip) autoPictureInPicture(tab, false);
        if (shell) shell.attachTab(tab);
        if (extensions && tab.wc && !tab.wc.isDestroyed()) {
          extensions.announceActiveTab(tab.wc.id);
          if (extensions.listening && prefs.get('extensions') === true) {
            extensions.broadcast('tabs.onActivated', [{ tabId: tab.wc.id, windowId: tab.windowId || 1 }]);
          }
        }
        if (governor) await governor.onTabActivated(tab);
      },
      onCover: (tab) => (shellOf(tab) ? shellOf(tab).showPlaceholder(tab) : false),
      onUncover: (tab) => { if (shellOf(tab)) shellOf(tab).hidePlaceholder(); },
      // A speculative page load must never be the reason a frame is dropped,
      // and must never add to memory the governor is already trying to reclaim.
      // Never in incognito: loading a page because the pointer rested on its
      // tab tells that site what you were about to do.
      canSpeculate: () => !INCOGNITO && Boolean(governor) && governor.allowsSpeculation(),
      applyZoom: (wc) => siteZoom.apply(wc)
      });
      for (const fn of managerSetup) fn(made);
      return made;
    };
    tabs = makeTabs(++windowSeq);
    const ipcHub = new IpcHub(() => allTabs.all(), log);
    if (widevine) ipcHub.onDrmNeeded = (tab) => widevine.retry(tab);


    if (!INCOGNITO) {
      // In memory under a test, which must not leave answers behind.
      sitePermissions = new SitePermissions(log, OFFLINE_MODE ? null : app.getPath('userData'));
      permissionAsks = new PermissionAsks(sitePermissions, {
        tabFor: (wc) => allTabs.all().find((t) => t.isLive && t.wc.id === wc.id) || null,
        tabById: (id) => allTabs.byId(id),
        isActive: (tab) => tabsOf(tab)?.activeTab() === tab,
        // A site installed as an app has no tab or site panel: it asks in its
        // own window, and the answer is kept for the site as a tab's would be.
        isApp: (wc) => Boolean(webApps) && [...webApps.windows.values()]
          .some((w) => !w.isDestroyed() && w.page && w.page.webContents.id === wc.id),
        askApp: async (wc, origin, kinds) => {
          const win = [...webApps.windows.values()].find((w) => !w.isDestroyed() && w.page && w.page.webContents.id === wc.id);
          if (!win) return null;
          const { response } = await dialog.showMessageBox(win, {
            type: 'question',
            message: `${new URL(origin).host} wants to`,
            detail: kinds.map((k) => `• ${SITE_KINDS[k] || k}`).join('\n'),
            buttons: ['Allow', 'Block', 'Not now'],
            defaultId: 2,
            cancelId: 2
          });
          return response === 0 ? true : response === 1 ? false : null;
        },
        // The chrome opens the panel, because only it knows where the padlock
        // is - the asking tab's window's chrome.
        show: (tab) => { const sh = (tab && shellOf(tab)) || shell; if (sh) sh.toChrome('site-ask'); },
        // The page the panel was asking for is gone, so is its question.
        withdrawn: () => {
          for (const w of windows) if (w.shell.sheetPage === 'site') w.shell.closeSheet({ replacing: true });
        }
      });
      forEachManager((m) => {
        m.askPermission = (wc, kinds, details, callback) => permissionAsks.request(wc, kinds, details, callback);
        m.permissionGranted = (origin, kinds) => sitePermissions.decide(originOf(origin), kinds) === 'allow';
        // An extension's own pages: what its site settings say, or nothing.
        m.extensionPermission = (url, permission, details) =>
          (extensions && prefs.get('extensions') === true ? extensions.decidePermission(url, permission, details) : null);
      });
      // Permissions a site has not used in three months go by themselves,
      // checked at start and daily after.
      const revoked = sitePermissions.expire();
      if (revoked.length) log('permissions', `removed from ${revoked.length} site(s) unused for 90 days`);
      setInterval(() => sitePermissions.expire(), 24 * 3600 * 1000).unref?.();
    }

    // None at all in a private window. Every request that reads or writes it
    // is refused there already, but filling a saved login on page load asked
    // the store for a key - and on Windows, where the keystore always exists,
    // that created one in the private profile: the leak test found it left
    // behind after exit. A store that is not there cannot be asked.
    credentials = INCOGNITO ? null : new Credentials(log);
    if (credentials) credentials.prepare().catch((err) => log('credentials', `key not ready: ${err.message}`));
    // Links fetched on the pointer's way to them (speculation.js). Not in a
    // private window, where nothing is watched and nothing is asked - and not
    // under `--no-speculation`, which the speed test uses to measure what the
    // whole thing, header watch included, costs and saves.
    if (!INCOGNITO && !argv.includes('--no-speculation')) {
      const speculation = new Speculation({
        enabled: () => prefs.get('preloadPages') !== false,
        isTab: (sender) => allTabs.all().some((t) => t.isLive && t.wc.id === sender.id && !t.internal)
      });
      browsingSetup.push((ses) => speculation.watch(ses));
      speculation.wire();
    }

    applySecureDns(prefs, log);

    // HTTPS first (https-first.js). Before the blocker, so a page's first
    // request is the upgraded one. A private window has its own policy.
    if (!INCOGNITO) {
      HttpsFirst.current = new HttpsFirst(() => prefs.get('httpsMode'));
      browsingSetup.push((ses) => HttpsFirst.current.attach(ses));
    }

    // Tracking taken out of the links you open (link-cleaner.js).
    if (!INCOGNITO) {
      LinkCleaner.current = new LinkCleaner(() => prefs.get('cleanLinks') !== false);
      browsingSetup.push((ses) => LinkCleaner.current.attach(ses));
    }

    // Dangerous and look-alike sites (threats.js): the lists a few seconds
    // after start and daily after that; under a test, one listed name.
    if (!INCOGNITO) {
      Threats.current = new Threats({
        dir: OFFLINE_MODE ? null : app.getPath('userData'),
        enabled: () => prefs.get('warnDangerousSites') !== false,
        history: () => (history ? history.entries() : []),
        domains: OFFLINE_MODE ? ['evil.test'] : null,
        log
      });
      browsingSetup.push((ses) => Threats.current.attach(ses));
      if (!OFFLINE_MODE) {
        setTimeout(() => Threats.current.load(), 5000).unref?.();
        setInterval(() => Threats.current.load(), 6 * 3600 * 1000).unref?.();
      }
    }

    // Chrome's Sec-CH-UA hints, which Electron leaves out (client-hints.js).
    if (!INCOGNITO) browsingSetup.push((ses) => clientHints.attach(ses));

    // Other sites' cookies (third-party.js). A private window gives every tab
    // its own partition and keeps nothing, so it has no need of this.
    if (!INCOGNITO) {
      const cookies3p = new ThirdPartyCookies(() => prefs.get('blockThirdPartyCookies') !== false,
        (page) => sitePrefs.get(SitePrefs.hostOf(page), 'thirdPartyCookies') === true);
      browsingSetup.push((ses) => cookies3p.attach(ses));
    }

    // Ads and trackers (blocker.js). Not in a private window. Under a test, a
    // two-rule list instead of the real ones, which need the network.
    if (!INCOGNITO) {
      blocker = new ContentBlocker({
        dir: OFFLINE_MODE ? null : app.getPath('userData'),
        enabled: () => prefs.get('blockAds') !== false,
        cookieBanners: () => prefs.get('hideCookieBanners') !== false,
        sitePrefs,
        rules: OFFLINE_MODE ? '/debrowser-test-ad.\n##.debrowser-test-ad' : null,
        rust: () => prefs.get('labRustBlocker') === true,
        log
      });
      browsingSetup.push((ses) => blocker.attach(ses));
      blocker.exempt = (url) => url.startsWith('chrome-extension:') && Boolean(extensions) &&
        extensions.siteChoice(url, 'ads') === 'allow';
      // After the window is up: a first build parses the lists, which is work
      // no start should wait for. A test starts it once the first tab has
      // painted (below) - sooner than a user's three seconds, but never on top
      // of the first paint the startup budget measures: the build starts a
      // helper process, which cost that paint 700ms on Windows.
      if (prefs.get('blockAds') !== false && !OFFLINE_MODE) setTimeout(() => blocker.load(), 3000).unref?.();
    }

    // Extensions (extensions.js): every browsing session is known, so
    // turning them on reaches the ones already open; loaded only while
    // it is on. Never in a private window.
    if (!INCOGNITO) {
      // Under a test, a folder of its own that goes with the run.
      webApps = new WebApps({ dir: OFFLINE_MODE ? fs.mkdtempSync(path.join(app.getPath('temp'), 'debrowser-apps-')) : app.getPath('userData'),
        log: (m) => log('apps', m) });
    }
    if (!INCOGNITO) {
      // An extension's own pages get its site settings as they load:
      // JavaScript, Images, Pop-ups and Sound (Extensions.applyPageSettings).
      app.on('web-contents-created', (_event, contents) => {
        contents.on('did-start-navigation', (details, legacyUrl, _inPlace, legacyMain) => {
          const url = details?.url ?? legacyUrl;
          const main = details?.isMainFrame ?? legacyMain;
          if (!main || !/^chrome-extension:/.test(String(url)) || !extensions || prefs.get('extensions') !== true) return;
          extensions.applyPageSettings(contents, url).catch(() => {});
        });
      });
      extensions = new Extensions(OFFLINE_MODE && !process.env.DEBROWSER_EXT_DIR
        ? path.join(app.getPath('temp'), `debrowser-ext-${process.pid}`)
        : process.env.DEBROWSER_EXT_DIR || path.join(app.getPath('userData'), 'extensions'), log, {
        // One pinned or unpinned beside the puzzle button.
        pinsChanged: () => publish(),
        // Developer mode lets an extension added from a file use native
        // messaging; otherwise only one from a store may (extensions.js).
        developerMode: () => prefs.get('extensionsDeveloperMode') === true,
        // What an extension may ask of the browser through the bridge.
        openTab: (url, active) => {
          if (!/^(https?|chrome-extension):/i.test(url)) throw new Error('only web pages and the extension’s own');
          const tab = tabs.create({ url, activate: active, realise: true });
          publish();
          return { id: tab.wc && !tab.wc.isDestroyed() ? tab.wc.id : -1, url, active };
        },
        closeTabs: (ids) => {
          for (const t of allTabs.all()) if (t.wc && !t.wc.isDestroyed() && ids.includes(t.wc.id)) tabsOf(t).close(t.id);
          publish();
        },
        // A tab by the id extensions know it by (its page's webContents id).
        tabContents: (id) => {
          const t = allTabs.all().find((x) => x.wc && !x.wc.isDestroyed() && x.wc.id === id);
          return t ? t.wc : null;
        },
        listTabs: () => allTabs.all().filter((t) => t.wc && !t.wc.isDestroyed())
          .map((t) => ({ id: t.wc.id, url: t.url, title: t.title })),
        activeTabId: () => {
          const here = tabs.activeTab();
          return here && here.wc && !here.wc.isDestroyed() ? here.wc.id : null;
        },
        captureActive: async ({ format, quality }, may = () => false) => {
          const here = tabs.activeTab();
          if (!here || !here.wc || here.wc.isDestroyed()) throw new Error('No active tab');
          if (!may(here.wc.getURL())) throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
          const image = await here.wc.capturePage();
          return format === 'png' ? image.toDataURL()
            : `data:image/jpeg;base64,${image.toJPEG(Math.max(0, Math.min(100, Number(quality) || 92))).toString('base64')}`;
        },
        // The side panel, in the window in use, with the page in front's session.
        openSidePanel: (ext, page, tabId) => {
          const here = tabs.activeTab();
          const ses = (here && here.wc && !here.wc.isDestroyed() && here.wc.session) || session.fromPartition(BROWSING_PARTITION);
          const loaded = extensions.loadedId(ses, ext.id);
          if (!loaded) throw new Error(`${ext.name} isn’t running`);
          extensions.setActiveTab(ext.id, Number.isInteger(tabId) ? tabId : (here && here.wc && !here.wc.isDestroyed() ? here.wc.id : null));
          const info = { path: page, windowId: 1, ...(Number.isInteger(tabId) ? { tabId } : {}) };
          shell.openExtPanel({
            extId: ext.id, name: ext.name, url: `chrome-extension://${loaded}/${page}`, tabId, session: ses,
            onClosed: () => extensions.dispatch(ext.id, 'sidePanel.onClosed', [info]),
            openLink: (url) => openLinkTab(tabs, prefs, tabs.activeTab(), url)
          });
          extensions.dispatch(ext.id, 'sidePanel.onOpened', [info]);
        },
        closeSidePanel: (ext, tabId) => {
          for (const w of windows) if (w.shell && !w.shell.window.isDestroyed()) w.shell.closeExtPanel(ext.id, tabId);
        },
        sidePanelsOf: (ext) => windows.map((w) => w.shell && w.shell.extPanel)
          .filter((p) => p && p.extId === ext.id).map((p) => ({ url: p.url, tabId: p.tabId })),
        // An extension driving a tab through the debugger says so, as Chrome's
        // bar does: it can read and act on everything in that page.
        debugging: (ext, wc, on) => {
          if (on) runCommand.toast(`${ext.name} is controlling a tab. Remove it in Settings → Extensions to stop it`);
        },
        /*
         * Signing in for an extension (identity.launchWebAuthFlow): the page,
         * with the browsing session's cookies, in a window of its own that is
         * shown only when the sign-in is interactive; done when it sends the
         * browser to https://<the extension's id>.chromiumapp.org/.
         */
        webAuthFlow: (ext, { url, interactive, timeout }) => new Promise((resolve, reject) => {
          const here = tabs.activeTab();
          const ses = (here && here.wc && !here.wc.isDestroyed() && here.wc.session) || session.fromPartition(BROWSING_PARTITION);
          const loaded = extensions.loadedId(ses, ext.id);
          if (!loaded) { reject(new Error(`${ext.name} isn’t running`)); return; }
          const target = `https://${loaded}.chromiumapp.org/`;
          const win = new BrowserWindow({
            show: false, width: 520, height: 700, title: `Sign in – ${ext.name}`, autoHideMenuBar: true,
            ...(interactive && shell && !shell.window.isDestroyed() ? { parent: shell.window } : {}),
            webPreferences: { session: ses, sandbox: true, contextIsolation: true }
          });
          let done = false;
          let timer = null;
          const finish = (err, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (!win.isDestroyed()) win.destroy();
            if (err) reject(err); else resolve(value);
          };
          const arrived = (address) => String(address || '').toLowerCase().startsWith(target);
          const watch = (event, address) => { if (arrived(address)) { if (event && event.preventDefault) event.preventDefault(); finish(null, address); } };
          win.webContents.on('will-redirect', watch);
          win.webContents.on('will-navigate', watch);
          win.webContents.on('did-start-navigation', (details, legacy) => watch(null, (details && details.url) || legacy));
          win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
          win.webContents.on('did-finish-load', () => { if (!done && interactive && !win.isVisible()) win.show(); });
          win.webContents.on('did-fail-load', (_e, code, _desc, address, isMain) => {
            if (isMain && !done && !arrived(address) && code !== -3 && !interactive) finish(new Error('Authorization page could not be loaded.'));
          });
          win.on('closed', () => finish(new Error('The user did not approve access.')));
          timer = setTimeout(() => finish(new Error(interactive ? 'The user did not approve access.' : 'User interaction required.')),
            interactive ? 5 * 60 * 1000 : timeout);
          win.loadURL(url).catch(() => {});
        }),
        notify: ({ title, message, iconPath }, onClick) => {
          const { Notification } = require('electron');
          if (!Notification.isSupported()) return;
          const n = new Notification({ title: String(title).slice(0, 200), body: String(message).slice(0, 500),
            ...(iconPath && fs.existsSync(iconPath) ? { icon: iconPath } : {}) });
          n.on('click', onClick);
          n.show();
        }
      });
      pages.setBridge((token, op, args) => (prefs.get('extensions') === true
        ? extensions.bridge(token, op, args) : Promise.reject(new Error('extensions are off'))));
      browsingSetup.push((ses) => {
        extensions.sessions.add(ses);
        if (prefs.get('extensions') === true) extensions.attach(ses).catch((e) => log(`extensions: ${e.message}`));
      });
      // Store extensions update in the background, as in Chrome: a minute
      // after start, then every 5 hours. Through the normal profile's
      // session only, so a private or Tor window never asks a store.
      if (!OFFLINE_MODE && !INCOGNITO) {
        const checkUpdates = () => {
          if (prefs.get('extensions') !== true) return;
          const ses = session.fromPartition(BROWSING_PARTITION);
          extensions.updateFromStores((u) => ses.fetch(u), process.versions.chrome, path.join(app.getPath('temp'), 'debrowser-store'))
            .then((ids) => Promise.all(ids.map((id) => extensions.loadEverywhere(id))).then(() => { if (ids.length) publish(); }))
            .catch((e) => log(`extensions: update check failed: ${e.message}`));
        };
        setTimeout(checkUpdates, 60_000).unref();
        setInterval(checkUpdates, 5 * 3600_000).unref();
      }
    }

    // Everything above, on the browsing session - and on each container
    // space's own session as it is first used (onNewSession).
    for (const setup of browsingSetup) setup(session.fromPartition(BROWSING_PARTITION));
    browsingReady = true;

    // In memory under a test, which must not leave a passcode behind.
    vault = INCOGNITO ? null : new Vault(OFFLINE_MODE ? null : app.getPath('userData'), { log });

    // A site's passkeys in the browser's own list rather than the system's
    // dialog: Windows' own store where there is one, and on macOS and Linux
    // the ones Debrowser keeps itself, beside the saved passwords. Never in a
    // private window, where the page hook is not installed either.
    if (!INCOGNITO) {
      const { PasskeyBroker, windowsLister } = require('./passkeys');
      const passkeyLog = (m) => log('passkeys', m);
      const store = process.platform === 'win32' ? null
        : new (require('./passkey-store').PasskeyStore)({ credentials, vault, presence, log: passkeyLog });
      passkeys = new PasskeyBroker({
        list: store ? null : windowsLister(passkeyLog),
        store,
        shellFor: () => shell,
        ask: (sh, spec) => ask(sh, spec),
        log: passkeyLog
      });
      ipcHub.wirePasskeys(passkeys);
    }

    // A submitted sign-in becomes a question, never a save. The origin comes
    // from the tab, not from the page that sent the message.
    if (!INCOGNITO) ipcHub.wireCredentialOffer((tab, offer) => {
      offerToSaveCredential({ tab, offer, credentials, vault, shell, log }).catch(
        (err) => log(`credential offer failed: ${err.message}`));
    });

    bootMark('window');
    /**
     * A window around a tab manager: the first one here, every other one
     * from `openWindow`, wired the same way.
     */
    makeShell = (win, { bounds = null, held = false } = {}) => {
      const made = new BrowserShell({
        tabManager: win.tabs,
        prefs,
        log,
        // Two notices, and the window's own commands: a mouse's back and
        // forward buttons, and links opened from Peek or the quick window -
        // which this used to drop, so all of them did nothing.
        onCommand: (name, payload = null) => {
          if (name === 'chrome-ready' || name === 'view-ready') publish();
          else { useWindow(win); runCommand(name, payload); }
        },
        // Every view the shell owns answers the same table the tabs do - the
        // chrome included, since its own DOM handler is gone.
        bindShortcuts: (wc, tab = null, options = {}) => bindShortcuts(wc, tab, { ...options, win }),
        bounds,
        held
      });
      win.shell = made;
      // The passkey list lost the keyboard: a click elsewhere, which is a dismissal.
      made.onPasskeysBlur = () => { if (passkeys) passkeys.dismiss(); };
      made.onSheetClosed = (page) => { if (page === 'site' && permissionAsks) permissionAsks.dismissShown(); };
      made.siteIsAsking = () => Boolean(permissionAsks && permissionAsks.shown);
      // Made before these exist for the first window, which is given them
      // as each is made below; any later window, here.
      made.bookmarks = bookmarks;
      made.downloads = downloads;
      made.updater = updater;
      made.releaseFeed = releaseFeed;
      made.saver = windows.length ? windows[0].shell.saver : false;
      // Focused, it is the window in use - and the one on top, for a drop
      // where windows overlap (windowAt).
      win.frontAt = Date.now();
      made.window.on('focus', () => { win.frontAt = Date.now(); useWindow(win); });
      made.window.on('close', (event) => onWindowClose(win, event));
      made.window.on('closed', () => onWindowClosed(win));
      if (!win.color) win.color = freeWindowColour();
      windows.push(win);
      return made;
    };
    const firstWindow = { id: tabs.windowId, tabs, shell: null };
    shell = makeShell(firstWindow, {
      // Never under a test or a benchmark, which assert on the default size.
      bounds: !OFFLINE_MODE && prefs.get('rememberWindowBounds')
        ? fitToDisplay(loadWindowState())
        : null,
      held: WARM
    });
    browserShell = shellInUse;
    // A private window's copy goes with it: see incognito/clipboard.js.
    if (INCOGNITO) {
      const { ClipboardGuard } = require('./incognito/clipboard');
      const guard = new ClipboardGuard();
      guard.watch(shell.window);
      shell.window.on('close', () => { guard.clearIfOurs(); });
      // The clipboard answers asynchronously, so the quit waits for it - a
      // second at most - rather than leaving before the copy is cleared.
      let guarded = false;
      app.on('will-quit', (event) => {
        if (guarded) return;
        event.preventDefault();
        guarded = true;
        Promise.race([guard.clearIfOurs(), new Promise((resolve) => setTimeout(resolve, 1000))]).finally(() => app.quit());
      });
    }
    // What the main process paints - an error page, the surface behind a tab -
    // takes the window's palette and accent, as our own pages do.
    palette.useTheme(() => ({ light: shell.lightTheme(), chosen: prefs.get('theme'), accent: prefs.get('accent'), design: prefs.get('design') }));
    setFirstPaintArgs(() => preloadArgs(prefs));
    // A site the browser cannot find can be searched for instead, with the chosen engine.
    require('./error-page').useSearch((q) => prefs.searchTemplate().replace('%s', encodeURIComponent(q)));


    if (INCOGNITO) {
      // What the window shows about the private connection, on every broadcast.
      // The tab in front: an onion address its site offered, and whether the
      // site refused every exit it was tried from.
      const activeTabPrivacy = () => {
        const tab = tabs && tabs.activeTab();
        if (!tab || !tab.isLive) return { onion: null, refused: false, slowJs: false };
        const onion = policy.onionFor(tab.wc.id);
        return {
          slowJs: slowJs ? slowJs.visibleFor(tab) : false,
          onion: onion && !policy.isOnion(tab.wc.getURL()) ? onion : null,
          refused: circuits ? circuits.refused(tab.id) : false
        };
      };
      shell.incognito = () => ({
        tor: tor ? { ...tor.status } : { state: 'ready', progress: 100, summary: 'External proxy (test)', transport: 'direct' },
        killSwitch: incognitoCtx.killSwitch,
        tripwire: tripwire ? tripwire.status() : null,
        fingerprint: fingerprintAudit,
        // setContentProtection does nothing on Linux; see window.js.
        contentProtection: process.platform !== 'linux',
        fonts: incognitoCtx.fonts,
        ...activeTabPrivacy()
      });
      onIncognitoChange = publish;

      tripwire = new Tripwire({
        app,
        log,
        // The proxy and Tor's control port, and nothing else. Loopback on any
        // other port is a violation too: see net-watch.c for the measurement
        // that made "any loopback" the wrong rule.
        allowedPorts: () => [...incognitoCtx.poolPorts, tor && tor.controlPort].filter(Boolean),
        onTrip: onEgressTrip
      });
      // Away for longer than the user allowed: the same as the panic key. The
      // system's idle time, not this window's - a private window left open on
      // an unattended computer is the case this is for.
      const idleMinutes = prefs.get('incognitoIdleWipeMinutes');
      if (idleMinutes > 0) {
        setInterval(() => {
          // Not while kept ready and never shown: there is nothing to wipe,
          // and the browser that owns it starts a new one the moment this one
          // goes - so an idle computer restarted Tor every few seconds.
          if (shell && shell.held) return;
          if (powerMonitor.getSystemIdleTime() >= idleMinutes * 60) panic(`idle for ${idleMinutes} minutes`);
        }, 15_000).unref();
      }

      // A window kept ready belongs to the browser that started it: if that
      // browser goes while the window was never shown, this goes too. ESRCH
      // only - a signal refused is a process that exists.
      if (WARM) {
        const parent = Number(argValue('warm-parent'));
        if (parent) {
          setInterval(() => {
            if (!shell || !shell.held) return;
            try { process.kill(parent, 0); } catch (err) { if (err.code === 'ESRCH') app.quit(); }
          }, 5000).unref();
        }
      }

      tripwire.capability().then((caps) => log('tripwire', JSON.stringify(caps)));
      tripwire.start();

      // The fingerprint self-check, once, on a session of its own. What it
      // finds is shown on the connection page; a check that could not run is
      // shown too, never taken as a pass.
      const fp = require('./incognito/fingerprint');
      const auditSession = circuits ? circuits.newTabSession() : session.defaultSession;
      pages.serveSession(auditSession, log);
      fp.audit(auditSession, pages.FINGERPRINT_URL, log).then((result) => {
        fingerprintAudit = result.error
          ? { error: result.error }
          : { checked: result.checks.length, problems: result.problems.map((c) => `${c.name} (${c.surface}): ${c.got}`) };
        log('fingerprint', JSON.stringify(fingerprintAudit));
        publish();
      }).catch((err) => { fingerprintAudit = { error: err.message }; publish(); });
    }

    // `--no-governor` runs the browser with every tab left fully resident, as
    // a baseline to measure the governor against. It is a benchmarking switch,
    // not a supported way to use the browser.
    if (!argv.includes('--no-governor')) {
      governor = new Governor({
        app,
        cfg,
        tabManager: allTabs,
        ipcHub,
        log,
        sitePolicy: (tab) => sitePrefs.get(SitePrefs.hostOf(tab.url), 'sleep'),
        onUpdate: (state) => {
          // Incognito: a page too heavy for Balanced JavaScript gets one hint.
          if (slowJs && slowJs.observe(tabs.activeTab())) log('incognito', 'slow-page hint shown');
          publishState(state);
        }
      });
      governor.start();
      // The day's receipt (receipts.js): what sleeping tabs, the blocker and
      // the link cleaner did, as totals, once a minute.
      if (!INCOGNITO) {
        receipts = new Receipts(OFFLINE_MODE ? null : path.join(app.getPath('userData'), 'receipts.json'), () => ({
          freedMB: governor.stats.reclaimedMB,
          slept: governor.stats.discards + governor.stats.hibernations + governor.stats.freezes,
          blocked: blocker ? blocker.total : 0,
          cleaned: LinkCleaner.current ? LinkCleaner.current.cleaned : 0,
          stopped: Threats.current ? Threats.current.caught || 0 : 0
        }));
        receipts.tick();
        setInterval(() => { receipts.tick(); receipts.save(); }, 60_000).unref?.();
      }
      // Battery mode: from the setting and, on 'auto', the power source.
      const applySaver = () => {
        const mode = prefs.get('batteryMode');
        let onBattery = false;
        try { onBattery = powerMonitor.isOnBatteryPower(); } catch { onBattery = false; }
        const battery = mode === 'always' || (mode === 'auto' && onBattery);
        // Light graphics (graphics.js) keeps battery mode's pace - background
        // tabs frozen sooner, the governor ticking less - without the leaf:
        // the processor is short of time, not the battery of charge.
        const saver = battery || prefs.light === true;
        for (const w of windows) w.shell.saver = battery;
        if (saver !== governor.saver) {
          governor.setSaver(saver);
          log('governor', `battery pace ${saver ? 'on' : 'off'}${prefs.light ? ' (light graphics)' : ''}`);
          publish();
          for (const tab of allTabs.all()) if (tab.isLive && !tab.internal) steadyCaret(tab.wc);
        }
      };
      // The same steady cursor in websites as in the browser's own pages
      // (theme.css), while battery mode is on: in every page open when it comes
      // on, and every page loaded while it lasts. Each document needs its own,
      // so it is laid again as each loads. When battery mode goes, pages loaded
      // after blink as ever and pages already open keep a steady cursor until
      // they next load - `removeInsertedCSS` was measured leaving the rule in
      // place in this build, so taking it back is not something to promise.
      // Not in a private window, where a page that could read it would see a
      // browser unlike every other copy.
      const caretLaid = new WeakSet();
      const steadyCaret = (wc) => {
        if (INCOGNITO || !governor.saver || !wc || wc.isDestroyed() || caretLaid.has(wc)) return;
        caretLaid.add(wc);
        wc.insertCSS('* { caret-animation: manual !important; }', { cssOrigin: 'user' }).catch(() => {});
      };
      app.on('web-contents-created', (_event, contents) => {
        contents.on('dom-ready', () => {
          caretLaid.delete(contents);
          if (allTabs.all().some((t) => t.wc === contents && !t.internal)) steadyCaret(contents);
        });
      });
      applySaver();
      powerMonitor.on('on-battery', applySaver);
      powerMonitor.on('on-ac', applySaver);
      // A plug-in missed while asleep, or an event Windows never sent, would
      // leave the leaf up on charge: read the power source again now and then.
      powerMonitor.on('resume', applySaver);
      setInterval(applySaver, 30_000).unref?.();
      governor.applySaver = applySaver;
    }

    // Started while the pointer is still on its way to the + or the menu, so
    // the first new tab page of a session does not pay to start a renderer
    // after the click. Off under a test or a benchmark: both assert on measured
    // memory, and a spare renderer appearing on a timer would make the numbers
    // depend on where a pointer had been.
    prewarm = new Prewarm({
      session: () => session.fromPartition(BROWSING_PARTITION),
      hasLiveInternal: () => allTabs.all().some((t) => t.internal && t.isLive),
      // An animation to keep out of the way of, or memory getting tight: a
      // spare is the first thing to give up.
      busy: () => Boolean(governor && (governor.boost.quiesceRequested || governor.pressure !== 'none')),
      // The speed test measures it; the smoke test and the memory benchmark
      // must not have a spare view appearing under their counts.
      enabled: !INCOGNITO && (!OFFLINE_MODE || SPEED_TEST),
      log
    });
    // A new tab page takes the spare, already loaded and drawn.
    forEachManager((m) => { m.takeSpare = () => prewarm.take(); });
    // A tab leaving one of our pages for a site takes the renderer started
    // while the address was typed.
    setSiteSpare((ses) => prewarm.takeSite(ses));

    // Incognito reads the normal profile's bookmarks - they are how people get
    // to the sites they use - and cannot change them: a bookmark saved from a
    // private window would be a record of it in the ordinary profile.
    bookmarks = INCOGNITO ? new Bookmarks(log, incognitoCtx.normalUserData) : new Bookmarks(log);
    bookmarks.onChange = () => publish();
    // Bookmarking a site whose tile was taken away is asking for it back.
    bookmarks.onAdd = (entry) => unhideTile(prefs, entry.url);
    if (INCOGNITO) bookmarks.readOnly = true;
    // So the state broadcast can carry the revision the bookmarks bar watches.
    for (const w of windows) w.shell.bookmarks = bookmarks;
    if (!INCOGNITO && !OFFLINE_MODE) {
      sync = new Sync({
        dir: app.getPath('userData'), bookmarks, readingList, prefs,
        // As Settings would set it, so whatever a setting changes follows.
        applyPref: (key, value) => runCommand('set-pref', { key, value }),
        safeStorage: require('electron').safeStorage, keystore: keystoreCapability,
        log: (line) => log('sync', line)
      });
      if (sync.status().on) sync.schedule();
    }
    // Read live rather than captured, so switching recording off in the history
    // page stops the very next navigation from being written down.
    //
    // Never under a test or a benchmark. Those run against the real profile
    // directory and visit two dozen fixture pages per run, and writing them
    // into the user's own history would be this browser filling their records
    // with its own test suite.
    history = new History(log, { enabled: () => !OFFLINE_MODE && !INCOGNITO && prefs.get('saveHistory') });
    // The stored icon addresses came from this same signal in earlier sessions,
    // so they are exactly as trusted as the ones this session will report - and
    // without seeding them, every row from before today would fall back to its
    // letter until the site was visited again.
    icons.rememberAll(history.all().map((entry) => entry.icon));
    guardSources = { bookmarks, credentials, history };

    // The commands, the requests and the tests act on the window in use.
    const windowOps = {
      open: openWindow,
      moveTab: moveTabToWindow,
      at: windowAt,
      of: winOf,
      count: () => windows.length,
      /** The windows other than `tab`'s, the one last in front first: where it can be sent. */
      others: (tab) => windows.filter((w) => w !== winOf(tab) && w.shell && !w.shell.window.isDestroyed())
        .sort((a, b) => (b.frontAt || 0) - (a.frontAt || 0))
        .map((w) => ({ id: w.id, name: windowName(w), color: w.color })),
      current: () => winById(tabs?.windowId),
      isChrome: (sender) => windows.some((w) => w.shell && w.shell.isChromeSender(sender)),
      closed: closedWindows,
      preview: tearPreview,
      // `views` only: a page's requests come on their own, a background
      // window's new tab page asking for its sites, and must not move the
      // window in use to one the user is not in.
      // A page's own commands, likewise, only from the window in front: a
      // page sends some as it loads, wherever it is.
      useSender: (sender, { views = false } = {}) => {
        const view = windows.find((x) => x.shell && x.shell.isChromeSender(sender));
        if (view) { useWindow(view); return; }
        const page = views ? null : windowOfSender(sender);
        if (page && BaseWindow.getFocusedWindow() === page.shell.window) useWindow(page);
      },
      all: allTabs
    };
    runCommand = wireCommands({
      tabs: tabsInUse, shell: shellInUse, windowOps, governor, prefs, publish, log, prewarm,
      bookmarks, closedTabs, previousSession, context, find, quitState, siteZoom, circuits, slowJs,
      sitePermissions, permissionAsks, blocker, sitePrefs, spaces, siteStyles, tabGroups, getArchive: () => archive,
      getReadingList: () => readingList,
      getExtensions: () => extensions,
      getWebApps: () => webApps,
      getCredentials: () => credentials,
      getVault: () => vault,
      passkeys,
      // A getter: the manager is made just below, once the commands exist.
      getDownloads: () => downloads
    });

    // Downloads are taken over from Chromium rather than added beside it.
    //
    // Electron's own download path is one connection, start to finish, and
    // there is no way to ask it for more - so `will-download` is cancelled and
    // the URL is handed to our manager. Cancelled rather than left running: two
    // downloads of the same file would race for the same name on disk.
    /*
     * Downloads on the taskbar button, as Windows apps show them (and the
     * macOS dock and Linux launchers that support it): the bytes of every
     * running download together, a moving bar when a size is unknown, and
     * nothing once they are all done.
     */
    const taskbarProgress = () => {
      if (!shell || shell.window.isDestroyed() || !downloads) return;
      // The toolbar button's own summary: no disk checks, at four a second.
      const { active, progress } = downloads.summary();
      if (!active) shell.window.setProgressBar(-1);
      else if (progress === null) shell.window.setProgressBar(2, { mode: 'indeterminate' });
      else shell.window.setProgressBar(progress, { mode: 'normal' });
    };

    let downloadsDrawn = '';
    downloads = new DownloadManager({
      dir: () => downloadDir(prefs),
      // The list survives a restart - but not from a private window, or a test.
      store: INCOGNITO || OFFLINE_MODE ? null : path.join(app.getPath('userData'), 'downloads.json'),
      // Marked as from the internet either way; where from, not in a private window.
      recordSource: !INCOGNITO,
      // Where a file moved out of its spot may turn up again.
      folders: () => [prefs.get('downloadDir'), (() => { try { return app.getPath('downloads'); } catch { return null; } })()],
      // One connection over Tor: several would share a circuit and gain nothing
      // but load on the exit relay.
      connections: () => (INCOGNITO ? 1 : prefs.get('downloadConnections')),
      // The system's own save dialog, when Settings asks for one. Never under a
      // test, where nobody is there to answer it.
      // "Save link as…" and "Save image as…" always ask - that is what the
      // words promise - whatever the setting says.
      saveAs: (defaultPath, { ask = false } = {}) => {
        if (OFFLINE_MODE || (!ask && !prefs.get('askWhereToSave'))) return undefined;
        const asked = shell && !shell.window.isDestroyed()
          ? dialog.showSaveDialog(shell.window, { defaultPath })
          : dialog.showSaveDialog({ defaultPath });
        return asked.then((r) => (r.canceled || !r.filePath ? null : r.filePath));
      },
      // Same session the cancelled download came from, so a file behind a
      // sign-in still fetches as the signed-in user.
      session: session.fromPartition(BROWSING_PARTITION),
      log,
      // Four reports a second from each file, and a broadcast carries every tab
      // and setting: sent only when what the toolbar draws of it has changed.
      onChange: () => {
        const { count, active, progress } = downloads.summary();
        const drawn = `${count}/${active}/${progress === null ? '' : Math.round(progress * 100)}`;
        if (drawn !== downloadsDrawn) publish();
        downloadsDrawn = drawn;
        taskbarProgress();
      }
    });
    // So the state broadcast can carry the count and progress the toolbar
    // button draws, without carrying the list itself.
    for (const w of windows) w.shell.downloads = downloads;
    takeDownloads(session.fromPartition(BROWSING_PARTITION));
    wireRequests({ tabs: tabsInUse, shell: shellInUse, windowOps, credentials, vault, bookmarks, history, downloads, prefs, log, context,
      sitePermissions, permissionAsks, blocker, sitePrefs, getReceipts: () => receipts,
      getArchive: () => archive, getExtensions: () => extensions, getSync: () => sync, getWebApps: () => webApps,
      wake: (tab) => (governor ? governor.wake(tab) : null), getPrewarm: () => prewarm, getSpaces: () => (INCOGNITO ? null : spaces) });

    /*
     * The tabs from last time, or one new one.
     *
     * Restored unrealised - a strip entry and a saved address, no renderer -
     * which is the same state the idle ladder leaves a tab in. Forty restored
     * tabs are forty rows and one renderer for the one you are looking at, so a
     * restart costs about what a single tab costs. That is the point: the
     * browser that argues tabs should be cheap to keep should not lose them all
     * when you close the window.
     *
     * Never under a test or a benchmark, which must start from a known state
     * rather than from whatever the machine's last real run left behind.
     */
    sessionStore = OFFLINE_MODE || INCOGNITO ? null : new Session(log);
    // Did the last run end without closing? Asked before this run marks itself.
    const unclean = sessionStore ? sessionStore.claimRun() : false;
    const saved = sessionStore && prefs.get('restoreTabs') === true
      ? sessionStore.load()
      : { tabs: [], activeIndex: 0 };
    // Restore is off, but Debrowser crashed or the computer lost power: the
    // tabs are offered back once, rather than lost with the crash.
    // Pinned tabs and the startup sites, asleep, behind the tab in front
    // (startup.js). Not on the welcome tour's first start, and never in a
    // private window, which has no session to read.
    const opening = sessionStore && prefs.get('welcomeDone')
      ? startupTabs({ restoring: saved.tabs.length > 0, lastSession: sessionStore.load().tabs,
        sitesText: prefs.get('startupSites') })
      : [];
    const openingKeys = new Set(opening.map((entry) => placeKey(entry.url)));
    const lost = unclean && !saved.tabs.length
      ? sessionStore.load().tabs.filter((entry) => !openingKeys.has(placeKey(entry.url)))
      : [];
    // Not for someone who has history cleared on exit: last time's pages are
    // exactly what they asked not to be shown again.
    if (sessionStore && !unclean && !saved.tabs.length && !prefs.get('clearHistoryOnExit')) {
      previousSession.tabs = reopenable(sessionStore.load().tabs, opening);
    }

    if (saved.tabs.length) {
      tabGroups.load(saved.groups);
      // The first window's tabs here; each other window's after, in a window
      // of its own where it was (openWindow).
      const firstWindowTabs = saved.tabs.filter((entry) => !entry.window);
      const firstActive = firstWindowTabs.indexOf(saved.tabs[saved.activeIndex]);
      (firstWindowTabs.length ? firstWindowTabs : saved.tabs).forEach((entry) => {
        const tab = tabs.create({ url: entry.url, activate: false, realise: false, spaceId: spaces.resolve(entry.spaceId) });
        tab.title = entry.title || tab.title;
        tab.pinned = entry.pinned === true;
        if (tabGroups.get(entry.groupId)) tab.groupId = entry.groupId;
        // How long it has gone unopened carries across restarts (archive.js).
        if (Number.isFinite(entry.lastActiveAt)) tab.lastActiveAt = entry.lastActiveAt;
      });
      const active = tabs.all()[firstActive] || tabs.all()[0];
      if (active) tabs.activate(active.id).catch((err) => log(`restore failed: ${err.message}`));
      if (firstWindowTabs.length) {
        (saved.windows || []).forEach((w, i) => {
          const entries = saved.tabs.filter((entry) => entry.window === i + 1);
          if (!entries.length) return;
          const front = Math.max(0, entries.indexOf(saved.tabs[w.activeIndex]));
          openWindow({ entries, activeIndex: front, bounds: w.bounds, color: w.color });
        });
        // The first window stays the one in use, and in front.
        useWindow(firstWindow);
      }
      log('session', `restored ${saved.tabs.length} tab(s) in ${windows.length} window(s)`);
    } else if (INCOGNITO && tor && tor.status.state !== 'ready') {
      // Nothing can load until Tor is connected, so the first page is the one
      // that says how far along it is. It moves on to a new tab by itself.
      tabs.create({ url: `${pages.TOR_URL}?then=newtab` });
    } else if (!INCOGNITO && !OFFLINE_MODE && !prefs.get('welcomeDone')) {
      // A new profile starts on the welcome tour.
      tabs.create({ url: pages.WELCOME_URL });
    } else {
      for (const entry of opening) {
        const tab = tabs.create({ url: entry.url, activate: false, realise: false });
        if (entry.title) tab.title = entry.title;
        if (entry.pinned) tabs.setPinned(tab.id, true);
      }
      if (opening.length) log('session', `opened ${opening.length} startup tab(s) asleep`);
      tabs.create({ url: newTabUrl(prefs) });
    }
    bootMark('firstTab');
    // Links the system handed over at launch - Debrowser as the default
    // browser, a link clicked in another app - open after that, in front.
    if (!INCOGNITO) for (const url of [...launchUrls(process.argv), ...earlyUrls.splice(0)]) openExternal(url);
    // Started from an installed app's shortcut: its window too.
    if (webApps && appArg(process.argv)) runCommand('open-web-app', { id: appArg(process.argv) });
    // The taskbar button's jump list on Windows - right-click it, or drag up
    // on it - as every Windows browser has: a new tab and a private window,
    // without opening the browser first. Each relaunches with a flag, which a
    // running Debrowser receives as a second launch (below).
    if (process.platform === 'win32' && app.isPackaged && !INCOGNITO) {
      try {
        app.setUserTasks([
          { program: process.execPath, arguments: '--new-tab', iconPath: process.execPath, iconIndex: 0,
            title: 'New tab', description: 'Open a new tab' },
          { program: process.execPath, arguments: '--new-private-window',
            iconPath: require('./private-icon').privateIconPath('ico') || process.execPath, iconIndex: 0,
            title: 'New private window', description: 'Browse through Tor, keeping nothing' }
        ]);
      } catch (err) { log(`jump list: ${err.message}`); }
    }
    if (!INCOGNITO && process.argv.includes('--new-private-window')) runCommand('new-incognito-window');
    // The system accent, followed if Settings says so: now, and whenever it is
    // changed in Windows' personalisation settings.
    const followAccent = () => {
      systemAccentNow = systemAccent();
      if (!INCOGNITO && systemAccentNow && prefs.get('accentFromSystem') && prefs.get('accent') !== systemAccentNow) {
        runCommand('set-pref', { key: 'accent', value: systemAccentNow, fromSystem: true });
      } else publish();
    };
    if (systemAccentNow) {
      followAccent();
      try { systemPreferences.on('accent-color-changed', followAccent); } catch { /* not on this system */ }
    }
    shell.layout();
    // Tabs unopened for the chosen number of days go to the archive, checked
    // a minute after start and hourly after (archive.js). Off by default.
    const sweepArchive = () => {
      const days = Number(prefs.get('autoArchiveDays')) || 0;
      if (!archive || !days) return;
      const due = Archive.due(allTabs.all(), days);
      // Never a window's last tab: the window would go with it.
      const going = due.filter((t) => (tabsOf(t) || tabs).all().some((o) => !due.includes(o)));
      if (!going.length) return;
      for (const t of going) { archive.add(t); (tabsOf(t) || tabs).close(t.id); }
      publish();
      runCommand.toast(`${going.length} tab${going.length === 1 ? '' : 's'} unopened for ${days} day${days === 1 ? '' : 's'} put in the archive`,
        'Find them', () => runCommand('search-tabs'), 8000);
    };
    if (!INCOGNITO) {
      setTimeout(sweepArchive, 60_000).unref?.();
      setInterval(sweepArchive, 3600_000).unref?.();
    }

    // The last run hit an error nothing caught: offered as a report, once.
    const crash = !INCOGNITO && !OFFLINE_MODE ? CrashReport.take(app.getPath('userData')) : null;
    if (crash) {
      setTimeout(() => runCommand.toast('Debrowser hit a problem last time', 'Report it',
        () => runCommand('report-problem', { crash }), 20_000), lost.length ? 21_000 : 0).unref?.();
    }
    if (lost.length) {
      runCommand.toast('Debrowser didn’t close properly', `Restore ${lost.length} tab${lost.length === 1 ? '' : 's'}`, () => {
        for (const entry of lost) {
          const tab = tabs.create({ url: entry.url, activate: false, realise: false });
          tab.title = entry.title || tab.title;
          if (entry.pinned) tabs.setPinned(tab.id, true);
        }
        publish();
      }, 20_000);
    }
    // Graphics (graphics.js): the override is watched, and turned off if it
    // brings the graphics process down; and a machine drawing pages with its
    // processor is told so once, with where to try otherwise. Not under a
    // test, which runs without a GPU on purpose.
    if (!INCOGNITO && !OFFLINE_MODE) {
      graphics.guardOverride(app, prefs, log);
      if (prefs.get('gpuOverrideFailed')) {
        prefs.set('gpuOverrideFailed', false);
        setTimeout(() => runCommand.toast('Using the graphics card made Debrowser’s graphics crash, so that setting is off again',
          null, null, 10_000), 2500).unref?.();
      }
    }
    // Light graphics: the machine is asked what it is - a virtual machine?
    // a graphics card doing the work? - once the graphics process has
    // answered, and the browser lightens itself where there is none. Applied
    // now from last time's answer, so a start does not first run heavy.
    // Under a test only looked at, never applied: the test machine has no
    // GPU on purpose, and its checks of motion would find none.
    if (!INCOGNITO) {
      if (!OFFLINE_MODE) runCommand('apply-light-graphics', { detected: prefs.get('graphicsDetected') });
      setTimeout(() => {
        graphics.detectMachine(app).then((found) => {
          log('graphics', `${graphics.describe(found)}. ${graphics.workLine(found.work)}`);
          if (OFFLINE_MODE) { graphicsFound = found; return; }
          const wasLight = prefs.light === true;
          prefs.set('graphicsDetected', found);
          graphicsFound = found;
          runCommand('apply-light-graphics', { detected: found });
          // A VM's adapter (graphics.js): asked for this start - did it give
          // 3D? - or found for the first time, to be asked for next start, or
          // one that has no 3D at all, said once with what to switch to.
          const vmGpu = graphics.vmGpu(found);
          const vmOutcome = graphics.vmGpuOutcome(app, prefs, found);
          const vmState = prefs.get('vmGpuState');
          const toSettings = () => runCommand('open-settings', { section: 'advanced' });
          if (vmOutcome === 'working' && vmState !== 'working') {
            prefs.set('vmGpuState', 'working');
            runCommand.toast('Now drawing with the VM’s 3D graphics', null, null, 8000);
          } else if (vmOutcome === 'no-3d') {
            prefs.set('vmGpuFailed', true);
            prefs.set('vmGpuState', 'no-3d');
            prefs.set('vmGpu', 'off');   // choosing it again is the way to retry
            // The toast is one line; how to turn 3D on is under the setting (settings.js, vmGpuHint).
            runCommand.toast('No 3D from this VM yet: see how to turn it on',
              'Settings', toSettings, 15_000);
          } else if (!vmOutcome && graphics.vmGpuWanted(prefs) && (vmState === '' || vmState === 'unsupported')) {
            prefs.set('vmGpuState', 'pending');
            runCommand.toast('VM 3D graphics found: used from the next start', null, null, 10_000);
          } else if (vmGpu && !vmGpu.threeD && vmState !== 'unsupported') {
            prefs.set('vmGpuState', 'unsupported');
            runCommand.toast('This VM’s display has no 3D graphics',
              'Settings', toSettings, 15_000);
          }
          // Said once, the first time it turns itself on.
          if (!wasLight && prefs.light && !prefs.get('graphicsNoteShown') && prefs.get('welcomeDone')) {
            prefs.set('graphicsNoteShown', true);
            // One line that fits the toast: what it did and why. What light graphics changes is in Settings.
            runCommand.toast(found.vm
              ? `Light graphics on for this ${found.vm === 'a virtual machine' ? 'virtual' : found.vm} machine`
              : 'Light graphics on: no graphics card found',
              'Settings', () => runCommand('open-settings', { section: 'advanced' }), 15_000);
          }
        }).catch((err) => log('graphics', `could not check the machine: ${err.message}`));
      }, OFFLINE_MODE ? 500 : 4000).unref?.();
    }
    // Closing the window closed the browser, and with tabs not reopened at
    // start that window was one shortcut from gone for good, with nothing to
    // say so. Said once, quietly, with the way back.
    if (!crash && !lost.length && previousSession.tabs.length >= 2 && prefs.get('welcomeDone')) {
      const n = previousSession.tabs.length;
      setTimeout(() => {
        if (previousSession.tabs.length !== n) return;   // already reopened with Ctrl+Shift+T
        runCommand.toast(`Your ${n} tabs from last time can come back`, 'Reopen', () => runCommand('reopen-closed-tab'), 12_000);
      }, 1500).unref?.();
    }
    if (prewarm) prewarm.holdUntil(firstTabLoaded(tabs.activeTab()));
    // A test's blocker starts once the first tab has painted - not merely
    // loaded: its first paint comes after the load, and is what the startup
    // budget measures.
    if (OFFLINE_MODE && blocker && prefs.get('blockAds') !== false) {
      const first = tabs.activeTab();
      const painted = first && first.wc ? require('./testing/speed').paintedAt(first.wc, 15_000).catch(() => null) : Promise.resolve();
      painted.then(() => blocker.load());
    }

    // Once after an update, the notes open in a tab of their own, in the
    // design you use. A new install has nothing to compare, so it only records
    // the version.
    let updatedFrom = null;
    if (!INCOGNITO && !OFFLINE_MODE) {
      const seen = prefs.get('seenVersion');
      if (seen !== app.getVersion()) {
        if (seen) updatedFrom = seen;
        if (seen) runCommand('open-whats-new');
        prefs.set('seenVersion', app.getVersion());
      }
    }

    // Updates last, and never under a test or a benchmark: both assert on
    // measured memory and CPU, and a background download competing with them
    // would make the numbers depend on whether a release happened to be out.
    if (!OFFLINE_MODE && !INCOGNITO) {
      updater = new Updater({
        // Read live rather than captured, so turning it off in Settings takes
        // effect at the next check instead of at the next launch.
        enabled: () => prefs.get('autoUpdate'),
        channel: () => prefs.get('updateChannel'),
        log,
        // The browser draws its own prompt rather than asking the system for
        // one: a Win32 message box in the middle of a window that draws
        // everything else itself is the thing this browser keeps replacing.
        onReady: () => { if (shell) shell.openSheet('update'); },
        onChange: () => publish(),
        // Settings says so for this run: "Updated to 2.2.2 from 2.2.1".
        updatedFrom
      });
      updater.start();
      for (const w of windows) w.shell.updater = updater;
      // Asks GitHub for new releases itself, for the release notes page; the
      // updater only knows where it can install one (release-feed.js).
      releaseFeed = new ReleaseFeed({
        file: path.join(app.getPath('userData'), 'release-feed.json'),
        fetch: (url, init) => electronNet.fetch(url, init),
        channel: () => prefs.get('updateChannel'),
        current: app.getVersion(),
        log
      });
      for (const w of windows) w.shell.releaseFeed = releaseFeed;
      // Coming back to the browser is when a stale answer gets refreshed;
      // see Updater#nudge.
      powerMonitor.on('resume', () => updater.nudge('woke'));
      powerMonitor.on('unlock-screen', () => updater.nudge('unlocked'));
      shell.window.on('focus', () => updater.nudge('focused'));
    }

    if (SMOKE_TEST && INCOGNITO) {
      require('./testing/smoke-incognito').run({
        app, tabs, shell, downloads, tripwire, circuits, camouflage, runCommand, ctx: incognitoCtx, log, prefs,
        setTripHook: (fn) => { onTripForTest = fn; }
      }).then((code) => app.exit(code), (err) => {
        console.error('[smoke-incognito] failed:', err.stack || err.message);
        app.exit(1);
      });
    } else if (SMOKE_TEST) {
      runSmokeTest({ tabs: tabsInUse, governor, shell: shellInUse, windowOps, prefs, bookmarks, runCommand, history, context, credentials, vault,
        blocker, sitePrefs, spaces, passkeys, getExtensions: () => extensions, readingList, getSync: () => sync,
        getWebApps: () => webApps });
    } else if (SPEED_TEST) {
      // Startup, from this process starting to the first tab drawn.
      const startedAt = Date.now() - process.uptime() * 1000;
      const first = tabs.activeTab();
      const speed = require('./testing/speed');
      (async () => {
        let startup = null;
        if (first && first.wc) {
          const painted = await speed.paintedAt(first.wc).catch(() => null);
          if (painted) startup = Math.round(painted - startedAt);
        }
        const runs = Number((argv.find((a) => a.startsWith('--speed-runs=')) || '').split('=')[1]) || 15;
        // `--soak`: the same cycle many times over, and the browser process's
        // memory compared before and after - a leak in tab handling shows as
        // growth that a garbage collection does not give back.
        const soak = argv.includes('--soak');
        const heap = () => { if (global.gc) global.gc(); return process.memoryUsage().heapUsed; };
        const heapBefore = soak ? heap() : 0;
        const report = await speed.runSpeed({ tabs, runCommand, log, runs, warmSite: () => prewarm && prewarm.warmSite() });
        if (soak) {
          await new Promise((r) => setTimeout(r, 2000));
          const heapAfter = heap();
          const growth = (heapAfter - heapBefore) / heapBefore;
          console.log(`SOAK ${runs} runs: browser heap ${Math.round(heapBefore / 1048576)} MB -> ` +
            `${Math.round(heapAfter / 1048576)} MB (${(growth * 100).toFixed(1)}%), ${allTabs.all().length} tabs open`);
          if (growth > 0.5) { console.error('SOAK FAILED: the browser process grew by more than half'); app.exit(1); return; }
        }
        speed.print(report, startup);
        if (argv.includes('--speed-json')) console.log(`SPEED_JSON ${JSON.stringify({ startup, report })}`);
        app.exit(0);
      })().catch((err) => { console.error('[speed] failed:', err.stack || err.message); app.exit(1); });
    } else if (argv.includes('--bench-test')) {
      const { runBench } = require('./testing/bench');
      const tabCount = Number(argValue('tabs')) || 8;
      const settleMs = Number(argValue('settle')) || 8000;
      const coldMs = Number(argValue('cold')) || undefined;
      const freezeMs = Number(argValue('freeze')) || undefined;
      const distinctOrigins = argv.includes('--distinct-origins');
      const mix = argValue('mix') || 'default';
      runBench({ tabs, governor, app, cfg, tabCount, settleMs, coldMs, freezeMs, distinctOrigins, mix })
        .then((result) => {
          // Single machine-readable line for bench/bench.js to parse.
          process.stdout.write(`\n__BENCH__${JSON.stringify(result)}\n`);
          app.exit(0);
        })
        .catch((err) => {
          console.error('[bench] failed:', err.stack || err.message);
          app.exit(1);
        });
    }
  });

  app.on('second-instance', (_event, secondArgv, secondCwd, data) => {
    // Uninstalling while the browser is open: the window is shown here, so
    // that confirming closes the browser the ordinary way (uninstall.js) -
    // but only for this copy. Another copy shares the profile, so its request
    // arrives here too; it shows its own window, and this one does nothing.
    if (uninstall.requested(secondArgv) && !(!INCOGNITO && uninstall.forThisCopy(secondArgv, data))) return;
    if (!INCOGNITO && uninstall.requested(secondArgv)) {
      uninstall.show({
        prefs: (prefs || earlyPrefs).all(),
        browserOpen: true,
        onConfirmed: () => { quitState.confirmed = true; app.quit(); },
        log,
        owner: shell && shell.window
      });
      return;
    }
    // A window kept ready is shown, with the tab it already has.
    if (shell && shell.held) {
      shell.release();
      return;
    }
    // A second Ctrl+Shift+N reaches the incognito process that is already
    // running, and means what it says: another private tab.
    if (INCOGNITO && tabs) tabs.create({ url: pages.NEW_TAB_URL });
    // The jump list's two tasks, arriving as a second launch.
    if (!INCOGNITO && tabs && (secondArgv || []).includes('--new-private-window')) {
      runCommand('new-incognito-window');
      return;
    }
    if (!INCOGNITO && tabs && (secondArgv || []).includes('--new-tab')) runCommand('new-tab');
    // An installed app's shortcut, while Debrowser runs: its window, and nothing else.
    if (!INCOGNITO && webApps && appArg(secondArgv)) {
      runCommand('open-web-app', { id: appArg(secondArgv) });
      return;
    }
    // A link opened while Debrowser runs arrives as a second launch.
    let quick = false;
    if (!INCOGNITO && tabs) for (const url of launchUrls(secondArgv || [], secondCwd)) quick = openExternal(url) || quick;
    if (shell && !shell.window.isDestroyed() && !quick) {
      if (shell.window.isMinimized()) shell.window.restore();
      shell.window.focus();
    }
  });

  app.on('window-all-closed', () => app.quit());
  // Ctrl let go in another app is never seen here: a run of Ctrl+Tab ends
  // when the window loses focus.
  app.on('browser-window-blur', () => endTabCycle());
  app.on('will-quit', () => { quittingForGood = true; });

  // Keep a private window ready, if asked: after the ordinary window exists,
  // so its start is not slowed by Tor's.
  // Inside whenReady: `prefs` is assigned by the ready handler registered above,
  // which runs first.
  app.whenReady().then(() => {
    if (INCOGNITO || OFFLINE_MODE || !prefs || !prefs.get('incognitoKeepWarm')) return;
    setTimeout(() => startIncognito({ prefs, log, warm: true }), 2000);
  });

  // macOS and Linux have no installer of ours: a copy running from a disk
  // image, Downloads or an unpacked AppImage is offered a proper place, once
  // per version, after the window has settled (install.js).
  app.whenReady().then(() => {
    if (INCOGNITO || OFFLINE_MODE || !prefs) return;
    setTimeout(() => installer.offer({ prefs, log, owner: shell && shell.window }), 4000).unref();
  });

  app.on('before-quit', (event) => {
    // A quit from the OS arrives here before the window hears of it, and what
    // follows empties the tab list, so the question has to be asked first.
    if (shouldAskToClose()) {
      event.preventDefault();
      askToClose(() => app.quit());
      return;
    }
    // Every window goes now, as the browser closing - not each kept to reopen.
    quitState.quitting = true;
    if (startupGuard) startupGuard.clear();
    // What changed in the last couple of minutes goes to the folder now.
    if (sync && sync.status().on) sync.syncNow();
    if (updater) updater.stop();
    if (prewarm) prewarm.drop();
    if (governor) governor.stop();
    // Writes are debounced by a few seconds, and quit does not wait for a
    // timer, so the last few pages visited would be lost on every close.
    // Cleared instead, if Settings asks for that; `clear` writes synchronously.
    if (history && !OFFLINE_MODE && prefs && prefs.get('clearHistoryOnExit')) {
      history.clear();
      if (prefs.get('hiddenTiles').length) prefs.set('hiddenTiles', []);
    }
    else if (history) history.flush();
    if (sitePrefs && sitePrefs.timer) sitePrefs.flush();
    if (downloads) downloads.flush();
    if (receipts) { receipts.tick(); receipts.save(); }
    // Before `closeAll`, which empties the list this describes. Written
    // synchronously because quit does not wait for a timer, and the debounce
    // above means the last thing the user did is usually still pending.
    if (sessionStore && tabs) {
      sessionStore.flush(allTabs.all(), windowsInfo());
      sessionStore.releaseRun();
    }
    for (const w of windows) w.tabs.closeAll();
    if (tabs && !windows.some((w) => w.tabs === tabs)) tabs.closeAll();
    // The trim helper is a long-lived child process of ours. Nothing else ends
    // it, and it holds an open stdin on a pipe that outlives us.
    platform.stopTrimHelper();
    platform.stopMeasureHelper();
    if (tripwire) tripwire.dispose();
    if (tor) tor.stop();
    // Synchronous on purpose: quit does not wait for promises, and leaving
    // page screenshots on disk is the one cleanup that must not be best effort.
    // Not from a private window, which writes none: the folder is the
    // ordinary browser's, and sweeping it took that browser's pictures.
    if (!INCOGNITO) sweepThumbnailsSync();
  });

  /** Whether closing now needs the user's say-so: several tabs, and the setting on. */
  function shouldAskToClose() {
    return !OFFLINE_MODE && !quitState.confirmed && Boolean(prefs && tabs) &&
      prefs.get('confirmCloseTabs') === true && allTabs.all().length > 1;
  }

  /*
   * Windows: one of several closing is only that window - its tabs kept to
   * reopen with Ctrl+Shift+T, as Chrome keeps a closed window; the last one
   * closing is the browser closing, asked about and remembered as it always
   * was.
   */
  function onWindowClose(win, event) {
    if (windows.length > 1 && !quitState.quitting) {
      rememberClosedWindow(win);
      win.tabs.closeEvery();
      return;
    }
    if (shouldAskToClose()) {
      event.preventDefault();
      askToClose(() => win.shell.close());
      return;
    }
    // A hidden window still counts as open, and would keep the browser from
    // quitting with its last real one.
    tearPreview.destroy();
    // The first window's place is the one the next start opens at.
    if (!OFFLINE_MODE && prefs.get('rememberWindowBounds') && win === windows[0]) {
      try {
        saveWindowState({ ...win.shell.window.getNormalBounds(), maximized: win.shell.window.isMaximized() });
      } catch (err) { log(`could not remember the window: ${err.message}`); }
    }
  }

  function onWindowClosed(win) {
    const at = windows.indexOf(win);
    if (at !== -1) windows.splice(at, 1);
    // The window in use goes to whichever is in front now.
    if (shell === win.shell && windows.length) {
      const focused = BaseWindow.getFocusedWindow();
      useWindow(windows.find((w) => w.shell.window === focused) || windows[windows.length - 1]);
    }
    if (sessionStore) sessionStore.schedule(() => allTabs.all(), windowsInfo);
    publish();
  }

  /** The picture that follows a tab dragged out of the strip (tear-preview.js). */
  const tearPreview = new (require('./tear-preview').TearPreview)();

  /** The windows closed this run, newest last, for Ctrl+Shift+T. */
  const closedWindows = [];
  const CLOSED_WINDOWS_KEPT = 5;
  function rememberClosedWindow(win) {
    const front = win.tabs.activeTab();
    const kept = win.tabs.all().filter((t) => t.url && t.url !== 'about:blank' && t.url !== pages.NEW_TAB_URL);
    for (const t of win.tabs.all()) t.notClosedByUser = true;
    if (!kept.length) return;
    let bounds = null;
    try { bounds = { ...win.shell.window.getNormalBounds(), maximized: win.shell.window.isMaximized() }; } catch { /* gone */ }
    closedWindows.push({
      tabs: kept.map((t) => ({ url: t.url, title: t.title || '', pinned: t.pinned === true, spaceId: t.spaceId || null })),
      activeIndex: Math.max(0, kept.indexOf(front)),
      bounds,
      at: Date.now()
    });
    if (closedWindows.length > CLOSED_WINDOWS_KEPT) closedWindows.shift();
  }

  /**
   * A new window, in front: with one new tab, with `entries` (a closed or
   * saved window's tabs, asleep but the one in front), or holding `tab`, moved
   * there from the window it was in. Placed at `bounds`, or a step down and
   * right of the window in use - or, for a tab dragged out, under the pointer
   * at `at`. Never from a private window, which is one window by design.
   */
  function openWindow({ url = null, entries = null, activeIndex = 0, bounds = null, tab = null, at = null, show = true, color = null } = {}) {
    if (INCOGNITO || !makeTabs || !makeShell) return null;
    const id = ++windowSeq;
    const win = { id, tabs: makeTabs(id), shell: null, color: WINDOW_COLOURS.includes(color) ? color : null };
    let place = bounds ? fitToDisplay(bounds) : null;
    const from = shell && !shell.window.isDestroyed() ? shell.window : null;
    if (!place && from) {
      const b = from.getNormalBounds();
      place = { x: b.x + 32, y: b.y + 32, width: b.width, height: b.height };
    }
    if (at && place) place = { ...place, x: Math.round(at.x - (at.offsetX ?? 120)), y: Math.round(at.y - (at.offsetY ?? 20)) };
    makeShell(win, { bounds: place ? fitToDisplay(place) : null, held: !show });
    useWindow(win);
    if (tab) moveTabToWindow(tab, win);
    else if (entries && entries.length) {
      const made = entries.map((entry) => {
        const spaceId = spaces && entry.spaceId ? spaces.resolve(entry.spaceId) : undefined;
        const t = win.tabs.create({ url: entry.url, activate: false, realise: false, spaceId });
        t.title = entry.title || t.title;
        if (entry.pinned) win.tabs.setPinned(t.id, true);
        if (entry.groupId && tabGroups.get(entry.groupId)) t.groupId = entry.groupId;
        if (Number.isFinite(entry.lastActiveAt)) t.lastActiveAt = entry.lastActiveAt;
        return t;
      });
      const front = made[activeIndex] || made[0];
      win.tabs.activate(front.id).catch((err) => log(`window restore failed: ${err.message}`));
    } else {
      win.tabs.create({ url: url || newTabUrl(prefs) });
    }
    if (sessionStore) sessionStore.schedule(() => allTabs.all(), windowsInfo);
    publish();
    return win;
  }

  /**
   * A tab from its window into another, renderer, page and history intact -
   * at `index` in that window's strip, or at the end. A window left with no
   * tabs closes.
   */
  function moveTabToWindow(tab, to, { index = null, activate = true } = {}) {
    const from = winOf(tab);
    if (!from || !to || from === to || !to.shell || to.shell.window.isDestroyed()) return false;
    if (from.shell.inSplit(tab)) from.shell.setSplit(null);
    from.shell.detachTab(tab);
    from.tabs.release(tab.id);
    to.tabs.adopt(tab, { index, activate });
    if (activate) {
      useWindow(to);
      to.frontAt = Date.now();
      if (to.shell.window.isMinimized()) to.shell.window.restore();
      to.shell.window.focus();
    }
    if (!from.tabs.all().length) from.shell.close();
    if (sessionStore) sessionStore.schedule(() => allTabs.all(), windowsInfo);
    publish();
    return true;
  }

  /**
   * The browser window under a point on the screen, other than `except`:
   * where a tab dragged out of one window is dropped into another.
   */
  function windowAt(point, except = null) {
    // On Wayland no window knows where it is - each reports the place it was
    // asked for - so a drop cannot be matched to the window under it: a tab
    // dragged out there always gets a window of its own.
    if (WAYLAND) return null;
    // Where windows overlap, the one most recently in front is the one on top.
    for (const w of [...windows].sort((a, b) => (b.frontAt || 0) - (a.frontAt || 0))) {
      if (w === except || !w.shell || w.shell.window.isDestroyed() || w.shell.window.isMinimized()) continue;
      const b = w.shell.window.getBounds();
      if (point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height) return w;
    }
    return null;
  }

  /** Ask once, however many close attempts arrive while the dialog is up. */
  function askToClose(proceed) {
    if (quitState.asking || !shell || shell.window.isDestroyed()) return;
    quitState.asking = true;
    const count = allTabs.all().length;
    const several = windows.length > 1;
    ask(shell, {
      buttons: ['Close tabs', 'Cancel'],
      // Asked because the user just pressed close: Enter confirms it.
      focusId: 0,
      defaultId: 0,
      cancelId: 1,
      title: several ? 'Close windows?' : 'Close window?',
      message: several ? `Close ${windows.length} windows and their ${count} tabs?` : `Close the window and its ${count} tabs?`,
      detail: prefs.get('restoreTabs')
        ? 'They reopen the next time you start the browser.'
        : `${shortcuts.accelFor('reopen-closed-tab')} brings them back the next time you start the browser.`,
      checkboxLabel: 'Don\'t ask again'
    }).then(({ response, checkboxChecked }) => {
      quitState.asking = false;
      if (checkboxChecked) { prefs.set('confirmCloseTabs', false); publish(); }
      if (response !== 0) return;
      quitState.confirmed = true;
      proceed();
    }).catch((err) => {
      quitState.asking = false;
      log(`close prompt failed: ${err.message}`);
    });
  }

  // Pages must never be able to open a renderer with elevated privileges.
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
}

/* ------------------------------------------------------------------ */
/* Commands from the browser chrome                                    */
/* ------------------------------------------------------------------ */

let quittingForGood = false;
/** A private window gone this soon never got as far as showing itself. */
const PRIVATE_START_MS = 15_000;

/** The main window's shell, for code that runs outside the one that made it. */
let browserShell = null;

/**
 * Ask something in the browser's own sheet (BrowserShell.ask), with the same
 * spec and answer as `dialog.showMessageBox`. The system's box only when there
 * is no window left to draw in - a question must still be answerable then.
 */
function ask(shell, spec) {
  shell = shell || browserShell;
  if (shell && shell.window && !shell.window.isDestroyed()) return shell.ask(spec);
  return dialog.showMessageBox(spec);
}

/**
 * Asked before an extension is added, as Chrome does: its name and what it
 * may do. Synchronous, since nothing is written until it answers. Tests never
 * see a dialog; they read the last question asked instead.
 */
function confirmExtension({ name, warnings }) {
  confirmExtension.last = { name, warnings };
  if (OFFLINE_MODE) return true;
  const win = browserShell && browserShell.window && !browserShell.window.isDestroyed() ? browserShell.window : null;
  const spec = {
    type: 'question',
    message: `Add “${name}”?`,
    detail: warnings.length ? `It can:\n• ${warnings.join('\n• ')}` : 'It asks for no special access.',
    buttons: ['Cancel', 'Add extension'],
    defaultId: 1,
    cancelId: 0
  };
  return (win ? dialog.showMessageBoxSync(win, spec) : dialog.showMessageBoxSync(spec)) === 1;
}

/**
 * Start the private browser - or, with `warm`, one that connects Tor and keeps
 * its window back until Ctrl+Shift+N reaches it. A kept-ready one that ends,
 * because it was shown and then closed, is replaced by a new one while the
 * setting is on and this browser is not quitting.
 */
function startIncognito({ prefs, log, warm = false }) {
  return launchIncognito(log, bridges.torrcLines({
    mode: prefs.get('incognitoBridges'),
    custom: prefs.get('incognitoBridgeLines')
  }, torBundleDir()), {
    keepTorState: prefs.get('incognitoKeepTorState'),
    userData: app.getPath('userData'),
    warm,
    onExit: warm ? () => {
      if (quittingForGood || !prefs.get('incognitoKeepWarm')) return;
      setTimeout(() => startIncognito({ prefs, log, warm: true }), 3000).unref();
    } : null,
    // Asked for and gone with an error: without this, Ctrl+Shift+N did
    // nothing at all that anyone could see.
    //
    // Only a failure to start says it failed to start. The tripwire closes a
    // window in use with its own explanation (exit 70), and a private window
    // that ends later with an error had a window - saying it "couldn't open"
    // then would be false, and would bury the real reason under it.
    onFail: warm ? null : (code, ranMs, why = '') => {
      log('incognito', `private window exited with ${code} after ${ranMs} ms${why ? `: ${why.replace(/\n/g, ' | ')}` : ''}`);
      if (quittingForGood || code === 70) return;
      const early = ranMs < PRIVATE_START_MS;
      ask(null, {
        buttons: ['OK'],
        title: 'Private window',
        message: early ? 'The private window couldn’t open.' : 'The private window closed unexpectedly.',
        detail: (early ? 'It stopped before its window appeared. Try again in a moment.'
          : 'Nothing from it was kept. Open a new one with Ctrl+Shift+N.') + (why ? `\n\n${why}` : '')
      }).catch(() => {});
    }
  });
}

/**
 * Wire the command channel, and hand back the dispatcher behind it.
 *
 * Returned rather than kept private because two things issue commands now: the
 * browser's own renderers, over IPC, and the keyboard, which a *page* owns
 * while it has focus. Both must mean the same thing by 'new-tab', so there is
 * one switch and two ways in rather than a second copy for shortcuts.
 */
function wireCommands({ tabs, shell, windowOps = null, governor, prefs, publish, log, prewarm = null,
                       bookmarks = null, closedTabs = [], previousSession = { tabs: [] }, context = { model: null },
                       find = null, quitState = null, siteZoom = new SiteZoom(() => 1),
                       circuits = null, slowJs = null, sitePermissions = null, permissionAsks = null,
                       getDownloads = () => null, blocker = null, sitePrefs = null, spaces = null, siteStyles = null, tabGroups = new TabGroups(), getArchive = () => null, getReadingList = () => null, getWebApps = () => null,
                       passkeys = null, getExtensions = () => null, getCredentials = () => null, getVault = () => null }) {
  /** A site's style lost something: its open pages start again from what is saved. */
  const restyle = (host) => {
    for (const t of everyTab()) if (t.isLive && SitePrefs.hostOf(t.url) === host) t.wc.reload();
  };

  /** The tabs of the space in front: what the strip shows and the keyboard walks. */
  const spaceTabs = () => (spaces && !INCOGNITO ? tabs.all().filter((t) => t.spaceId === spaces.activeId) : tabs.all());

  /** A space must not be left with nothing in it while others have tabs. */
  const ensureSpaceHasTab = () => {
    if (!spaces || INCOGNITO || !tabs.all().length || spaceTabs().length) return;
    tabs.create({ url: newTabUrl(prefs), spaceId: spaces.activeId });
  };

  /** Go to a space: to the tab last shown there, or a new tab if it has none. */
  const switchSpace = (id) => {
    if (!spaces || INCOGNITO || !spaces.byId(id)) return;
    const mine = tabs.all().filter((t) => t.spaceId === id);
    const last = tabs.byId(spaces.lastTab.get(id));
    const target = last && last.spaceId === id ? last : mine[mine.length - 1];
    if (target) goTo(target.id);
    else {
      spaces.activate(id);
      tabs.create({ url: newTabUrl(prefs), spaceId: id });
    }
    publish();
  };

  /** Activate a tab, repaint, and say so if it failed. Used by four commands. */
  /** A tab's article in reader view, in the same tab; Back returns to the page. */
  const showInReader = (tab, { quiet = false } = {}) => {
    const from = tab.url;
    reader.extract(tab.wc).then((article) => {
      if (!article) { if (!quiet) toast('This page has no article to show in reader view'); return; }
      const token = readerStore.put(article, from);
      tab.rebuildFor(`${pages.READER_URL}?t=${token}`);
      tab.insecureReturn = from;
    }).catch((err) => log(`reader view failed: ${err.message}`));
  };

  /** Every tab in every window, for what is the browser's rather than a window's. */
  const everyTab = () => (windowOps ? windowOps.all.all() : tabs.all());

  // Dark websites decide again when the theme changes: a site with a dark
  // design of its own turns dark with it, and darkened it would turn light.
  let darkRecheck = null;
  const recheckDark = () => {
    if (INCOGNITO || !prefs || prefs.get('darkWebsites') !== true) return;
    clearTimeout(darkRecheck);
    darkRecheck = setTimeout(() => { for (const tab of everyTab()) darkPages.recheck(tab, prefs, sitePrefs); }, 300);
  };
  nativeTheme.on('updated', recheckDark);
  /** A tab by id in this window, or failing that in any. */
  const tabAnywhere = (id) => tabs.byId(id) || (windowOps ? windowOps.all.byId(id) : null);

  // A tab in another window - picked in tab search, or from the new tab page's
  // list - brings its window to the front.
  const goTo = (id) => {
    const there = !tabs.byId(id) && windowOps ? windowOps.of(windowOps.all.byId(id)) : null;
    if (there) {
      if (there.shell.window.isMinimized()) there.shell.window.restore();
      there.shell.window.focus();
      return there.tabs.activate(id).then(publish).catch((err) => log(`activate failed: ${err.message}`));
    }
    return tabs.activate(id)
      .then(publish)
      .catch((err) => log(`activate failed: ${err.message}`));
  };

  /**
   * Close a tab once its page has agreed to go.
   *
   * The page runs its beforeunload; if it objects, `will-prevent-unload`
   * asks the user, and "Stay" keeps the tab. A page that never answers - hung
   * on a script - is closed anyway after a moment, since a close button that
   * does nothing is worse than the work it might lose.
   */
  const closeAfterUnload = (tab, then = () => {}) => {
    if (tab.closing) return;
    const wc = tab.wc;
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      if (!tab.closing) return;
      tab.closing = null;
      if (!tabs.all().includes(tab)) return;
      tabs.close(tab.id);
      if (tabs.all().length === 0) lastTabClosed();
      else { ensureSpaceHasTab(); then(); }
      publish();
    };
    tab.closing = {
      // "Stay": the page keeps its tab.
      stayed: () => {
        clearTimeout(timer);
        wc.removeListener('destroyed', finish);
        tab.closing = null;
      }
    };
    wc.once('destroyed', finish);
    timer = setTimeout(finish, 1500);
    wc.close({ waitForBeforeUnload: true });
  };

  /*
   * Toasts (window.js, showToast): one at a time, a new one replacing the last.
   * What a toast's button does waits here, keyed by the toast's id, until the
   * button is pressed or the toast goes.
   */
  let toastSeq = 0;
  let toastAction = null;
  const toast = (text, action = null, run = null, ms = undefined) => {
    if (!shell || typeof shell.showToast !== 'function') return;
    const id = `toast-${++toastSeq}`;
    toastAction = run ? { id, run } : null;
    shell.showToast({ id, text, action: run ? action : null, ms });
  };

  /** Put the last closed tab back where it was. */
  const reopenClosed = () => {
    // A window closed more recently than any tab: the whole window back.
    const lastWindow = windowOps && windowOps.closed[windowOps.closed.length - 1];
    if (lastWindow && lastWindow.at >= (closedTabs[closedTabs.length - 1]?.at || 0)) {
      windowOps.closed.pop();
      const win = windowOps.open({ entries: lastWindow.tabs, activeIndex: lastWindow.activeIndex, bounds: lastWindow.bounds });
      return win ? win.tabs.activeTab() : null;
    }
    // Nothing closed this run yet: the last run's tabs, all of them, once.
    if (!closedTabs.length && previousSession.tabs.length) {
      const entries = previousSession.tabs.splice(0);
      let first = null;
      for (const entry of entries) {
        const spaceId = spaces && !INCOGNITO && entry.spaceId ? spaces.resolve(entry.spaceId) : undefined;
        const tab = tabs.create({ url: entry.url, activate: false, realise: false, spaceId });
        tab.title = entry.title || tab.title;
        if (entry.pinned && typeof tabs.setPinned === 'function') tabs.setPinned(tab.id, true);
        first = first || tab;
      }
      if (first) tabs.activate(first.id).catch((err) => log(`reopen failed: ${err.message}`));
      return first;
    }
    const last = closedTabs.pop();
    if (!last) return null;
    const index = Number.isInteger(last.index) ? Math.min(last.index, tabs.all().length) : null;
    // Back in the space it was closed from - its own cookies, if it had them.
    const spaceId = spaces && !INCOGNITO && last.spaceId ? spaces.resolve(last.spaceId) : undefined;
    const tab = tabs.create({ url: last.url, index, spaceId });
    if (last.pinned && typeof tabs.setPinned === 'function') tabs.setPinned(tab.id, true);
    return tab;
  };

  /**
   * Offer Undo for tabs just closed - only for the ones that were remembered
   * (an untouched new tab is not), and only while the window has tabs left.
   */
  const offerUndoClose = (remembered) => {
    remembered = Math.min(remembered, closedTabs.length);
    if (remembered <= 0 || tabs.all().length === 0 || !prefs.get('closedTabToast')) return;
    toast(remembered === 1 ? 'Tab closed' : `Closed ${remembered} tabs`, 'Undo', () => {
      for (let i = 0; i < remembered; i++) reopenClosed();
      publish();
    });
  };

  /** The strip just emptied: close the window, or keep it with a new tab. */
  const lastTabClosed = () => {
    // One of several windows goes with its last tab, whatever the setting:
    // the browser is still open in the others.
    if (prefs.get('lastTabCloses') === 'new-tab' && !(windowOps && windowOps.count() > 1)) tabs.create({ url: newTabUrl(prefs) });
    else shell.close();
  };

  // Commands that change nothing the state broadcast carries. Each is sent as
  // the pointer moves, and repainting every view in the browser for each one
  // would cost more than the command itself.
  const UNPUBLISHED = new Set(['tear-preview', 'suggest-hover', 'suggest-select', 'suggest-size', 'prefetch-tab',
    'passkey-pick', 'passkey-other', 'passkey-close', 'passkey-size', 'passkey-passcode']);

  const runCommand = (command, payload, sender = null) => {
    if (INCOGNITO && INCOGNITO_REFUSED.has(command)) return undefined;
    const active = tabs.activeTab();

    switch (command) {
      case 'new-tab':
        tabs.create({ url: payload?.url || newTabUrl(prefs) });
        break;

      // Windows: another one, this one closed, a tab sent to a window.
      case 'new-window':
        if (windowOps) windowOps.open({ url: payload?.url || null });
        break;

      case 'close-window':
        shell.close();
        break;

      case 'move-tab-to-new-window': {
        const tab = tabAnywhere(payload?.id) || active;
        // A window's only tab is already in a window of its own.
        if (!tab || !windowOps || windowOps.of(tab).tabs.all().length < 2) break;
        windowOps.open({ tab });
        break;
      }

      case 'move-tab-to-window': {
        const tab = tabAnywhere(payload?.id);
        const to = windowOps && windowOps.count() > 1 ? windowOps.all.all().find((t) => t.windowId === payload?.windowId) : null;
        if (tab && to) windowOps.moveTab(tab, windowOps.of(to));
        break;
      }

      /*
       * A tab dragged out of the strip and let go at a point on the screen:
       * into the window there, at the end of its strip; or a window of its
       * own, opened with the tab where the pointer is. A window's only tab
       * takes its window along instead - the window is moved there.
       */
      // Its picture, following the pointer while it is out of the strip.
      case 'tear-preview': {
        const tab = tabAnywhere(payload?.id);
        const point = { x: Number(payload?.screenX), y: Number(payload?.screenY) };
        // Not on Wayland, where a window cannot be put under the pointer: it
        // would stand wherever the desktop chose, away from the drag.
        if (!windowOps || WAYLAND) break;
        if (!tab || payload?.hide || !Number.isFinite(point.x) || !Number.isFinite(point.y)) windowOps.preview.hide();
        else {
          // The title bar the strip drew, once per drag: a PNG and nothing else.
          const card = typeof payload?.card === 'string' && payload.card.length < 2_000_000 &&
            payload.card.startsWith('data:image/png;base64,') ? payload.card : null;
          windowOps.preview.show(tab, point, { card, scale: Number(payload?.scale) || 1 })
            .catch((err) => log(`tear preview: ${err.message}`));
        }
        break;
      }

      case 'tear-tab': {
        if (windowOps) windowOps.preview.hide();
        const tab = tabAnywhere(payload?.id);
        const point = { x: Math.round(Number(payload?.screenX)), y: Math.round(Number(payload?.screenY)) };
        if (!tab || !windowOps || !Number.isFinite(point.x) || !Number.isFinite(point.y)) break;
        const grab = { offsetX: Math.max(0, Math.round(Number(payload?.offsetX) || 0)), offsetY: Math.max(0, Math.round(Number(payload?.offsetY) || 0)) };
        const home = windowOps.of(tab);
        const into = windowOps.at(point, home);
        // Anywhere but on another window's tabs: a window of its own, as many
        // as are wanted. A drop anywhere over another window used to join it,
        // and windows open nearly as big as the screen, so a third one could
        // hardly be made: every drop landed on one of the first two.
        const alone = () => {
          if (home.tabs.all().length < 2) {
            const win = home.shell.window;
            // Wayland moves windows itself; asking does nothing there.
            if (WAYLAND || win.isMaximized() || win.isFullScreen()) return;
            win.setPosition(point.x - grab.offsetX, point.y - grab.offsetY);
            return;
          }
          windowOps.open({ tab, at: { ...point, ...grab } });
        };
        if (!into) { alone(); break; }
        // On its tabs: into that window's strip where it was let go, between
        // the tabs it was dropped between.
        into.shell.overStrip(point).then(async (over) => {
          if (!over) { alone(); return; }
          const beforeId = await into.shell.dropBefore(point);
          const at = beforeId == null ? -1 : into.tabs.all().findIndex((t) => t.id === beforeId);
          windowOps.moveTab(tab, into, { index: at === -1 ? null : at });
        }).catch((err) => log(`tab drop failed: ${err.message}`));
        break;
      }

      case 'tor-retry':
        if (tor) tor.restart();
        break;

      // A different exit for the tab in front - the thing to try when a site
      // blocks one exit, or a page is slow on one circuit. The tab reloads on
      // the new circuit; the pages it opened share its partition and move too.
      case 'new-circuit': {
        if (!circuits || !active) break;
        circuits.newCircuit(active.session).then(() => { if (active.isLive) active.wc.reload(); });
        break;
      }

      // Everything forgotten at once: every tab closed, every partition's
      // cookies, storage and cache cleared, every connection dropped, and Tor
      // told to build new circuits for everything after. One fresh tab is
      // opened first, because closing the last tab closes the window.
      case 'panic':
        panic('panic key');
        break;

      // The address bar's list: the highlight moved, it was dismissed, or a row
      // was taken - by the keyboard in the bar, or by a press in the list.
      case 'suggest-select': {
        const index = Number(payload?.index ?? -1);
        shell.selectSuggestion(index);
        // A sleeping tab highlighted in tab search starts waking before Enter,
        // as one hovered in the strip does; the speculation lapses if the
        // choice moves on (TabManager#speculate).
        const item = (shell.suggestItems || [])[index];
        if (item && item.kind === 'tab' && prefs.get('hoverPrefetch') !== false) tabs.speculate(item.tabId);
        break;
      }
      case 'suggest-hide':
        shell.hideSuggestions();
        break;
      case 'suggest-size':
        shell.sizeSuggestions(Number(payload?.height));
        break;
      // The pointer moved onto a row: it is the selection now, for Enter too.
      case 'suggest-hover': {
        const index = Number(payload?.index);
        if (!Number.isInteger(index) || index < 0) break;
        shell.suggestSelected = index;
        shell.toSuggestOwner('suggest-hover', { index });
        break;
      }

      case 'suggest-pick': {
        const item = (shell.suggestItems || [])[Number(payload?.index)];
        shell.hideSuggestions();
        shell.toSuggestOwner('suggest-done');
        if (!item) break;
        if (item.kind === 'tab') {
          if (tabs.byId(item.tabId)) goTo(item.tabId);
          break;
        }
        // An archived tab, opened again in its space.
        if (item.kind === 'archived') {
          const entry = getArchive() && getArchive().take(item.archiveIndex);
          if (entry) {
            const tab = tabs.create({ url: entry.url, spaceId: spaces ? spaces.resolve(entry.spaceId) : undefined });
            tab.title = entry.title || tab.title;
          }
          break;
        }
        // A command from the bar: looked up again here by its place in the
        // list, so what runs is the browser's own entry, never the page's.
        if (item.kind === 'command') {
          const entry = commandList({ incognito: INCOGNITO, hasTab: Boolean(active), labs: (key) => prefs.get(key) === true })[item.commandIndex];
          if (!entry) break;
          const forTab = ['close-other-tabs', 'duplicate-tab', 'pin-tab', 'mute-tab', 'move-tab-to-new-window'].includes(entry.command);
          runCommand(entry.command, forTab && active ? { id: active.id } : entry.payload);
          break;
        }
        // An answer is copied, and says so; the bar keeps what was typed.
        if (item.kind === 'answer') {
          if (typeof item.copy === 'string') {
            clipboard.writeText(item.copy);
            runCommand.toast(`Copied ${item.copy}`);
          }
          break;
        }
        // The go row is exactly what was typed, and goes as typed, so it gets
        // the same retry over http that Enter on the same text does.
        const url = item.kind === 'search'
          ? normaliseUrl(item.title, prefs.searchTemplate(), { search: true })
          : item.kind === 'go' ? item.url : normaliseUrl(item.url, prefs.searchTemplate());
        if (!url) break;
        // A middle-click opens it as a link would: behind the page, beside it.
        // A new tab has no retry over http, so it gets the full address.
        if (payload?.newTab) openLinkTab(tabs, prefs, active, normaliseUrl(url, prefs.searchTemplate()));
        else runCommand('navigate', { url });
        break;
      }

      case 'dismiss-slow-js':
        if (slowJs) slowJs.dismiss();
        break;

      // The onion address the tab's site offered, opened in the same tab.
      // Taken from what the site sent, never from the renderer's payload.
      // Protected video, handed to a browser that can play it. The address is
      // the tab's own, never the renderer's payload, and only http(s).
      case 'open-drm-elsewhere': {
        if (INCOGNITO || !active || !active.isLive || !active.drmNeeded) break;
        const url = active.wc.getURL();
        if (/^https?:\/\//i.test(url)) openInOtherBrowser(url, log);
        break;
      }

      case 'open-onion': {
        if (!INCOGNITO || !active || !active.isLive) break;
        const onion = policy.onionFor(active.wc.id);
        if (onion) active.wc.loadURL(onion).catch(() => {});
        break;
      }

      case 'new-identity': {
        if (!INCOGNITO) break;
        const old = tabs.all().slice();
        tabs.create({ url: newTabUrl(prefs) });
        for (const tab of old.reverse()) tabs.close(tab.id);
        closedTabs.length = 0;
        for (const ses of incognitoSessions) {
          ses.clearStorageData().catch(() => {});
          ses.clearCache().catch(() => {});
          try { ses.closeAllConnections(); } catch { /* older Electron */ }
        }
        if (tor) tor.newIdentity().catch((err) => log('tor', `new identity: ${err.message}`));
        break;
      }

      // The one way to load a page over plain HTTP in a private window: the
      // explanation page's own button, for that host, until the window closes.
      // Only that page may send it - anything else asking is refused.
      case 'allow-http': {
        if (!sender || pages.pageName(sender.getURL()) !== 'insecure') break;
        const url = String(payload?.url || '');
        // The ordinary browser's HTTPS-first, in strict mode: until restart.
        const allowed = INCOGNITO ? policy.allowHttp(url) : Boolean(HttpsFirst.current && HttpsFirst.current.allow(url));
        if (!allowed) break;
        const tab = tabs.all().find((t) => t.isLive && t.wc === sender) || active;
        // A website never goes into the renderer built for our page.
        if (tab && tab.isLive) tab.rebuildFor(url);
        break;
      }

      // "Open the site anyway", from the warning page's Details: this host,
      // until restart. Only that page may ask.
      case 'allow-danger': {
        if (!sender || pages.pageName(sender.getURL()) !== 'danger' || !Threats.current) break;
        const url = String(payload?.url || '');
        if (!/^https?:/i.test(url) || !Threats.current.allow(url)) break;
        const tab = tabs.all().find((t) => t.isLive && t.wc === sender) || active;
        if (tab && tab.isLive) tab.rebuildFor(url);
        break;
      }

      case 'new-incognito-window':
        // From inside incognito this is simply another private tab.
        if (INCOGNITO) tabs.create({ url: newTabUrl(prefs) });
        else startIncognito({ prefs, log });
        break;

      case 'close-tab': {
        // A page with work it has not saved gets its say first - its own
        // beforeunload, which the browser asks about as "Leave this page?".
        // Only a page that can answer: a frozen, discarded or crashed one
        // would never reply, and our own pages have nothing to lose.
        const tab = tabs.byId(payload?.id ?? tabs.activeId);
        if (!tab) break;
        const before = closedTabs.remembered || 0;
        const since = () => (closedTabs.remembered || 0) - before;
        if (tab.isLive && !tab.crashed && !tab.internal && !isStopped(tab.tier)) {
          closeAfterUnload(tab, () => offerUndoClose(since()));
          break;
        }
        tabs.close(tab.id);
        ensureSpaceHasTab();
        if (tabs.all().length) offerUndoClose(since());
        // Closing the last tab closes the browser, the way every other browser
        // behaves. An empty window with a tab strip holding nothing is a state
        // with no way forward except opening a tab or closing the window, so
        // offering it is offering a dead end.
        //
        // The window is closed rather than the app quit directly: the
        // `window-all-closed` handler already owns quitting, and `before-quit`
        // does real work - session state is written there - which a quit from
        // here would be racing.
        //
        // Unless the user asked to keep the window, in which case the dead end
        // becomes a fresh tab instead.
        if (tabs.all().length === 0) lastTabClosed();
        break;
      }

      case 'activate-tab':
        goTo(payload?.id);
        break;

      case 'prefetch-tab':
        // Pointer resting on a tab. Deliberately not followed by publish(): a
        // speculation is not a state change the user asked for, and repainting
        // the chrome for every tab the pointer pauses on would cost more than
        // the head start is worth.
        if (prefs.get('hoverPrefetch') !== false) tabs.speculate(payload?.id);
        break;

      case 'navigate': {
        // `yt cats` from the address bar: the site's own search, not the engine's.
        const shortcut = resolveShortcut(payload?.url, prefs.get('siteShortcuts'));
        const target = shortcut ? shortcut.url : normaliseUrl(payload?.url, prefs.searchTemplate());
        if (!target) break;

        // One of our own pages always goes through the page opener, never into
        // whatever tab happens to be in front.
        //
        // The preload is fixed when a renderer is built, so a tab realised on a
        // website has the page probe and not the command bridge. Loading
        // Settings into it produced a page with no `window.debrowser` at all:
        // settings.js throws on its first call and the page renders dead. The
        // opener focuses the existing Settings tab or makes a new one, which is
        // both correct and what the user meant.
        if (pages.isInternal(target)) {
          // The private window's own pages mean nothing here - the plain-HTTP
          // explanation's buttons did nothing, the self-check checked nothing -
          // so the ordinary browser shows the page that says what private
          // windows are, instead.
          const privateOnly = ['insecure', 'fingerprint', 'blank'].includes(pages.pageName(target));
          // Pages of their own in other browsers, sections of Settings here.
          const section = /^(bookmarks|extensions)$/.exec(pages.pageName(target));
          openInternalPage(tabs, !INCOGNITO && privateOnly ? pages.TOR_URL
            : section ? `${pages.SETTINGS_URL}#${section[0]}` : target);
          break;
        }

        const tab = payload?.id ? tabs.byId(payload.id) : active;
        if (!tab) break;
        // https was a guess - the user typed no scheme - so a site that turns
        // out not to speak it is tried again over http rather than left as an
        // error page. Never in a private window, which has its own rule: the
        // plain version is only loaded after the user is told what it costs.
        const fallback = !INCOGNITO && classifyAddress(payload?.url) === 'host' ? target : null;
        // No renderer: the new one loads the address itself (Tab#realise).
        if (!tab.isLive) {
          tab.httpFallback = fallback;
          tab.realise({ navigateTo: target });
          break;
        }
        // A renderer built for one of our pages never carries a website.
        // Before `url` changes: the rebuild remembers the page it left, to go
        // back to if the site never commits (a download link, or Esc).
        if (tab.realisedInternal) {
          tab.rebuildFor(target);
          tab.httpFallback = fallback;
          break;
        }
        tab.url = target;
        tab.httpFallback = fallback;
        tab.wc.loadURL(target).catch((err) => log(`navigate failed: ${err.message}`));
        break;
      }

      case 'back':
        if (active?.isLive && active.wc.navigationHistory.canGoBack()) active.goInHistory(-1);
        // The plain-HTTP question has a renderer of its own and so no history:
        // back is the page the tab showed before it.
        else if (active?.isLive && ['insecure', 'danger', 'reader'].includes(pages.pageName(active.url)) && active.insecureReturn) {
          active.rebuildFor(active.insecureReturn);
        }
        break;

      case 'forward':
        if (active?.isLive && active.wc.navigationHistory.canGoForward()) active.goInHistory(1);
        break;

      // The notice over a toolbar that kept crashing (window.js, setChromeDown).
      case 'revive-chrome':
        shell.setChromeDown(false);
        break;
      case 'reload':
        if (active?.isLive) active.wc.reload();
        else if (active && !active.crashed) active.realise();   // unloaded: reloading is building it
        break;

      case 'stop':
        if (active?.isLive) active.wc.stop();
        break;

      // A reload that ignores the cache, which is the reason anyone presses
      // Ctrl+Shift+R rather than Ctrl+R.
      case 'reload-hard':
        if (active?.isLive) active.wc.reloadIgnoringCache();
        break;

      // Reader view: the article, in the same tab; Back returns to the page.
      // From the reader page itself, it is the way back.
      case 'reader-view': {
        if (!active || !active.isLive) break;
        if (pages.pageName(active.url) === 'reader') {
          if (active.insecureReturn) active.rebuildFor(active.insecureReturn);
          break;
        }
        showInReader(active);
        break;
      }

      /*
       * The reading list (data/reading-list.js): saved from a tab's menu, the
       * page's menu or the command bar, listed from the app menu, and opened
       * in reader view. None of it in a private window.
       */
      case 'save-for-later': {
        const list = getReadingList();
        const tab = (payload?.id != null && tabs.byId(payload.id)) || active;
        if (!list) { toast('A private window keeps no reading list'); break; }
        if (!tab || !/^https?:/i.test(tab.url || '')) { toast('Only web pages can be saved for later'); break; }
        list.add(tab.url, tab.title);
        toast('Saved for later · it’s in Reading list, in the menu');
        break;
      }

      case 'open-reading-list': {
        const list = getReadingList();
        if (!list) break;
        // Hung under the menu button, which only the chrome can measure.
        const right = Number(payload?.right);
        if (!(Number.isFinite(right) && right > 0)) { shell.toChrome('open-reading-list'); break; }
        const label = (e) => e.title || e.url.replace(/^https?:\/\/(www\.)?/i, '');
        const unread = list.unread.slice(0, 15);
        const read = list.read.slice(0, 5);
        const here = active && /^https?:/i.test(active.url || '') && !list.has(active.url);
        const items = [
          ...(unread.length ? unread.map((e) => ({ id: 'open-reading-item', label: label(e), icon: 'notes', payload: { url: e.url } }))
            : [{ id: 'open-reading-list', label: 'Nothing saved to read yet', enabled: false, payload: {} }]),
          ...(read.length ? [{ kind: 'separator' },
            ...read.map((e) => ({ id: 'open-reading-item', label: label(e), icon: 'notes', accel: 'Read', payload: { url: e.url } }))] : []),
          ...(here || read.length ? [{ kind: 'separator' }] : []),
          ...(here ? [{ id: 'save-for-later', label: 'Save this page for later', icon: 'plus', payload: {} }] : []),
          ...(read.length ? [{ id: 'clear-read-later', label: 'Clear pages you’ve read', icon: 'close', payload: {} }] : [])
        ];
        context.model = { items, params: {} };
        shell.openSheet('context', { x: Math.round(Number(payload?.x) || right), y: Math.round(Number(payload?.y) || 0), right });
        break;
      }

      // Only what is on the list opens from here: the address comes back from
      // the menu, and is looked up rather than trusted.
      case 'open-reading-item': {
        const list = getReadingList();
        const url = typeof payload?.url === 'string' ? payload.url : '';
        if (!list || !list.has(url)) break;
        list.markRead(url);
        const tab = tabs.create({ url, spaceId: active?.spaceId });
        publish();
        // In reader view once it has loaded, wherever it redirected to; a page
        // with no article stays as it is.
        const started = Date.now();
        const wait = setInterval(() => {
          if (tab.closed || Date.now() - started > 20_000) { clearInterval(wait); return; }
          if (!tab.isLive) return;
          clearInterval(wait);
          const wc = tab.wc;
          const ready = () => { if (!tab.closed && tab.wc === wc && /^https?:/i.test(wc.getURL())) showInReader(tab, { quiet: true }); };
          if (!wc.isLoading() && /^https?:/i.test(wc.getURL())) ready();
          else wc.once('did-finish-load', ready);
        }, 100);
        break;
      }

      case 'clear-read-later': {
        const list = getReadingList();
        if (list) list.clearRead();
        break;
      }

      /*
       * Spaces (spaces.js). Every one is refused in a private window, which
       * has a single space and remembers nothing.
       */
      case 'switch-space':
        switchSpace(String(payload?.id || ''));
        break;

      // Ctrl+Alt+PageDown / PageUp: the next or previous space, round.
      case 'cycle-space': {
        if (!spaces || INCOGNITO || spaces.list.length < 2) break;
        const at = spaces.list.findIndex((sp) => sp.id === spaces.activeId);
        const delta = Number(payload?.delta) || 1;
        switchSpace(spaces.list[((at + delta) % spaces.list.length + spaces.list.length) % spaces.list.length].id);
        break;
      }

      case 'new-space': {
        if (!spaces || INCOGNITO) break;
        const made = spaces.create({ name: payload?.name, color: payload?.color, container: payload?.container === true });
        if (made) switchSpace(made.id);
        break;
      }

      case 'edit-space':
        if (spaces && !INCOGNITO && spaces.update(String(payload?.id || ''), { name: payload?.name, color: payload?.color })) publish();
        break;

      // Its tabs go to Home - reloaded there if the space kept its own
      // cookies, since a tab cannot change partition - and it is gone.
      case 'delete-space': {
        const id = String(payload?.id || '');
        if (!spaces || INCOGNITO || id === 'home' || !spaces.byId(id)) break;
        const container = spaces.byId(id).container;
        for (const t of tabs.all().filter((x) => x.spaceId === id)) {
          if (container) {
            tabs.create({ url: t.url, activate: false, realise: false, spaceId: 'home' });
            t.notClosedByUser = true;
            tabs.close(t.id);
          } else t.spaceId = 'home';
        }
        const wasActive = spaces.activeId === id;
        spaces.remove(id);
        if (wasActive) switchSpace('home');
        publish();
        break;
      }

      // A tab to another space. Between two spaces that share cookies it
      // simply moves; into or out of a container it is opened again there.
      case 'move-tab-to-space': {
        const tab = tabs.byId(payload?.id);
        const to = String(payload?.spaceId || '');
        if (!spaces || INCOGNITO || !tab || !spaces.byId(to) || tab.spaceId === to) break;
        tab.groupId = null;
        const wasActive = tab === tabs.activeTab();
        const from = tab.spaceId;
        if (spaces.partitionFor(to) === spaces.partitionFor(tab.spaceId)) tab.spaceId = to;
        else {
          tabs.create({ url: tab.url, activate: false, realise: false, spaceId: to });
          tab.notClosedByUser = true;
          tabs.close(tab.id);
        }
        // The tab in front left this space: another of its tabs comes forward,
        // rather than the moved one staying on screen unlisted.
        if (wasActive && tabs.byId(tab.id)) {
          const stay = tabs.all().filter((t) => t.spaceId === from && t !== tab).pop();
          if (stay) goTo(stay.id);
        }
        ensureSpaceHasTab();
        publish();
        break;
      }

      // The space button: every space, to switch to, and making a new one.
      case 'space-menu': {
        if (!spaces || INCOGNITO) break;
        context.model = {
          params: {},
          items: [
            ...spaces.list.map((sp) => ({
              id: 'switch-space', label: sp.name, swatch: sp.color, checked: sp.id === spaces.activeId,
              accel: sp.container ? 'Own cookies' : '', payload: { id: sp.id }
            })),
            { kind: 'separator' },
            { id: 'new-space', label: 'New space', icon: 'plus', payload: {} },
            { id: 'new-space', label: 'New space with its own cookies', icon: 'shield', payload: { container: true } },
            { id: 'open-settings', label: 'Edit spaces…', icon: 'gear', payload: { section: 'spaces' } }
          ]
        };
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: x });
        break;
      }

      /*
       * Site styles (site-styles.js): hiding things on a site, and the site's
       * own style sheet. Each change reaches every open page of that site.
       */
      case 'hide-element': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!siteStyles || !host || !active.isLive) break;
        siteStyles.pick(active).then((selector) => {
          if (!selector) return;
          // Hidden only once it is saved: a selector the store refuses (too
          // long, an odd character) used to vanish now and come back on the
          // next load, after a toast said it was hidden.
          if (!siteStyles.hide(host, selector)) {
            toast('That part of the page can’t be hidden for good - try a larger area around it');
            return;
          }
          for (const t of everyTab()) if (t.isLive && SitePrefs.hostOf(t.url) === host) siteStyles.add(t, selector);
          toast('Hidden on this site', 'Undo', () => {
            sitePrefs.set(host, 'hide', (sitePrefs.get(host, 'hide') || []).filter((sel) => sel !== selector));
            restyle(host);
          });
        });
        break;
      }

      case 'show-hidden': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!siteStyles || !host) break;
        sitePrefs.set(host, 'hide', null);
        restyle(host);
        break;
      }

      case 'open-site-style': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!siteStyles || !host) break;
        openInternalPage(tabs, `${pages.STYLE_URL}?host=${encodeURIComponent(host)}`);
        publish();
        break;
      }

      // From the style page: the host is its own address's, checked here.
      case 'site-style-set': {
        const host = String(payload?.host || '');
        if (!siteStyles || !/^[a-z0-9.-]{1,253}$/i.test(host)) break;
        const css = String(payload?.css || '').slice(0, 20000);
        sitePrefs.set(host, 'css', css.trim() ? css : null);
        restyle(host);
        break;
      }

      // Peek (window.js): kept as a tab beside the one it came from, or put away.
      case 'peek-promote': {
        const url = shell.peekUrl();
        shell.closePeek();
        if (url && /^https?:/i.test(url)) {
          tabs.create({ url, index: active ? tabs.all().indexOf(active) + 1 : null, spaceId: active?.spaceId });
        }
        break;
      }

      case 'peek-close':
        shell.closePeek();
        break;

      // The passkey list (passkeys.html): an account, Windows' own dialog,
      // dismissed, or how tall it drew.
      case 'passkey-pick':
        if (passkeys && typeof payload?.id === 'string') passkeys.pick(payload.id);
        break;
      case 'passkey-other':
        if (passkeys) passkeys.other();
        break;
      case 'passkey-close':
        if (passkeys) passkeys.dismiss({ escaped: true });
        break;
      case 'passkey-size':
        shell.sizePasskeys(Number(payload?.height));
        break;
      case 'passkey-passcode':
        if (passkeys && typeof payload?.passcode === 'string') passkeys.passcode(payload.passcode.slice(0, 256));
        break;

      // The quick window (a Lab): kept as a tab in the main window, or closed.
      case 'quick-promote': {
        const url = shell.quickUrl();
        const spaceId = shell.quick?.spaceId;
        shell.closeQuick();
        if (url && /^https?:/i.test(url)) {
          tabs.create({ url, spaceId: spaces && spaces.byId(spaceId) ? spaceId : undefined });
          if (!shell.window.isDestroyed()) {
            if (shell.window.isMinimized()) shell.window.restore();
            shell.window.focus();
          }
        }
        break;
      }

      case 'quick-close':
        shell.closeQuick();
        break;

      // From the link's context menu.
      case 'peek-link':
        if (INCOGNITO || !active) break;
        if (/^https?:/i.test(String(payload?.url || ''))) shell.openPeek(payload.url, active.session);
        break;

      /*
       * Split view: two tabs of the same space side by side.
       */
      case 'split-with-tab': {
        const other = tabs.byId(payload?.id);
        if (!active || !other || other === active || other.spaceId !== active.spaceId) break;
        shell.setSplit({ left: active.id, right: other.id });
        showSplitFor(tabs, shell, active);
        publish();
        break;
      }

      // A new tab beside the one in front, with the address bar ready.
      case 'split-new': {
        if (!active) break;
        const beside = tabs.create({ url: newTabUrl(prefs), activate: false, realise: true, spaceId: active.spaceId,
          index: tabs.all().indexOf(active) + 1 });
        shell.setSplit({ left: active.id, right: beside.id });
        goTo(beside.id);
        break;
      }

      case 'unsplit':
        if (!shell.split) break;
        shell.setSplit(null);
        for (const t of tabs.all()) if (t.visible && t !== active) t.setVisible(false);
        publish();
        break;

      case 'split-swap':
        if (shell.split) shell.setSplit({ left: shell.split.right, right: shell.split.left, ratio: 1 - shell.split.ratio });
        break;

      // From the divider (divider.js): follow the pointer, or share evenly.
      case 'split-drag':
        shell.dragSplit();
        break;

      case 'split-even':
        if (shell.split) shell.setSplit({ ...shell.split, ratio: 0.5 });
        break;

      // The edge between a page and its docked inspector, the same way.
      case 'devtools-drag':
        shell.dragDevTools();
        break;
      case 'devtools-drag-end':
        prefs.set('devToolsShare', Math.round(shell.devToolsShare * 1000) / 1000);
        break;
      case 'devtools-even':
        shell.devToolsShare = SCHEMA.devToolsShare.def;
        prefs.set('devToolsShare', shell.devToolsShare);
        shell.layout();
        break;

      // Ctrl+K: the address bar as a command bar.
      case 'command-bar':
        shell.bringSidebarOut();
        shell.focusChrome();
        shell.toChrome('focus-address', { text: '> ' });
        break;

      // Put every tab but the one in front to sleep, from the command bar.
      // The toolbar's puzzle button: each extension, its popup a click away;
      // the store page in front, if it is one, to add; and the list in Settings.
      case 'extensions-menu': {
        const ext = getExtensions();
        if (!ext || prefs.get('extensions') !== true) break;
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        const right = Math.round(Number(payload?.right) || x);
        const anchor = { x, y, right };
        const here = tabs.activeTab();
        const store = here && storeTarget(here.url);
        // Its badge beside its name - uBlock's blocked count, a mail checker's unread.
        const label = (e) => (ext.badges?.get(e.id) ? `${e.name}  ·  ${ext.badges.get(e.id)}` : e.name);
        const items = ext.list().filter((e) => ext.settingsOf(e.id).enabled).map((e) => (shell.extPanel && shell.extPanel.extId === e.id && shell.extPanelShown()
          // Its side panel is open here: the same place closes it.
          ? { id: 'close-extension-panel', label: `Close ${e.name}`, icon: 'close', payload: { id: e.id } }
          : e.popup
          ? { id: 'open-extension-popup', label: label(e), icon: 'puzzle', image: ext.iconData(e.id), payload: { id: e.id, ...anchor } }
          : { id: 'click-extension', label: label(e), icon: 'puzzle', image: ext.iconData(e.id), payload: { id: e.id } }));
        if (store) items.unshift({ id: 'add-extension-from-page', label: 'Add this extension to Debrowser', icon: 'plus', payload: {} },
          ...(items.length ? [{ kind: 'separator' }] : []));
        items.push({ kind: 'separator' }, { id: 'open-settings', label: 'Manage extensions', icon: 'gear', payload: { section: 'extensions' } });
        context.model = { items, params: {} };
        shell.openSheet('context', anchor);
        break;
      }

      // An extension's popup, in a small window under the button, as Chrome
      // draws it - Electron runs the page but has nowhere to show it. The tab
      // in front is written where the popup's tabs.query reads it, since from
      // inside the popup Electron would answer with the popup itself.
      case 'open-extension-popup': {
        const ext = getExtensions();
        const entry = ext && ext.list().find((e) => e.id === payload?.id);
        const here = tabs.activeTab();
        if (!entry || !entry.popup) break;
        const ses = (here && here.wc && !here.wc.isDestroyed() && here.wc.session) || session.fromPartition(BROWSING_PARTITION);
        const loaded = ext.loadedId(ses, entry.id);
        if (!loaded) { runCommand.toast(`${entry.name} isn’t running. Try turning it off and on in Settings`); break; }
        ext.setActiveTab(entry.id, here && here.wc && !here.wc.isDestroyed() ? here.wc.id : null);
        if (ext.popupWindow && !ext.popupWindow.isDestroyed()) ext.popupWindow.destroy();
        const popup = new BrowserWindow({
          parent: shell.window, show: false, frame: false, resizable: false, skipTaskbar: true,
          width: 360, height: 240, backgroundColor: '#ffffff',
          webPreferences: { session: ses, sandbox: true, contextIsolation: true }
        });
        ext.popupWindow = popup;
        // A link or tabs.create from the popup opens as a tab here, not a window.
        popup.webContents.setWindowOpenHandler(({ url }) => {
          if (/^(https?|chrome-extension):/i.test(url)) openLinkTab(tabs, prefs, tabs.activeTab(), url);
          return { action: 'deny' };
        });
        // As tall and wide as the page wants, within Chrome's limits (800 x 600).
        const fit = async () => {
          if (popup.isDestroyed()) return;
          const size = await popup.webContents.executeJavaScript(
            '({ w: Math.ceil(document.documentElement.scrollWidth), h: Math.ceil(document.documentElement.scrollHeight) })')
            .catch(() => null);
          if (!size || popup.isDestroyed()) return;
          const w = Math.min(800, Math.max(40, size.w));
          const h = Math.min(600, Math.max(30, size.h));
          const area = shell.window.getContentBounds();
          const anchorRight = Number.isFinite(Number(payload?.right)) ? Number(payload.right) : area.width - 8;
          const top = Number.isFinite(Number(payload?.y)) ? Number(payload.y) : 40;
          popup.setBounds({ x: Math.round(area.x + Math.max(0, anchorRight - w)), y: Math.round(area.y + top + 4), width: w, height: h });
          if (!popup.isVisible()) popup.show();
        };
        popup.webContents.on('did-finish-load', () => { fit(); setTimeout(fit, 200); setTimeout(fit, 700); });
        // A click anywhere else closes it, as a popup does.
        popup.on('blur', () => { if (!popup.isDestroyed() && !ext.keepPopupOpen) popup.destroy(); });
        popup.loadURL(`chrome-extension://${loaded}/${entry.popup}`).catch((e) => log(`extension popup: ${e.message}`));
        break;
      }

      // An extension with no popup, chosen from the puzzle button: it hears
      // the click as action.onClicked, as from its button in Chrome.
      case 'close-extension-panel':
        if (payload?.id) shell.closeExtPanel(String(payload.id));
        break;

      case 'click-extension': {
        const ext = getExtensions();
        const here = tabs.activeTab();
        if (!ext || !payload?.id) break;
        // One that asked for its side panel on a click (setPanelBehavior) gets
        // it, as in Chrome; the rest hear the click.
        const entry = ext.list().find((e) => e.id === payload.id);
        if (entry && ext.panelFor(entry).openOnClick) {
          ext.bridge(entry.token, 'sidePanel.open', {}).catch((e) => runCommand.toast(`${entry.name}: ${e.message}`));
          break;
        }
        const tabInfo = here && here.wc && !here.wc.isDestroyed()
          ? { id: here.wc.id, url: here.url, title: here.title, active: true, windowId: 1, index: tabs.all().indexOf(here) } : undefined;
        ext.dispatch(String(payload.id), 'action.onClicked', [tabInfo]);
        break;
      }

      // An extension's own right-click item: the extension hears about it as
      // chrome.contextMenus.onClicked, with what was under the pointer.
      case 'extension-menu-click': {
        const ext = getExtensions();
        const here = tabs.activeTab();
        if (!ext || !payload?.ext || payload.menu === undefined) break;
        const info = { menuItemId: payload.menu, ...(context.model?.extParams || {}) };
        const tabInfo = here && here.wc && !here.wc.isDestroyed()
          ? { id: here.wc.id, url: here.url, title: here.title, active: true, windowId: 1, index: tabs.all().indexOf(here) } : undefined;
        ext.dispatch(String(payload.ext), 'contextMenus.onClicked', [info, tabInfo]);
        break;
      }

      // The extension on the store page in front: Chrome Web Store, Edge
      // Add-ons or Firefox Add-ons.
      case 'add-extension-from-page': {
        const here = tabs.activeTab();
        if (!here || !getExtensions()) break;
        runCommand('add-extension-from-store', { url: here.url });
        break;
      }
      case 'add-extension-from-store': {
        const ext = getExtensions();
        const target = storeTarget(payload?.url);
        if (!ext || !target) { runCommand.toast('That isn’t an extension’s page on a store Debrowser knows'); break; }
        if (prefs.get('extensions') !== true) runCommand('set-pref', { key: 'extensions', value: true });
        const ses = session.fromPartition(BROWSING_PARTITION);
        runCommand.toast('Adding the extension…');
        downloadFromStore(target, (u) => ses.fetch(u), path.join(app.getPath('temp'), 'debrowser-store'), process.versions.chrome)
          .then((file) => {
            let added;
            try { added = ext.install(file, { store: target, confirm: confirmExtension }); } finally { fs.rmSync(file, { force: true }); }
            return ext.loadEverywhere(added.id).then(([r]) => {
              publish();
              runCommand.toast(r && !r.ok ? `${added.name} was added but didn’t start: ${r.error}` : `${added.name} added`);
            });
          })
          .catch((e) => { if (!e.cancelled) runCommand.toast(`That couldn’t be added: ${e.message}`); });
        break;
      }

      // "Put to sleep", from a tab's menu: now, not when the ladder gets there.
      case 'sleep-tab': {
        const tab = tabs.byId(payload?.id);
        if (!governor || !tab) break;
        governor.sleepNow(tab).then((tier) => {
          publish();
          if (tier !== 'discarded') {
            const why = tab.audible ? 'it is playing sound' : tab.capturing ? 'it is using the camera or microphone'
              : tab.hasDirtyInput ? 'it has text you haven’t sent' : 'it is busy';
            runCommand.toast(`That tab stays awake: ${why}`);
          }
        }).catch((e) => log(`sleep failed: ${e.message}`));
        break;
      }

      // The same page open twice or more in this space: one of each stays.
      case 'close-duplicate-tabs': {
        const here = tabs.activeTab();
        const list = tabs.all().filter((t) => !here || t.spaceId === here.spaceId);
        const doomed = duplicateTabs(list, tabs.activeId);
        if (!doomed.length) { runCommand.toast('No tab here is open twice'); break; }
        const before = closedTabs.remembered || 0;
        for (const other of doomed.reverse()) tabs.close(other.id);
        offerUndoClose((closedTabs.remembered || 0) - before);
        break;
      }

      case 'sleep-other-tabs':
        if (!governor) break;
        for (const tab of tabs.all()) {
          if (tab.visible || !tab.isLive) continue;
          governor.enforceManualDiscard(tab).catch((e) => log(`sleep failed: ${e.message}`));
        }
        break;

      // Ctrl+Shift+A: the address bar, scoped to the open tabs.
      case 'search-tabs':
        shell.bringSidebarOut();
        shell.focusChrome();
        shell.toChrome('focus-address', { text: '@tabs ' });
        break;

      case 'focus-address':
        // Focus has to move to the *view* as well as to the field inside it:
        // the keystroke usually arrives while a page holds the keyboard, and
        // focusing an input in a renderer that does not have focus does
        // nothing visible at all.
        shell.bringSidebarOut();
        shell.focusChrome();
        shell.toChrome('focus-address');
        break;

      // Ctrl+Shift+T. Addresses only; see `rememberClosed`.
      case 'reopen-closed-tab':
        reopenClosed();
        break;

      case 'toast-action': {
        const pending = toastAction;
        toastAction = null;
        shell.hideToast();
        if (pending && pending.id === payload?.id) pending.run();
        break;
      }

      case 'toast-dismiss':
        // Only the toast still showing: a late word from one already replaced
        // must not take its successor down with it.
        if (payload?.id === `toast-${toastSeq}`) {
          toastAction = null;
          shell.hideToast();
        }
        break;

      // Ctrl+1 to Ctrl+8, and Ctrl+9 for the last one.
      case 'select-tab': {
        const list = spaceTabs();
        const index = Number(payload?.index);
        const tab = index === -1 ? list[list.length - 1] : list[index];
        if (tab) goTo(tab.id);
        break;
      }

      // Ctrl+Tab and Ctrl+PageDown. Wraps, as it does everywhere else.
      case 'cycle-tab': {
        const list = spaceTabs();
        if (list.length < 2) break;
        // Ctrl+Tab by when tabs were used, as Alt+Tab goes between windows:
        // one press back to the tab you were just on, two to the one before.
        // The order is fixed at the first press and held until Ctrl is let go
        // (`endTabCycle`), or each press would only swap the last two.
        if (payload?.recent && prefs.get('tabCycleOrder') !== 'strip') {
          if (!tabCycle) {
            const order = [...list].sort((a, b) => (b.id === tabs.activeId) - (a.id === tabs.activeId) ||
              (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
            tabCycle = { order: order.map((t) => t.id), at: 0, lookup: (id) => tabs.byId(id),
              saved: new Map(order.map((t) => [t.id, t.lastActiveAt])) };
          }
          clearTimeout(tabCycleTimer);
          // In case the release is never seen. Focus moving to another app
          // ends the run at once (browser-window-blur); this is the backstop,
          // long enough that a slow hand still holding Ctrl goes further back.
          tabCycleTimer = setTimeout(endTabCycle, 6000);
          const n = tabCycle.order.length;
          tabCycle.at = ((tabCycle.at + (Number(payload.delta) || 1)) % n + n) % n;
          const next = tabs.byId(tabCycle.order[tabCycle.at]);
          if (next) tabCycle.pending = goTo(next.id);
          break;
        }
        const at = list.findIndex((tab) => tab.id === tabs.activeId);
        const delta = Number(payload?.delta) || 1;
        const next = list[(((at === -1 ? 0 : at) + delta) % list.length + list.length) % list.length];
        if (next) goTo(next.id);
        break;
      }

      // Ctrl+D, and the context menu's own item. The star in the toolbar goes
      // through the request channel because it needs the answer back; this
      // needs the same answer sent to the chrome instead, or the star would go
      // on lying until the next navigation.
      case 'bookmark-page': {
        if (!bookmarks || !active || !active.url) break;
        const on = bookmarks.has(active.url)
          ? (bookmarks.remove(active.url), false)
          : Boolean(bookmarks.add({ url: active.url, title: active.title }));
        shell.toChrome('bookmarked', { url: active.url, bookmarked: on });
        break;
      }

      // Chromium's own view-source, in a tab of its own so the page being read
      // is still there when the reading is done.
      case 'view-source':
        if (active?.url && /^https?:/.test(active.url)) {
          tabs.create({ url: `view-source:${active.url}` });
        }
        break;

      /* -- Find in page ---------------------------------------------- */

      case 'find-open':
        // Focus has to move to the *view* as well, exactly as `focus-address`
        // does above. Ctrl+F is pressed while the page holds the keyboard, so
        // without this the bar appeared and every letter typed into it went to
        // the page instead - which on a page with its own `/` or `f` shortcut
        // is worse than the bar not opening at all.
        shell.setFindOpen(true);
        shell.focusFind();
        break;

      case 'find-close':
        if (active?.isLive) active.wc.stopFindInPage('clearSelection');
        if (find) find.query = '';
        shell.setFindOpen(false);
        // Back to the page, so the next keystroke types into it rather than
        // into a bar that is no longer there.
        if (active?.isLive) active.wc.focus();
        break;

      // Every keystroke in the bar. `findNext: false` is what makes it search
      // as you type rather than stepping through matches on each letter.
      case 'find-query': {
        const query = String(payload?.query ?? '');
        if (find) find.query = query;
        if (!active?.isLive) break;
        if (find) find.tabId = active.id;
        if (!query) {
          active.wc.stopFindInPage('clearSelection');
          shell.toChrome('find-result', { matches: 0, active: 0 });
          break;
        }
        // No options at all, and this is not a style choice.
        //
        // Measured: `findInPage(text, { findNext: false })` - which is what the
        // documentation describes as "begin a new finding session", and what
        // this was written as - fires **no** `found-in-page` event whatsoever,
        // while the same call with the options omitted fires it normally. Since
        // that event is the only source of a match count, searching as you type
        // would have shown no count at all. Bisected against the real thing:
        // `{ forward: true }`, `{ findNext: true }` and `{ matchCase: false }`
        // all report; `{ findNext: false }` alone is silent.
        active.wc.findInPage(query);
        break;
      }

      case 'find-next':
      case 'find-prev': {
        const query = String(payload?.query ?? find?.query ?? '');
        // Either way the bar ends up open, so it is opened once rather than in
        // each branch. Pressing F3 with nothing to step through is what the key
        // is for before a search exists: it opens the bar and puts the keyboard
        // in it, exactly as Ctrl+F does.
        // Opened only if it is not up: asking an open bar to open again selects
        // its text, and Enter or F3 then made the next letter typed replace
        // the whole query instead of refining it.
        if (!shell.findOpen) shell.setFindOpen(true);
        if (!query || !active?.isLive) { shell.focusFind(); break; }
        if (find) find.tabId = active.id;
        active.wc.findInPage(query, { findNext: true, forward: command === 'find-next' });
        break;
      }

      /* -- From the page's own context menu --------------------------- */

      case 'open-link-tab': {
        const url = String(payload?.url || '');
        // The page that was right-clicked, which the menu recorded; the tab in
        // front is the same one unless something switched tabs meanwhile.
        // From the bookmarks bar there is no menu behind it: the tab in front.
        const opener = (!payload?.fromBar && context.model?.tabId && tabs.byId(context.model.tabId)) || active;
        // A link the browser's own page offers (release notes, feedback) opens
        // in front: it is what was asked for, not a page to read later.
        // The browser's own pages only from one of them, or the bookmarks bar:
        // as `window.open` already refuses, a website's menu must not open
        // them with whatever parameters the site put in the link.
        const ownPage = pages.isInternal(url) && !payload?.fromBar && !(opener && opener.internal);
        if (openableUrl(url) && !ownPage) openLinkTab(tabs, prefs, opener, url, payload?.foreground === true ? { foreground: true } : {});
        break;
      }

      case 'copy-link':
      case 'copy-text': {
        let text = String(payload?.text ?? '');
        // A copied link goes on without its tracking (link-cleaner.js).
        if (command === 'copy-link' && LinkCleaner.current) text = LinkCleaner.current.forCopy(text);
        if (text) clipboard.writeText(text);
        break;
      }

      // What a bug report needs, in one paste (.github/ISSUE_TEMPLATE/bug.yml).
      // No tab: a mailto: page is the mail app's to open.
      case 'report-by-email':
        electronShell.openExternal(CrashReport.mailUrl(versionInfo(prefs)));
        break;

      case 'copy-version-info':
        clipboard.writeText(versionInfo(prefs).join('\n'));
        toast('Version info copied');
        break;

      // A GitHub issue, prefilled with the version info, to read and send. In
      // front, whatever links do: it was asked for from the menu, and in the
      // background - the default for links - nothing seemed to happen at all,
      // least of all with the tabs tucked away.
      case 'report-problem':
        tabs.create({ url: CrashReport.issueUrl(versionInfo(prefs), payload?.crash || null), activate: true, realise: true });
        break;

      // Straight to the download manager, which names the file - and asks where
      // to put it, if Settings says to - the same path a click on a download
      // link takes.
      case 'save-link': {
        const url = String(payload?.url || '');
        if (!active?.isLive || (context.model?.tabId && context.model.tabId !== active.id)) break;
        const downloads = getDownloads();
        if (/^https?:/i.test(url) && downloads) {
          // Asking where, with the page as referrer - except from a private
          // window, whose referrers never leave the site (see policy.js).
          downloads.start(url, {
            session: active.wc.session,
            ask: true,
            referrer: INCOGNITO ? null : active.wc.getURL()
          });
        } else if (/^(data|blob):/i.test(url)) {
          // No server to fetch it from again: Chromium saves these itself, and
          // asks where.
          active.wc.downloadURL(url);
        }
        break;
      }

      // Translation, through Google's proxy (translate.js). The page in
      // place, as a translate bar would; the selection in a tab of its own.
      case 'translate-page': {
        if (!active?.isLive || INCOGNITO) break;
        const target = translate.pageUrl(active.url, translate.targetLanguage(prefs.get('translateTo'), app.getLocale()));
        if (target) active.wc.loadURL(target);
        break;
      }
      // Dark websites, on this site or not: remembered for it (site-prefs).
      case 'toggle-site-dark': {
        const host = active?.isLive ? darkPages.hostOf(active.url) : null;
        if (!host || !sitePrefs || INCOGNITO) break;
        const on = darkPages.wanted(prefs, sitePrefs, host);
        sitePrefs.set(host, 'dark', on ? false : null);
        for (const tab of everyTab()) {
          if (darkPages.hostOf(tab.url) !== host) continue;
          if (on) darkPages.remove(tab); else darkPages.apply(tab, prefs, sitePrefs);
        }
        break;
      }

      case 'translate-original': {
        const original = active?.isLive ? translate.originalUrl(active.url) : null;
        if (original) active.wc.loadURL(original);
        break;
      }
      case 'translate-selection': {
        if (INCOGNITO) break;
        const target = translate.textUrl(payload?.text, translate.targetLanguage(prefs.get('translateTo'), app.getLocale()));
        if (target) tabs.create({ url: target });
        break;
      }

      case 'search-selection': {
        const text = String(payload?.text ?? '').trim();
        if (!text) break;
        const target = normaliseUrl(text, prefs.searchTemplate(), { search: true });
        if (target) tabs.create({ url: target });
        break;
      }

      // The clipboard set, for an editable field. These go through the
      // webContents rather than through `clipboard` so that the page sees the
      // same events it would from Chromium's own menu.
      case 'edit-cut': if (active?.isLive) active.wc.cut(); break;
      case 'edit-copy': if (active?.isLive) active.wc.copy(); break;
      case 'edit-paste': if (active?.isLive) active.wc.paste(); break;
      case 'edit-select-all': if (active?.isLive) active.wc.selectAll(); break;

      // A saved card or address, into the tab whose field was right-clicked.
      case 'fill-card-here':
      case 'fill-address-here': {
        const vault = getVault();
        if (!active || context.model?.tabId !== active.id || !vault || !vault.unlocked()) break;
        vault.touch();
        fillOnRequest(active, command === 'fill-card-here' ? 'payment' : 'address', payload?.id, getCredentials(), log);
        break;
      }

      // Right-clicking the address bar. Paste and go names what it will do:
      // an address is gone to, anything else searched for.
      case 'address-menu': {
        if (!shell) break;
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        const selected = payload?.selected === true;
        // The clipboard answers asynchronously in this Electron.
        Promise.resolve(clipboard.readText()).catch(() => '').then((text) => {
          const pasted = pasteable(text);
          const isAddress = pasted && ['url', 'local', 'host'].includes(classifyAddress(pasted));
          context.model = {
            params: {},
            items: [
              { id: 'address-edit', label: 'Cut', icon: 'scissors', accel: 'Ctrl+X', enabled: selected, payload: { op: 'cut' } },
              { id: 'address-edit', label: 'Copy', icon: 'copy', accel: 'Ctrl+C', enabled: selected, payload: { op: 'copy' } },
              { id: 'address-edit', label: 'Paste', icon: 'clipboard', accel: 'Ctrl+V', enabled: Boolean(pasted), payload: { op: 'paste' } },
              { id: 'paste-and-go', label: isAddress ? 'Paste and go' : pasted ? `Paste and search for “${contextMenu.ellipsis(pasted, 28)}”` : 'Paste and go',
                icon: isAddress ? 'forward' : 'search', enabled: Boolean(pasted), payload: {} },
              { kind: 'separator' },
              { id: 'address-edit', label: 'Select all', icon: 'select', accel: 'Ctrl+A', payload: { op: 'select-all' } }
            ]
          };
          shell.openSheet('context', { x, y, right: x });
        });
        break;
      }

      case 'address-edit': {
        if (!shell) break;
        const op = ['cut', 'copy', 'paste', 'select-all'].includes(payload?.op) ? payload.op : null;
        if (!op) break;
        // Back to the chrome first: the menu had the keyboard.
        shell.chromeView.webContents.focus();
        if (op !== 'paste') { shell.toChrome('address-edit', { op }); break; }
        Promise.resolve(clipboard.readText()).catch(() => '')
          .then((text) => shell.toChrome('address-edit', { op, text: pasteable(text) }));
        break;
      }

      // A tab's hover card: shown where the strip says, or hidden.
      case 'tab-hover-card':
        if (!shell) break;
        if (payload?.hide === true || !prefs.get('hoverCards') || typeof payload?.title !== 'string') shell.hideHoverCard();
        else shell.showHoverCard(payload);
        break;
      case 'hover-card-size':
        if (shell) shell.sizeHoverCard(payload?.height);
        break;

      // From the page menu on a selection: the page's address, built to
      // scroll to the words and highlight them.
      case 'copy-link-to-highlight': {
        const link = typeof payload?.url === 'string' && /^https?:/i.test(payload.url)
          ? contextMenu.highlightLink(payload.url, String(payload?.text || '').slice(0, 5000)) : null;
        if (!link) break;
        clipboard.writeText(link);
        runCommand.toast('Link to highlight copied');
        break;
      }

      // What was copied, opened straight away - read here, from the clipboard,
      // never taken from a payload a page could have written.
      case 'paste-and-go':
        Promise.resolve(clipboard.readText()).catch(() => '').then((text) => {
          const pasted = pasteable(text);
          if (pasted) runCommand('navigate', { url: pasted });
        });
        break;

      // Opens the inspector on the element that was right-clicked. The dock is
      // ours, so the inspector has to exist before it can be pointed at a node.
      // The image under the pointer, onto the clipboard as a picture.
      // The menu's coordinates belong to the tab it was opened on; switched
      // away since, they would copy or inspect a spot on another page.
      case 'copy-image': {
        const at = context.model?.tabId === active?.id ? context.model.params : null;
        if (active?.isLive && at) active.wc.copyImageAt(Math.round(at.x || 0), Math.round(at.y || 0));
        break;
      }

      // The video under the pointer - or the page's only one - in its own
      // floating window; again to bring it back. In a world of its own, with
      // the gesture the browser was given, which the page's API asks for.
      case 'picture-in-picture': {
        if (!active?.isLive) break;
        const at = context.model?.tabId === active.id ? context.model.params : null;
        const zoom = active.wc.getZoomFactor() || 1;
        const x = Math.round((Number(at?.x) || 0) / zoom);
        const y = Math.round((Number(at?.y) || 0) / zoom);
        const code = `(() => {
          const v = document.elementsFromPoint(${x}, ${y}).find((e) => e.tagName === 'VIDEO') ||
            (document.querySelectorAll('video').length === 1 ? document.querySelector('video') : null);
          if (!v) return false;
          if (document.pictureInPictureElement === v) return document.exitPictureInPicture().then(() => true);
          v.disablePictureInPicture = false;
          return v.requestPictureInPicture().then(() => true, () => false);
        })()`;
        active.wc.executeJavaScriptInIsolatedWorld(1002, [{ code }], true)
          .catch((err) => log(`picture in picture failed: ${err.message}`));
        break;
      }

      // The whole page, top to bottom, as a PNG in the downloads folder. Never
      // a page with a password or card field on it - the same rule as tab
      // thumbnails (tab.js hasSensitiveFields).
      case 'screenshot-page': {
        if (!active?.isLive || active.internal) break;
        if (active.hasSensitiveFields) { toast('Pages with a password or card field are not photographed'); break; }
        (async () => {
          const shot = await active.cdp?.send('Page.captureScreenshot',
            { format: 'png', captureBeyondViewport: true, fromSurface: true }, 20_000);
          if (!shot?.data) { toast('That page could not be photographed'); return; }
          let host = 'page';
          try { host = new URL(active.url).hostname.replace(/^www\./, ''); } catch { /* keep "page" */ }
          const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
          // Through the download name rules: an IPv6 host is `[::1]`, and a colon
          // is not a file name character on Windows.
          const file = path.join(await downloadDir(prefs), sanitiseName(`Screenshot ${host} ${stamp}.png`));
          await fs.promises.writeFile(file, Buffer.from(shot.data, 'base64'));
          toast('Screenshot saved', 'Show', () => electronShell.showItemInFolder(file));
        })().catch((err) => { log(`screenshot failed: ${err.message}`); toast('That page could not be photographed'); });
        break;
      }

      case 'inspect': {
        if (!active?.isLive) break;
        const own = context.model?.tabId === active.id ? context.model.params : null;
        const { x, y } = own || payload || {};
        if (!active.devToolsOpen) toggleDevTools(active, shell, log);
        active.wc.inspectElement(Math.round(Number(x) || 0), Math.round(Number(y) || 0));
        break;
      }

      case 'toggle-panel':
        shell.togglePanel();
        publish();
        break;

      // The menu and the downloads flyout are ours, drawn in a view of our
      // own. See BrowserShell#openSheet for why a panel is a separate view
      // rather than part of the chrome, and why neither is a system popup.
      case 'open-menu':
        shell.openSheet('menu', payload);
        break;

      // The toolbar button opens a panel of recent files with live progress,
      // anchored under it. `Ctrl+J` and the menu item have no anchor and open
      // the full page in its own tab instead (owner, 2026-12-10).
      case 'open-downloads': {
        const right = Number(payload?.right);
        if (Number.isFinite(right) && right > 0) { shell.openSheet('downloads', payload); break; }
        shell.closeSheet();
        openInternalPage(tabs, pages.DOWNLOADS_URL);
        publish();
        break;
      }

      // The page behind the flyout, for searching a long history of them.
      case 'open-downloads-page':
        shell.closeSheet();
        openInternalPage(tabs, pages.DOWNLOADS_URL);
        publish();
        break;

      case 'close-menu':
        shell.closeSheet();
        break;

      // Ctrl+/ - every shortcut, in words, over the window.
      case 'show-shortcuts':
        shell.openSheet('shortcuts');
        break;

      // The padlock, or a site asking for something: the site panel, hung
      // from the padlock. The chrome measures where that is.
      // From the padlock, a toggle. From a question arriving, never a close:
      // the panel already open is drawn again with the question in it.
      case 'open-site':
        shell.openSheet('site', payload, { refresh: payload?.ask === true });
        break;

      // An answer to the question the panel is showing, which is always the
      // active tab's: the origin comes from the tab, never from the payload.
      case 'permission-answer': {
        if (!permissionAsks || !active) break;
        // Only the question the panel drew. If the page has since moved on
        // and asked something else, that one is shown instead of answered.
        const answered = permissionAsks.answer(active, payload?.allow === true);
        shell.closeSheet();
        if (!answered || permissionAsks.has(active)) shell.toChrome('site-ask');
        break;
      }

      // A switch in the panel. Also for the active tab's own site only.
      case 'site-permission': {
        const origin = active && originOf(active.url);
        if (!sitePermissions || !origin) break;
        const value = payload?.value === 'allow' || payload?.value === 'block' ? payload.value : null;
        sitePermissions.set(origin, String(payload?.kind), value);
        if (permissionAsks) permissionAsks.settle(active);
        break;
      }

      case 'site-forget': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!host || !sitePrefs || INCOGNITO) break;
        sitePrefs.set(host, 'forget', payload?.on === true ? true : null);
        break;
      }

      // Other sites' cookies on this site: let back in where a sign-in or an
      // embed needs them. The page reloads to pick them up.
      case 'site-third-party': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!host || !sitePrefs || INCOGNITO) break;
        sitePrefs.set(host, 'thirdPartyCookies', payload?.allow === true ? true : null);
        if (active.isLive) active.wc.reload();
        break;
      }

      // How readily this site's tabs sleep: normally, never, or early.
      case 'site-sleep': {
        const host = active && SitePrefs.hostOf(active.url);
        if (!host || !sitePrefs) break;
        const value = payload?.value === 'never' || payload?.value === 'early' ? payload.value : null;
        sitePrefs.set(host, 'sleep', value);
        publish();
        break;
      }

      // The blocker on or off for the site in front of the user, from the
      // padlock; the page reloads so what it loads matches what it now says.
      case 'site-blocking': {
        let host = null;
        try { host = active && /^https?:/.test(active.url) ? new URL(active.url).hostname : null; } catch { host = null; }
        if (!host || !blocker || !sitePrefs || INCOGNITO) break;
        sitePrefs.set(host, 'blocking', payload?.on === false ? false : null);
        if (active.isLive) active.wc.reload();
        break;
      }

      // Cookies and everything else the site keeps in the browser, for this
      // one site, then the page reloaded so it starts again without them.
      case 'site-clear-data': {
        const origin = active && originOf(active.url);
        if (!origin || !active.isLive) break;
        active.wc.session.clearStorageData({ origin })
          .then(() => { if (active.isLive) active.wc.reload(); })
          .catch((err) => log(`clearing site data failed: ${err.message}`));
        break;
      }

      // From the browser's own update prompt. Restarting into the installer is
      // the updater's to do - this only carries the answer.
      case 'ask-answer':
        shell.answerAsk(payload || {});
        break;

      case 'update-restart':
        shell.closeSheet();
        // The user already chose to restart; the tabs come back with the session.
        if (quitState) quitState.confirmed = true;
        if (prewarm) prewarm.drop();
        // An install that did not start leaves the browser running, and the
        // close-tabs question has to be there again for it.
        const undo = () => { if (quitState) quitState.confirmed = false; };
        // The installer's window (native/helpers/setup-ui.c) takes the browser's
        // own colours: read off the toolbar, passed down through the environment
        // the updater starts the installer with. Without them it keeps Ledger's.
        const look = shell.chromeView.webContents.executeJavaScript(SETUP_LOOK).catch(() => '');
        Promise.race([look, new Promise((r) => setTimeout(r, 300, ''))]).then((value) => {
          if (/^([0-9a-f]{6},){8}[0-9a-f]{6}$/.test(value)) process.env.DEBROWSER_SETUP_LOOK = value;
          if (!(shell.updater && shell.updater.install(undo))) undo();
        });
        break;

      case 'open-settings':
        // One deep link per page that needs one: the passwords page to where
        // its passcode is set, the safety check to the privacy settings.
        openInternalPage(tabs, /^[a-z]{3,20}$/.test(String(payload?.section || ''))
          ? `${pages.SETTINGS_URL}#${payload.section}` : pages.SETTINGS_URL);
        publish();
        break;

      case 'open-history':
        openInternalPage(tabs, pages.HISTORY_URL);
        publish();
        break;

      // The welcome tour is through, or skipped: remember it, and put a new tab
      // where it was.
      case 'welcome-done': {
        if (INCOGNITO) break;
        prefs.set('welcomeDone', true);
        const welcome = sender && tabs.all().find((t) => t.wc && !t.wc.isDestroyed() && t.wc.id === sender.id);
        tabs.create({ url: newTabUrl(prefs) });
        if (welcome) tabs.close(welcome.id);
        publish();
        break;
      }

      case 'open-receipt':
        if (INCOGNITO) break;
        openInternalPage(tabs, pages.RECEIPT_URL);
        publish();
        break;

      case 'open-whats-new':
        openInternalPage(tabs, pages.WHATS_NEW_URL);
        publish();
        break;

      case 'open-safety':
        if (INCOGNITO) break;
        openInternalPage(tabs, pages.SAFETY_URL);
        publish();
        break;

      case 'open-welcome':
        if (INCOGNITO) break;
        openInternalPage(tabs, pages.WELCOME_URL);
        publish();
        break;

      // Installing and uninstalling, in the setup window (install.js,
      // uninstall.js). Uninstalling closes the browser the ordinary way.
      case 'install-browser':
        if (INCOGNITO) break;
        installer.offer({ prefs, log, force: true, owner: shell.window });
        break;

      case 'uninstall-browser':
        if (INCOGNITO) break;
        uninstall.show({
          prefs: prefs.all(),
          browserOpen: true,
          onConfirmed: () => { if (quitState) quitState.confirmed = true; app.quit(); },
          log,
          owner: shell.window
        });
        break;

      // Ask the system to make this the default browser. None of them let an
      // app simply take it any more; each has its own way of asking the user.
      case 'make-default':
        if (INCOGNITO) break;
        makeDefaultBrowser(log);
        break;

      case 'open-passwords':
        if (INCOGNITO) break;
        openInternalPage(tabs, pages.PASSWORDS_URL);
        publish();
        break;

      // Bookmarks are still a section of Settings. Deep-linked rather than
      // merely opened: landing at the top of a settings page having asked for
      // bookmarks is the kind of near-miss that makes a menu item feel broken.
      case 'open-bookmarks':
        openInternalPage(tabs, `${pages.SETTINGS_URL}#bookmarks`);
        publish();
        break;

      // Extensions, managed in their own section of Settings.
      case 'open-extensions':
        if (INCOGNITO) break;
        openInternalPage(tabs, `${pages.SETTINGS_URL}#extensions`);
        publish();
        break;

      // The menu's Exit: the whole browser, through the same close-tabs
      // question a quit from the system gets (before-quit).
      case 'quit-browser':
        app.quit();
        break;

      case 'toggle-fullscreen':
        if (!shell.window.isDestroyed()) shell.window.setFullScreen(!shell.window.isFullScreen());
        break;

      case 'zoom': {
        // The page the gesture came from, when it was a page: in split view
        // that need not be the tab the address bar is about.
        const from = sender && tabs.all().find((t) => t.isLive && t.wc.id === sender.id);
        const target = from || active;
        if (payload?.direction === 'reset') {
          // Forgets the site's own zoom, so it follows the default again -
          // including a default changed later.
          if (target?.isLive) siteZoom.reset(target.wc);
        } else {
          stepZoom(target, payload?.direction === 'out' ? -1 : +1, siteZoom);
        }
        // The badge in the address bar follows at once, not at the next tick.
        publish();
        break;
      }

      // The page and what it needs to show - images, styles - saved beside
      // it, where the user chooses. Suggested under the page's title in the
      // downloads folder, which is where they look for anything they kept.
      // Install this site as an app (web-apps.js): its manifest read from the
      // page, its icon fetched, its shortcuts written - then its window opens.
      case 'install-web-app': {
        const apps = getWebApps();
        const tab = active;
        if (!apps || !tab?.isLive || tab.internal || !/^https?:/i.test(String(tab.url))) {
          if (apps) runCommand.toast('Only a website can be installed as an app');
          break;
        }
        const ext = getExtensions && getExtensions();
        const opener = tab.wc.getURL();
        if (ext && opener.startsWith('chrome-extension:') && ext.siteChoice(opener, 'webApps') === 'block') break;
        (async () => {
          const page = await tab.wc.executeJavaScriptInIsolatedWorld(1003, [{ code: `(async () => {
            const link = document.querySelector('link[rel~="manifest"]');
            let manifest = null;
            if (link) { try { manifest = await (await fetch(link.href, { credentials: 'include' })).json(); } catch {} }
            const icons = [...document.querySelectorAll('link[rel~="icon"], link[rel~="apple-touch-icon"]')]
              .map((l) => ({ src: l.href, sizes: (l.sizes && l.sizes.value) || '', rel: l.rel }));
            const theme = document.querySelector('meta[name="theme-color"]');
            return { url: location.href, title: document.title, manifest, manifestUrl: link ? link.href : null, icons,
              theme: theme ? theme.content : null };
          })()` }], true);
          const info = page && describeWebApp(page);
          if (!info) { runCommand.toast('This page can’t be installed as an app'); return; }
          let png = null;
          // Fetched by the page itself, as it fetched the manifest: the
          // site's own cookies and origin, and no request from elsewhere.
          const tryIcon = async (url) => {
            if (!url || tab.wc.isDestroyed()) return null;
            try {
              const b64 = await tab.wc.executeJavaScriptInIsolatedWorld(1003, [{ code: `(async () => {
                const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
                if (!res.ok) return null;
                const bytes = new Uint8Array(await res.arrayBuffer());
                let s = '';
                for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
                return btoa(s);
              })()` }], true);
              if (!b64) return null;
              const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
              return img.isEmpty() ? null : img.resize({ width: 256, height: 256, quality: 'best' }).toPNG();
            } catch { return null; }
          };
          png = await tryIcon(info.iconUrl) || await tryIcon(new URL('/favicon.ico', info.startUrl).href);
          const installed = apps.install(info, png);
          publish();
          runCommand.toast(`${installed.name} installed. Open it from its shortcut, or Settings → Apps`);
          runCommand('open-web-app', { id: installed.id });
        })().catch((e) => runCommand.toast(`That couldn’t be installed: ${e.message}`));
        break;
      }
      case 'open-web-app': {
        const apps = getWebApps();
        if (!apps || !apps.byId(String(payload?.id || ''))) break;
        apps.open(String(payload.id), {
          session: session.fromPartition(BROWSING_PARTITION),
          openInBrowser: (url) => {
            openLinkTab(tabs, prefs, tabs.activeTab(), url, { foreground: true });
            if (shell && !shell.window.isDestroyed()) shell.window.focus();
          },
          // From the ⋯ menu in its title bar, asked first as Edge asks.
          uninstall: (id) => {
            const one = apps.byId(id);
            const owner = apps.windows.get(id);
            if (!one) return;
            dialog.showMessageBox(owner && !owner.isDestroyed() ? owner : undefined, {
              type: 'question', buttons: ['Uninstall', 'Cancel'], defaultId: 1, cancelId: 1,
              message: `Uninstall ${one.name}?`, detail: 'Its window and shortcuts are removed. What you saved on the site stays in Debrowser.'
            }).then(({ response }) => { if (response === 0) { apps.remove(id); publish(); } }).catch(() => {});
          }
        });
        break;
      }

      case 'save-page': {
        const tab = active;
        if (!tab?.isLive || tab.internal) break;
        const name = (tab.title || 'page').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ')
          .trim().slice(0, 100) || 'page';
        downloadDir(prefs)
          .then((dir) => dialog.showSaveDialog(shell.window, {
            title: 'Save page',
            defaultPath: path.join(dir, `${name}.html`),
            filters: [{ name: 'Web page', extensions: ['html', 'htm'] }]
          }))
          .then(({ canceled, filePath }) => {
            if (canceled || !filePath || !tab.isLive) return null;
            return tab.wc.savePage(filePath, 'HTMLComplete');
          })
          .catch((err) => log(`saving the page failed: ${err.message}`));
        break;
      }

      case 'print':
        // Chromium's own print dialog. It fails on a page that cannot be
        // printed rather than throwing into this handler, which would take the
        // rest of the command switch with it.
        if (active?.isLive) active.wc.print({}, () => {});
        break;

      case 'toggle-devtools':
        toggleDevTools(active, shell, log);
        break;

      case 'set-pref': {
        // Following the system's accent: switched on, the colour is taken now;
        // a colour chosen by hand switches it off.
        if (payload?.key === 'accentFromSystem' && payload.value === true) {
          const colour = systemAccent();
          if (!colour) break;
          prefs.set('accentFromSystem', true);
          runCommand('set-pref', { key: 'accent', value: colour, fromSystem: true });
          break;
        }
        if (payload?.key === 'accent' && !payload.fromSystem && prefs.get('accentFromSystem')) {
          prefs.set('accentFromSystem', false);
        }
        if (!prefs.set(payload?.key, payload?.value)) break;
        applyPrefs(cfg, prefs, log);
        shell.applyWindowPrefs();
        // Open pages follow a new default at once, bar the sites zoomed by hand.
        if (payload.key === 'defaultZoom') {
          for (const tab of everyTab()) if (tab.isLive) siteZoom.apply(tab.wc);
        }
        if (blocker && (payload.key === 'blockAds' || payload.key === 'hideCookieBanners' || payload.key === 'labRustBlocker')) blocker.refresh();
        if (payload.key === 'secureDns') applySecureDns(prefs, log);
        if (payload.key === 'labRedirectGuard') {
          if (payload.value === true) seedRedirectGuard();
          for (const tab of everyTab()) if (tab.isLive) tab.wc.send('debrowser:guard', payload.value === true);
        }
        // Dark websites: open pages change now rather than on their next load.
        if (payload.key === 'theme') recheckDark();
        if (payload.key === 'darkWebsites' && !INCOGNITO) {
          for (const tab of everyTab()) {
            if (payload.value === true) darkPages.apply(tab, prefs, sitePrefs);
            else darkPages.remove(tab);
          }
        }
        const extensions = getExtensions();
        if (payload.key === 'extensions' && extensions) {
          if (payload.value === true) for (const ses of extensions.sessions) extensions.attach(ses).catch(() => {});
          else extensions.detachAll();
        }
        if (payload.key === 'batteryMode' && governor && governor.applySaver) governor.applySaver();
        if (payload.key === 'graphicsMode') runCommand('apply-light-graphics', {});
        // Chosen again after a try that failed (turned the VM's 3D on, say):
        // tried again from the next start.
        if (payload.key === 'vmGpu' && payload.value === 'auto') {
          prefs.set('vmGpuFailed', false);
          prefs.set('vmGpuState', 'pending');
        }
        // Turned off: the kept state goes now, not when a private window next
        // opens - it may never open again.
        if (payload.key === 'incognitoKeepTorState' && payload.value === false && !INCOGNITO) {
          torState.forget(app.getPath('userData'));
        }
        // What the main process painted in the old palette: error pages, and
        // the surface behind our own pages.
        if (payload.key === 'theme' || payload.key === 'accent' || payload.key === 'design') {
          for (const tab of everyTab()) {
            if (!tab.isLive) continue;
            if (tab.failed) tab.redrawError();
            try { tab.view.setBackgroundColor(palette.surfaceFor(tab.url)); } catch { /* view going away */ }
          }
          require('./popup-window').restyleAll();
        }
        publish();
        // The governor reads cfg on its next tick, so a budget or cap change
        // takes effect there. Everything else is the UI's to apply, and it gets
        // it from the state snapshot publish() is about to send.
        break;
      }

      // Light graphics on or off (graphics.js): from what the machine was found
      // to be and the setting, or `on` given outright. Not a page's to send.
      case 'apply-light-graphics': {
        const on = typeof payload?.on === 'boolean' ? payload.on
          : graphics.isLight(prefs.get('graphicsMode'), payload?.detected ?? graphicsFound ?? prefs.get('graphicsDetected'));
        if ((prefs.light === true) === on) break;
        prefs.setLight(on);
        setLightVideo(on);
        log('graphics', `light graphics ${on ? 'on' : 'off'}`);
        applyPrefs(cfg, prefs, log);
        shell.applyWindowPrefs();
        if (governor && governor.applySaver) governor.applySaver();
        publish();
        break;
      }

      case 'discard-tab': {
        // Manual discard from the task manager. Goes through the same tier
        // machinery as an automatic one, protections included.
        const tab = tabs.byId(payload?.id);
        if (governor && tab && !tab.visible) {
          governor.enforceManualDiscard(tab).catch((e) => log(`manual discard failed: ${e.message}`));
        }
        break;
      }

      // A dwell on the + or the menu. Both open one of the browser's own pages,
      // and all of them share a renderer - so one warm process serves the new
      // tab page, Settings and History alike.
      case 'prefetch-new-tab':
        if (prewarm && prefs.get('hoverPrefetch') !== false) prewarm.warm();
        break;

      // How tall the chrome's own contents come to. Only it can measure that,
      // and full screen down the side is where the answer matters: the strip is
      // a floating panel there, and a panel is as tall as what is in it.
      case 'chrome-size':
        shell.setChromeHeight(payload?.height);
        break;

      /*
       * Right-click on a tab.
       *
       * The one menu this browser was missing, and the one people reach for
       * without thinking: close the other twelve, duplicate this, silence
       * whichever tab is making that noise. Built here rather than in the strip
       * because every item is a command with a tab id, and the chrome holds no
       * authority over tabs beyond naming one.
       *
       * Drawn in the context sheet, which is already a list of labelled
       * commands anchored to a point - the same view the page menu and the
       * bookmarks overflow use.
       */
      // Right-click on a bookmark in the bar: open it, change it, or let it go.
      case 'bookmark-menu': {
        const mark = bookmarks && bookmarks.all().find((b) => b.id === String(payload?.id ?? ''));
        if (!mark) break;
        context.model = {
          params: {},
          items: [
            { id: 'navigate', label: 'Open', icon: 'forward', payload: { url: mark.url } },
            { id: 'new-tab', label: 'Open in new tab', icon: 'plus', payload: { url: mark.url } },
            // A private window reads the bookmarks and never changes them.
            ...(INCOGNITO ? [] : [
              { kind: 'separator' },
              { id: 'open-bookmarks', label: 'Edit…', icon: 'star' },
              { id: 'forget-bookmark', label: 'Delete', icon: 'close', payload: { id: mark.id } }
            ])
          ]
        };
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: x });
        break;
      }

      case 'forget-bookmark':
        if (bookmarks) bookmarks.remove(String(payload?.id ?? ''));
        break;

      case 'tab-menu': {
        const tab = tabs.byId(payload?.id);
        if (!tab) break;
        // Counted within the tab's own space, as the two close commands act.
        const all = tabs.all().filter((t) => t.spaceId === tab.spaceId);
        const at = all.indexOf(tab);
        const others = all.filter((t) => t !== tab && !t.pinned).length;
        const right = all.slice(at + 1).filter((t) => !t.pinned).length;
        const dupes = duplicateTabs(all, tabs.activeId).length;
        const id = tab.id;

        context.model = {
          params: {},
          items: [
            { id: 'duplicate-tab', label: 'Duplicate', icon: 'copy', payload: { id } },
            {
              id: 'pin-tab',
              label: tab.pinned ? 'Unpin' : 'Pin',
              icon: 'pin',
              payload: { id }
            },
            {
              id: 'mute-tab',
              // Named for what it will do, not for what is true now: a menu
              // item that says "Muted" leaves you guessing whether pressing it
              // mutes or unmutes.
              label: tab.muted ? 'Unmute' : 'Mute',
              icon: 'mute',
              payload: { id }
            },
            // To the reading list, to come back to without keeping the tab.
            ...(getReadingList() && /^https?:/i.test(tab.url || '')
              ? [{ id: 'save-for-later', label: getReadingList().has(tab.url) ? 'In your reading list' : 'Save for later',
                icon: 'notes', enabled: !getReadingList().has(tab.url), payload: { id } }] : []),
            // Asleep now, for a tab that is awake and not the one in front.
            ...(tab.isLive && !tab.visible && governor
              ? [{ id: 'sleep-tab', label: 'Put to sleep', icon: 'moon', payload: { id } }] : []),
            // Beside the tab in front, or back to one at a time.
            ...(shell.inSplit(tab) ? [{ id: 'unsplit', label: 'Close split view', icon: 'close', payload: {} }]
              : tabs.activeTab() && tab !== tabs.activeTab() && tab.spaceId === tabs.activeTab().spaceId
                ? [{ id: 'split-with-tab', label: 'Show beside this tab', icon: 'expand', payload: { id } }] : []),
            // Tab groups (a Lab): a new group, a group already in this space, or out.
            ...(prefs.get('labTabGroups') === true ? [{ kind: 'separator' },
              ...(tab.groupId ? [{ id: 'ungroup-tab', label: 'Remove from group', icon: 'minus', payload: { id } }]
                : [{ id: 'group-tab', label: 'Add to new group', icon: 'plus', payload: { id } },
                  ...[...new Set(tabs.all().filter((t) => t.groupId && t.spaceId === tab.spaceId).map((t) => t.groupId))]
                    .map((gid) => tabGroups.get(gid)).filter(Boolean).map((g) => ({
                      id: 'add-to-group', label: `Add to ${g.name}`, swatch: g.color, payload: { id, groupId: g.id }
                    }))])] : []),
            // Out of this window: into a new one, or into another already open.
            ...(windowOps && !INCOGNITO && (all.length > 1 || tabs.all().length > 1) ? [{ kind: 'separator' },
              { id: 'move-tab-to-new-window', label: 'Move to new window', icon: 'expand', payload: { id } },
              // Every other window, the one last in front first, each by its colour.
              ...windowOps.others(tab).map((w) => ({ id: 'move-tab-to-window', label: `Move to the ${w.name} window`,
                swatch: w.color, payload: { id, windowId: w.id } }))] : []),
            ...(spaces && !INCOGNITO && spaces.list.length > 1 ? [{ kind: 'separator' },
              ...spaces.list.filter((sp) => sp.id !== tab.spaceId).map((sp) => ({
                id: 'move-tab-to-space', label: `Move to ${sp.name}`, icon: 'forward', payload: { id, spaceId: sp.id }
              }))] : []),
            { kind: 'separator' },
            { id: 'close-tab', label: 'Close', icon: 'close', accel: shortcuts.accelFor('close-tab'), payload: { id } },
            {
              id: 'close-other-tabs',
              label: 'Close other tabs',
              icon: 'close',
              payload: { id },
              enabled: others > 0
            },
            ...(dupes > 0 ? [{ id: 'close-duplicate-tabs', label: `Close duplicate tabs (${dupes})`, icon: 'close', payload: {} }] : []),
            {
              id: 'close-tabs-right',
              label: 'Close tabs to the right',
              icon: 'close',
              payload: { id },
              enabled: right > 0
            },
            { kind: 'separator' },
            {
              id: 'reopen-closed-tab',
              // Says which it will do: one tab, or all of last time's.
              label: !closedTabs.length && previousSession.tabs.length
                ? `Reopen last time’s ${previousSession.tabs.length === 1 ? 'tab' : `${previousSession.tabs.length} tabs`}`
                : 'Reopen closed tab',
              icon: 'clock',
              accel: shortcuts.accelFor('reopen-closed-tab'),
              enabled: closedTabs.length > 0 || previousSession.tabs.length > 0
            }
          ]
        };

        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: x });
        break;
      }

      // Right-click on the toolbar: which buttons it shows. Each item writes
      // the whole new list through set-pref, so no new command is needed.
      case 'toolbar-menu': {
        const hidden = prefs.get('toolbarHidden') || [];
        const flip = (name) => hidden.includes(name) ? hidden.filter((n) => n !== name) : [...hidden, name];
        const row = (name, label, icon) => ({ id: 'set-pref', label, icon, kind: 'checkbox',
          checked: !hidden.includes(name), payload: { key: 'toolbarHidden', value: flip(name) } });
        context.model = {
          params: {},
          items: [
            row('nav', 'Back and forward', 'back'),
            row('reload', 'Reload', 'reload'),
            row('star', 'Bookmark star', 'star'),
            row('extensions', 'Extensions', 'puzzle'),
            row('downloads', 'Downloads', 'download'),
            { id: 'set-pref', label: 'Memory meter', icon: 'gauge', kind: 'checkbox',
              checked: prefs.get('showMemoryMeter') === true, payload: { key: 'showMemoryMeter', value: !prefs.get('showMemoryMeter') } },
            { kind: 'separator' },
            { id: 'set-pref', label: 'Bookmarks bar', icon: 'notes', kind: 'checkbox',
              checked: prefs.get('showBookmarksBar') === true, payload: { key: 'showBookmarksBar', value: !prefs.get('showBookmarksBar') } }
          ]
        };
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: x });
        break;
      }

      // The bookmarks that did not fit on the bar, as a menu.
      //
      // The chrome names them by id and nothing else: it holds no addresses,
      // and a bar that could ask for a menu of arbitrary URLs would be a page
      // deciding what the browser offers to open. The ids are looked up here,
      // in the store, and anything that no longer exists is simply absent.
      //
      // Drawn in the context sheet because it is the same thing - a list of
      // labelled commands anchored to a point - and a second sheet for it would
      // be a second set of keyboard handling and a second stylesheet to keep in
      // step with this one.
      case 'bookmarks-overflow': {
        if (!bookmarks) break;
        const wanted = Array.isArray(payload?.ids) ? payload.ids.slice(0, 200) : [];
        const byId = new Map(bookmarks.all().map((b) => [b.id, b]));
        const items = wanted
          .map((id) => byId.get(String(id)))
          .filter(Boolean)
          .map((b) => ({
            id: 'new-tab',
            label: b.title || b.url,
            payload: { url: b.url },
            icon: 'star'
          }));
        if (!items.length) break;

        context.model = { items, params: {} };
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: Math.round(Number(payload?.right) || x) });
        break;
      }

      // The pointer reached the window's left edge, or left the strip. Only
      // the chrome can tell us: it is the view the pointer enters and leaves.
      case 'sidebar-hover':
        shell.setSidebarOpen(Boolean(payload?.over), { now: payload?.wall === true });
        break;
      case 'sidebar-slid':
        shell.sidebarSlid();
        break;
      case 'sidebar-resize':
        shell.resizeSidebar(Number(payload?.width), payload?.done === true);
        break;
      case 'sidebar-typing':
        shell.sidebarTyping = Boolean(payload?.typing);
        shell.releaseSidebar();
        break;
      // A tab being dragged out of it: leaving the strip is what that drag
      // does, and closing the panel under it cut the drag's pointer off - the
      // picture following it stopped where the panel went.
      case 'sidebar-dragging':
        shell.sidebarDragging = Boolean(payload?.dragging);
        shell.releaseSidebar();
        break;

      // The button at the foot of the strip: beside the page, or tucked away
      // and floating over it from the left edge.
      case 'toggle-sidebar-pin':
        prefs.set('sidebarPinned', !shell.sidebarPinned());
        shell.applyWindowPrefs();
        publish();
        break;

      // Ctrl+Shift+B. Through the preference rather than a flag in the chrome,
      // because showing the bar takes 34px from the page - the window has to
      // lay out again, and the choice has to survive a restart.
      case 'toggle-bookmarks-bar': {
        // The preference, not `bookmarksBarVisible()` - that is hard-false
        // with the strip down the side, so inverting it there could only ever
        // write `true` and the shortcut stopped toggling.
        prefs.set('showBookmarksBar', prefs.get('showBookmarksBar') === false);
        shell.layout();
        break;
      }

      // One of our own pages reporting that it is holding something. See
      // newtab.js: the browser's pages carry the command bridge rather than the
      // probe preload, so the governor has no other way to learn this.
      case 'page-dirty': {
        if (!sender) break;
        const tab = tabs.all().find((t) => t.isLive && t.wc.id === sender.id);
        if (tab && tab.internal) tab.hasDirtyInput = Boolean(payload?.dirty);
        break;
      }

      // Dropped somewhere else in the strip. The index is where the strip drew
      // it; `move` clamps it.
      case 'move-tab': {
        // The strip counts only the space in front; the list holds every
        // space's tabs. The place is found next to the tab it lands beside.
        const id = Number(payload?.id);
        const index = Number(payload?.index);
        const moving = tabs.byId(id);
        if (!moving || !Number.isInteger(index)) break;
        const all = tabs.all().filter((t) => t !== moving);
        const shown = all.filter((t) => t.spaceId === moving.spaceId);
        const before = shown[index];
        const at = before ? all.indexOf(before) : (shown.length ? all.indexOf(shown[shown.length - 1]) + 1 : all.length);
        tabs.move(id, at);
        break;
      }

      case 'pin-tab': {
        const tab = tabs.byId(payload?.id);
        if (tab) tabs.setPinned(tab.id, !tab.pinned);
        break;
      }

      // Silence a tab without hunting for the thing making the noise, which is
      // the reason anyone reaches for this: an autoplaying video three tabs
      // over, in a page you have not scrolled to yet.
      case 'mute-tab': {
        const tab = tabs.byId(payload?.id);
        if (tab) tab.setMuted(!tab.muted);
        break;
      }

      // The same page again, beside the one it came from. Copying the address
      // rather than the history: a duplicate is a second copy of where you are,
      // and carrying the back stack over would make the two share a past they
      // did not share.
      case 'duplicate-tab': {
        const tab = tabs.byId(payload?.id);
        if (!tab || !tab.url) break;
        const at = tabs.all().indexOf(tab);
        tabs.create({ url: tab.url, activate: true, index: at + 1, opener: tab });
        break;
      }

      /*
       * Tab groups (a Lab: tab-groups.js). A group's tabs are kept side by side
       * in the strip, and a folded group's tabs go to sleep, as a space you
       * leave does.
       */
      case 'group-tab':
      case 'add-to-group': {
        const tab = tabs.byId(payload?.id) || active;
        if (!tab || prefs.get('labTabGroups') !== true) break;
        const group = command === 'group-tab' ? tabGroups.create() : tabGroups.get(String(payload?.groupId || ''));
        if (!group) break;
        // Beside the group's last tab, so its tabs stay together.
        const rest = tabs.all().filter((t) => t !== tab);
        const last = rest.map((t) => t.groupId).lastIndexOf(group.id);
        tab.groupId = group.id;
        if (last >= 0) tabs.move(tab.id, last + 1);
        tabGroups.toggle(group.id, false);
        tabGroups.prune(everyTab());
        publish();
        break;
      }

      case 'ungroup-tab': {
        const tab = tabs.byId(payload?.id) || active;
        if (!tab || !tab.groupId) break;
        const group = tab.groupId;
        tab.groupId = null;
        // Out past the group's end, rather than left in its middle.
        const rest = tabs.all().filter((t) => t !== tab);
        const last = rest.map((t) => t.groupId).lastIndexOf(group);
        if (last >= 0 && tabs.all().indexOf(tab) <= last) tabs.move(tab.id, last + 1);
        tabGroups.prune(everyTab());
        publish();
        break;
      }

      case 'ungroup-all': {
        const id = String(payload?.groupId || '');
        for (const t of tabs.all()) if (t.groupId === id) t.groupId = null;
        tabGroups.prune(everyTab());
        publish();
        break;
      }

      case 'toggle-group': {
        const id = String(payload?.groupId || active?.groupId || '');
        const folded = tabGroups.toggle(id);
        if (folded === null) break;
        publish();
        if (!folded) break;
        const timer = setTimeout(() => {
          if (!tabGroups.get(id)?.collapsed || !governor) return;
          for (const t of everyTab()) {
            if (t.groupId !== id || !t.isLive || t.visible) continue;
            governor.enforceManualDiscard(t).catch((err) => log(`group sleep failed: ${err.message}`));
          }
        }, SPACE_SLEEP_MS);
        timer.unref?.();
        break;
      }

      case 'rename-group':
        if (tabGroups.rename(String(payload?.groupId || ''), payload?.name)) publish();
        break;

      case 'recolour-group':
        if (tabGroups.recolour(String(payload?.groupId || ''), payload?.color)) publish();
        break;

      case 'close-group': {
        const id = String(payload?.groupId || '');
        const doomed = tabs.all().filter((t) => t.groupId === id);
        if (!doomed.length) break;
        const before = closedTabs.remembered || 0;
        for (const t of doomed.reverse()) tabs.close(t.id);
        tabGroups.prune(everyTab());
        if (tabs.all().length === 0) lastTabClosed();
        else {
          // The group may have been all this space had: never an empty window.
          ensureSpaceHasTab();
          if (!tabs.activeTab()) {
            const next = spaceTabs().pop();
            if (next) goTo(next.id);
          }
          offerUndoClose((closedTabs.remembered || 0) - before);
        }
        break;
      }

      // The label's own menu: its colour, and what to do with the whole group.
      case 'group-menu': {
        const COLOUR_NAMES = ['Teal', 'Green', 'Clay', 'Ochre', 'Violet', 'Blue', 'Rose'];
        const group = tabGroups.get(String(payload?.groupId || ''));
        if (!group) break;
        context.model = {
          params: {},
          items: [
            ...COLOURS.map((color, i) => ({
              id: 'recolour-group', label: COLOUR_NAMES[i] || 'Colour', swatch: color,
              checked: color === group.color, payload: { groupId: group.id, color }
            })),
            { kind: 'separator' },
            { id: 'toggle-group', label: group.collapsed ? 'Unfold' : 'Fold', icon: 'expand', payload: { groupId: group.id } },
            { id: 'ungroup-all', label: 'Ungroup', icon: 'minus', payload: { groupId: group.id } },
            { id: 'close-group', label: 'Close group', icon: 'close', payload: { groupId: group.id } }
          ]
        };
        const x = Math.round(Number(payload?.x) || 0);
        const y = Math.round(Number(payload?.y) || 0);
        shell.openSheet('context', { x, y, right: x });
        break;
      }

      /*
       * Close everything but this one, or everything after it.
       *
       * Closed oldest-last, because `close` mutates the list this is walking -
       * taking a copy first and going backwards is what stops the third tab
       * being skipped when the second one goes. Pinned tabs are left alone,
       * which is what pinning is for.
       */
      case 'close-other-tabs':
      case 'close-tabs-right': {
        const tab = tabs.byId(payload?.id);
        if (!tab) break;
        // Within the tab's own space: the others are out of sight, not "other".
        const all = tabs.all().filter((t) => t.spaceId === tab.spaceId);
        const from = all.indexOf(tab);
        const doomed = all.filter((t, i) => t !== tab && !t.pinned &&
          (command === 'close-other-tabs' || i > from));
        const before = closedTabs.remembered || 0;
        // Right to left, so each remembers the place it will go back to.
        for (const other of doomed.reverse()) tabs.close(other.id);
        if (tabs.all().length === 0) lastTabClosed();
        else offerUndoClose((closedTabs.remembered || 0) - before);
        break;
      }

      default:
        break;
    }

    if (!UNPUBLISHED.has(command)) publish();
  };

  ipcMain.on('debrowser:command', (event, command, payload) => {
    // The window it came from is the window it means.
    if (windowOps) windowOps.useSender(event.sender);
    if (!pageMay(senderPage(tabs, shell, event.sender), 'commands', command)) return;
    runCommand(command, inWindow(payload ?? null, event.sender), event.sender);
  });

  /**
   * Coordinates from the tab list's own view, tucked away, made the window's.
   * Every view of the chrome's sends positions in its own page - where to hang
   * a menu, a sheet - and all the rest start at the window's corner.
   */
  function inWindow(payload, sender) {
    if (!shell || !payload || typeof payload !== 'object') return payload;
    const { x: dx, y: dy } = shell.chromeOrigin(sender);
    if (!dx && !dy) return payload;
    const out = { ...payload };
    for (const key of ['x', 'right']) if (Number.isFinite(out[key])) out[key] += dx;
    for (const key of ['y', 'bottom', 'top']) if (Number.isFinite(out[key])) out[key] += dy;
    return out;
  }

  /*
   * Ctrl and the wheel, from any page.
   *
   * Chromium does not zoom an embedded view on this gesture and does not raise
   * `zoom-changed` for it either - measured - so the page probe notices it and
   * this applies it. Resolved to the tab that *sent* it rather than to the
   * active one: the pointer is over the page it is zooming, which is the tab
   * the event came from, and on a window with a docked inspector those are not
   * always the same.
   *
   * No privilege is involved - a page asking to zoom itself is a page changing
   * its own scale - so this needs no sender check beyond being a tab we own.
   */
  ipcMain.on('debrowser:zoom-gesture', (event, payload) => {
    const tab = (windowOps ? windowOps.all : tabs).all().find((t) => t.isLive && t.wc.id === event.sender.id);
    if (!tab) return;
    stepZoom(tab, payload?.direction === 'out' ? -1 : +1, siteZoom);
    publish();
  });

  // For the browser's own use - a crash restore at start - never a renderer's.
  runCommand.toast = toast;
  return runCommand;
}

/**
 * Which of the browser's own surfaces a message came from, by its *live* URL.
 *
 * This is the security boundary, and it is deliberately not a flag on the tab
 * or the preload the renderer happens to carry. Both of those are decided when
 * a renderer is built and cannot be revoked afterwards: the new tab page is
 * realised with a privileged preload and then navigates itself to whatever the
 * user typed, so the site that loads inherits the bridge. Asking what the
 * sender *is right now* is the only check that survives that.
 *
 * Returns 'chrome' for the browser UI views, the page name for one of our own
 * pages, or null for anything else - which includes a website sitting in a
 * renderer that used to be one of our pages.
 */
/**
 * Debrowser has not started properly the last few times since updating. Asked
 * with the system's own dialog, since our window may be what is failing.
 */
function offerWayBack() {
  const backup = startupGuard.backup();
  const buttons = [
    ...(backup ? [`Restore my settings from ${backup.version}`, `Download ${backup.version} again`] : []),
    'Keep trying'
  ];
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    title: 'Debrowser',
    message: `Debrowser ${app.getVersion()} has not started properly the last ${failedStarts} times.`,
    detail: backup
      ? `Your settings, tabs and spaces from before the update to ${app.getVersion()} were saved. Putting them back often fixes this; if it does not, the previous version can be installed again over this one. Nothing is deleted either way.`
      : 'If it keeps happening, please report it - Copy version info in the menu says what we need to know.',
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true
  });
  if (!backup) return;
  if (choice === 0) {
    try {
      startupGuard.restore(backup);
      // Started again on the restored files: what this run already loaded
      // would otherwise be saved back over them.
      app.relaunch();
      app.exit(0);
    } catch (err) { log(`restore failed: ${err.message}`); }
  } else if (choice === 1) {
    electronShell.openExternal(`https://github.com/amoguslittleahhh/debrowser/releases/tag/v${backup.version}`).catch(() => {});
  }
}

/** "today", "yesterday", or "27 Sep": how a person says when, not a date format. */
function whenDay(ms) {
  const day = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const ago = Math.round((day(Date.now()) - day(ms)) / 86_400_000);
  if (ago <= 0) return 'today';
  if (ago === 1) return 'yesterday';
  // The system's own order, as History writes its dates: not one country's.
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function senderPage(tabs, shell, sender) {
  // The chrome views are named, never inferred.
  //
  // "No tab matches, so it must be the chrome" is not safe: TabManager.close()
  // splices the tab out of the list *before* the renderer is torn down, and in
  // that window a website - which carries the command bridge, since every tab
  // is realised on the new tab page - resolves to 'chrome' and can issue
  // commands. `set-pref` on the homepage persists, which is a durable hijack of
  // the browser by a page that was being closed.
  if (shell && shell.isChromeSender(sender)) return 'chrome';

  // Anything else is only trusted while it is actually showing one of our
  // pages. `sender.getURL()` rather than `tab.url`, because the tab's copy is
  // updated from events and this must not wait on one arriving.
  const live = sender.getURL();
  return pages.isInternal(live) ? pages.pageName(live) : null;
}

/**
 * What each of our pages other than Settings may command, gated like the
 * request channel below and for the same reason: the new tab page is one
 * navigation away from being a website, and with the whole command surface it
 * could `set-pref` a homepage. Each list is
 * exactly what that page's script sends, plus the two every page's bridge
 * sends on its own - `page-dirty` from theme.js and `zoom` from the preload's
 * Ctrl+wheel handler.
 */
const PAGE_COMMON_COMMANDS = ['page-dirty', 'zoom'];

/**
 * Questions the chrome asks and gets one answer to.
 *
 * Separate from the command channel because these return something. The
 * credential list in particular must not ride the state broadcast, which goes
 * to three views on every governor tick.
 *
 * Secrets never cross this boundary except on an explicit reveal or fill. A
 * settings page needs a site and a username to draw a row; handing it a
 * password as well would leave one in a renderer's heap for as long as the page
 * is open, for nothing.
 */
/**
 * Requests the chrome may make as well as Settings.
 *
 * Everything else on this channel is credentials, which stay Settings-only:
 * the new tab page has no business reading a password list and neither has the
 * tab strip. Bookmarks are not secrets - they are a list the user curates and
 * can read on disk - and the star in the toolbar has to be able to ask whether
 * the page in front of it is already saved.
 */
/**
 * What a private window does not offer at all.
 *
 * Everything here either writes to a profile - a password, a payment card, a
 * bookmark, a history entry - or reaches outside the private connection on its
 * own: the update check, the Windows Hello probe, loading a tab because the
 * pointer rested on it. Refused at the dispatcher, so a keyboard shortcut, a
 * menu item and a page's request all meet the same wall. A command that is not
 * there cannot be abused, whatever the sender.
 */

const INCOGNITO_REFUSED = new Set(['choose-wallpaper', 'clear-wallpaper',
  'new-window', 'move-tab-to-new-window', 'move-tab-to-window', 'tear-tab', 'tear-preview',
  'extensions-list', 'extension-add', 'extension-remove', 'extension-details', 'extension-dev', 'open-extensions',
  'extension-setting', 'extension-site-permissions', 'extension-icon',
  'install-web-app', 'open-web-app', 'web-apps-list', 'web-app-remove',
  'list-credentials', 'delete-credential', 'reveal-credential', 'save-payment', 'fill-payment', 'import-logins-file',
  'save-address', 'fill-address', 'fill-card-here', 'fill-address-here',
  'translate-page', 'translate-selection', 'toggle-site-dark',
  'sync-status', 'sync-start', 'sync-now', 'sync-stop',
  'check-passwords',
  'vault-status', 'vault-unlock', 'vault-lock', 'vault-set', 'vault-remove', 'open-passwords',
  'list-history', 'delete-history', 'clear-history', 'forget-site',
  'toggle-bookmark', 'remove-bookmark', 'forget-bookmark', 'bookmark-page', 'bookmark-profiles',
  'import-from-profile', 'import-bookmark-file', 'open-safety', 'safety-status', 'safety-revoke', 'open-receipt', 'receipt-week', 'hide-element', 'show-hidden', 'open-site-style', 'site-style-set', 'site-style-get',
  'check-for-updates', 'update-restart', 'presence-capability', 'install-browser', 'uninstall-browser', 'setup-status',
  'prefetch-tab', 'prefetch-new-tab'
]);

const CHROME_REQUESTS = new Set([
  'list-bookmarks', 'toggle-bookmark', 'remove-bookmark',
  // A pinned extension's logo, for its button beside the puzzle.
  'extension-icon',
  // The address bar's list: open tabs, bookmarks and history matching what is
  // typed - the user's own, shown to the user, in the bar they are typing into.
  'suggest',
  // The site panel: the active tab's connection, permissions and zoom.
  'site-info',
  // The site panel's circuit, in a private window: relay countries and
  // addresses, the same that Tor Browser shows; nothing of the user's.
  'tor-circuit',
  // The question on screen in the ask sheet (BrowserShell.ask).
  'ask-spec',
  // The keyboard shortcut sheet: labels and keys, nothing of the user's.
  'shortcut-list',
  // The downloads flyout is drawn in the sheet, which is one of the chrome's
  // own views. Downloads are not secrets - they are files the user asked for,
  // sitting in their own downloads directory - so this is a list the chrome may
  // read, unlike the credential store next door. No path crosses the boundary:
  // `reveal-download` and `open-download` take an id and resolve it here.
  'list-downloads', 'cancel-download', 'clear-download',
  'reveal-download', 'open-download', 'retry-download',
  // The menu draws itself from this. It is a request rather than part of the
  // state broadcast because the menu is open for a second or two and the
  // broadcast reaches three views twice a second - sending a menu's worth of
  // labels to the tab strip forever, so that a dropdown can be current for the
  // moment it exists, is the wrong way round.
  'menu-model',
  // And the context menu from this, for the same reason - it exists for even
  // less time, and what is in it depends on what was under the pointer.
  'context-model'
]);

/**
 * What the new tab page may ask for.
 *
 * It shows the sites you go to most, so it needs to read the history list -
 * and that is the whole of its business. It is the one internal page a user can
 * have fifteen of, and it is one navigation away from being a website, so its
 * surface is the smallest of any page here.
 */
// `suggest`: the search field's list, the address bar's own (see CHROME_REQUESTS).
/** The new tab wallpaper (wallpaper.js), once the pages are served. */
let wallpaper = null;
const NEWTAB_REQUESTS = new Set(['wallpaper', 'top-sites', 'forget-site', 'recent-pages', 'hide-continue-card', 'suggest']);

/**
 * What the history page may ask for - its own list, and nothing else.
 *
 * It is one of our own pages, so without this it would inherit the Settings
 * surface, credentials included. A page that lists URLs has no business being
 * able to read a password store, and the list is short enough to enumerate.
 */
const HISTORY_REQUESTS = new Set(['list-history', 'delete-history', 'clear-history', 'set-pref']);

/**
 * What the downloads page may ask for - its own list, and nothing else.
 *
 * Same reasoning as the history gate above: it is one of the browser's own
 * pages, so without this it would inherit Settings' surface, credentials
 * included. A page that lists files has no business reading a password store.
 */
/** Files a private window opens in a tab of its own rather than another program. */
const OPENS_IN_BROWSER = /\.(pdf|png|jpe?g|gif|webp|avif|bmp|txt|md|json|csv|mp3|m4a|ogg|oga|opus|wav|flac|mp4|webm|ogv)$/i;

const DOWNLOAD_REQUESTS = new Set([
  'list-downloads', 'cancel-download', 'clear-download', 'reveal-download', 'open-download', 'safe-copy',
  'retry-download']);

/**
 * Who may send what, on both channels, in one table.
 *
 * Commands are open to the chrome and Settings, and to our other pages by list;
 * requests are stricter, since only the passwords page may touch credentials. Adding a
 * page is one row here. A Map, not an object: the key comes from a page's own
 * URL, and `constructor` must not find anything.
 */
const ANY = '*';
/** What only the passwords page may ask: unlocking, and the records. */
const VAULT_RECORD_REQUESTS = new Set([
  'vault-unlock', 'list-credentials', 'delete-credential', 'reveal-credential', 'save-payment', 'fill-payment',
  'save-address', 'fill-address', 'import-logins-file', 'check-passwords'
]);
const PAGE_POLICY = new Map([
  ['chrome', { commands: ANY, requests: CHROME_REQUESTS }],
  // Settings may ask anything but the saved records themselves, which are the
  // passwords page's alone: it sets and removes the passcode, and that is all.
  ['settings', { commands: ANY, requests: { except: VAULT_RECORD_REQUESTS } }],
  // The passwords page: the lock, and the records behind it.
  ['passwords', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'open-settings', 'close-tab']),
    requests: new Set([...VAULT_RECORD_REQUESTS, 'vault-status', 'vault-lock', 'presence-capability'])
  }],
  // The welcome tour: choices, bookmark import, the default-browser request,
  // and moving on when it is done.
  ['welcome', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'set-pref', 'welcome-done', 'make-default', 'close-tab']),
    requests: new Set(['bookmark-profiles', 'import-from-profile', 'import-bookmark-file', 'default-browser-status'])
  }],
  ['newtab', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'navigate', 'new-tab', 'activate-tab', 'open-history', 'open-receipt',
      'suggest-select', 'suggest-hide', 'suggest-pick']),
    requests: NEWTAB_REQUESTS
  }],
  ['history', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'navigate', 'new-tab', 'close-tab']),
    requests: HISTORY_REQUESTS
  }],
  ['downloads', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'close-tab']),
    requests: DOWNLOAD_REQUESTS
  }],
  // Incognito's connection page: try again, and nothing else. It moves on to a
  // new tab by navigating itself, which needs no command.
  ['tor', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'tor-retry']),
    requests: new Set()
  }],
  // The fingerprint self-check: it asks what a private window should report,
  // and nothing else.
  ['fingerprint', {
    commands: new Set(PAGE_COMMON_COMMANDS),
    requests: new Set(['fingerprint-expected'])
  }],
  // The plain-HTTP explanation: go back, or continue to that one host - and
  // `allow-http` is also checked against the sender where it is handled.
  ['insecure', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'allow-http', 'back']),
    requests: new Set()
  }],
  // The dangerous-site warning: back, the site it was mistaken for, or on.
  // Reader view: its article, links out, and the way back.
  // A site's own style sheet: its text, saved for that site.
  ['style', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'site-style-set', 'close-tab']),
    requests: new Set(['site-style-get'])
  }],
  ['reader', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'reader-view', 'navigate', 'back']),
    requests: new Set(['reader-article'])
  }],
  ['whats-new', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'close-tab', 'open-settings']),
    requests: new Set(['whats-new-notes'])
  }],
  ['receipt', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'close-tab', 'toggle-panel']),
    requests: new Set(['receipt-week'])
  }],
  ['safety', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'open-settings', 'open-passwords', 'close-tab']),
    requests: new Set(['safety-status', 'safety-revoke'])
  }],
  ['danger', {
    commands: new Set([...PAGE_COMMON_COMMANDS, 'allow-danger', 'back', 'navigate']),
    requests: new Set()
  }]
]);

/** Whether a page - a `senderPage` answer - may send `name` on `channel`. */
function pageMay(page, channel, name) {
  const allowed = PAGE_POLICY.get(page)?.[channel];
  if (allowed && allowed.except) return !allowed.except.has(name);
  return allowed === ANY || Boolean(allowed?.has(name));
}

/** What the toolbar asks for on its own, with nobody touching it: the star, the bookmarks bar, extension icons. */
const TOOLBAR_REFRESH = new Set(['list-bookmarks', 'extension-icon']);

function wireRequests({ tabs, shell, windowOps = null, credentials, vault = null, bookmarks, history, downloads, prefs, log,
                       sitePermissions = null, permissionAsks = null, blocker = null, sitePrefs = null,
                       getReceipts = () => null, getArchive = () => null, getExtensions = () => null,
                       getSync = () => null, getWebApps = () => null, context = { model: null }, wake = async () => {},
                       getPrewarm = () => null, getSpaces = () => null }) {
  const everyTab = () => (windowOps ? windowOps.all.all() : tabs.all());
  // The engine's completions of what is typed (engine-suggest.js): asked
  // without cookies, on the browsing session so its proxy and DNS apply.
  const engineAsker = new engineSuggest.EngineSuggest({
    log,
    fetchText: async (url, signal) => {
      const res = await session.fromPartition(BROWSING_PARTITION).fetch(url, {
        signal, credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }
  });
  ipcMain.handle('debrowser:request', async (event, command, payload) => {
    // A toolbar bringing itself up to date does so in every window, and must
    // not make a window behind the one in use.
    const refreshing = TOOLBAR_REFRESH.has(command) && Boolean(windowOps?.isChrome(event.sender));
    if (windowOps && !refreshing) windowOps.useSender(event.sender, { views: true });
    // Stricter than the command channel: only the passwords page may touch credentials.
    const sender = refreshing ? 'chrome' : senderPage(tabs, shell, event.sender);
    if (!pageMay(sender, 'requests', command)) return null;
    if (INCOGNITO && INCOGNITO_REFUSED.has(command)) return null;

    switch (command) {
      // Preferences ride along because the menu view is created on open and
      // destroyed on close: it never receives the state broadcast that carries
      // them to the other views, and a menu that ignored the chosen theme for
      // the life of its two seconds would be the most visible thing in the
      // browser that did.
      case 'menu-model':
        return { items: menuModel({ tabs, shell }), prefs: prefs.all() };

      // What a private window should report, for its self-check to compare.
      case 'fingerprint-expected':
        return INCOGNITO ? require('./incognito/fingerprint').expected() : null;

      // Built when the page was right-clicked, not when this is asked - what
      // was under the pointer is gone by now.
      case 'context-model':
        return context.model
          ? { items: context.model.items, prefs: prefs.all() }
          : { items: [], prefs: prefs.all() };

      // The sites the new tab page offers. Derived from history rather than
      // stored separately: a second list of "places you go" would be a second
      // thing to forget when the user clears their history.
      case 'top-sites':
        return { items: topSites(history, bookmarks, Number(payload?.limit) || 8, prefs.get('hiddenTiles')) };

      // "Continue with these tabs": the sites you use most, by how often you
      // have visited them. Counted from history alone, on this device - the
      // same visits History keeps, so clearing it or forgetting a site clears
      // the count, and nothing is ever sent anywhere. Bookmarks do not pad the
      // list: a site you saved but never open is not one you use. `shown`
      // false when the card is off, or in a private window, which counts
      // nothing; otherwise the card stays, empty or not, so the new tab page
      // keeps one layout.
      case 'recent-pages': {
        if (!history || INCOGNITO || !prefs.get('continueCard')) return { items: [], shown: false };
        // A site open now is listed as the tab to switch to.
        const open = new Map();
        for (const t of everyTab()) {
          try { const o = new URL(t.url).origin; if (!open.has(o)) open.set(o, t.id); } catch { /* no page */ }
        }
        const limit = Math.min(Math.max(Number(payload?.limit) || 4, 1), 12);
        // Counted by arrivals, not page loads: a site you reload or click
        // around in is not one you went to twenty times.
        const items = topSites(history, null, limit, [], arrivalsOf).map((s) => ({
          url: s.url, title: s.title || '', visits: s.visits, icon: s.icon, tabId: open.get(s.origin) ?? null
        }));
        return { items, shown: true };
      }

      case 'wallpaper':
        return wallpaper ? wallpaper.url(prefs.get('newtabWallpaper')) : null;
      // Settings: pick an image (checked by its bytes and size in
      // wallpaper.js), or take it away.
      case 'choose-wallpaper': {
        if (!wallpaper) return { ok: false, reason: 'Not available here.' };
        const { canceled, filePaths: picked } = await dialog.showOpenDialog(shell.window, {
          title: 'Choose a wallpaper for the new tab page',
          properties: ['openFile'],
          filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg'] }]
        });
        if (canceled || !picked || !picked.length) return { ok: false, cancelled: true };
        const result = await wallpaper.adopt(picked[0]);
        if (result.ok) prefs.set('newtabWallpaper', result.stamp);
        return result;
      }
      case 'clear-wallpaper':
        if (wallpaper) await wallpaper.clear();
        prefs.set('newtabWallpaper', '');
        return { ok: true };

      case 'hide-continue-card':
        // Settings hears of it on the next state broadcast, like any change.
        prefs.set('continueCard', false);
        return true;

      // Removing a tile removes the site from history, which is the only
      // honest thing it can mean - a tile that came back tomorrow because the
      // visit was still recorded would be a button that does nothing.
      case 'forget-site': {
        const url = String(payload?.url || '');
        let origin = null;
        try { origin = new URL(url).origin; } catch { /* not a site */ }
        if (origin && origin !== 'null') {
          const hidden = prefs.get('hiddenTiles').filter((o) => o !== origin);
          prefs.set('hiddenTiles', [origin, ...hidden].slice(0, 200));
        }
        return { removed: history ? history.forgetSite(url) : 0 };
      }

      // Newest first, filtered by the page's search box. Filtered here rather
      // than in the renderer: ten thousand entries is a list worth not copying
      // into another process on every keystroke.
      case 'list-history':
        return {
          items: history ? history.search(payload?.query, payload?.limit) : [],
          total: history ? history.count() : 0,
          recording: prefs.get('saveHistory'),
          // Said on the page, with the way out: a list that empties itself on
          // every close, set once and forgotten, read as history being lost.
          clearsOnExit: prefs.get('clearHistoryOnExit') === true
        };

      case 'delete-history':
        return { removed: Boolean(history && history.remove(String(payload?.id ?? ''))) };

      // Hidden tiles go with it: that list is a list of sites visited too.
      case 'clear-history':
        prefs.set('hiddenTiles', []);
        return { removed: history ? history.clear() : 0 };

      // The history page's own recording switch, and only that one. Every other
      // preference goes through the command channel in `wireCommands`, which
      // re-applies the ones that change the window or the governor; this one
      // changes neither, and it belongs beside the list it governs, which is
      // where someone turning it off is looking.
      case 'set-pref': {
        if (sender !== 'history' || !['saveHistory', 'clearHistoryOnExit'].includes(payload?.key)) return null;
        return { ok: prefs.set(payload.key, payload.value) };
      }

      case 'list-downloads':
        return { items: downloads ? downloads.list() : [] };

      case 'cancel-download':
        return { cancelled: Boolean(downloads && downloads.cancel(String(payload?.id ?? ''))) };

      case 'clear-download':
        return { removed: Boolean(downloads && downloads.remove(String(payload?.id ?? ''))) };

      case 'retry-download':
        return { retried: Boolean(downloads && downloads.retry(String(payload?.id ?? ''))) };

      // Show the file where it landed. The renderer sends an id and never sees
      // a path, so the worst a compromised chrome can do here is reveal a file
      // the user downloaded themselves.
      case 'reveal-download': {
        const file = downloads && downloads.pathOf(String(payload?.id ?? ''));
        if (!file) return { ok: false };
        electronShell.showItemInFolder(file);
        return { ok: true };
      }

      // And open it with whatever the system uses for that type.
      //
      // The same gesture every browser offers on a finished download, and the
      // same risk: the file is whatever the user chose to fetch, and opening it
      // is their decision exactly as it would be from their file manager. What
      // this must not become is a way to open an *arbitrary* path, which is why
      // the id is resolved against the download store and why `pathOf` answers
      // only for a download that actually completed.
      // Incognito: a flat copy of a downloaded PDF, made of pictures of its
      // pages - no scripts, forms, links or metadata. See incognito/sanitise.js.
      case 'safe-copy': {
        if (!INCOGNITO) return { ok: false };
        const file = downloads && downloads.pathOf(String(payload?.id ?? ''));
        if (!file || !/\.pdf$/i.test(file)) return { ok: false, reason: 'not a PDF' };
        const sanitise = require('./incognito/sanitise');
        try {
          const out = sanitise.safeCopyName(file);
          const pages = await sanitise.flattenPdf(require('electron'), file, out, log);
          return { ok: true, pages, name: path.basename(out) };
        } catch (err) {
          log('sanitise', `safe copy failed: ${err.message}`);
          return { ok: false, reason: err.message };
        }
      }

      case 'open-download': {
        const file = downloads && downloads.pathOf(String(payload?.id ?? ''));
        if (!file) return { ok: false };
        if (INCOGNITO) {
          // Another program is outside the private window: if it goes online -
          // a document fetching its template or a remote image, a viewer
          // checking for updates - it goes directly, not through Tor, and
          // whoever it reaches sees this computer's address. So what the
          // browser can show itself opens in a private tab, and anything else
          // is opened only after saying that.
          if (OPENS_IN_BROWSER.test(file)) {
            tabs.create({ url: require('url').pathToFileURL(file).href });
            return { ok: true, inBrowser: true };
          }
          const { response } = await ask(shell, {
            buttons: ['Cancel', 'Show in folder', 'Open anyway'],
            defaultId: 2,
            danger: true,
            cancelId: 0,
            title: 'Open outside the private window?',
            message: runsAsProgram(file)
              ? `${path.basename(file)} is a program.`
              : `${path.basename(file)} would open in another program.`,
            detail: (runsAsProgram(file)
              ? 'Opening it runs it, and it can do anything you can on this computer. Only open it if you trust where it came from. It is not part of the private window either. '
              : 'That program is not part of the private window. ') +
              'If it goes online – to fetch a template, an image or a font, or to check for updates – it does so ' +
              'directly, without Tor, and whoever it reaches sees your real address. Opening the file can be enough.'
          });
          if (response === 1) electronShell.showItemInFolder(file);
          if (response !== 2) return { ok: false, reason: 'not opened' };
        }
        // A program is asked about first, as every browser asks: it can do
        // anything the user can. (A private window said so in its own dialog.)
        if (!INCOGNITO && runsAsProgram(file)) {
          const { response } = await ask(shell, {
            buttons: ['Cancel', 'Open'],
            defaultId: 1,
            cancelId: 0,
            danger: true,
            title: 'Open a program?',
            message: `${path.basename(file)} is a program.`,
            detail: 'Opening it runs it, and it can do anything you can on this computer. Only open it if you trust where it came from.'
          });
          if (response !== 1) return { ok: false, reason: 'not opened' };
        }
        const problem = await electronShell.openPath(file);
        return { ok: problem === '', reason: problem || null };
      }

      // Settings' "Check now".
      //
      // A request rather than a command because the page needs the answer: the
      // state broadcast will carry the eventual result, but the button has to
      // change the moment it is pressed. Inert under a test or a benchmark,
      // where no updater is constructed at all.
      //
      // `{ auto: true }` is the section scrolling into view rather than the
      // button, and is held to the preference and rate limit like any check
      // the browser starts on its own.
      case 'check-for-updates':
        return shell.updater ? shell.updater.checkNow(payload?.auto !== true)
          : { available: false, reason: 'updates are off in this build' };

      // What the address bar offers for what has been typed so far: drawn in
      // the list under it, and returned so the bar can complete inline and
      // move the highlight without asking again. See suggest.js.
      case 'suggest': {
        const text = String(payload?.text || '').slice(0, 500);
        const active = tabs.activeTab();
        // Tab search sees every other tab, newest-used first, with what each
        // costs; the ordinary list only needs the websites among them.
        const scoped = TAB_SCOPE.test(text.trim()) || /^@tabs$/i.test(text.trim());
        const others = everyTab().filter((t) => t !== active);
        if (scoped) others.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        const result = suggest({
          text,
          tabs: others.map((t) => ({
            id: t.id, title: t.title, url: t.url,
            ...(scoped ? { note: !t.isLive || isStopped(t.tier) ? 'Asleep' : t.rssMB ? `${Math.round(t.rssMB)} MB` : '' } : {})
          })),
          bookmarks: bookmarks ? bookmarks.all() : [],
          // Not `all()`, which copies ten thousand entries on every letter.
          history: history ? history.entries() : [],
          engine: prefs.engineName(),
          complete: payload?.complete !== false,
          commands: text.trim().startsWith('>') ? commandList({ incognito: INCOGNITO, hasTab: Boolean(active), labs: (key) => prefs.get(key) === true }) : [],
          archived: scoped && getArchive() ? getArchive().items : [],
          shortcut: scoped ? null : resolveShortcut(text, prefs.get('siteShortcuts')),
          answer: scoped || text.trim().startsWith('>') ? null : answer(text)
        });
        // Clicking into the bar before typing: the sites used most, as the new
        // tab page's card counts them. An open one is switched to. Not in a
        // private window, which counts nothing.
        if (payload?.top === true && !text.trim()) {
          const open = new Map();
          for (const t of others) { try { const o = new URL(t.url).origin; if (!open.has(o)) open.set(o, t.id); } catch { /* no page */ } }
          result.items = history && !INCOGNITO
            ? topSites(history, null, 8, prefs.get('hiddenTiles'), arrivalsOf).map((site) => open.has(site.origin)
              ? { kind: 'tab', title: site.title || site.url, url: site.url, tabId: open.get(site.origin) }
              : { kind: 'history', title: site.title || site.url, url: site.url })
            : [];
        }
        // The new tab page's search field asks too; its list hangs under that
        // field, and what the list does comes back to the page.
        const page = sender === 'newtab' ? everyTab().find((t) => t.wc === event.sender && t.view) : null;
        const engineTemplate = !INCOGNITO && !OFFLINE_MODE && !scoped && engineSuggest.worthAsking(text)
          ? prefs.suggestTemplate() : null;
        const engineUrl = engineTemplate ? engineTemplate.replace('%s', encodeURIComponent(text.trim())) : null;
        // A recent answer goes straight in; otherwise the list shows now and
        // the engine's rows follow when it answers.
        const known = engineUrl ? engineAsker.cached(engineUrl) : null;
        if (known) result.items = engineSuggest.merge(result.items, known, text, prefs.engineName());
        shell.suggestItems = result.items;
        shell.suggestSelected = -1;
        shell.suggestText = text;
        preconnectLead(prefs, result.items[0]);
        // Typing an address on one of our pages: Enter will need a website
        // renderer, so it starts now rather than after the key (prewarm.js).
        if (active && active.isLive && active.realisedInternal && !scoped && !text.trim().startsWith('>') &&
            prefs.get('preloadPages') !== false && getPrewarm()) getPrewarm().warmSite();
        const a = payload?.anchor || {};
        const shown = Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.width);
        const place = page ? { origin: page.view.getBounds(), owner: page.view } : {};
        if (shown) shell.showSuggestions(result.items, a, place);
        if (engineUrl && !known) {
          engineAsker.ask(engineUrl).then((phrases) => {
            // Only into the list it was asked for, while it is still up and
            // nothing in it has been highlighted: the rows must not move
            // under a pointer or an arrow key.
            if (!phrases || !phrases.length || shell.suggestText !== text || shell.suggestItems !== result.items ||
                (shell.suggestSelected ?? -1) >= 0) return;
            const items = engineSuggest.merge(result.items, phrases, text, prefs.engineName());
            if (items === result.items) return;
            shell.suggestItems = items;
            if (shown && shell.suggestOpen) shell.showSuggestions(items, a, place);
            shell.toSuggestOwner('suggest-more', { text, items });
          });
        }
        return result;
      }

      // What the site panel shows: always about the active tab, and the
      // question it is asking, if it is asking one.
      case 'ask-spec':
        return shell.askSpec();

      case 'site-info': {
        const active = tabs.activeTab();
        if (!active) return null;
        const origin = originOf(active.url);
        let host = '';
        try { host = new URL(active.url).hostname; } catch { /* not a URL */ }
        const ask = permissionAsks ? permissionAsks.current(active) : null;
        if (ask) permissionAsks.markShown(active);
        return {
          host,
          // Not on a page that failed: an https address whose handshake never
          // completed is not a secure connection.
          secure: /^https:/i.test(active.url) && !active.failed,
          website: Boolean(origin),
          incognito: INCOGNITO,
          ask,
          permissions: sitePermissions && origin ? sitePermissions.forOrigin(origin) : {},
          // Null where there is no blocker to speak of: a private window, or
          // the setting off everywhere.
          blocking: blocker && origin && prefs.get('blockAds') !== false ? {
            on: blocker.onFor(host),
            blocked: active.isLive ? blocker.countFor(active.wc) : 0
          } : null,
          sleep: sitePrefs && origin ? sitePrefs.get(SitePrefs.hostOf(active.url), 'sleep') || 'normal' : null,
          forget: sitePrefs && origin && !INCOGNITO ? sitePrefs.get(SitePrefs.hostOf(active.url), 'forget') === true : null,
          hidden: sitePrefs && origin && !INCOGNITO ? (sitePrefs.get(SitePrefs.hostOf(active.url), 'hide') || []).length : 0,
          styled: Boolean(sitePrefs && origin && !INCOGNITO && sitePrefs.get(SitePrefs.hostOf(active.url), 'css')),
          thirdPartyCookies: sitePrefs && origin && !INCOGNITO && prefs.get('blockThirdPartyCookies') !== false
            ? { blocked: sitePrefs.get(SitePrefs.hostOf(active.url), 'thirdPartyCookies') !== true } : null,
          zoom: active.isLive ? Math.round(active.wc.getZoomFactor() * 100) : 100,
          zoomDefault: Math.round((Number(prefs.get('defaultZoom')) || 1) * 100)
        };
      }

      // The circuit panel: the relays the active tab's site is reached
      // through, as Tor Browser shows them. Null outside a private window,
      // before Tor is up, or before the tab has sent anything.
      case 'tor-circuit': {
        const active = tabs.activeTab();
        if (!INCOGNITO || !tor || !tor.circuitFor || !active || !active.session) return null;
        let host = '';
        try { host = new URL(active.url).hostname; } catch { return null; }
        if (!/^https?:$/.test(new URL(active.url).protocol)) return null;
        const slot = require('./incognito/mode').slotOf(active.session);
        if (slot == null) return null;
        const found = await tor.circuitFor(slot, host).catch(() => null);
        return found ? { host, onion: /\.onion$/i.test(host), hops: found.hops } : { host, hops: null };
      }

      case 'shortcut-list':
        return { groups: shortcuts.sheet({ incognito: INCOGNITO }) };

      case 'list-bookmarks':
        return { items: bookmarks.all() };

      // Star in the toolbar: saves the page in front of the user, or takes it
      // back off if it is already saved. The URL comes from the tab, never from
      // the payload - a renderer asking to bookmark an arbitrary address would
      // be letting a page write to a list the user believes they curate.
      case 'toggle-bookmark': {
        const tab = tabs.activeTab();
        if (!tab || !tab.url) return null;
        if (bookmarks.has(tab.url)) {
          bookmarks.remove(tab.url);
          return { bookmarked: false };
        }
        const added = bookmarks.add({ url: tab.url, title: tab.title });
        return { bookmarked: Boolean(added), unsupported: !added };
      }

      // Adding and editing by hand, from the manager in Settings.
      //
      // These *do* take a URL from the payload, unlike the star above, and the
      // difference is the sender: only Settings reaches this channel, and
      // Settings is one of our own pages driven by a person typing into it. A
      // website has no route here at all - `CHROME_REQUESTS` does not list
      // these, so the chrome cannot reach them either. What a bookmark may
      // point at is still `bookmarks.js`'s decision, which is where
      // `javascript:` is refused.
      case 'save-bookmark': {
        const id = String(payload?.id ?? '');
        const fields = {
          url: payload?.url,
          title: payload?.title,
          folder: payload?.folder
        };
        const saved = id ? bookmarks.update(id, fields) : bookmarks.add(fields);
        return {
          ok: Boolean(saved),
          item: saved,
          // Said plainly, because the two ways this fails look identical from
          // the page: an address we will not store, and an address already on
          // the list.
          reason: saved ? null
            : id && !bookmarks.all().some((b) => b.id === id)
              ? 'that bookmark is no longer there'
              : 'that address cannot be bookmarked, or is already saved'
        };
      }

      case 'remove-bookmark':
        return { removed: bookmarks.remove(String(payload?.id ?? '')) };

      case 'site-style-get': {
        const host = String(payload?.host || '');
        if (!sitePrefs || !/^[a-z0-9.-]{1,253}$/i.test(host)) return null;
        return { host, css: sitePrefs.get(host, 'css') || '', hidden: sitePrefs.get(host, 'hide') || [] };
      }

      // The article a reader page was opened for, by the token in its address.
      case 'reader-article': {
        const article = readerStore.get(payload?.t);
        return article ? { ...article } : null;
      }

      // This version's notes, from the packed CHANGELOG.md.
      case 'whats-new-notes': {
        // Every version's notes, and whether a newer one is out but not yet
        // installed - the one case the page asks you to do something. The
        // updater's own state wins while it is fetching or holding one; the
        // release feed covers installs it can't update (release-feed.js).
        const current = app.getVersion();
        const feed = shell.releaseFeed;
        // The page waits briefly for a stale answer; a slow one lands in the
        // cache for next time rather than holding the notes back.
        if (feed) await Promise.race([feed.refresh(), new Promise((r) => setTimeout(r, 2500))]);
        const update = shell.updater ? shell.updater.snapshot() : null;
        let waiting = null;
        if (update && update.version && WhatsNew.newer(update.version, current) &&
            ['available', 'downloading', 'ready'].includes(update.state)) {
          waiting = { version: update.version, state: update.state, inApp: true };
        } else if (feed) {
          const { latest, newer } = feed.status();
          if (latest && newer.length) {
            waiting = { version: latest.version, state: 'available', inApp: !!(update && update.available) };
          }
        }
        // The packed changelog first; any released version it lacks comes
        // from that release's own notes on GitHub.
        const versions = WhatsNew.readAll(app.getAppPath());
        if (feed) {
          const have = new Set(versions.map((v) => v.version));
          for (const notes of feed.releasedNotes()) if (!have.has(notes.version)) versions.push(notes);
          versions.sort((a, b) => compareVersions(b.version, a.version));
        }
        return { version: current, versions, update: waiting };
      }

      // The week's receipt, for its page.
      case 'receipt-week':
        return getReceipts() ? { week: getReceipts().week() } : { week: [] };

      // The safety check: every protection's state, the lists' age, the
      // sites allowed a permission, and whether passwords are worth checking.
      case 'safety-status': {
        const on = (key) => prefs.get(key) !== false;
        return {
          version: app.getVersion(),
          chromium: process.versions.chrome,
          autoUpdate: prefs.get('autoUpdate') !== false,
          protections: [
            { key: 'httpsMode', label: 'Secure connections', on: prefs.get('httpsMode') !== 'off',
              detail: { upgrade: 'HTTPS where a site has it', strict: 'Asks before a site without HTTPS', off: 'Off' }[prefs.get('httpsMode')] },
            { key: 'secureDns', label: 'Secure DNS', on: prefs.get('secureDns') !== 'off',
              detail: prefs.get('secureDns') === 'automatic' ? 'Automatic' : prefs.get('secureDns') === 'off' ? 'Off' : prefs.get('secureDns') },
            { key: 'warnDangerousSites', label: 'Dangerous-site warnings', on: on('warnDangerousSites'),
              detail: Threats.current?.updatedAt ? `Lists updated ${whenDay(Threats.current.updatedAt)}` : 'Lists not downloaded yet' },
            { key: 'blockAds', label: 'Ads and trackers blocked', on: on('blockAds'),
              detail: blocker?.builtAt ? `Lists updated ${whenDay(blocker.builtAt)}` : 'Lists not downloaded yet' },
            { key: 'blockThirdPartyCookies', label: 'Other sites’ cookies blocked', on: on('blockThirdPartyCookies') },
            { key: 'cleanLinks', label: 'Tracking taken out of links', on: on('cleanLinks') }
          ],
          permissions: sitePermissions ? sitePermissions.all().filter((p) => Object.values(p).includes('allow')) : [],
          revoked: sitePermissions ? sitePermissions.revoked : [],
          passwords: { configured: Boolean(vault && vault.configured()) }
        };
      }

      // Take away everything a site was allowed, from the safety check.
      case 'safety-revoke': {
        const origin = originOf(String(payload?.origin || ''));
        if (!origin || !sitePermissions) return { ok: false };
        for (const kind of ['camera', 'microphone', 'location', 'notifications']) {
          if (sitePermissions.get(origin, kind) === 'allow') sitePermissions.set(origin, kind, null);
        }
        return { ok: true };
      }

      case 'bookmark-profiles':
        return { profiles: findProfiles() };

      // What Settings → Advanced offers: the install question's answer, if
      // there is anything to install, and whether there is anything to remove.
      case 'setup-status': {
        const offer = installer.offerFor();
        return { install: offer ? offer.confirm : null, uninstall: Boolean(uninstall.plan()) };
      }

      case 'default-browser-status': {
        let isDefault = false;
        try { isDefault = app.isDefaultProtocolClient('https'); } catch { /* unknown: say not */ }
        return { isDefault, platform: process.platform };
      }

      // Reads a profile this machine already has. Chromium-family files are
      // JSON and are read directly; Firefox-family ones are named and refused
      // with the reason, because places.sqlite is a live database.
      // Sync (data/sync.js): its state, turning it on with a folder the user
      // picks in the system's dialog - the page never names a path - and off.
      case 'sync-status': {
        const sync = getSync();
        return sync ? sync.status() : { on: false, available: false, reason: 'it was not started in this run' };
      }
      case 'sync-start': {
        const sync = getSync();
        if (!sync) return { ok: false, reason: 'Sync isn’t available here.' };
        // Told before the folder is chosen, not after.
        const passphrase = typeof payload?.passphrase === 'string' ? payload.passphrase : '';
        if (passphrase.length < MIN_PASSPHRASE) {
          return { ok: false, reason: `Choose a passphrase of at least ${MIN_PASSPHRASE} characters.` };
        }
        const { canceled, filePaths: picked } = await dialog.showOpenDialog(shell.window, {
          title: 'Choose a folder that syncs between your computers',
          buttonLabel: 'Sync here',
          properties: ['openDirectory', 'createDirectory']
        });
        if (canceled || !picked || !picked.length) return { ok: false, cancelled: true };
        const result = await sync.start(picked[0], passphrase);
        if (result.ok) sync.schedule();
        return result;
      }
      case 'sync-now': {
        const sync = getSync();
        return sync ? sync.syncNow() : { ok: false };
      }
      case 'sync-stop': {
        const sync = getSync();
        if (sync) { clearInterval(sync.timer); sync.stop(); }
        return { ok: true };
      }

      case 'import-from-profile': {
        const list = findProfiles();
        const profile = list.find((p) => p.path === payload?.path);
        if (!profile) return { ok: false, reason: 'that profile is no longer there' };
        const read = readProfile(profile);
        if (!read.ok) return { ok: false, reason: read.reason };
        const result = bookmarks.merge(read.entries);
        log('bookmarks', `imported ${result.added} from ${profile.browser}`);
        // The welcome tour brings the history over as well, so the address bar
        // knows their sites from the first day. Not where history is off.
        let pages = 0;
        if (payload?.withHistory === true && history && !INCOGNITO && prefs.get('saveHistory') !== false) {
          const past = require('./data/importer').readHistory(profile);
          if (past.ok) pages = history.merge(past.entries).added;
          log('history', past.ok ? `imported ${pages} page(s) from ${profile.browser}` : past.reason);
        }
        // Its open tabs too, asleep: a hundred cost nothing until each is opened.
        let opened = 0;
        if (payload?.withTabs === true && !INCOGNITO) {
          const open = require('./data/importer').readOpenTabs(profile);
          if (open.ok) {
            // Zen's spaces become spaces here, matched by name so a second
            // import fills the same ones; Essentials are pinned in Home.
            // A space that kept its own cookies there keeps its own here.
            const spaces = getSpaces();
            const spaceFor = new Map();
            for (const s of spaces ? open.spaces : []) {
              const name = s.name.replace(/\s+/g, ' ').trim();
              const same = name && spaces.list.find((x) => x.name.toLowerCase() === name.toLowerCase());
              const made = same || spaces.create({ name, container: s.container });
              if (made) spaceFor.set(s.id, made.id);
            }
            const already = new Set(everyTab().flatMap((t) => [t.url, `${t.spaceId} ${t.url}`]));
            for (const entry of open.tabs) {
              // No space of its own (plain Firefox): the one showing, as before.
              const spaceId = spaceFor.get(entry.space) || (entry.essential && spaces ? HOME_SPACE : null);
              if (already.has(spaceId ? `${spaceId} ${entry.url}` : entry.url)) continue;
              const tab = tabs.create({ url: entry.url, activate: false, realise: false, spaceId });
              tab.title = entry.title || tab.title;
              if (entry.pinned) tabs.setPinned(tab.id, true);
              opened++;
            }
          }
          log('tabs', open.ok ? `opened ${opened} tab(s) from ${profile.browser}` : open.reason);
        }
        // Its extensions, each asked about as if added by hand. Only where
        // extensions are on: the welcome tour does not ask for them.
        let extensionsAdded = 0;
        const ext = getExtensions();
        if (payload?.withExtensions === true && !INCOGNITO && ext && prefs.get('extensions') === true) {
          const found = require('./data/importer').readExtensions(profile);
          const have = new Set(ext.list().map(({ id }) => { const d = ext.details(id); return d && d.geckoId; }));
          for (const item of found.ok ? found.items : []) {
            if (have.has(item.id)) continue;
            try {
              const added = ext.install(item.file, { confirm: confirmExtension });
              await ext.loadEverywhere(added.id);
              extensionsAdded++;
            } catch (err) {
              if (!err.cancelled) log('extensions', `${item.name} from ${profile.browser} not added: ${err.message}`);
            }
          }
          log('extensions', found.ok ? `added ${extensionsAdded} extension(s) from ${profile.browser}` : found.reason);
        }
        return { ok: true, ...result, pages, opened, extensionsAdded, browser: profile.browser };
      }

      // Extensions: the list, adding one from a file or a folder the
      // user picks - the page never names a path - and removing one.
      case 'extensions-list': {
        const ext = getExtensions();
        if (!ext) return { items: [] };
        return { items: ext.list().map(({ id, name, version, from }) => {
          const d = ext.details(id);
          return { id, name, version, from, icon: ext.iconData(id), publicId: d && (d.storeId || d.geckoId || d.id),
            off: !ext.settingsOf(id).enabled,
            error: ext.errors?.[id] || null };
        }) };
      }
      case 'extension-add': {
        const ext = getExtensions();
        if (!ext || prefs.get('extensions') !== true) return { ok: false, reason: 'Turn on extensions in Settings first.' };
        const folder = payload?.folder === true;
        const { canceled, filePaths: picked } = await dialog.showOpenDialog(shell.window, folder
          ? { title: 'Add an unpacked extension', properties: ['openDirectory'] }
          : { title: 'Add an extension', properties: ['openFile'],
            filters: [{ name: 'Chrome or Firefox extension', extensions: ['crx', 'xpi', 'zip'] }] });
        if (canceled || !picked || !picked.length) return { ok: false, cancelled: true };
        try {
          const added = ext.install(picked[0], { confirm: confirmExtension });
          const [loaded] = await ext.loadEverywhere(added.id);
          return { ok: true, name: added.name, from: added.from, loadError: loaded && !loaded.ok ? loaded.error : null };
        } catch (err) {
          if (err.cancelled) return { ok: false, cancelled: true };
          return { ok: false, reason: `That couldn’t be added: ${err.message}.` };
        }
      }
      case 'extension-remove': {
        const ext = getExtensions();
        return { ok: Boolean(ext && ext.remove(payload?.id)) };
      }

      // Developer details, per extension: what Chrome's developer mode shows
      // (its ID, views to inspect, errors, Reload) and its manifest's parts.
      case 'extension-details': {
        const ext = getExtensions();
        const d = ext && ext.details(String(payload?.id || ''));
        return d ? { ...d, icon: ext.iconData(d.folderId) } : null;
      }
      case 'extension-dev': {
        const ext = getExtensions();
        const id = String(payload?.id || '');
        const info = ext && ext.details(id);
        if (!info) return { ok: false };
        const page = (file) => {
          if (!info.loaded || !file) return null;
          const tab = openLinkTab(tabs, prefs, tabs.activeTab(), `chrome-extension://${info.id}/${file}`, { foreground: true });
          return tab;
        };
        switch (payload?.action) {
          case 'inspect-background': return { ok: ext.inspectBackground(id) };
          case 'inspect-popup': {
            const tab = page(info.popup);
            if (tab) tab.wc.once('did-finish-load', () => { if (!tab.wc.isDestroyed()) tab.wc.openDevTools({ mode: 'detach' }); });
            return { ok: Boolean(tab) };
          }
          case 'options': return { ok: Boolean(page(info.options)) };
          case 'manifest': return { ok: Boolean(page('manifest.json')) };
          case 'reload': {
            const [r] = await ext.reload(id);
            return { ok: Boolean(r && r.ok), error: r && r.error };
          }
          case 'reveal': electronShell.showItemInFolder(path.join(info.dir, 'manifest.json')); return { ok: true };
          case 'copy-id': clipboard.writeText(String(info.storeId || info.geckoId || info.id || '')); return { ok: true };
          case 'clear-errors': ext.logged?.delete(id); return { ok: true };
          case 'store': {
            if (!info.source.url) return { ok: false };
            openLinkTab(tabs, prefs, tabs.activeTab(), info.source.url, { foreground: true });
            return { ok: true };
          }
          default: return { ok: false };
        }
      }

      // Settings → Apps: the sites installed as apps, to open or remove.
      case 'web-apps-list': {
        const apps = getWebApps();
        return { items: apps ? apps.list().map((a) => {
          let icon = null;
          try { if (a.icon) icon = `data:image/png;base64,${require('fs').readFileSync(a.icon).toString('base64')}`; } catch { /* gone */ }
          return { id: a.id, name: a.name, startUrl: a.startUrl, icon, installedAt: a.installedAt, shortcut: (a.shortcuts || []).length > 0 };
        }) : [] };
      }
      case 'web-app-remove': {
        const apps = getWebApps();
        return { ok: Boolean(apps && apps.remove(String(payload?.id || ''))) };
      }

      // Its own settings, as Chrome's details page has them (extensions.js).
      case 'extension-setting': {
        const ext = getExtensions();
        const settings = ext && await ext.setSetting(String(payload?.id || ''), String(payload?.key || ''), payload?.value);
        return settings ? { ok: true, settings } : { ok: false };
      }
      case 'extension-icon': {
        const ext = getExtensions();
        return { icon: (ext && ext.iconData(String(payload?.id || ''))) || null };
      }
      // Its site settings: every one Chrome lists, kept with the extension;
      // Reset permissions puts them all back to their defaults.
      case 'extension-site-permissions': {
        const ext = getExtensions();
        const id = String(payload?.id || '');
        if (!ext || !ext.list().some((e) => e.id === id)) return { ok: false };
        if (payload?.reset === true) ext.setSitePermission(id, null, null);
        else if (payload?.kind) ext.setSitePermission(id, String(payload.kind), String(payload.value || ''));
        return { ok: true, kinds: ext.sitePermissions(id) };
      }

      // An exported file the user picks. Read in main rather than in the
      // renderer: the page never gets a file path, and the dialog is the only
      // thing that decides which file is opened.
      case 'import-bookmark-file': {
        // Not the synchronous picker: it held the whole browser - every tab,
        // the chrome - until it closed, and without a parent it could open
        // behind the window it was freezing.
        const { canceled, filePaths: picked } = await dialog.showOpenDialog(shell.window, {
          title: 'Import bookmarks',
          properties: ['openFile'],
          filters: [
            { name: 'Bookmarks', extensions: ['html', 'htm', 'json'] },
            { name: 'All files', extensions: ['*'] }
          ]
        });
        if (canceled || !picked || !picked.length) return { ok: false, cancelled: true };
        let text;
        try {
          text = require('fs').readFileSync(picked[0], 'utf8');
        } catch (err) {
          return { ok: false, reason: `could not read that file: ${err.message}` };
        }
        const result = bookmarks.merge(parseExport(text));
        log('bookmarks', `imported ${result.added} from ${picked[0]}`);
        return { ok: true, ...result, browser: require('path').basename(picked[0]) };
      }

      default:
        break;
    }

    switch (command) {
      /*
       * Saved sign-ins and cards, and the lock in front of them (vault.js).
       *
       * Everything that reads or changes a saved record needs the vault
       * unlocked, and using it keeps it unlocked; the page asks to unlock with
       * Windows Hello or Touch ID, or with the passcode. Only the passwords
       * page may ask any of this (PAGE_POLICY); Settings sets and removes the
       * passcode and nothing else.
       */
      case 'vault-status': {
        const cap = credentials.capability();
        return { ...vault.status(), available: cap.available, reason: cap.reason };
      }

      case 'vault-unlock': {
        if (payload?.method === 'presence') {
          if (!vault.configured()) return { ok: false };
          const allowed = await presence.verify(
            'Unlock saved passwords',
            shell && !shell.window.isDestroyed() ? shell.window : null);
          if (!allowed) return { ok: false, reason: 'The check was not completed.' };
          vault.unlockByPresence();
          return { ok: true };
        }
        return vault.unlockWithPasscode(payload?.passcode);
      }

      case 'vault-lock':
        vault.lock();
        return true;

      case 'vault-set': {
        // A first passcode starts from nothing. Records can only exist under a
        // passcode, so any found now were saved under one that has since gone
        // - vault.json deleted - and setting a new one must not open them.
        const first = !vault.configured();
        const result = await vault.setPasscode(payload?.passcode, payload?.current ?? null);
        if (result.ok && first) {
          const dropped = credentials.clear();
          if (dropped) log('credentials', `new passcode with no old one; ${dropped} orphaned item(s) deleted`);
        }
        return result;
      }

      case 'vault-remove': {
        const result = await vault.removePasscode(payload?.current);
        // Everything saved goes with it; see vault.js.
        if (result.ok) log('credentials', `passcode removed; ${credentials.clear()} saved item(s) deleted`);
        return result;
      }

      case 'presence-capability':
        return presence.capability();

      // A password export from another browser or manager, picked by the
      // user in the system's dialog - the page never names a file. Each row is
      // stored like any saved sign-in, encrypted, and a row for the same site
      // and username replaces the one here.
      case 'import-logins-file': {
        if (!vault.unlocked()) return { locked: true };
        vault.touch();
        const { canceled, filePaths: picked } = await dialog.showOpenDialog(shell.window, {
          title: 'Import passwords',
          properties: ['openFile'],
          filters: [{ name: 'Password export', extensions: ['csv'] }, { name: 'All files', extensions: ['*'] }]
        });
        if (canceled || !picked || !picked.length) return { ok: false, cancelled: true };
        let text;
        try {
          if (require('fs').statSync(picked[0]).size > 20 * 1024 * 1024) return { ok: false, reason: 'that file is too large' };
          text = require('fs').readFileSync(picked[0], 'utf8');
        } catch (err) {
          return { ok: false, reason: `could not read that file: ${err.message}` };
        }
        const parsed = require('./data/importer').parseLoginCsv(text);
        if (!parsed.ok) return parsed;
        let added = 0;
        for (const login of parsed.logins) if (credentials.put('login', login)) added += 1;
        log('credentials', `imported ${added} of ${parsed.logins.length} sign-in(s) from a file`);
        return { ok: true, added, skipped: parsed.logins.length - added };
      }

      // The check-up (password-check.js): breached, reused and weak
      // passwords. Answers by record id; no password goes back to the page.
      case 'check-passwords': {
        if (!vault.unlocked()) return { locked: true };
        vault.touch();
        const logins = credentials.list().logins.map((l) => ({
          id: l.id, password: credentials.reveal('login', l.id)?.password || ''
        })).filter((l) => l.password);
        const { checkPasswords } = require('./protection/password-check');
        return checkPasswords(logins, (url, init) => electronNet.fetch(url, init));
      }

      case 'list-credentials':
      case 'delete-credential':
      case 'reveal-credential':
      case 'save-payment':
      case 'fill-payment':
      case 'save-address':
      case 'fill-address': {
        if (!vault.unlocked()) return { locked: true };
        vault.touch();
        return credentialRequest(command, payload, { tabs, credentials, log, wake });
      }

      default:
        return null;
    }
  });
}

/**
 * Put a saved card or address into a page, because the user just asked for it
 * - from the passwords page, or from the menu of the field they right-clicked.
 * Never on load: see `fillSavedLogin` for why these two kinds wait for a click.
 */
function fillOnRequest(tab, kind, id, credentials, log) {
  if (!tab || tab.internal || !tab.isLive || !credentials) return false;
  const record = credentials.reveal(kind, id);
  if (!record) return false;
  // A renderer that is frozen gets nothing, and the page must not say Filled.
  if (!tab.sendToPage(kind === 'payment' ? 'debrowser:payment-fill' : 'debrowser:address-fill', record)) return false;
  log('credentials', `filled ${kind === 'payment' ? 'payment details' : 'an address'} on request`);
  return true;
}

/** The saved-record requests, once the vault is known to be unlocked. */
async function credentialRequest(command, payload, { tabs, credentials, log, wake = async () => {} }) {
  // Words only. Anything else from the page is nothing, so a malformed record
  // is refused with an answer: String() on some objects throws instead.
  const text = (value) => (typeof value === 'string' ? value : '');
  switch (command) {
    case 'list-credentials': {
      const cap = credentials.capability();
      return { ...credentials.list(), available: cap.available, reason: cap.reason };
    }
    case 'delete-credential':
      return credentials.remove(payload?.kind, payload?.id);
    // Deliberate, one at a time, and never logged.
    case 'reveal-credential': {
      // A passkey's key is never shown: it does nothing for anyone who reads
      // it but sign in as you, and there is nowhere it belongs but this file.
      if (payload?.kind !== 'login' && payload?.kind !== 'payment') return null;
      const record = credentials.reveal(payload?.kind, payload?.id);
      if (!record) return null;
      return payload?.kind === 'login'
        ? { password: record.password }
        : { number: record.number, holder: record.holder };
    }
    case 'save-payment':
      return credentials.put('payment', {
        label: text(payload?.label),
        number: text(payload?.number).replace(/\s+/g, ''),
        expiry: text(payload?.expiry),
        holder: text(payload?.holder)
      });
    case 'save-address': {
      const field = (key, max) => text(payload?.[key]).trim().slice(0, max);
      return credentials.put('address', {
        label: field('label', 127),
        name: field('name', 255),
        organization: field('organization', 255),
        street: field('street', 511),
        city: field('city', 127),
        region: field('region', 127),
        postal: field('postal', 31),
        country: field('country', 127),
        email: field('email', 319),
        tel: field('tel', 63)
      });
    }
    case 'fill-payment':
    case 'fill-address': {
      // Into the page behind this one, not into the passwords page: the most
      // recently used tab that is actually a web page, and only as the user
      // left it. One put to sleep since is not passed over for the next page
      // along, which is a page they did not pick; one that has gone to another
      // site out of their sight is not filled at all.
      const tab = tabs.all()
        .filter((t) => !t.internal)
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
      if (!tab || !tab.isLive || !tab.leftAtUrl || originOf(tab.wc.getURL()) !== originOf(tab.leftAtUrl)) return false;
      // Frozen or hibernated is alive and exactly as the user left it, only
      // stopped: woken, not reported as no page to fill.
      if (isStopped(tab.tier)) await wake(tab);
      if (isStopped(tab.tier)) return false;
      return fillOnRequest(tab, command === 'fill-payment' ? 'payment' : 'address', payload?.id, credentials, log);
    }
    default:
      return null;
  }
}

/**
 * Ask whether to remember a sign-in that was just submitted.
 *
 * A dialog rather than anything in the page. A prompt drawn by the site's own
 * renderer would be a prompt the site can see, style, cover, or imitate - and
 * the one question that must never be imitable is "shall I keep your password".
 *
 * Nothing is saved on the way in: the offer is held only long enough to ask.
 */
let credentialPromptOpen = false;

async function offerToSaveCredential({ tab, offer, credentials, vault = null, shell, log }) {
  // No passcode, no saved passwords: see vault.js.
  if (!vault || !vault.configured()) return;
  const origin = originOf(tab.url);
  if (!origin) return;                       // not a web page we can key on

  // One at a time. The prompt is window-modal, and a page that submits a form
  // in a loop would otherwise stack dialogs the user cannot get out from under
  // - a page-triggered lockout of the whole browser.
  if (credentialPromptOpen) return;
  credentialPromptOpen = true;
  try {
    await askAndSave({ origin, offer, credentials, shell, log });
  } finally {
    credentialPromptOpen = false;
  }
}

async function askAndSave({ origin, offer, credentials, shell, log }) {

  const cap = credentials.capability();
  if (!cap.available) {
    // Said once, in the log, rather than as a dialog on every sign-in. The
    // settings page reports it permanently, which is where someone would look.
    log('credentials', `not offering to save: ${cap.reason}`);
    return;
  }

  // Already known, with the same password? Then there is nothing to ask.
  const existing = credentials.forOrigin(origin)
    .find((r) => r.username === offer.username);
  if (existing && existing.password === offer.password) return;

  const { response } = await ask(shell, {
    buttons: [existing ? 'Update' : 'Save', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    title: existing ? 'Update saved password?' : 'Save password?',
    message: existing
      ? `Update the saved password for ${offer.username || 'this account'} on ${origin}?`
      : `Save the password for ${offer.username || 'this account'} on ${origin}?`,
    detail: 'It is encrypted with a key held by your operating system, and never leaves this machine.'
  });

  if (response !== 0) return;
  const stored = credentials.put('login', { origin, username: offer.username, password: offer.password });
  log('credentials', stored ? `saved a sign-in for ${origin}` : `could not save a sign-in for ${origin}`);
}

/**
 * Fill a saved sign-in once a page has loaded.
 *
 * Passwords only. Card numbers and addresses are never filled without a click,
 * because a page can place a hidden or off-screen payment field and harvest
 * whatever arrives in it - the attack that makes silent payment autofill a bad
 * trade. A password is bound to an origin the user can see in the address bar;
 * a card number is bound to nothing.
 *
 * Exactly one match fills. With several accounts on a site, picking one would
 * be guessing, and guessing wrong signs the user into the wrong account.
 */
function fillSavedLogin(tab, credentials, prefs, log, vault = null) {
  if (!credentials || !tab || tab.internal) return;
  // The feature is off until a passcode is set, and fills only while it is
  // unlocked: a filled field is as readable as a revealed one - DevTools, the
  // site's show-password eye - so the lock that guards Show guards this too.
  if (!vault || !vault.unlocked()) return;
  if (!prefs || prefs.get('fillPasswords') === false) return;
  if (!credentials.capability().available) return;
  // Never into plain http: anyone on the network can answer for the saved
  // site there, and add a field of their own to collect the password.
  if (!/^https:/i.test(String(tab.url || ''))) return;

  const matches = credentials.forOrigin(tab.url);
  if (matches.length !== 1) return;

  vault.touch();
  // Through sendToPage, which refuses a stopped renderer. Reaching past it to
  // `wc.send` on a frozen tab segfaults the browser.
  tab.sendToPage('debrowser:credential-fill', matches[0]);
  log('credentials', `filled a saved sign-in on ${matches[0].origin}`);
}

/**
 * Open one of the browser's own pages, or focus it if it is already open.
 *
 * Focus rather than open again, because these are singletons in the way a
 * settings window is: a second Settings tab is never what the user meant, and
 * two of them can disagree about what the current preferences are.
 */
/**
 * Widevine for the ordinary browser.
 *
 * `components` exists only in castLabs' Electron; with stock Electron this is
 * a no-op and a page asking for DRM gets the "open elsewhere" button instead.
 * A page that asks before the first install finishes is reloaded once it has,
 * so the first visit to a streaming site plays rather than erroring.
 */
function startWidevine(log) {
  const { components } = require('electron');
  if (!components || typeof components.whenReady !== 'function') return null;
  let ready = false;
  let failed = false;
  /** tab -> the address it asked from; a tab that moved on is left alone. */
  const waiting = new Map();
  const installed = app.whenReady()
    .then(() => components.whenReady())
    .then(() => {
      ready = true;
      bootMark('widevine');
      log(`widevine: ${JSON.stringify(components.status())}`);
    }, (err) => {
      failed = true;
      log(`widevine unavailable: ${err?.message || err}`);
    })
    .then(() => {
      for (const [tab, url] of waiting) {
        if (!tab.isLive || tab.wc.isDestroyed() || tab.wc.getURL() !== url) continue;
        if (ready) tab.wc.reload();
        else { tab.drmNeeded = true; tab.emit('updated'); }
      }
      waiting.clear();
    });
  return {
    installed,
    status: () => ({ ready, failed, components: ready ? components.status() : null }),
    /** True when the tab will be reloaded once Widevine arrives. */
    retry(tab) {
      if (ready || failed) return false;
      if (tab.isLive) waiting.set(tab, tab.wc.getURL());
      return true;
    }
  };
}

/**
 * Open a page in a browser that can play DRM video.
 *
 * The system's default browser, unless that is Debrowser itself - which would
 * hand the page straight back. Then the one every system has: Edge on Windows,
 * Safari on macOS (FairPlay, which the streaming sites also serve).
 */
function openInOtherBrowser(url, log) {
  const fail = (err) => log(`could not open ${url} elsewhere: ${err.message}`);
  let weAreDefault = false;
  try { weAreDefault = app.isDefaultProtocolClient('https'); } catch { /* unknown: assume not */ }
  if (!weAreDefault) { electronShell.openExternal(url).catch(fail); return; }
  if (process.platform === 'win32') {
    electronShell.openExternal(`microsoft-edge:${url}`).catch(fail);
  } else if (process.platform === 'darwin') {
    const child = require('child_process').spawn(require('./system-tools').OPEN, ['-a', 'Safari', url], { stdio: 'ignore', detached: true });
    child.on('error', fail);
    child.unref();
  } else {
    electronShell.openExternal(url).catch(fail);
  }
}

function openInternalPage(tabs, url) {
  // Matched by page name, not by URL string. Once the page has loaded, the tab
  // reports the URL Chromium normalised it to - `debrowser://settings/`, with a
  // trailing slash - so string equality against the URL we opened stops
  // matching the moment the page finishes loading, and every subsequent open
  // makes another tab.
  const wanted = pages.pageName(url);
  const existing = tabs.all().find((t) => t.internal && pages.pageName(t.url) === wanted);
  if (existing) {
    // Already open, and asked for a particular section of it: reload at that
    // address. A page reached by focusing the tab it is already in would
    // otherwise ignore the fragment and leave the user at the top, which is
    // indistinguishable from the menu item doing nothing. Settings and history
    // are both cheap to rebuild and hold no unsaved state, which is what makes
    // this affordable.
    //
    // After the activation, not before: a page left in the background may be
    // frozen, and navigating a stopped renderer is the same hazard as sending
    // it IPC. The activation is what thaws it.
    //
    // Pointed at the section in place, not reloaded: a change of fragment
    // alone is not a navigation that rebuilds the page, and asking for the
    // section the address already names changed nothing at all - so the
    // passwords page's "Set a passcode" landed on Appearance. Clearing the
    // fragment and setting it again always fires `hashchange`, which the page
    // answers by scrolling there.
    const section = hashOf(url);
    tabs.activate(existing.id).then(() => {
      if (!section || !existing.isLive || isStopped(existing.tier)) return;
      existing.wc.executeJavaScript(
        `history.replaceState(null, '', location.pathname); location.hash = ${JSON.stringify(section)};`
      ).catch(() => {});
    }).catch(() => {});
    return existing;
  }
  return tabs.create({ url });
}

/**
 * A tab opened from a link, by the page itself or from its context menu.
 *
 * Placed and focused as Settings says. "After the current tab" also skips the
 * tabs this opener already opened, so links opened in order read left to right.
 */
/**
 * The user's own sites, trusted by the redirect guard: bookmarks and saved
 * passwords (not history - a site visited often is not one the user vouches
 * for). Onion addresses from bookmarks and history, for its lookalike check.
 * Read at most once a minute, as tabs are made.
 */
let guardSeededAt = 0;
let guardSources = null;
function seedRedirectGuard() {
  if (!guardSources || Date.now() - guardSeededAt < 60_000) return;
  guardSeededAt = Date.now();
  try {
    const { bookmarks, credentials, history } = guardSources;
    const marks = bookmarks ? bookmarks.all().map((b) => b.url) : [];
    const logins = credentials ? credentials.list().logins.map((l) => l.origin) : [];
    redirectGuard.trustUserSites([...marks, ...logins]);
    redirectGuard.knownOnions([...marks, ...(history ? history.entries().map((e) => e.url) : [])]);
  } catch { /* a store not ready yet: next time */ }
}

function openLinkTab(tabs, prefs, opener, url, { foreground = prefs?.get('linkTabsInBackground') === false } = {}) {
  let index = null;
  if (opener && prefs?.get('newTabPosition') === 'after-current') {
    const list = tabs.all();
    let at = list.indexOf(opener);
    if (at !== -1) {
      at += 1;
      while (at < list.length && list[at].openerId === opener.id) at += 1;
      index = at;
    }
  }
  const tab = tabs.create({ url, activate: foreground, realise: foreground, index, opener });
  if (opener) tab.openerId = opener.id;
  return tab;
}

/** The `#section` of one of our own URLs, or '' - never throws on a bad one. */
function hashOf(url) {
  try {
    return new URL(url).hash;
  } catch {
    return '';
  }
}

/**
 * The folder downloads are written to: the chosen one while it exists, else
 * the system's. Checked per download, since a removable drive comes and goes.
 */
async function downloadDir(prefs) {
  const chosen = prefs?.get('downloadDir');
  // Windows can fail to name the Downloads folder at all - "Failed to get
  // 'downloads' path" - when it has been deleted or redirected somewhere that
  // is gone; the leak test found it with a fresh profile. A browser that then
  // cannot download anything is worse than one that makes the folder, which
  // is what Chrome does too.
  let base;
  try {
    base = app.getPath('downloads');
  } catch {
    base = path.join(app.getPath('home'), 'Downloads');
    await fs.promises.mkdir(base, { recursive: true }).catch(() => {});
  }
  // Asynchronously: a sleeping drive or a stalled network mount can hold a
  // stat for seconds, and a synchronous one would hold the whole browser.
  if (chosen && !OFFLINE_MODE) {
    const stat = await fs.promises.stat(chosen).catch(() => null);
    if (stat && stat.isDirectory()) base = chosen;
  }
  if (!INCOGNITO) return base;
  // A private window's files go in a folder of their own: kept apart from
  // everything else downloaded, so they are easy to find and to delete in one
  // go, and readable by nobody else on the machine. A download is the one
  // thing a private window writes on purpose, so it is the user's to keep.
  const own = path.join(base, 'Private downloads');
  try {
    await fs.promises.mkdir(own, { recursive: true, mode: 0o700 });
    return own;
  } catch {
    return base;
  }
}

/**
 * A saved window rectangle, moved and shrunk to fit the display nearest it,
 * so a monitor unplugged since last time cannot leave the window off screen.
 */
function fitToDisplay(saved) {
  if (!saved) return null;
  try {
    const area = screen.getDisplayMatching(saved).workArea;
    const width = Math.min(saved.width, area.width);
    const height = Math.min(saved.height, area.height);
    return {
      x: Math.min(Math.max(saved.x, area.x), area.x + area.width - width),
      y: Math.min(Math.max(saved.y, area.y), area.y + area.height - height),
      width,
      height,
      maximized: saved.maximized
    };
  } catch {
    return null;
  }
}

/**
 * Where a new tab goes.
 *
 * The saved homepage, if there is one, otherwise the default - and never the
 * homepage under `--smoke-test` or `--bench-test`, which must not depend on
 * whatever the machine they run on has saved.
 */
/**
 * Open a connection to where Enter is about to go, while the rest of the
 * address is still being typed: DNS, TCP and TLS, which on a real network are
 * most of the first 100-300 ms of a page, are done by the time the key goes
 * down. Only a connection - no request, no cookie, nothing a site can log as a
 * visit - and only to somewhere the user has already been (an open tab, a
 * bookmark, history) or to their own search engine when Enter would search.
 * An address being typed for the first time is not guessed at. Never in a
 * private window; off with "Preload pages you point at".
 */
const preconnected = new Map();   // origin -> when, so each letter is not another connection
function preconnectLead(prefs, row) {
  if (INCOGNITO || !row || prefs.get('preloadPages') === false) return;
  // Tests make no connections outside the machine, a search engine's included.
  if (OFFLINE_MODE && row.kind === 'search') return;
  let target = null;
  if (row.kind === 'search') target = prefs.searchTemplate();
  else if (row.kind === 'tab' || row.kind === 'bookmark' || row.kind === 'history') target = row.url;
  let origin;
  try { origin = new URL(String(target || '').replace('%s', '')).origin; } catch { return; }
  if (!/^https?:/.test(origin)) return;
  const now = Date.now();
  if (now - (preconnected.get(origin) || 0) < 10_000) return;
  preconnected.set(origin, now);
  if (preconnected.size > 64) preconnected.delete(preconnected.keys().next().value);
  try {
    session.fromPartition(BROWSING_PARTITION).preconnect({ url: origin, numSockets: 1 });
  } catch { /* the session is gone at quit */ }
}

/**
 * Settles once the tab has loaded and drawn - or after three seconds, for a
 * tab that never realises (a restored one) or never finishes. What waits on it
 * should not be kept waiting by a slow site.
 */
function firstTabLoaded(tab) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    const done = () => { clearTimeout(timer); setTimeout(resolve, 100); };
    if (tab && tab.wc && !tab.wc.isDestroyed()) tab.wc.once('did-finish-load', done);
  });
}

/**
 * Web addresses and local pages among the arguments a launch was given: how
 * the system hands a link to its default browser. Switches are not addresses,
 * and nothing but http(s) and existing .html/.htm/.pdf files is opened -
 * a launch argument is outside input, and a `javascript:` or custom-scheme
 * URL has no business arriving this way.
 */
/** What a bug report needs: version, engine, system, design. */
function versionInfo(prefs) {
  const os = require('os');
  return [
    `Debrowser ${app.getVersion()}`,
    `Chromium ${process.versions.chrome} · Electron ${process.versions.electron}`,
    `${os.type()} ${os.release()} (${process.arch})`,
    `Design: ${prefs.get('design')}, ${prefs.get('theme')} theme`
  ];
}

/**
 * The accent colour the system is set to - Windows' personalisation colour,
 * or macOS's - as '#rrggbb', or null where there is none to follow (Linux).
 */
function systemAccent() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return null;
  try {
    const c = systemPreferences.getAccentColor();
    return /^[0-9a-f]{6}/i.test(c || '') ? `#${c.slice(0, 6).toLowerCase()}` : null;
  } catch {
    return null;
  }
}

function launchUrls(args, cwd = process.cwd()) {
  const out = [];
  for (const arg of args.slice(1)) {
    if (typeof arg !== 'string' || arg.startsWith('-')) continue;
    if (/^https?:\/\//i.test(arg)) {
      try { out.push(new URL(arg).href); } catch { /* not an address */ }
      continue;
    }
    if (/\.(html?|pdf)$/i.test(arg)) {
      try {
        // Against the folder the file was named from: a second launch hands its
        // own working folder over, which is not this process's.
        const full = path.resolve(cwd || process.cwd(), arg);
        if (fs.statSync(full).isFile()) out.push(require('url').pathToFileURL(full).href);
      } catch { /* not a file */ }
    }
  }
  return out.slice(0, 20);
}

/**
 * Ask to be the default browser. Windows 10 and 11 let no app set this for
 * itself: the Default apps page is opened, at Debrowser's own entry where
 * Windows 11 supports that, and the user picks it there. macOS asks the user
 * itself when an app claims http. Linux uses the desktop's xdg-settings.
 */
function makeDefaultBrowser(log) {
  const fail = (err) => log(`could not ask to be the default browser: ${err.message}`);
  if (process.platform === 'win32') {
    electronShell.openExternal('ms-settings:defaultapps?registeredAppUser=Debrowser')
      .catch(() => electronShell.openExternal('ms-settings:defaultapps').catch(fail));
    return;
  }
  try {
    app.setAsDefaultProtocolClient('http');
    app.setAsDefaultProtocolClient('https');
  } catch (err) { fail(err); }
  if (process.platform === 'linux') {
    const child = require('child_process').spawn('xdg-settings', ['set', 'default-web-browser', 'debrowser.desktop'],
      { stdio: 'ignore' });
    child.on('error', fail);
  }
}

function newTabUrl(prefs) {
  // The speed test times the real new tab page; the rest stay on a file.
  if (SPEED_TEST) return pages.NEW_TAB_URL;
  if (OFFLINE_MODE) return HOME_URL;
  const home = prefs?.get('homepage');
  return (home && normaliseUrl(home)) || HOME_URL;
}

/* ------------------------------------------------------------------ */
/* The three-dot menu                                                  */
/* ------------------------------------------------------------------ */


function stepZoom(tab, direction, siteZoom) {
  if (!tab?.isLive) return;
  const current = tab.wc.getZoomFactor();
  // Nearest step to where we are, then move one along. Reading the factor back
  // rather than tracking an index keeps this correct after a ctrl+scroll, which
  // sets a factor this list does not contain.
  const nearest = ZOOM_STEPS.reduce(
    (best, f) => (Math.abs(f - current) < Math.abs(best - current) ? f : best), 1);
  const index = ZOOM_STEPS.indexOf(nearest) + direction;
  if (index < 0 || index >= ZOOM_STEPS.length) return;
  siteZoom.choose(tab.wc, ZOOM_STEPS[index]);
}

/**
 * What the menu contains, as data.
 *
 * Built fresh on every open, because half of it depends on the state at the
 * moment the user clicked - what the zoom is, whether the task manager is
 * already showing, whether this page has developer tools open.
 *
 * Data rather than an Electron menu template, because the menu is drawn by a
 * renderer of ours now and this has to cross IPC. Each item's `id` is the
 * command the renderer sends back, which is what keeps the two halves from
 * drifting: there is no second list saying what a label means.
 */
function menuModel({ tabs, shell }) {
  const active = tabs.activeTab();
  const zoom = active?.isLive ? Math.round(active.wc.getZoomFactor() * 100) : 100;
  const live = Boolean(active?.isLive);
  const full = !shell.window.isDestroyed() && shell.window.isFullScreen();

  // Accelerators come from the shortcut table rather than being written here.
  // They were written here, and `Ctrl+Shift+B` was advertised in Settings for a
  // binding that only worked while the toolbar had focus - a label and the key
  // it names cannot be two separate pieces of knowledge.
  const accel = shortcuts.accelFor;

  // Grouped the way Chrome groups it - what you opened, where you have been,
  // what this page can do, what the browser can do - because that ordering is
  // twenty years of muscle memory and there is nothing to gain by being
  // different. What is in each group is ours.
  // A downloaded update waits at the top until it is installed, as Chrome's
  // does: dismissing the prompt must not leave the restart nowhere to be found.
  const update = !INCOGNITO && shell.updater ? shell.updater.snapshot() : null;
  const ready = update && update.state === 'ready'
    ? [{ id: 'update-restart', label: `Restart to update to ${update.version}`, icon: 'reload' }, { kind: 'separator' }]
    : [];
  return [
    ...ready,
    { id: 'new-tab', label: 'New tab', accel: accel('new-tab'), icon: 'plus' },
    // Not offered from inside incognito: a second one is just another tab there.
    ...(INCOGNITO ? [
      { id: 'new-circuit', label: 'New circuit for this tab', accel: accel('new-circuit'), icon: 'reload' },
      { id: 'new-identity', label: 'New identity', accel: accel('new-identity'), icon: 'shield' },
      { id: 'panic', label: 'Close and erase now', accel: accel('panic'), icon: 'close' }
    ] : [
      { id: 'new-window', label: 'New window', accel: accel('new-window'), icon: 'plus' },
      { id: 'new-incognito-window', label: 'New private window', accel: accel('new-incognito-window'), icon: 'shield' }
    ]),
    { kind: 'separator' },
    { id: 'open-bookmarks', label: 'Bookmarks', accel: accel('open-bookmarks'), icon: 'star' },
    { id: 'open-history', label: 'History', accel: accel('open-history'), icon: 'clock' },
    ...(INCOGNITO ? [] : [{ id: 'open-reading-list', label: 'Reading list', icon: 'notes' }]),
    { id: 'open-downloads', label: 'Downloads', accel: accel('open-downloads'), icon: 'download' },
    // Not in a private window, which has no saved passwords to show.
    ...(INCOGNITO ? [] : [{ id: 'open-passwords', label: 'Passwords', icon: 'key' }]),
    // Only while extensions are on: with it off there is nothing to manage.
    ...(!INCOGNITO && shell.prefs?.get('extensions') === true
      ? [{ id: 'open-extensions', label: 'Extensions', icon: 'puzzle' }] : []),
    { kind: 'separator' },
    { kind: 'zoom', label: 'Zoom', value: zoom, enabled: live,
      // What Reset goes back to: the default zoom, which need not be 100%.
      reset: Math.round((shell.prefs?.get('defaultZoom') || 1) * 100),
      // The ends of the ladder, so − and + can say when there is no further.
      min: Math.round(ZOOM_STEPS[0] * 100), max: Math.round(ZOOM_STEPS[ZOOM_STEPS.length - 1] * 100) },
    {
      id: 'toggle-fullscreen',
      label: 'Full screen',
      accel: accel('toggle-fullscreen'),
      icon: 'expand',
      kind: 'checkbox',
      checked: full
    },
    { id: 'find-open', label: 'Find in page\u2026', accel: accel('find-open'), icon: 'search', enabled: live },
    // The rest of what this page and the browser can do, one row each,
    // behind a row that opens them. Every one of these was in the top level,
    // which made the menu taller than a laptop screen; what stays up there is
    // what people reach for daily.
    { kind: 'submenu', label: 'More tools', icon: 'tools', items: [
      { id: 'save-page', label: 'Save page as\u2026', accel: accel('save-page'), icon: 'download',
        enabled: live && !tabs.activeTab()?.internal },
      ...(INCOGNITO ? [] : [{ id: 'install-web-app', label: 'Install this site as an app\u2026', icon: 'plus',
        enabled: live && !tabs.activeTab()?.internal && /^https?:/i.test(String(tabs.activeTab()?.url)) }]),
      { id: 'screenshot-page', label: 'Screenshot page', icon: 'image',
        enabled: live && !tabs.activeTab()?.internal },
      { id: 'print', label: 'Print\u2026', accel: accel('print'), icon: 'print',
        enabled: live && !tabs.activeTab()?.internal },
      { kind: 'separator' },
      {
        id: 'toggle-panel',
        label: 'Task manager',
        accel: accel('toggle-panel'),
        icon: 'gauge',
        kind: 'checkbox',
        checked: shell.panelOpen
      },
      {
        id: 'toggle-devtools',
        label: 'Developer tools',
        accel: accel('toggle-devtools'),
        icon: 'code',
        kind: 'checkbox',
        checked: Boolean(live && active.devToolsOpen),
        enabled: live
      }
    ] },
    { kind: 'separator' },
    { id: 'open-settings', label: 'Settings', accel: accel('open-settings'), icon: 'gear' },
    { id: 'open-whats-new', label: 'Release Notes', icon: 'notes' },
    { kind: 'submenu', label: 'Help', icon: 'help', items: [
      { id: 'show-shortcuts', label: 'Keyboard shortcuts', accel: accel('show-shortcuts'), icon: 'keyboard' },
      { id: 'report-problem', label: 'Report a problem\u2026', icon: 'flag' },
      { id: 'report-by-email', label: 'Report by email\u2026', icon: 'mail' },
      { id: 'copy-version-info', label: 'Copy version info', icon: 'copy' }
    ] },
    // macOS has Quit in its own app menu, as every browser there does.
    ...(process.platform === 'darwin' ? [] : [{ id: 'quit-browser', label: 'Exit', icon: 'close' }]),
    { kind: 'note', label: `Debrowser ${app.getVersion()} · Chromium ${process.versions.chrome}` }
  ];
}

/**
 * Chromium's own developer tools, on the page in front of the user.
 *
 * The full suite - Elements, Console, Network, Performance, Sources - because
 * it is already in the engine this browser is built on. Shipping a hand-made
 * inspector beside it would be strictly worse at every one of those jobs.
 *
 * Where it goes is the user's choice, and the work of putting it there belongs
 * to the shell, which is the only thing that knows how this window is laid out.
 * This used to open detached always, on the reasoning that a docked panel would
 * be a fourth kind of view sharing the content rectangle and would have to be
 * rebuilt on every tab switch. The first half was true and is simply the price;
 * the second was wrong - a hidden view keeps the inspector's state, so coming
 * back to the tab finds the breakpoints and console history still there.
 */
function toggleDevTools(tab, shell, log = () => {}) {
  if (!tab?.isLive) return false;
  if (!shell) {
    log('devtools: no window to open them in');
    return false;
  }
  return shell.toggleDevTools(tab);
}

/**
 * Turn omnibox input into a URL.
 *
 * Anything that parses as a URL or looks like a hostname is treated as one;
 * everything else is a search. This is the only place the browser decides
 * between the two, and it errs toward navigation so that typing a bare
 * hostname never silently becomes a search query.
 */
const DEFAULT_SEARCH = 'https://duckduckgo.com/?q=%s';

/**
 * The sites the new tab page offers, most-visited first.
 *
 * Folded by origin rather than listed by page: twelve rows of the same forum
 * is a list of what you read this morning, not of where you go. Within an
 * origin the most-visited page wins, which is usually its front page but is
 * correctly the inbox for a mail host.
 *
 * Bookmarks fill the gap on a fresh profile. Without them the page a user sees
 * on first run - the one that is supposed to show them what the browser is -
 * would be an empty grid, and the first thing anyone does in a new browser is
 * import their bookmarks.
 */
/**
 * Give a site back its new tab tile, if it was taken away.
 *
 * The hidden list exists only so a forgotten site is not filled back in from
 * the bookmarks. Visiting or bookmarking the site again means the user wants
 * it, and keeping its origin there after that would be a second record of
 * where they go, kept after history is cleared.
 */
function unhideTile(prefs, url) {
  if (!prefs) return;
  let origin;
  try { origin = new URL(url).origin; } catch { return; }
  const hidden = prefs.get('hiddenTiles');
  if (hidden.includes(origin)) prefs.set('hiddenTiles', hidden.filter((o) => o !== origin));
}

function topSites(history, bookmarks, limit = 8, hidden = [], countOf = (entry) => entry.visits || 1) {
  const byOrigin = new Map();

  for (const entry of history ? history.entries() : []) {
    // Cut out rather than parsed: history keeps addresses as `URL.href`, and
    // this reads all of them for every new tab and click into the bar.
    let origin = /^https?:\/\/[^/]+/.exec(entry.url)?.[0];
    if (!origin) continue;
    if (origin.includes('@')) origin = new URL(entry.url).origin;

    const seen = byOrigin.get(origin);
    if (!seen) {
      byOrigin.set(origin, {
        url: entry.url, title: entry.title, icon: entry.icon || null,
        visits: countOf(entry), origin,
        // The page this tile opens, and how often it was visited.
        //
        // Seeded here rather than left undefined: `1 > (undefined || 0)` is
        // true, so every later page on the same origin won the comparison below
        // and the tile ended up pointing at whichever page history happened to
        // list last rather than at the one you actually go to.
        best: countOf(entry)
      });
      continue;
    }
    seen.visits += countOf(entry);
    // The busiest page on the site is the one the tile opens.
    if (countOf(entry) > seen.best) {
      seen.best = countOf(entry);
      seen.url = entry.url;
      seen.title = entry.title;
      seen.icon = entry.icon || null;
    }
  }

  const items = [...byOrigin.values()]
    .filter((site) => site.visits > 0)
    .sort((a, b) => b.visits - a.visits)
    .slice(0, limit);

  if (items.length >= limit || !bookmarks) return items;

  const have = new Set([...items.map((item) => item.origin), ...hidden]);
  for (const mark of bookmarks.all()) {
    if (items.length >= limit) break;
    let origin;
    try {
      origin = new URL(mark.url).origin;
    } catch {
      continue;
    }
    if (have.has(origin)) continue;
    have.add(origin);
    items.push({ url: mark.url, title: mark.title, icon: mark.icon || null, visits: 0, origin });
  }

  return items;
}

/**
 * Addresses the browser will open on a menu item's say-so.
 *
 * The URL comes from Chromium's hit test rather than from the page's DOM, but
 * it is still a string that crossed a process boundary, and `javascript:` in a
 * new tab would run in whatever page that tab lands on.
 */
function openableUrl(url) {
  try {
    return ['http:', 'https:', 'debrowser:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * The clipboard as something to put in the address bar: one line, trimmed,
 * and not a novel - or null when there is nothing worth offering.
 */
function pasteable(text) {
  if (typeof text !== 'string') return null;
  const line = text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return line && line.length <= 16384 ? line : null;
}

function normaliseUrl(input, searchTemplate = DEFAULT_SEARCH, { search = false } = {}) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text) return null;

  // "Search for the selected text" means search, even when the selection
  // happens to look like a hostname. Someone who highlighted `example.com` in
  // an article and asked to search for it wants the results page.
  if (search) return searchTemplate.replace('%s', encodeURIComponent(text));

  // See address.js: one rule, shared with the suggestion list.
  const kind = classifyAddress(text);
  if (kind === 'url') return text;
  if (kind === 'local') return `http://${text}`;
  if (kind === 'host') return `https://${text}`;

  return searchTemplate.replace('%s', encodeURIComponent(text));
}

/**
 * Split view: one of the pair in front shows the other beside it; any other
 * tab in front hides both. The shell lays them out (window.js, splitBounds).
 */
function showSplitFor(tabs, shell, tab) {
  const s = shell.split;
  const left = tabs.byId(s.left);
  const right = tabs.byId(s.right);
  if (!left || !right) { shell.setSplit(null); return; }
  if (tab === left || tab === right) {
    const other = tab === left ? right : left;
    if (!other.isLive && !other.view) tabs.admit(other);
    other.setVisible(true);
    shell.attachTab(other);
  } else {
    for (const t of [left, right]) if (t.visible) t.setVisible(false);
  }
  shell.layout();
}

/** Everything a site stored in a session: its origins' storage, and its cookies on every subdomain. */
async function forgetSite(ses, host, site) {
  for (const origin of new Set([`https://${host}`, `http://${host}`, `https://${site}`, `https://www.${site}`])) {
    await ses.clearStorageData({ origin });
  }
  for (const cookie of await ses.cookies.get({ domain: site })) {
    const url = `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
    await ses.cookies.remove(url, cookie.name).catch(() => {});
  }
}

/**
 * Why a download should not start, or null. Chrome's two rules that need no
 * outside service: a file from a site on the dangerous-sites lists, and a file
 * fetched over plain HTTP by a secure page - which anyone on the way could
 * have swapped for something else.
 */
function downloadRisk(url, pageUrl) {
  let host = '';
  try { host = new URL(url).hostname; } catch { return null; }
  const listed = Threats.current && Threats.current.enabled() !== false && Threats.current.listed(host);
  if (listed) return `Blocked – this site is known for ${listed === 'malware' ? 'malware' : 'phishing'}`;
  if (/^http:/i.test(url) && /^https:/i.test(pageUrl || '')) return 'Blocked – it came over an insecure connection';
  return null;
}

/*
 * DNS over HTTPS: which sites you look up, hidden from the network the way
 * HTTPS hides what you read on them. Not in a private window, where Tor does
 * the lookups at the exit, nor under a test, which maps its own names.
 */
const DOH = {
  cloudflare: 'https://cloudflare-dns.com/dns-query',
  quad9: 'https://dns.quad9.net/dns-query',
  google: 'https://dns.google/dns-query',
  mullvad: 'https://dns.mullvad.net/dns-query'
};
function applySecureDns(prefs, log) {
  if (INCOGNITO || OFFLINE_MODE || typeof app.configureHostResolver !== 'function') return;
  const choice = prefs.get('secureDns');
  try {
    app.configureHostResolver(choice === 'off' ? { secureDnsMode: 'off' }
      : DOH[choice] ? { secureDnsMode: 'secure', secureDnsServers: [DOH[choice]] }
        : { secureDnsMode: 'automatic' });
  } catch (err) {
    log(`secure DNS: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Smoke test - exercises the full lifecycle headlessly                */
/* ------------------------------------------------------------------ */

function runSmokeTest({ tabs, governor, shell, windowOps, prefs, bookmarks, runCommand, history, context, credentials, vault,
                       blocker, sitePrefs, spaces, passkeys, getExtensions = () => null, readingList = null, getSync = () => null,
                       getWebApps = () => null }) {
  const { runSmoke } = require('./testing/smoke');
  runSmoke({ tabs, governor, shell, windowOps, app, cfg, prefs, menuModel, toggleDevTools, openInternalPage, bookmarks,
            senderPage: (t, sender) => senderPage(t, shell, sender),
            // The command dispatcher itself, so the suite exercises find and
            // the context menu the way a keystroke does rather than by calling
            // into their parts.
            runCommand: (command, payload, sender = null) => runCommand(command, payload, sender),
            history, context, credentials, vault, blocker, sitePrefs, spaces, passkeys,
            getExtensions, readingList, getSync, getWebApps }).then((code) => {
    app.exit(code);
  }).catch((err) => {
    console.error('[smoke] failed:', err.stack || err.message);
    app.exit(1);
  });
}

module.exports = { normaliseUrl, menuModel, openInternalPage, senderPage, topSites };
