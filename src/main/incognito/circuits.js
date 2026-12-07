'use strict';

/**
 * One Tor circuit per private tab.
 *
 * Each tab gets an in-memory partition of its own - its own cookies, cache and
 * storage - bound to one of Tor's SOCKS ports. Tor never lets streams from two
 * ports share a circuit, so two tabs never leave Tor from the same exit at the
 * same time, and a site that sees both cannot link them by address. Links a
 * tab opens share its partition and its circuit, so signing in and then
 * opening a link in a new tab keeps you signed in.
 *
 * A tab that goes to another site goes over another circuit too, as Tor
 * Browser gives each site its own: the exit that carried one site never sees
 * the next. The request for the new site waits until the tab is on its new
 * circuit, so nothing of it leaves on the old one.
 *
 * The limit, said plainly: while a tab has pages open that it opened - a
 * sign-in popup, say - they share one partition and so one circuit, and the
 * tab keeps it whatever site it goes to. Moving them would cut the other
 * page's connections mid-use, and they share cookies anyway.
 */

const { session, webContents } = require('electron');
const mode = require('./mode');
const policy = require('./policy');

/**
 * Slot 0 is the fallback for contexts not set up here. Slot 1 carried site
 * icons until each icon went over its own tab's circuit (main.js); it is kept
 * out of the rotation, so anything arriving on it is something gone astray.
 */
const FIRST_TAB_SLOT = 2;
/** Fresh circuits one blocked page gets before the user is told instead. */
const MAX_ROTATIONS = 3;
/**
 * How long a tab keeps one circuit: Tor's own MaxCircuitDirtiness, after which
 * Tor gives new connections a new circuit. Chromium keeps connections open far
 * longer than that, so without help a tab left open stayed on its first
 * circuit for hours. The leak test shortens it (--leak-rotate-ms).
 */
const ROTATE_MS = (() => {
  const hit = process.argv.find((a) => a.startsWith('--leak-rotate-ms='));
  return hit && process.argv.includes('--smoke-test') ? Number(hit.split('=')[1]) : 10 * 60_000;
})();
/** Enough of a page to find a challenge marker in; block pages are short. */
const READ_PAGE = 'String(document.title + "\\n" + (document.body ? document.body.innerText : "")).slice(0, 8000)';

class Circuits {
  constructor(ctx) {
    this.ctx = ctx;
    /** When each slot was last handed out; the oldest is reused first. */
    this.handedOut = new Map();
    this.count = 0;
    this.clock = 0;
    /** Per tab id: the address being retried and how many circuits it has had. */
    this.tries = new Map();
    /** Tabs whose page was still refused after every retry. */
    this.gaveUp = new Set();
    this.watched = new WeakSet();
    /** Slots handed out with no open page on them, whose old circuits are still to close (freshen). */
    this.free = new Set();
    /** Per partition: the site its circuit has carried. */
    this.siteOn = new WeakMap();
    /**
     * Set by the owner to Tor's closeSlot: a slot handed out again may still
     * have a circuit from its last site, which Tor keeps using for up to ten
     * minutes. Closing it makes "a fresh circuit" mean a fresh one.
     */
    this.onFreshSlot = null;
    /** Per partition: when it went onto the circuit it is on. */
    this.since = new WeakMap();
    /** Rotations done at rest, for the leak test. */
    this.quietRotations = 0;
    const tick = setInterval(() => this.rotateIdle(), Math.min(30_000, Math.max(250, ROTATE_MS / 4)));
    tick.unref?.();
    policy.onTopLevel((ses, details) => this.forSite(ses, details.url));
  }

  /** The site a top-level address belongs to, for circuits; null for non-network ones. */
  static siteKey(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (!/^(https?|wss?):$/.test(parsed.protocol)) return null;
    return policy.isOnion(url) ? parsed.hostname : policy.siteOf(parsed.hostname);
  }

