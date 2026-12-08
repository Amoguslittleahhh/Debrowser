'use strict';

/**
 * Site icons, fetched by the browser rather than by the page that shows them.
 *
 * Three views draw a site's logo - the tab strip, the task manager and the
 * history list - and the obvious way to do that is to point an `<img>` at the
 * site's own favicon address. That works, and it has a problem worth more than
 * the convenience: an `<img>` in a page is fetched *by that page*, with that
 * session's cookies. Opening a history list of two hundred sites would send a
 * cookie-bearing request to every one of them, announcing that the user is
 * looking at their history. Chrome does not do that; it keeps a local favicon
 * store and serves from it.
 *
 * So the pages ask `debrowser://icon?url=…` instead, and the fetch happens
 * here, in the browser process, with `credentials: 'omit'` - no cookies, no
 * session, no identity. The net stack caches the result, so a redraw costs
 * nothing.
 *
 * ## Why there is an allowlist
 *
 * Measured, and the reason this file is not fifteen lines: **a website can
 * reference `debrowser://` subresources.** A probe embedding
 * `<img src="debrowser://icon?url=…">` in a plain http page reached this
 * handler. Without a restriction the route would be a general-purpose fetch
 * proxy that any site could aim at any address - stripped of cookies, but also
 * stripped of that page's own CSP and of mixed-content blocking, which are
 * exactly the protections it would be worth bypassing.
 *
 * The referrer is not the answer either: the same probe showed it arrives
 * *empty* for our own pages and populated for the website, so a rule could be
 * written - and a hostile page can send an empty one on purpose with
 * `referrerpolicy="no-referrer"`. It is not a boundary.
 *
 * What is a boundary is: only fetch an icon this browser has already been told
 * about. Two things qualify, and nothing else:
 *
 *   1. `<origin>/favicon.ico` - the well-known path, the one Chromium itself
 *      tries, and a URL any page could already request directly with cookies
 *      attached. Allowing it grants nothing that was not already available.
 *   2. An address Chromium reported for a page the user actually loaded, or
 *      one the history store recorded from such a page. Getting a URL into
 *      that set means having been visited, at which point the icon has already
 *      been fetched once by the page itself.
 */

const { net } = require('electron');

/**
 * Where icon fetches go out from. The default session in the normal browser.
 *
 * In a private window, the circuit of the tab showing that site, or nowhere:
 * one session of its own for every icon put every site the user had open
 * through one exit, which could then see them side by side - the link Tor's
 * per-site circuits exist to break. The tab's own circuit has already carried
 * that site, so its icon tells the exit nothing new. No tab, no fetch: the row
 * shows the site's letter.
 */
let fetcher = (url, init) => net.fetch(url, init);
function useSession(pick) {
  fetcher = (url, init) => {
    const ses = pick(url);
    return ses ? ses.fetch(url, init) : Promise.resolve(new Response(null, { status: 404 }));
  };
}

/** Longest an icon fetch may take before the row falls back to its letter. */
const TIMEOUT_MS = 6000;

/** A favicon larger than this is not a favicon. */
const MAX_BYTES = 256 * 1024;

/**
 * How many reported icon addresses are remembered.
 *
 * Bounded because this is the browser process and the set would otherwise grow
 * with every distinct site of a long session. Oldest out first: a Set iterates
 * in insertion order, so the eviction is the first key it yields.
 */
const MAX_REMEMBERED = 2000;

/** @type {Set<string>} icon addresses Chromium has reported to us */
const seen = new Set();

/** Is this an address we are willing to fetch at all? */
function parse(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url;
}

/**
 * Note an icon address Chromium reported, so it may later be fetched.
 *
 * Called for every `page-favicon-updated`, and once at startup for the
 * addresses the history store already holds - those came from this same event
 * in an earlier session.
 */
function remember(raw) {
  const url = parse(raw);
  if (!url) return false;
  // Not an address on this machine or its network. A page chooses what its
  // <link rel=icon> says, and the browser then fetched it from the main
  // process - a GET to the user's router on any website's say-so. A local
  // site's own icon still loads through the default paths below.
  if (require('./incognito/policy').isLocalHost(url.hostname)) return false;
  if (seen.has(url.href)) return true;
  if (seen.size >= MAX_REMEMBERED) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(url.href);
  return true;
}

