'use strict';

/**
 * The built-in ad and tracker blocker.
 *
 * Ghostery's engine (MPL-2.0, the one in Ghostery's own extension) with the
 * lists uBlock Origin users know: EasyList, EasyPrivacy, Peter Lowe's and
 * uBlock's own, plus - unless turned off - the cookie-notice lists, which hide
 * "we use cookies" banners without clicking anything in them.
 *
 * The lists are fetched and compiled once a week, after startup, and the
 * compiled engine is kept on disk, so a start reads one file instead of
 * parsing a hundred thousand rules. If a refresh fails, the last engine keeps
 * working, however old; with none at all the browser simply does not block
 * until one arrives.
 *
 * Three ways it acts on a page:
 *   - requests for ads and trackers are cancelled (web-hooks.js);
 *   - a page's own policy header can be tightened by a list's `$csp` rule;
 *   - "cosmetic" rules hide what is left - the empty ad frame, the cookie
 *     notice - through a small script the engine's package ships, which asks
 *     here for the rules that apply to its page.
 *
 * Off for a site when the user says so in the site panel (site-prefs.js), and
 * off everywhere with the setting. Never in a private window: Tor Browser's
 * reasoning holds - a blocker makes a browser that looks different from every
 * other copy of it, which is what a private window must not do.
 */

const fs = require('fs');
const path = require('path');
const { ipcMain, net } = require('electron');
const fingerprinters = require('./fingerprinters');
const { withFingerprinters } = fingerprinters;
const { WebHooks } = require('../web-hooks');

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const FILE = 'engine.bin';
const RUST_FILE = 'engine-rust.bin';   // Labs (rust-engine.js): both engines in one file

let ghostery = null;
const lib = () => (ghostery ||= require('@ghostery/adblocker-electron'));

/** Which lists, by the two settings. The cookie lists only when asked for. */
function listsFor(cookieBanners) {
  const { adsAndTrackingLists, fullLists } = lib();
  // Plus the fingerprinters Firefox blocks by default (fingerprinters.js).
  if (!cookieBanners) return [...adsAndTrackingLists, fingerprinters.URL];
  // fullLists adds "annoyances-others" too - newsletter pop-ups, social
  // widgets - which breaks more than it fixes for most people. Cookies only.
  return [...fullLists.filter((url) => adsAndTrackingLists.includes(url) || /cookie/i.test(url)), fingerprinters.URL];
}

/**
 * Was a saved engine built from today's lists? One written before the list set
 * changed (a list added in an update) is rebuilt now, not up to a week later.
 */
function sameLists(info, cookies) {
  return Array.isArray(info.urls) && info.urls.join('\n') === listsFor(cookies).join('\n');
}

class ContentBlocker {
  /**
   * @param {object} opts
   * @param {string|null} opts.dir - where the compiled engine is kept; null: nowhere
   * @param {() => boolean} opts.enabled - the setting, read live
   * @param {() => boolean} opts.cookieBanners - the cookie-notice setting
   * @param {import('./site-prefs').SitePrefs} opts.sitePrefs - where the user turned it off
   * @param {(...a) => void} [opts.log]
   * @param {string|null} [opts.rules] - a list to use instead of the real ones (tests)
   * @param {() => boolean} [opts.rust] - Labs: network matching in Rust, read live
   */
  constructor({ dir, enabled, cookieBanners, sitePrefs, log = () => {}, rules = null, rust = () => false }) {
    this.dir = dir ? path.join(dir, 'blocker') : null;
    this.enabled = enabled;
    this.cookieBanners = cookieBanners;
    this.sitePrefs = sitePrefs;
    this.log = log;
    this.rules = rules;
    this.rust = rust;
    this.engine = null;
    /** Labs: the Rust engine that answers per request instead of Ghostery; null when off. */
    this.native = null;
    this.engineRust = false;
    this.engineCookies = null;
    this.loading = null;
    /** Requests blocked since start, and per page (webContents id) since it last navigated. */
    this.total = 0;
    this.perPage = new Map();
    /** Blocked addresses per page, with how many times each was asked for. */
    this.seen = new Map();
    /** Pages whose closing already clears both maps: one listener each, not one per navigation. */
    this.watched = new WeakSet();
    this.onBlocked = () => {};
  }

  get file() { return this.dir ? path.join(this.dir, FILE) : null; }

  /** The Labs setting, where this build has the module. */
  wantsRust() { return this.rust() === true && (this.rustPresent ??= require('./rust-engine').present()); }

