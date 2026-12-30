'use strict';

/**
 * Browsing history: what has been visited, and when.
 *
 * Storage follows `bookmarks.js`, which follows `prefs.js`: plain JSON under
 * `userData`, atomic tmp-and-rename writes, and a file hand-edited into
 * nonsense loads as empty rather than stopping the browser. It is deliberately
 * readable - history is the user's own record of their browsing and encrypting
 * it here would only hide it from them, since anything with access to the file
 * also has access to the key.
 *
 * Two departures from the bookmark store, both because this one is written by
 * the browser rather than by the user:
 *
 * **One row per URL, not one per visit.** A visit log is unbounded in exactly
 * the workload this browser is for - thirty tabs reloading through a day - and
 * this process is the one whose memory the whole project is about. So a repeat
 * visit moves the existing row to the front and increments a counter, which
 * keeps the store proportional to the number of distinct pages seen rather
 * than to the number of times they were seen. What is lost is being able to
 * ask "when did I read that, the first time"; what is kept is every page,
 * which is what the question "where was I yesterday" actually needs.
 *
 * **Writes are debounced.** Navigation fires far more often than a bookmark is
 * saved, and serialising a ten-thousand-entry file synchronously on each one
 * would put a disk write on the navigation path. Changes are held for a few
 * seconds and flushed together; `flush()` exists so quitting does not lose the
 * tail.
 */

const fs = require('fs');
const { setAside } = require('../set-aside');
const path = require('path');
const { app } = require('electron');

const FILE = 'history.json';

/**
 * How many distinct pages are remembered.
 *
 * Chrome keeps ninety days and prunes by age. This prunes by count instead,
 * because a count is what bounds the memory this process holds: the whole list
 * is resident while the browser runs. Ten thousand entries is roughly 1.5MB of
 * JSON, which is a fair price for a history that goes back months.
 */
const MAX_ENTRIES = 10_000;

/** Longest title kept; past this it is not a title. */
const MAX_TITLE = 400;

/** How long changes are held before the file is written. */
const SAVE_DELAY_MS = 4000;
/** How long after a visit a page's title and icon still count as arriving. */
const SETTLING_MS = 30_000;
const LATE_TITLE_DELAY_MS = 10 * 60_000;
/** An address a page rewrites sooner than this was passed through, not visited. */
const PASSING_MS = 5000;

/**
 * Schemes worth remembering.
 *
 * `debrowser:` is left out on purpose: a history full of "Settings" and "New
 * tab" is noise, and the pages are one keystroke away anyway. `javascript:`
 * and `data:` are refused for the reason the bookmark store refuses them - a
 * row in this list is one click from being navigated to.
 */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'file:']);

/** An entry's arrivals, or its visits when it was recorded before they were counted. */
function arrivalsOf(entry) {
  return Number.isFinite(entry.arrivals) ? entry.arrivals : entry.visits || 1;
}

function safeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (!SAFE_SCHEMES.has(parsed.protocol)) return null;
  return parsed.href;
}

/**
 * The icon address worth storing for a page, or null when it can be derived.
 *
 * `null` for anything that is the default `<origin>/favicon.ico`, for a
 * non-http(s) icon, or for anything unparseable - the history page falls back
 * to the derived address and then to the site's initial, so the cost of
 * returning null here is never a broken row.
 */
function customIcon(pageUrl, iconUrl) {
  if (typeof iconUrl !== 'string' || !iconUrl) return null;
  let icon, page;
  try {
    icon = new URL(iconUrl);
    page = new URL(pageUrl);
  } catch {
    return null;
  }
  if (icon.protocol !== 'http:' && icon.protocol !== 'https:') return null;
  if (icon.href === `${page.origin}/favicon.ico`) return null;
  return icon.href.slice(0, 2048);
}

function cleanTitle(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  return text || fallback;
}

class History {
  /**
   * @param {(...args: any[]) => void} [log]
   * @param {{dir?: string, enabled?: () => boolean}} [options]
   */
  constructor(log = () => {}, { dir = null, enabled = () => true } = {}) {
    this.log = log;
    this.dir = dir || app.getPath('userData');
    this.file = path.join(this.dir, FILE);
    /** @type {() => boolean} read live, so turning recording off takes effect at once */
    this.enabled = enabled;
    /** @type {Array<{id:string, url:string, title:string, visitedAt:number, visits:number}>} */
    this.items = [];
    this.saveTimer = null;
    /** When `saveTimer` fires, so an earlier save can take its place. */
    this.saveDue = 0;
    /** Whether anything has changed since the last write. See flush. */
    this.dirty = false;
    this.load();
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;                       // no file yet is the normal first run
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.log(`history: ${this.file} is not valid JSON, starting empty (${err.message})`);
      setAside(this.file, this.log);
      return;
    }

    const list = Array.isArray(parsed) ? parsed : parsed && parsed.items;
    if (!Array.isArray(list)) return;