  /**
   * A top-level request is about to leave a partition. If it is for another
   * site than the partition's circuit has carried, and nothing else is open
   * in the partition, the partition moves to a fresh circuit first.
   * Resolves to whether it moved.
   */
  async forSite(ses, url) {
    const site = Circuits.siteKey(url);
    if (!site) return false;
    const before = this.siteOn.get(ses);
    this.siteOn.set(ses, site);
    // A new tab's first site: its slot was handed out moments ago, and may
    // still hold the circuit of whatever site was on it last.
    if (!before) { await this.freshen(mode.slotOf(ses)); this.since.set(ses, Date.now()); return false; }
    // Within one site - another page, a subdomain - the tab keeps its
    // circuit until that circuit is due to change, and then changes it as the
    // page is left, the one moment nothing of the page is still loading.
    if (before === site) {
      if (this.due(ses) && this.alone(ses)) await this.rotateInPlace(ses);
      return false;
    }
    if (!this.alone(ses)) return false;
    const slot = this.nextSlot();
    await this.freshen(slot);
    await mode.setSlot(ses, this.ctx, slot);
    this.since.set(ses, Date.now());
    try { ses.closeAllConnections(); } catch { /* older Electron */ }
    return true;
  }

  /** Whether only one page is open in this partition. */
  alone(ses) {
    return webContents.getAllWebContents()
      .filter((wc) => !wc.isDestroyed() && wc.session === ses && wc.getType() !== 'remote').length <= 1;
  }

  /** Whether this partition has been on its circuit for Tor's full term. */
  due(ses) {
    const since = this.since.get(ses);
    if (since === undefined) { this.since.set(ses, Date.now()); return false; }
    return Date.now() - since >= ROTATE_MS;
  }

  /**
   * A new circuit on the same slot, with nothing reloaded: the connections
   * are dropped, so the next request - the page's own, a background fetch,
   * an image as you scroll - opens a new one, on a new circuit. Cookies,
   * storage and the page as shown stay exactly as they were.
   */
  async rotateInPlace(ses) {
    const slot = mode.slotOf(ses);
    const shared = webContents.getAllWebContents().some((wc) => {
      try { return !wc.isDestroyed() && wc.session !== ses && mode.slotOf(wc.session) === slot; } catch { return false; }
    });
    // A slot another partition also uses (every slot held) keeps its
    // circuits: closing them would cut that partition's connections.
    if (!shared && this.onFreshSlot) {
      try { await this.onFreshSlot(slot); } catch { /* Tor not up */ }
    }
    try { ses.closeAllConnections(); } catch { /* older Electron */ }
    this.since.set(ses, Date.now());
    this.quietRotations += 1;
  }

  /**
   * Every partition that has had its circuit for Tor's full term and has
   * nothing loading or held open - an idle tab, a page being read - moves
   * to a new circuit without anything on screen changing.
   */
  rotateIdle() {
    const seen = new Set();
    for (const wc of webContents.getAllWebContents()) {
      let ses;
      try { if (wc.isDestroyed()) continue; ses = wc.session; } catch { continue; }
      if (seen.has(ses)) continue;
      seen.add(ses);
      const slot = mode.slotOf(ses);
      if (slot === undefined || slot < FIRST_TAB_SLOT || !this.siteOn.get(ses)) continue;
      if (this.due(ses) && policy.atRest(ses)) {
        this.rotateInPlace(ses).catch(() => {});
      }
    }
  }

