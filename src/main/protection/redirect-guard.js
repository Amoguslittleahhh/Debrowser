'use strict';

/**
 * Redirect guard: stops sites sending a tab elsewhere against the user's will
 * - pop-ups nobody asked for, a click on nothing taking the tab away, a tab
 * moved behind the pop-up it opened (tab-under), an ad frame moving the page,
 * chains of sites with no click, and onion pages leaving for the clearnet or
 * a lookalike onion. The rules are in Rust (native/adblock/src/redirect.rs);
 * this side tells it what happened and acts on the answer. Plan and research:
 * research/redirect-guard/ in the project files.
 *
 * Normal windows, private windows and `--terminal` all bind tabs here. A
 * build without the Rust module has no guard, and Settings says so.
 */

const { ipcMain } = require('electron');
const { getDomain } = require('tldts-experimental');
const rust = require('./rust-engine');
const TRUSTED = require('./trusted-sites.json');

/** Government and academic endings, trusted wherever they are. */
const TRUSTED_ENDINGS = /\.(gov|mil|gov\.sg|edu\.sg|gov\.uk|gov\.au|gc\.ca|gouv\.fr|bund\.de|go\.jp|gov\.in|gov\.my|go\.id|gov\.ph|go\.th|gov\.cn|gov\.hk|govt\.nz|europa\.eu)$/i;

let guard;
/** The Labs setting, as main.js or the terminal reads it. Off until told. */
let isOn = () => false;
function configure({ enabled }) { if (enabled) isOn = enabled; }

function engine() {
  if (guard !== undefined) return guard;
  const mod = rust.load();
  guard = mod && mod.Guard ? new mod.Guard() : null;
  if (guard) guard.setTrusted(TRUSTED);
  return guard;
}

// What the user pressed, from probe-preload.js (and the terminal's preload).
// Synchronous, so the press is known before the navigation it causes reaches
// will-navigate (two pipes, no order between them otherwise). Always answered,
// with or without the engine, or the page would wait on it.
ipcMain.on('debrowser:pressed', (event, p) => {
  event.returnValue = 0;
  const g = engine();
  if (!g || !p || typeof p !== 'object') return;
  g.pressed(event.sender.id, Date.now(), site(String(p.href || '')) || '', Boolean(p.control), Boolean(p.overlay),
    p.swapped && p.swapped !== p.href ? site(String(p.swapped)) || '' : '');
});

// Whether pages should report presses at all: the guard is here and on.
// Pages ask once (probe-preload.js); main.js tells open pages on a change.
ipcMain.handle('debrowser:guard-on', () => Boolean(engine()) && isOn() === true);

/** Whether this build has the guard. */
const available = () => Boolean(engine());

/** A web address's registrable site; for onion and bare hosts, the host. */
function site(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname;
    if (host.endsWith('.onion')) return host.split('.').slice(-2).join('.');
    const s = getDomain(host) || host;
    if (TRUSTED_ENDINGS.test(host) && guard) guard.trust(s);
    return s;
  } catch { return null; }
}
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };

/** Sites the user has made theirs (bookmarks, saved passwords, Always allow). */
function trustUserSites(urls) {
  const g = engine();
  if (!g) return;
  for (const u of urls) { const s = site(u) || (/^[\w.-]+$/.test(u) ? getDomain(u) || u : null); if (s) g.trust(s); }
}
/** Onion addresses the user knows, for the lookalike check. */
function knownOnions(urls) {
  const g = engine();
  if (g) g.setOnions([...new Set(urls.map(hostOf).filter((h) => h.endsWith('.onion')))]);
}

const isGesture = (type) => /^(mouseDown|rawKeyDown|keyDown|gestureTap|touchEnd)$/.test(type);

/**
 * Watch one tab's renderer. `enabled()` reads the setting; `held(info, go)`
 * tells the user (info: { from, to, verdict, kind }) and `go()` loads `to`
 * anyway. Returns nothing; everything is undone with the renderer.
 */
function bind(wc, { enabled = () => isOn(), held = () => {} } = {}) {
  const g = engine();
  if (!g || wc.isDestroyed()) return;
  const id = wc.id;
  let hop = '';
  wc.on('input-event', (_e, input) => {
    if (isGesture(input.type) && input.key !== 'Escape') g.input(id, Date.now(), /key/i.test(input.type));
  });
  const stop = (event, from, to, verdict, kind) => {
    event.preventDefault();
    held({ from, to, verdict, kind }, () => {
      if (wc.isDestroyed()) return;
      wc.loadURL(to, { httpReferrer: from }).catch(() => {});
    });
  };
  wc.on('will-navigate', (event) => {
    const to = event.url;
    if (!event.isMainFrame || !enabled()) return;
    const from = wc.getURL();
    const init = event.initiator;
    const main = wc.mainFrame;
    let kind = 'page';
    if (init && main && init !== main) {
      const top = init.top;
      if (top && top !== main) kind = 'opener';
      else if (site(init.url) && site(init.url) !== site(from)) kind = 'frame';
    }
    const verdict = g.navigate(id, Date.now(), site(from) || '', site(to) || '', hostOf(to), kind);
    if (verdict === 'allow') return;
    stop(event, from, to, verdict, kind);
  });
  // The browser's own loads (address bar, bookmark, back/forward, reload,
  // Go there) are the user's. Marked where the browser starts them - pages
  // cannot call these - and not from a missing initiator, which a page also
  // gets by starting the load from a frame it then deletes.
  const own = (obj, name, url) => {
    const fn = obj?.[name];
    if (typeof fn !== 'function') return;
    obj[name] = function (...args) {
      if (!wc.isDestroyed()) g.typed(id, Date.now(), site(url(args)) || '');
      return fn.apply(this, args);
    };
  };
  const entry = (i) => { try { return wc.navigationHistory.getEntryAtIndex(i)?.url; } catch { return ''; } };
  const at = (offset) => { try { return entry(wc.navigationHistory.getActiveIndex() + offset); } catch { return ''; } };
  own(wc, 'loadURL', ([u]) => u);
  for (const h of [wc.navigationHistory, wc]) {
    own(h, 'goBack', () => at(-1));
    own(h, 'goForward', () => at(1));
    own(h, 'goToIndex', ([i]) => entry(i));
    own(h, 'goToOffset', ([o]) => at(o));
  }
  for (const name of ['reload', 'reloadIgnoringCache']) own(wc, name, () => wc.getURL());
  wc.on('did-start-navigation', (event) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    hop = event.url;
  });
  wc.on('will-redirect', (event) => {
    if (!event.isMainFrame || event.isSameDocument || !enabled()) return;
    const to = event.url;
    const verdict = g.navigate(id, Date.now(), site(hop) || '', site(to) || '', hostOf(to), 'redirect');
    if (verdict === 'allow') { hop = to; return; }
    stop(event, hop, to, verdict, 'redirect');
  });
  wc.on('did-navigate', (_e, url) => g.committed(id, site(url) || ''));
  wc.once('destroyed', () => g.close(id));
}

/**
 * A page asks for a pop-up (any disposition: a new window, or a link opened
 * in a new tab). "allow" or "block". No guard, or turned off: "allow".
 */
function popup(wc, url) {
  const g = engine();
  if (!g || !isOn() || wc.isDestroyed()) return 'allow';
  return g.popup(wc.id, Date.now(), site(wc.getURL()) || '', site(url) || '');
}

module.exports = { available, configure, bind, popup, site, trustUserSites, knownOnions };