    this.items = list
      .map((entry) => this.normalise(entry))
      .filter(Boolean)
      // Newest first whatever order the file is in - a clock change, or a file
      // from elsewhere, and the History page's day headings came out repeated.
      .sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0))
      .slice(0, MAX_ENTRIES);
  }

  normalise(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const url = safeUrl(entry.url);
    if (!url) return null;
    const icon = customIcon(url, entry.icon);
    return {
      id: typeof entry.id === 'string' && entry.id ? entry.id.slice(0, 64) : newId(),
      url,
      title: cleanTitle(entry.title, url),
      visitedAt: Number.isFinite(entry.visitedAt) ? entry.visitedAt : Date.now(),
      visits: Number.isFinite(entry.visits) && entry.visits > 0 ? Math.min(entry.visits, 1e6) : 1,
      // Times you came to this page from another site, a new tab or nowhere:
      // the new tab page's count of the sites you use. Unlike `visits`, a
      // reload or a step inside the same site does not add to it. Absent on
      // entries older than the count (and on imports), which fall back to
      // `visits` (see `arrivalsOf`).
      ...(Number.isFinite(entry.arrivals) && entry.arrivals >= 0 ? { arrivals: Math.min(entry.arrivals, 1e6) } : {}),
      // Present only for a site whose icon is somewhere other than the default
      // address; see `describe`. Absent rather than null, so it does not appear
      // in the file at all for the common case - which is most of them.
      ...(icon ? { icon } : {})
    };
  }

  /**
   * Pages brought over from another browser. A page already here keeps its own
   * entry - what was done in this browser is the better record - and the rest
   * join in date order, within the same cap as ever.
   * @returns {{added: number}}
   */
  merge(entries) {
    const known = new Set(this.items.map((e) => e.url));
    let added = 0;
    for (const raw of entries) {
      const entry = this.normalise(raw);
      if (!entry || known.has(entry.url)) continue;
      known.add(entry.url);
      this.items.push(entry);
      added += 1;
    }
    if (!added) return { added };
    this.items.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
    if (this.items.length > MAX_ENTRIES) this.items.length = MAX_ENTRIES;
    this.queueSave();
    return { added };
  }

  /** How many pages are stored. Not `all().length`, which copies the array. */
  count() {
    return this.items.length;
  }

  /**
   * Note a visit. Returns the stored entry, or null if this URL is not one we
   * keep - which is the normal answer for the browser's own pages.
   *
   * `replaced` is the address the page rewrote to get here, when nobody went
   * anywhere (history.replaceState). A map being dragged does that many times
   * a second, and each one was a row: an address left again within PASSING_MS
   * has its row renamed instead.
   */
  record({ url, title, arrived = true, replaced = null } = {}) {
    if (!this.enabled()) return null;
    const clean = safeUrl(url);
    if (!clean) return null;

    const index = this.items.findIndex((e) => e.url === clean);
    const from = replaced ? safeUrl(replaced) : null;
    if (from === clean) return null;                 // only its state changed
    const last = from && this.items.find((e) => e.url === from);
    const passing = last && Date.now() - last.visitedAt < PASSING_MS;
    const delay = passing ? LATE_TITLE_DELAY_MS : SAVE_DELAY_MS;
    if (passing && last.visits === 1) {
      const entry = index !== -1 ? this.items[index] : last;
      if (entry !== last) {
        // Known already: the row passed through goes, and its arrival is this one's.
        this.items.splice(this.items.indexOf(last), 1);
        const came = arrivalsOf(last);
        entry.arrivals = arrivalsOf(entry) + came;
        entry.visits += came;
      }
      entry.url = clean;
      entry.title = cleanTitle(title, entry.title);
      entry.visitedAt = Date.now();
      this.items.splice(this.items.indexOf(entry), 1);
      this.items.unshift(entry);
      this.queueSave(delay);
      return entry;
    }

    if (index !== -1) {
      const [existing] = this.items.splice(index, 1);
      existing.visitedAt = Date.now();
      existing.visits += 1;
      existing.arrivals = arrivalsOf(existing) + (arrived ? 1 : 0);
      // A later visit usually has the better title: the first one is often the
      // URL, recorded before the document announced its own name.
      existing.title = cleanTitle(title, existing.title);
      this.items.unshift(existing);
      this.queueSave(delay);
      return existing;
    }

    const entry = this.normalise({ url: clean, title, visitedAt: Date.now(), visits: 1, arrivals: arrived ? 1 : 0 });
    if (!entry) return null;
    this.items.unshift(entry);
    if (this.items.length > MAX_ENTRIES) this.items.length = MAX_ENTRIES;
    this.queueSave(delay);
    return entry;
  }

  /**
   * Record what the page has since said about itself: its title, and where its
   * icon is.
   *
   * Both arrive after the navigation that created the entry - a document
   * announces its name and its icon once it has parsed - so without this every
   * row would read as its own address with no logo.
   *
   * The icon is stored only when it is *not* the one that could be worked out
   * from the address. Measured: Chromium reports `<origin>/favicon.ico` for
   * every page that declares nothing, which is the large majority, and storing
   * a string the history page can derive for itself would be tens of kilobytes
   * of duplicated address across a full store. A custom path is kept, because
   * that one cannot be guessed.
   */
  describe(url, { title, favicon } = {}) {
    const clean = safeUrl(url);
    if (!clean) return false;
    const entry = this.items.find((e) => e.url === clean);
    if (!entry) return false;

    let changed = false;

    if (typeof title === 'string' && title.trim()) {
      const next = cleanTitle(title, entry.title);
      if (next !== entry.title) { entry.title = next; changed = true; }
    }

    const icon = customIcon(clean, favicon);
    if (icon !== (entry.icon || null)) {
      if (icon) entry.icon = icon;
      else delete entry.icon;
      changed = true;
    }

    // A page that keeps renaming itself (an unread count, a blinking "new
    // message") rewrote the whole file every four seconds for as long as it was
    // open. Its first names are saved at once; later ones wait for the next
    // visit, the quit, or LATE_TITLE_DELAY_MS.
    if (changed) this.queueSave(Date.now() - entry.visitedAt < SETTLING_MS ? SAVE_DELAY_MS : LATE_TITLE_DELAY_MS);
    return changed;
  }

  /** Newest first, optionally filtered. `query` matches title or URL. */
  search(query = '', limit = 300) {
    // A string or nothing: `String()` on an object a page sent - one with no
    // usable toString - throws, and took the History page's list down with it.
    const needle = (typeof query === 'string' ? query : '').trim().toLowerCase();
    const max = Math.min(Math.max(1, Number(limit) || 300), MAX_ENTRIES);
    const out = [];
    for (const entry of this.items) {
      if (needle &&
          !entry.title.toLowerCase().includes(needle) &&
          !entry.url.toLowerCase().includes(needle)) continue;
      out.push(entry);
      if (out.length >= max) break;
    }
    return out;
  }

  all() {
    return this.items.slice();
  }

  /**
   * The stored entries themselves, not a copy, for a caller that only reads
   * them and does so on every keystroke. Not to be kept or changed.
   */
  entries() {
    return this.items;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((e) => e.id !== id);
    if (this.items.length === before) return false;
    this.queueSave();
    this.forgetBackups();
    return true;
  }

  /**
   * Forget every page on a site, which is what removing a new tab tile means.
   *
   * A tile stands for a site rather than for one page - it is built by folding
   * every visit to an origin together - so removing one has to remove all of
   * them, or the tile would be rebuilt from the pages left behind and reappear
   * on the next new tab.
   *
   * @returns {number} how many entries went
   */
  forgetSite(url) {
    let origin = null;
    try {
      origin = new URL(url).origin;
    } catch {
      return 0;
    }
    const before = this.items.length;
    this.items = this.items.filter((entry) => {
      try {
        return new URL(entry.url).origin !== origin;
      } catch {
        return true;
      }
    });
    const removed = before - this.items.length;
    if (removed) {
      this.queueSave();
      this.forgetBackups();
    }
    return removed;
  }

  /** Forget everything, and write that immediately rather than in four seconds. */
  clear() {
    const removed = this.items.length;
    this.items = [];
    this.dirty = true;
    this.flush();
    this.forgetBackups();
    return removed;
  }

  /**
   * The copies an update made (store-file.js `backupProfile`) go too. A
   * rollback copy of history is still history, and clearing it has to mean
   * it is gone from the disk - not that it moved into `Backups/1.9.0/`. What
   * is lost is a rollback of history alone; settings and the rest stay.
   */
  forgetBackups() {
    const root = path.join(this.dir, 'Backups');
    let versions = [];
    try { versions = fs.readdirSync(root); } catch { return; }
    for (const v of versions) {
      try { fs.rmSync(path.join(root, v, FILE), { force: true }); } catch { /* not there */ }
    }
  }

  /* ---------------------------------------------------------------- */

  queueSave(delay = SAVE_DELAY_MS) {
    this.dirty = true;
    const due = Date.now() + delay;
    if (this.saveTimer && this.saveDue <= due) return;
    clearTimeout(this.saveTimer);
    this.saveDue = due;
    this.saveTimer = setTimeout(() => this.flush(), delay);
    // Never a reason to keep the process alive; the quit path flushes.
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  /** Write now, if anything is pending. Synchronous, so `before-quit` can use it. */
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    // Nothing to write is not a write. `before-quit` calls this on every exit,
    // and rewriting the file with its own contents on a session where nothing
    // was visited is pure risk: a crash mid-rename for no gain.
    if (!this.dirty) return true;
    this.dirty = false;

    const tmp = `${this.file}.tmp`;
    const body = JSON.stringify({ version: 1, items: this.items });
    try {
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch (err) {
      // Still unwritten, so still dirty: a full disk now must not mean the
      // next flush decides there is nothing to do.
      this.dirty = true;
      this.log(`history: could not save: ${err.message}`);
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
      return false;
    }
  }
}

let idCounter = 0;
function newId() {
  idCounter += 1;
  return `h-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

module.exports = { History, safeUrl, customIcon, arrivalsOf };