  /** Load the engine: the one on disk if it is fresh and built for these lists, else build one. */
  load() {
    if (this.loading) return this.loading;
    const cookies = this.cookieBanners() !== false;
    const rust = this.wantsRust();
    this.loading = (rust ? this.buildRust(cookies) : this.build(cookies).then((engine) => ({ engine, native: null })))
      .then(({ engine, native }) => {
      // Turned off while it was loading: not kept (refresh).
      if (this.enabled() === false) return null;
      this.engine = engine;
      this.native = native;
      this.engineRust = rust;
      this.engineCookies = cookies;
      this.loadedAt = Date.now();
      return engine;
    }).catch((err) => {
      this.log(`blocker: no engine (${err?.message || err})`);
      return null;
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  /**
   * Compiled bytes for a list, from a helper process (list-worker.js) that
   * exits when it is done: parsing the real lists here took the browser
   * 235MB higher and still held 200MB of it seconds later, and stopped every
   * tab and the window while it ran. `here` is the old way, for when a helper
   * cannot be started. `compiledIn` says which it was.
   */
  async compile(job, here) {
    try {
      const bytes = await require('./list-helper').compileInHelper('blocker', job);
      this.compiledIn = 'helper';
      return bytes;
    } catch (err) {
      this.log(`blocker: compiling here (${err.message})`);
      this.compiledIn = 'browser';
      const made = await here();
      return Buffer.isBuffer(made) ? made : Buffer.from(made.serialize());
    }
  }

  async build(cookies) {
    const { ElectronBlocker } = lib();
    // A list given as text (the tests): compiled the same way as the real ones.
    if (this.rules !== null) {
      const bytes = await this.compile({ rules: this.rules },
        () => ElectronBlocker.parse(this.rules, { loadCosmeticFilters: true }));
      return ElectronBlocker.deserialize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }

    const file = this.file;
    const meta = file ? `${file}.json` : null;
    let stale = null;
    if (file) {
      try {
        const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
        const buffer = fs.readFileSync(file);
        const engine = ElectronBlocker.deserialize(new Uint8Array(buffer));
        this.builtAt = info.built;
        if (info.cookies === cookies && sameLists(info, cookies) && Date.now() - info.built < MAX_AGE_MS) return engine;
        stale = engine;
      } catch { /* none yet, or unreadable: build one */ }
    }
    try {
      // Chromium's network stack, not Node's: it follows the system's proxy.
      const bytes = await this.compile({ urls: listsFor(cookies) },
        () => ElectronBlocker.fromLists(withFingerprinters((url, init) => net.fetch(url, init)), listsFor(cookies),
          { loadCosmeticFilters: true }));
      const engine = ElectronBlocker.deserialize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      // The last week's engine, if there was one, goes now rather than at the
      // next collection: it is the other 8MB.
      stale = null;
      if (file) {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(`${file}.tmp`, bytes);
        fs.renameSync(`${file}.tmp`, file);
        fs.writeFileSync(meta, JSON.stringify({ built: Date.now(), cookies, urls: listsFor(cookies) }));
      }
      this.builtAt = Date.now();
      this.log(`blocker: lists compiled${cookies ? ', with cookie notices' : ''}`);
      return engine;
    } catch (err) {
      // Offline, or the lists' host is down: last week's engine beats none.
      if (stale) { this.log(`blocker: refresh failed, keeping the old lists (${err.message})`); return stale; }
      throw err;
    }
  }

  /**
   * Labs: Ghostery's engine for cosmetic filters and Rust's for requests, from
   * one file like build()'s. Any failure here falls back to Ghostery alone.
   */
  async buildRust(cookies) {
    const { ElectronBlocker } = lib();
    const rustEngine = require('./rust-engine');
    const open = (bytes) => {
      const { ghostery, rust } = rustEngine.unpack(bytes);
      return {
        engine: ElectronBlocker.deserialize(new Uint8Array(ghostery.buffer, ghostery.byteOffset, ghostery.byteLength)),
        native: rustEngine.load().Engine.deserialize(rust)
      };
    };
    try {
      if (this.rules !== null) return open(await this.compile({ rules: this.rules, rust: true }, () => rustEngine.compile({ rules: this.rules }, null)));
      const file = this.dir ? path.join(this.dir, RUST_FILE) : null;
      let stale = null;
      if (file) {
        try {
          const info = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
          const engines = open(fs.readFileSync(file));
          this.builtAt = info.built;
          if (info.cookies === cookies && sameLists(info, cookies) && Date.now() - info.built < MAX_AGE_MS) return engines;
          stale = engines;
        } catch { /* none yet, or unreadable: build one */ }
      }
      try {
        const urls = listsFor(cookies);
        const bytes = await this.compile({ urls, rust: true }, () => rustEngine.compile({ urls }, withFingerprinters((url, init) => net.fetch(url, init))));
        const engines = open(bytes);
        if (file) {
          fs.mkdirSync(this.dir, { recursive: true });
          fs.writeFileSync(`${file}.tmp`, bytes);
          fs.renameSync(`${file}.tmp`, file);
          fs.writeFileSync(`${file}.json`, JSON.stringify({ built: Date.now(), cookies, urls }));
        }
        this.builtAt = Date.now();
        this.log(`blocker: lists compiled for the Rust engine${cookies ? ', with cookie notices' : ''}`);
        return engines;
      } catch (err) {
        if (stale) { this.log(`blocker: refresh failed, keeping the old lists (${err.message})`); return stale; }
        throw err;
      }
    } catch (err) {
      this.log(`blocker: Rust engine unavailable, using Ghostery (${err.message})`);
      return { engine: await this.build(cookies), native: null };
    }
  }

  /**
   * Is blocking on for the page a request belongs to? The page is the top
   * document of the frame that asked - read from the frame first, because a
   * tab's own address can still be the one it is leaving while the new page's
   * first requests go out.
   */
  activeFor(wc, details = null) {
    if (!this.engine || this.enabled() === false) return false;
    // An extension's page whose site settings allow intrusive ads.
    if (this.exempt) {
      const page = safely(() => details?.frame?.top?.url) || safely(() => (wc && !wc.isDestroyed() ? wc.getURL() : null)) || '';
      if (this.exempt(String(page))) return false;
    }
    const host = hostOf(safely(() => details?.frame?.top?.url)) ||
      hostOf(safely(() => (wc && !wc.isDestroyed() ? wc.getURL() : null))) ||
      hostOf(details?.referrer);
    return !host || this.onFor(host);
  }

  /** The user's choice for a site: on unless they turned it off there. */
  onFor(host) {
    return this.sitePrefs.get(host, 'blocking') !== false;
  }

  /** How many requests were blocked on this page since it loaded. */
  countFor(wc) {
    return (wc && this.perPage.get(wc.id)) || 0;
  }

  /** Start blocking in a session. */
  attach(session) {
    const hooks = WebHooks.for(session);
    hooks.onBeforeRequest((details) => {
      if (details.resourceType === 'mainFrame') {
        // A new page: its count starts again.
        if (details.webContentsId) { this.perPage.delete(details.webContentsId); this.seen.delete(details.webContentsId); }
        return undefined;
      }
      if (!this.activeFor(details.webContents, details)) return undefined;
      let out;
      if (this.native) {
        // Labs: Rust answers. No redirect resources, so a $redirect rule blocks.
        if (this.native.check(details.url, sourceOf(details), details.resourceType, details.method || 'GET')) out = { cancel: true };
      } else {
        this.engine.onBeforeRequest(details, (result) => { out = result; });
      }
      if (out && (out.cancel || out.redirectURL)) {
        const id = details.webContentsId;
        let seen = id && this.seen.get(id);
        if (id && !seen) this.seen.set(id, seen = new Map());
        const wc = details.webContents;
        if (id && wc && !this.watched.has(wc)) {
          this.watched.add(wc);
          wc.once('destroyed', () => { this.seen.delete(id); this.perPage.delete(id); });
        }
        const times = seen ? (seen.get(details.url) || 0) + 1 : 1;
        if (seen && seen.size < 5000) seen.set(details.url, times);
        // A script that asks again the moment a blocked request fails (CNN
        // asked for one ad config 15,000 times in 40s) gets its answer later
        // each time - up to 10s - which slows the loop to a trickle.
        if (times >= 3) {
          const answer = out;
          return new Promise((resolve) => setTimeout(() => resolve(answer), Math.min(500 * (times - 2), 10000)));
        }
        if (times === 1) {
          this.total += 1;
          if (id) this.perPage.set(id, (this.perPage.get(id) || 0) + 1);
          this.onBlocked(id);
        }
      }
      return out;
    });
    hooks.onHeadersReceived((details) => {
      if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return undefined;
      if (!this.activeFor(details.webContents, details)) return undefined;
      let out;
      if (this.native) out = cspFrom(this.native, details);
      else this.engine.onHeadersReceived(details, (result) => { out = result; });
      return out;
    });

    session.registerPreloadScript({ type: 'frame', filePath: require.resolve('@ghostery/adblocker-electron-preload') });
    // The script's questions come in on one channel for every session.
    if (this.wired) return;
    this.wired = true;
    // Asked by that script, in every frame. Only a web page's frame gets an
    // answer, and only about itself: what comes back is styles and scripts put
    // into the frame that asked.
    const fromWeb = (event) => /^https?:/i.test(event.senderFrame?.url || '');
    ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', (event, url, msg) => {
      if (!fromWeb(event) || !this.activeFor(event.sender, { frame: event.senderFrame })) return undefined;
      return this.injectCosmetics(event.sender, event.senderFrame, msg);
    });
    ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', (event) => {
      if (!fromWeb(event) || !this.activeFor(event.sender, { frame: event.senderFrame })) return false;
      return this.engine.onIsMutationObserverEnabled(event);
    });
  }

  /**
   * The cosmetic rules for one frame, put into that frame. Not the engine's
   * own onInjectCosmeticFilters, which put every frame's styles and scripts
   * into the tab's top page: on YouTube each of its frames ran the page's
   * scriptlets there again, each run wrapping what the last one had wrapped,
   * until the player's script overflowed the stack and no player was drawn.
   * And each scriptlet runs in a scope of its own - two of the json-edit ones
   * both declare `class JSONPath`, which as bare scripts in one page is a
   * SyntaxError for every one after the first.
   */
  injectCosmetics(wc, frame, msg) {
    if (!frame || frame.isDestroyed?.()) return undefined;
    const url = frame.url;
    const { hostname = '', domain = '' } = require('tldts-experimental').parse(url);
    // Google's sign-in gets no scriptlets, for the reason probe-preload.js
    // leaves its functions alone: it reads changed ones as an embedded browser.
    if (hostname === 'accounts.google.com') return undefined;
    const first = msg === undefined;
    const { active, styles, scripts } = this.engine.getCosmeticsFilters({
      domain: domain || '',
      hostname: hostname || '',
      url,
      classes: msg?.classes,
      hrefs: msg?.hrefs,
      ids: msg?.ids,
      getBaseRules: first,
      getInjectionRules: first,
      getExtendedRules: false,
      getRulesFromHostname: first,
      getRulesFromDOM: !first,
      callerContext: { frameId: frame.routingId, processId: frame.processId, lifecycle: msg?.lifecycle }
    });
    if (active === false) return undefined;
    // No user gesture: the page's own scripts could spend it on pop-ups, sound or fullscreen.
    const run = (code) => frame.executeJavaScript(code, false).catch(() => {});
    if (styles.length > 0 && !frame.parent) {
      // The top page as before: a user stylesheet, which outranks the page's own.
      wc.insertCSS(styles, { cssOrigin: 'user' }).catch(() => {});
    } else if (styles.length > 0) {
      // A frame has no insertCSS. A stylesheet the page adopts is not subject to its policy on inline styles.
      run(`(()=>{try{const s=new CSSStyleSheet();s.replaceSync(${JSON.stringify(styles)});` +
        'document.adoptedStyleSheets=[...document.adoptedStyleSheets,s];}catch{}})();');
    }
    for (const script of scripts) run(`(function(){try{${script}\n}catch(e){}})();`);
    return undefined;
  }

  /** A setting changed: build an engine if there is none, or if the cookie lists came or went. */
  refresh() {
    // Off: the engine goes (8MB and more), rather than staying for the rest
    // of the session for nothing. On again, it is read back from disk.
    if (this.enabled() === false) { this.engine = null; this.native = null; return; }
    // Changed while one was loading: checked again once that one lands.
    if (this.loading) { this.loading.then(() => this.refresh()); return; }
    if (!this.engine || this.engineCookies !== (this.cookieBanners() !== false) ||
      this.engineRust !== this.wantsRust()) this.load();
  }
}

