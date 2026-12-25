'use strict';

/**
 * Third-party cookies, blocked.
 *
 * A cookie set by one site while you are on another - an ad network's, set
 * from inside every page that carries its ads - is how you are followed from
 * site to site. Safari, Firefox and Brave refuse them; Chrome still does not.
 * Electron gives no switch for it, so it is done on the wire: a request from a
 * page to a *different site* goes out without its cookies, and anything it
 * tries to set on the way back is dropped.
 *
 * "Site" is the registrable domain - `mail.google.com` and `accounts.google.com`
 * are one site, `google.com` and `youtube.com` are two - by the public suffix
 * list (tldts). The page is the top of the frame tree, so an iframe of the page
 * is judged against the page, not against itself.
 *
 * Some sign-in widgets and embedded comment boxes need them. The padlock turns
 * them back on for the site in front (site-prefs.js `thirdPartyCookies`).
 */

const { getDomain } = require('tldts-experimental');
const { WebHooks } = require('../web-hooks');

function siteOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (!/^(https?|wss?):$/.test(protocol)) return null;
    // Private suffixes count: alice.github.io and bob.github.io are two sites.
    return getDomain(hostname, { allowPrivateDomains: true }) || hostname;
  } catch {
    return null;
  }
}

/** The page a request is for: the top of its frame, or the tab's own address. */
function pageOf(details) {
  try {
    const top = details.frame?.top?.url;
    if (top) return top;
  } catch { /* frame gone */ }
  try {
    const wc = details.webContents;
    if (wc && !wc.isDestroyed()) return wc.getURL();
  } catch { /* going */ }
  return null;
}

/** Whether a request goes to a different site from the page it is for. */
function isThirdParty(requestUrl, pageUrl) {
  const page = siteOf(pageUrl);
  const target = siteOf(requestUrl);
  return Boolean(page && target && page !== target);
}

/**
 * Sign-in providers whose own frames, drawn inside a site, sign the user in:
 * Google's "Sign in with Google" and "Continue as ...", Apple's and
 * Microsoft's buttons, Facebook's. Their frame and what it loads keep the
 * provider's cookies - nothing else from them does, and no one else's.
 */
const SIGN_IN_FRAMES = /(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|www\.facebook\.com)$/i;
function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}
function isSignInFrame(details) {
  if (!SIGN_IN_FRAMES.test(hostOf(details.url))) return false;
  if (details.resourceType === 'subFrame') return true;
  let frameUrl = '';
  try { frameUrl = details.frame?.url || ''; } catch { /* frame gone */ }
  return SIGN_IN_FRAMES.test(hostOf(frameUrl)) && siteOf(frameUrl) === siteOf(details.url);
}

/**
 * Sites the user let in by opening their pop-up: what Firefox calls the
 * opener heuristic. A click on "Sign in with Okta" (or any SSO no list here
 * knows) opens the provider's window, and the site then embeds that provider
 * and needs its cookies to see the sign-in. A pop-up the user opened is as
 * good a "yes" as any: the provider gets its cookies on that site - and only
 * there - for 30 days. Page site -> provider site -> when it lapses.
 * shortcut: kept in memory, so a restart asks for the pop-up again; persist
 * in site-prefs if that proves annoying.
 */
const GRANT_MS = 30 * 24 * 3600 * 1000;
const grants = new Map();
function grantPopup(pageUrl, popupUrl) {
  const page = siteOf(pageUrl);
  const target = siteOf(popupUrl);
  if (!page || !target || page === target) return;
  if (!grants.has(page)) grants.set(page, new Map());
  grants.get(page).set(target, Date.now() + GRANT_MS);
}
function granted(pageUrl, requestUrl) {
  const until = grants.get(siteOf(pageUrl))?.get(siteOf(requestUrl));
  return Boolean(until && until > Date.now());
}

const dropHeader = (headers, name) => {
  let dropped = false;
  const out = {};
  for (const key in headers) {
    if (key.toLowerCase() === name) dropped = true;
    else out[key] = headers[key];
  }
  return dropped ? out : null;
};

class ThirdPartyCookies {
  /**
   * @param {() => boolean} enabled - the setting, read live
   * @param {(pageUrl: string) => boolean} allowedOn - the user turned them on for this page's site
   */
  constructor(enabled, allowedOn) {
    this.enabled = enabled;
    this.allowedOn = allowedOn;
  }

  /** Whether this request's cookies are refused. */
  refuses(details) {
    if (details.resourceType === 'mainFrame' || this.enabled() === false) return false;
    const page = pageOf(details);
    return Boolean(page && isThirdParty(details.url, page) && !this.allowedOn(page) && !isSignInFrame(details) && !granted(page, details.url));
  }

  attach(session) {
    const hooks = WebHooks.for(session);
    hooks.onBeforeSendHeaders((details) => {
      // The headers first: most requests carry no cookie, and judging the site is the slow part.
      const headers = dropHeader(details.requestHeaders, 'cookie');
      return headers && this.refuses(details) ? { requestHeaders: headers } : undefined;
    });
    hooks.onHeadersReceived((details) => {
      const headers = dropHeader(details.responseHeaders, 'set-cookie');
      return headers && this.refuses(details) ? { responseHeaders: headers } : undefined;
    });
  }
}

module.exports = { ThirdPartyCookies, isThirdParty, isSignInFrame, siteOf, grantPopup, granted };