  /**
   * The slot handed out longest ago, or never - among those no open page is
   * on. Reusing the oldest regardless put a long-lived tab (webmail, say) on
   * the same circuit as whatever site another tab moved to some twenty sites
   * later. Only with every slot held by an open page is one shared.
   */
  nextSlot() {
    const held = new Set();
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (!wc.isDestroyed()) held.add(mode.slotOf(wc.session));
      } catch { /* gone */ }
    }
    let best = FIRST_TAB_SLOT;
    let bestAt = Infinity;
    for (const free of [true, false]) {
      for (let slot = FIRST_TAB_SLOT; slot < mode.POOL_SIZE; slot++) {
        if (free && held.has(slot)) continue;
        const at = this.handedOut.get(slot) ?? -1;
        if (at < bestAt) { best = slot; bestAt = at; }
      }
      if (bestAt !== Infinity) break;
    }
    this.handedOut.set(best, ++this.clock);
    // A set, not the last one: a decoy's slot (camouflage.js) handed out
    // between a new tab's slot and its first page must not cancel that tab's.
    if (held.has(best)) this.free.delete(best); else this.free.add(best);
    return best;
  }

  /** Close a just-handed-out slot's old circuits, if no open page is on it. */
  async freshen(slot) {
    if (!this.free.has(slot) || !this.onFreshSlot) return;
    this.free.delete(slot);
    try { await this.onFreshSlot(slot); } catch { /* Tor not up: nothing to close */ }
  }

  /** A fresh partition on a fresh circuit, for a tab nothing opened. */
  newTabSession() {
    return mode.sessionWithSlot(session, `incognito-tab-${++this.count}`, this.nextSlot());
  }

  /**
   * Move a tab's partition to another circuit. Open connections are closed,
   * or keep-alive would carry the next request over the old one.
   */
  async newCircuit(ses) {
    const slot = this.nextSlot();
    await this.freshen(slot);
    mode.configureSession(ses, this.ctx, slot);
    // Resolves once new connections use the new port; the caller reloads
    // after this, and unawaited the reload could still go out on the old one.
    await mode.setSlot(ses, this.ctx, slot);
    try { ses.closeAllConnections(); } catch { /* older Electron */ }
    this.since.set(ses, Date.now());
    return slot;
  }

  /**
   * A tab finished loading. If the site answered with what looks like a
   * refusal of Tor - a 403, 429 or 503 carrying a challenge or block page -
   * the tab moves to another circuit, and so another exit, and loads again.
   * At most MAX_ROTATIONS times for one address; after that the tab is
   * marked, so the window can say the site refuses Tor rather than loop.
   *
   * Resolves to 'ok', 'rotated' or 'gave-up'.
   */
  async checkBlocked(tab) {
    if (!tab.isLive) return 'ok';
    const wc = tab.wc;
    const id = wc.id;
    if (!this.watched.has(wc)) {
      this.watched.add(wc);
      wc.once('destroyed', () => policy.forget(id));
    }
    const url = wc.getURL();
    const status = policy.statusFor(id);
    let blocked = false;
    // The page is only read when the status already says "refused": most
    // loads never reach the renderer round trip.
    if (policy.BLOCK_STATUSES.has(status)) {
      const text = await wc.executeJavaScriptInIsolatedWorld(999, [{ code: READ_PAGE }]).catch(() => '');
      blocked = !wc.isDestroyed() && wc.getURL() === url && policy.looksBlocked(status, text);
    }
    const tries = this.tries.get(tab.id);
    if (!blocked) {
      this.forgetTab(tab.id);
      return 'ok';
    }
    const n = tries && tries.url === url ? tries.n : 0;
    if (n >= MAX_ROTATIONS) {
      this.gaveUp.add(tab.id);
      return 'gave-up';
    }
    this.tries.set(tab.id, { url, n: n + 1 });
    this.gaveUp.delete(tab.id);
    await this.newCircuit(tab.session);
    if (!wc.isDestroyed()) wc.reload();
    return 'rotated';
  }

  /** Whether this tab's page refused every circuit it was given. */
  refused(tabId) {
    return this.gaveUp.has(tabId);
  }

  forgetTab(tabId) {
    this.tries.delete(tabId);
    this.gaveUp.delete(tabId);
  }
}

module.exports = { Circuits, FIRST_TAB_SLOT, MAX_ROTATIONS, ROTATE_MS };