/** Remember a list, ignoring anything unusable. Returns how many were kept. */
function rememberAll(list) {
  let kept = 0;
  for (const raw of list || []) if (remember(raw)) kept++;
  return kept;
}

/**
 * The paths a site's icon is at when the page never said.
 *
 * Both are fixed paths on the page's own origin, which is what keeps them
 * inside what this route will fetch without having been told: a page cannot
 * name them, it can only be on the origin they belong to. `apple-touch-icon` is
 * here because a real number of sites ship one and no favicon.ico, and the
 * alternative for those is the letter chip - which is what apple.com showed
 * until the renderer started trying more than one address. See `showIcon` in
 * theme.js, which decides the order.
 */
const DEFAULT_PATHS = new Set(['/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']);

/**
 * May this address be fetched? A default path is always allowed; anything
 * else has to have been reported for a page that was actually loaded.
 */
function allowed(raw) {
  const url = parse(raw);
  if (!url) return false;
  // Never this machine or its network, not even at a default path: a website
  // can name any address here, and whether an icon loads would tell it what
  // answers on the user's network.
  if (require('./incognito/policy').isLocalHost(url.hostname)) return false;
  if (DEFAULT_PATHS.has(url.pathname) && !url.search) return true;
  return seen.has(url.href);
}

/**
 * Serve `debrowser://icon?url=…`.
 *
 * Every refusal is a 204 with no body, and that is deliberate: the `<img>`
 * fires `error` and falls back to the site's letter, so there is one failure
 * path for "not allowed", "did not answer", "answered with a page instead of
 * an image" and "took too long". Not a 404: showIcon (theme.js) tries up to six
 * addresses per site, and each 404 was a "Failed to load resource" error in
 * the page's console - 24 of them on one new tab page.
 */
const NONE = () => new Response(null, { status: 204 });
/** The asking page's origin when it is one of the browser's own, else null. */
function ownOrigin(request) {
  const origin = request.headers && request.headers.get && request.headers.get('origin');
  return /^debrowser(-ui)?:\/\/[a-z0-9-]+$/.test(origin || '') ? origin : null;
}

async function serve(request, log = () => {}) {
  const target = new URL(request.url).searchParams.get('url');
  if (!allowed(target)) {
    log('icons', `refused ${String(target).slice(0, 120)}`);
    return NONE();
  }

  try {
    // Redirects followed by hand, each hop checked: followed blindly, a public
    // address could bounce the request to one on the user's own network.
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let at = target;
    let res = null;
    for (let hop = 0; hop < 4; hop++) {
      res = await fetcher(at, {
        // No cookies, no identity. The whole point of routing through here.
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'manual',
        signal
      });
      if (res.status < 300 || res.status >= 400) break;
      const next = parse(new URL(res.headers.get('location') || '', at).href);
      if (!next || require('./incognito/policy').isLocalHost(next.hostname)) return NONE();
      at = next.href;
      res = null;
    }
    if (!res || !res.ok) return NONE();

    const type = res.headers.get('content-type') || '';
    if (!/^image\//i.test(type)) return NONE();

    const body = Buffer.from(await res.arrayBuffer());
    if (!body.length || body.length > MAX_BYTES) return NONE();

    return new Response(body, {
      headers: {
        'Content-Type': type,
        // A site's icon does not change often, and a redraw of the history list
        // should not be a round trip per row.
        'Cache-Control': 'public, max-age=86400',
        // Readable by the browser's own pages only (and no one else), so the
        // strip can tell a dark glyph from a logo (markDarkGlyph in theme.js).
        ...(ownOrigin(request) ? { 'Access-Control-Allow-Origin': ownOrigin(request), Vary: 'Origin' } : {})
      }
    });
  } catch (err) {
    log('icons', `${target}: ${err.message}`);
    return NONE();
  }
}

module.exports = { remember, rememberAll, allowed, serve, useSession, MAX_REMEMBERED };
