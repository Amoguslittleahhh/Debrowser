'use strict';

/**
 * "Follow redirects to other sites" (Settings → Privacy). On, the default, a
 * site that sends the tab to another site gets its way, as in every browser.
 * Off, the tab stays put and a toast asks first - Firefox's old "warn when
 * websites try to redirect" for meta refresh, widened to server redirects and
 * script. Same-site hops (http to https, www, /login) always go: holding
 * those would stop half the web for nothing.
 *
 * Counted as the site's doing: any server redirect to another site, and a
 * page leaving for another site with no click or key in the tab just before.
 */

const { getDomain } = require('tldts-experimental');

/** How recent a click or key must be to count as the user's (Chrome's user activation lasts 5s; a link click navigates at once). */
const GESTURE_MS = 1000;

const siteOf = (url) => {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return getDomain(u.hostname) || u.hostname;
  } catch { return null; }
};

/** Whether going `from` → `to` leaves one web site for another. Non-web addresses are never held. */
function crossSite(from, to) {
  const a = siteOf(from);
  const b = siteOf(to);
  return Boolean(a && b && a !== b);
}

/**
 * Watch one tab's renderer. `follow()` reads the setting; `ask(from, to, go)`
 * shows the question, and `go()` loads `to` with redirects let through until
 * the next page commits.
 */
function bind(wc, { follow, ask }) {
  let lastInput = 0;
  let hop = '';           // the address the current navigation is at, redirect by redirect
  let passing = false;    // the user said go: let this navigation's redirects through
  wc.on('input-event', (_e, input) => {
    if (/^(mouseDown|keyDown|rawKeyDown|gestureTap|touchStart)$/.test(input.type)) lastInput = Date.now();
  });
  wc.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) hop = url;
  });
  wc.on('did-navigate', () => { passing = false; });
  // A "Go there" that failed: the next navigation gets asked about again.
  wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => { if (isMainFrame && code !== -3) passing = false; });
  const hold = (event, from, to) => {
    if (passing || follow() || !crossSite(from, to)) return false;
    event.preventDefault();
    ask(from, to, () => {
      if (wc.isDestroyed()) return;
      passing = true;
      wc.loadURL(to, { httpReferrer: from }).catch(() => {});
    });
    return true;
  };
  wc.on('will-redirect', (event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    if (!hold(event, hop, url)) hop = url;
  });
  wc.on('will-navigate', (event, url) => {
    if (Date.now() - lastInput < GESTURE_MS) return;
    hold(event, wc.getURL(), url);
  });
}

module.exports = { bind, crossSite };