/**
 * The filters' $csp policy sent beside the page's own, as one more header
 * rather than merged into one: within a policy the first copy of a directive
 * wins, so merging let a filter's `script-src` override a stricter one of the
 * page's. Separate policies are all enforced, so this can only tighten.
 */
function cspFrom(native, details) {
  const raw = native.csp(details.url, sourceOf(details), details.resourceType);
  if (!raw) return undefined;
  const responseHeaders = { ...(details.responseHeaders || {}) };
  const name = Object.keys(responseHeaders).find((key) => key.toLowerCase() === 'content-security-policy')
    || 'content-security-policy';
  responseHeaders[name] = [...(responseHeaders[name] || []), raw];
  return { responseHeaders };
}

/**
 * The page a request is judged against: a navigation's own address; for a
 * frame being loaded, the page embedding it; else the frame that asked (its
 * origin, so an about:blank frame counts as its creator's).
 */
function sourceOf(details) {
  if (details.resourceType === 'mainFrame') return details.url;
  const frame = details.resourceType === 'subFrame' ? safely(() => details.frame?.parent) : safely(() => details.frame);
  const origin = safely(() => frame?.origin);
  return (origin && origin !== 'null' ? origin : safely(() => frame?.url)) || details.referrer || '';
}

function safely(read) {
  try { return read(); } catch { return null; }
}

function hostOf(url) {
  try { return url && /^https?:/i.test(url) ? new URL(url).hostname : null; } catch { return null; }
}

module.exports = { ContentBlocker };
