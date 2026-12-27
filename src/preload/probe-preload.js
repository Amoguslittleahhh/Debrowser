'use strict';

/**
 * Activity probe, injected into every page.
 *
 * The governor needs to know when a page is *visibly busy* - animating,
 * playing media, being scrolled - as distinct from merely running code. That
 * distinction is what lets us take CPU and memory away the instant an
 * animation ends without ever clipping one that is still running.
 *
 * Constraints this file is written against:
 *
 *  - It runs in every tab, so it must cost almost nothing. It samples on a
 *    single shared interval, does no work at all while the tab is hidden, and
 *    sends IPC only when the reported tier actually changes.
 *  - It runs in an isolated world, so it cannot see or patch the page's own
 *    `requestAnimationFrame`. It therefore measures animation through
 *    `document.getAnimations()` (which covers CSS animations, CSS transitions
 *    and Web Animations) and media playback. Script-driven rAF loops - canvas,
 *    WebGL, scroll-linked effects - are picked up in the main process instead,
 *    from renderer CPU and from the page's own script/layout timings, and the
 *    two signals are fused there. See governor/boost.js.
 *  - It must never interfere with the page: all listeners are passive, and
 *    nothing on `window` or the DOM is modified. The one exception is at the
 *    end of the file: private windows only, files dropped or pasted in.
 */

const { ipcRenderer } = require('electron');

/*
 * Google's sign-in pages run exactly as Chromium serves them: none of the
 * changes below to the page's own functions (the DRM notice, the passkey
 * list). Google decides whether a browser is safe to sign in from partly by
 * looking at those functions, and an altered one reads as an app's embedded
 * browser. Nothing is pretended here - the page simply sees the engine as it
 * is - and passkeys there go to Windows' own dialog, as in Chrome.
 */
const untouchedPage = location.hostname === 'accounts.google.com';

/*
 * In an iframe. A private window loads this preload into its subframes too
 * (tab.js, nodeIntegrationInSubFrames) for one reason: a file dropped or
 * pasted into an embedded upload widget is that frame's event, out of reach of
 * the top frame's listener, and would reach the page with its metadata. The
 * cleaner is installed and nothing else - the rest of this file is about the
 * page as a whole and runs once, in the top frame.
 */
if (!process.isMainFrame) {
  if (process.argv.includes('--debrowser-private')) installFileCleaner();
  return;
}

/**
 * Sampling interval. Chromium throttles this to roughly once a minute once the
 * tab is hidden, and a frozen tab does not run it at all, so a background tab
 * costs essentially nothing here without any coordination from the browser.
 */
const SAMPLE_MS = 500;

/** Interaction is "recent" for this long after the last input event. */
const INTERACTION_WINDOW_MS = 700;

let lastInteractionAt = 0;
let lastScrollAt = 0;
let lastReport = '';
let timer = null;

/**
 * Note on visibility: an earlier version had the browser process push the
 * authoritative visible/hidden state down this channel, because
 * `document.visibilityState` is not always reliable for a detached view. That
 * turned out to be unsafe - delivering IPC to a frozen renderer segfaults it -
 * and it was also unnecessary. A hidden tab's timers are throttled by Chromium
 * to roughly one wake per minute and a frozen tab runs nothing at all, so this
 * probe already goes quiet on its own; and the browser process ignores reports
 * from any tab that is not the active one. Visibility is now a local hint only.
 */

const now = () => Date.now();

function markInteraction() { lastInteractionAt = now(); }
function markScroll() { lastScrollAt = now(); }

/**
 * Ctrl and the wheel: zoom, as it does in every other browser.
 *
 * Chromium does not do this for an embedded view - measured, a real
 * ctrl+wheel neither changes the zoom nor raises `zoom-changed` - so the
 * gesture has to be noticed here, in the one script that runs inside every
 * page, and applied by the browser process.
 *
 * Capturing and non-passive on purpose. Capture so a page that handles the
 * wheel itself does not swallow it first; non-passive so the default - which
 * is scrolling the page under the pointer - can be cancelled. A ctrl+wheel
 * that both zooms and scrolls is worse than one that does neither.
 *
 * Rate-limited, because one notch of a wheel arrives as several events on a
 * trackpad and each one is a message to another process.
 */
let lastZoomAt = 0;

window.addEventListener('wheel', (event) => {
  if (!event.ctrlKey || event.deltaY === 0) return;
  event.preventDefault();
  const at = now();
  if (at - lastZoomAt < 60) return;
  lastZoomAt = at;
  ipcRenderer.send('debrowser:zoom-gesture', { direction: event.deltaY < 0 ? 'in' : 'out' });
}, { passive: false, capture: true });

/*
 * Ctrl+S and Ctrl+/ reach the page first (see `awaitPageKey` in main.js): an
 * editor saves its document or toggles a comment, and the browser acts only
 * if the page did not. Checked after the event has been through the page's
 * own handlers, which is when `defaultPrevented` says whether it used the key,
 * and answered either way - silence is what tells the browser this frame
 * could not see the key.
 *
 * A key typed into a frame of the same site never reaches this window, so
 * such a frame is listened to as well once focus goes into it.
 */
const PAGE_FIRST = { s: 'save-page', '/': 'show-shortcuts' };
function pageFirstKey(event) {
  const mac = process.platform === 'darwin';
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const command = PAGE_FIRST[String(event.key).toLowerCase()];
  if (!command || !mod || event.shiftKey || event.altKey || event.repeat) return;
  setTimeout(() => ipcRenderer.send('debrowser:page-key', command, event.defaultPrevented), 0);
}
window.addEventListener('keydown', pageFirstKey, true);
const watchedFrames = new WeakSet();
window.addEventListener('blur', () => {
  setTimeout(() => {
    const frame = document.activeElement;
    if (!frame || frame.tagName !== 'IFRAME') return;
    try {
      const inner = frame.contentWindow;
      if (!inner || watchedFrames.has(inner)) return;
      inner.addEventListener('keydown', pageFirstKey, true);   // throws for another site's frame
      watchedFrames.add(inner);
    } catch { /* another site's frame: the browser's fallback covers it */ }
  }, 0);
});

const passive = { passive: true, capture: true };
window.addEventListener('scroll', markScroll, passive);
window.addEventListener('wheel', markScroll, passive);
window.addEventListener('touchmove', markScroll, passive);
window.addEventListener('pointerdown', markInteraction, passive);
window.addEventListener('pointermove', markInteraction, passive);
window.addEventListener('keydown', markInteraction, passive);

/*
 * What the user pressed, for the redirect guard (protection/redirect-guard.js):
 * a link and where it pointed, a control the page offers, or nothing in
 * particular - and whether the thing under the pointer was an invisible layer
 * over the whole page, the way pop-under scripts catch the first click. Sent
 * at pointerdown, so it is there before the page can act on the click, and
 * again at click if the link's address changed in between. Trusted events
 * only; the main frame only. Kept in step with terminal-preload.js.
 */
if (window.top === window) {
  const CONTROL = 'button,input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[contenteditable=""],[contenteditable=true]';
  const linkIn = (path) => path.find((n) => n instanceof window.Element && n.matches('a[href],area[href]'));
  // Off (the default), a press costs the page nothing: no layout read, no
  // synchronous wait on the browser. Asked once per page, told on change.
  let guardOn = false;
  ipcRenderer.invoke('debrowser:guard-on').then((on) => { guardOn = on === true; }, () => {});
  ipcRenderer.on('debrowser:guard', (_event, on) => { guardOn = on === true; });
  let down = null;
  const describe = (event) => {
    const path = event.composedPath();
    const link = linkIn(path);
    const target = path[0] instanceof window.Element ? path[0] : null;
    let overlay = false;
    if (target && !link) {
      const r = target.getBoundingClientRect();
      const style = getComputedStyle(target);
      overlay = r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9 &&
        (style.position === 'fixed' || style.position === 'absolute') &&
        (Number(style.opacity) < 0.05 || (!target.textContent.trim() && style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none'));
    }
    return { link, href: link ? link.href : '', control: !link && Boolean(path.find((n) => n instanceof window.Element && n.matches(CONTROL))), overlay };
  };
  window.addEventListener('pointerdown', (event) => {
    if (!event.isTrusted || !guardOn) { down = null; return; }
    down = describe(event);
    ipcRenderer.sendSync('debrowser:pressed', { href: down.href, control: down.control, overlay: down.overlay });
  }, true);
  window.addEventListener('click', (event) => {
    if (!event.isTrusted || !down || !down.link) return;
    if (down.link.href !== down.href) ipcRenderer.sendSync('debrowser:pressed', { href: down.href, control: false, overlay: false, swapped: down.link.href });
  }, true);
  // Enter on a focused link, or a form sent with the keyboard.
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || !guardOn || event.key !== 'Enter') return;
    const link = linkIn(event.composedPath());
    ipcRenderer.sendSync('debrowser:pressed', { href: link ? link.href : '', control: !link, overlay: false });
  }, true);
}

/**
 * Count animations that are actually producing frames right now.
 *
 * `document.getAnimations()` is not merely "not free": measured in Chromium,
 * its cost grows with the square of the number of animations - 1.2ms at 250,
 * 13ms at 1,000, 58ms at 2,000, 430ms at 5,000 - and it blocks the page's
 * own main thread. Asked twice a second, it took a page of 3,000 CSS
 * animations from 28 frames a second to 17, with a 200ms stall every sample:
 * the probe was the jank it exists to prevent.
 *
 * And an element's own `getAnimations()` is no way round it: it costs the
 * same as the document's.
 *
 * So the page's own events keep the count. Every CSS animation and transition
 * announces its start and its end or cancellation, and those are counted per
 * element as they happen, for nothing. The document is scanned only to catch
 * what fires no events - Web Animations (`element.animate`), animations inside
 * a shadow root, one paused by the page - and then no more often than keeps
 * the scan to ~2% of the page's time while nothing is known to run, ~0.5%
 * while something is.
 */
const RUNNING_CAP = 8;
const live = new Map();   // element -> its animations and transitions running
const began = (event) => live.set(event.target, (live.get(event.target) || 0) + 1);
const ended = (event) => {
  const left = (live.get(event.target) || 0) - 1;
  if (left > 0) live.set(event.target, left);
  else live.delete(event.target);
};
for (const type of ['animationstart', 'transitionrun']) window.addEventListener(type, began, passive);
for (const type of ['animationend', 'animationcancel', 'transitionend', 'transitioncancel']) {
  window.addEventListener(type, ended, passive);
}

let scanAgainAt = 0;
let lastScanCount = 0;
function countRunningAnimations() {
  if (typeof document.getAnimations !== 'function') return 0;
  let running = 0;
  // The whole map, past the cap: an element removed mid-animation fires its
  // cancel on a detached node, which never reaches window, so only this frees it.
  for (const element of live.keys()) {
    if (!element.isConnected) live.delete(element);
    else if (running < RUNNING_CAP) running++;
  }
  if (now() < scanAgainAt) return running || lastScanCount;

  let found = 0;
  const startedAt = performance.now();
  try {
    for (const animation of document.getAnimations()) {
      if (animation.playState === 'running' && ++found >= RUNNING_CAP) break;
    }
  } catch {
    return running;
  }
  scanAgainAt = now() + (performance.now() - startedAt) * (running ? 200 : 50);
  if (!found) live.clear();   // paused, or ended without a word
  lastScanCount = found;
  return found;
}

// Live collections, held for good: Chromium remembers what is in one until the
// page's tree changes, where a querySelectorAll walks the whole page every time
// - twice a second, 8 ms of every second on an idle page of 90,000 elements.
const mediaElements = [document.getElementsByTagName('video'), document.getElementsByTagName('audio')];
const inputElements = document.getElementsByTagName('input');

/** Is any media element actually playing (as opposed to merely present)? */
function hasPlayingMedia() {
  try {
    for (const media of mediaElements) {
      for (const el of media) {
        if (!el.paused && !el.ended && el.readyState > 2) return true;
      }
    }
  } catch { /* detached document */ }
  return false;
}

function sample() {
  // A hidden tab is already on the demotion ladder; sampling it would burn CPU
  // to learn something that cannot change any decision.
  if (document.visibilityState === 'hidden') return;

  const t = now();
  const animations = countRunningAnimations();
  const media = hasPlayingMedia();
  const scrolling = t - lastScrollAt < INTERACTION_WINDOW_MS;
  const interacting = t - lastInteractionAt < INTERACTION_WINDOW_MS;

  // "Heavy" means the page is producing frames right now, not that it is
  // producing a lot of them. A single spinner needs its frames delivered on
  // time exactly as much as a full-screen canvas does, and the thing a boost
  // buys - normal priority, and no stalling work anywhere in the browser - is
  // worth just as much to it. Requiring several concurrent animations before
  // reacting was the wrong threshold: it left ordinary pages, which animate
  // one thing at a time, treated as idle while the user watched them move.
  let demand;
  if (media || scrolling || animations > 0) demand = 'heavy';
  else if (interacting) demand = 'light';
  else demand = 'idle';

  // Whether this page is currently showing a credential or payment field. Sent
  // as a bare boolean - never the field, never its value - so the main process
  // can decline to photograph the page for a restore placeholder. Reported here
  // rather than only in the page-state snapshot because that snapshot is taken
  // on tier demotion, which is far too late: by then the user has already
  // switched away and the screenshot would already have been written.
  const sensitive = hasSensitiveField();

  // Report only on change. A settled page sends nothing at all.
  const fingerprint = `${demand}:${media ? 1 : 0}:${sensitive ? 1 : 0}`;
  if (fingerprint === lastReport) return;
  lastReport = fingerprint;

  ipcRenderer.send('debrowser:probe', { demand, animations, media, scrolling, sensitive });
}

/**
 * Does this page show a password or payment field right now?
 *
 * Re-queried rather than cached: a single-page app can route from a product
 * page to a sign-in form without any navigation the main process would see, and
 * a stale `false` here would authorise a screenshot of the login page.
 */
/**
 * Is this one element a credential or payment field?
 *
 * The single definition, used by both the screenshot gate and the session
 * snapshot. They had drifted into two: one matched the `autocomplete`
 * *attribute* with an exact selector, the other the IDL property with `===`,
 * and neither handled a token list - `autocomplete="cc-number webauthn"` is
 * valid and matched nothing, so such a field would have been read into the
 * session store and its page photographed.
 *
 * `autocomplete` is a space-separated token list by specification, so it is
 * tokenised rather than compared. Payment tokens beyond the card number are
 * included: a CVC or an expiry date is not less sensitive than the number.
 */
const PAYMENT_TOKENS = new Set([
  'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-name', 'cc-type'
]);

function isSensitiveField(el) {
  try {
    if ((el.getAttribute('type') || '').toLowerCase() === 'password') return true;
    const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    return tokens.some((t) => PAYMENT_TOKENS.has(t));
  } catch {
    return true;    // fail closed
  }
}

/**
 * Does this page show one right now?
 *
 * Re-queried rather than cached: a single-page app can route from a product
 * page to a sign-in form without any navigation the main process would see, and
 * a stale `false` here would authorise a screenshot of the login page.
 */
function hasSensitiveField() {
  try {
    for (const el of inputElements) {
      if (isSensitiveField(el)) return true;
    }
    return false;
  } catch {
    // Fail closed: if the page cannot be inspected, treat it as sensitive.
    return true;
  }
}

function start() {
  if (timer) return;
  // Report once straight away rather than waiting out the first interval. Two
  // things depend on this page having been looked at: the boost controller
  // wants an animation known at once rather than up to SAMPLE_MS late, and the
  // restore thumbnail is refused outright for a page that has never reported -
  // so without this, briefly-visited tabs would never be photographed at all.
  //
  // Deferred until the DOM exists. A preload runs at document-start, where
  // querying for a password field finds nothing because nothing is parsed yet -
  // which would report a sign-in page as safe to photograph and only correct
  // itself a sample later, after the screenshot had been taken.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sample, { once: true });
  } else {
    sample();
  }
  timer = setInterval(sample, SAMPLE_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

function onVisibilityChanged(visible) {
  lastReport = '';
  if (visible) {
    // Re-report immediately on show: the governor wants to know about an
    // animation the moment the tab becomes visible, not up to a tick later.
    sample();
  } else {
    // Hidden tabs are idle by definition as far as the boost controller cares.
    ipcRenderer.send('debrowser:probe',
      { demand: 'idle', animations: 0, media: false, scrolling: false, sensitive: hasSensitiveField() });
  }
}

document.addEventListener('visibilitychange', () => {
  onVisibilityChanged(document.visibilityState === 'visible');
}, true);

start();

/* ------------------------------------------------------------------ */
/* Session capture, used to make discard/restore invisible to the user. */
/* ------------------------------------------------------------------ */

/**
 * Editable regions the user has actually typed into. A contenteditable has no
 * `defaultValue` to compare against, and treating any content as unsubmitted
 * input made every rich-text page - most of which ship with content in their
 * editors - permanently undiscardable. Held in a WeakSet rather than marked on
 * the element so the page's DOM is left untouched.
 */
const editedHosts = new WeakSet();
document.addEventListener('input', (event) => {
  for (let node = event.target; node && node.isContentEditable; node = node.parentElement) {
    editedHosts.add(node);
  }
}, { capture: true, passive: true });

/**
 * Whether a select differs from what the markup chose. A single select with
 * no `selected` attribute defaults to its first enabled option, so comparing
 * against `option[selected]` alone - undefined there - reported every such
 * select as changed.
 */
function selectIsDirty(el) {
  const options = [...el.options];
  if (el.multiple) return options.some((o) => o.selected !== o.defaultSelected);
  let initial = -1;
  for (const o of options) if (o.defaultSelected) initial = o.index; // the last one wins
  if (initial === -1 && el.size <= 1) initial = options.findIndex((o) => !o.disabled);
  return el.selectedIndex !== initial;
}

/**
 * Snapshot the parts of a page that navigation history alone does not carry:
 * where the user had scrolled to, and anything they had typed.
 *
 * The `dirty` flag is the important one. A tab holding text the user has not
 * submitted is never discarded, whatever the memory pressure - losing typed
 * input to save 60MB is not a trade this browser makes.
 */
function captureState() {
  const state = {
    scroll: { x: window.scrollX, y: window.scrollY },
    fields: [],
    dirty: false,
    /**
     * Whether this page carries a credential or payment field. Reported as a
     * bare boolean - never the field, never its value - so the main process can
     * decline to photograph the page. See Tab#captureThumbnail.
     */
    sensitive: false
  };

  try {
    const fields = document.querySelectorAll('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
    let index = 0;
    for (const el of fields) {
      index += 1;
      const type = (el.getAttribute('type') || '').toLowerCase();

      // Never read back credentials or payment fields, even into our own
      // in-memory session store. Their *presence* is still worth reporting:
      // a page with a password box is one we should not screenshot either.
      // Saving one is a separate, explicit act - see credentials.js - and does
      // not come through here.
      if (isSensitiveField(el)) {
        state.sensitive = true;
        continue;
      }

      const path = el.id ? `#${CSS.escape(el.id)}` : `__debrowser_idx_${index}`;
      let value = null;

      if (el.isContentEditable) {
        value = el.innerHTML;
        if (editedHosts.has(el)) state.dirty = true;
      } else if (el.tagName === 'SELECT') {
        value = el.value;
        if (selectIsDirty(el)) state.dirty = true;
      } else if (type === 'checkbox' || type === 'radio') {
        value = el.checked;
        if (el.checked !== el.defaultChecked) state.dirty = true;
      } else {
        value = el.value;
        if (el.value !== el.defaultValue) state.dirty = true;
      }

      if (value !== null && value !== '' && value !== false) {
        state.fields.push({ path, value, kind: el.isContentEditable ? 'html' : el.tagName.toLowerCase(), type });
      }
    }
  } catch { /* best effort */ }

  return state;
}

ipcRenderer.on('debrowser:capture', (_event, requestId) => {
  ipcRenderer.send('debrowser:capture-result', requestId, captureState());
});

/**
 * A rich-text draft's saved markup, as nodes that cannot run script. Markup a
 * page's own sanitiser let through can parse differently the second time
 * (mutation XSS), and restoring it skips the page's checks, so it is parsed in
 * an inert document, cleaned as a tree - scripting elements, `on*` handlers
 * and script addresses go; formatting, pictures and links stay - and copied in.
 * Not Element.setHTML: with a config that keeps pictures, Chromium 156 still
 * ran an <img onerror> it had removed when called from this preload.
 */
const SCRIPTING = 'script,iframe,frame,frameset,object,embed,base,meta,link,style,template,noscript,portal,animate,set,animateMotion,animateTransform';
// (SVG animation can set an href to javascript: from a values list, past the value check below.)
function cleanMarkup(html) {
  const doc = new window.DOMParser().parseFromString(`<body>${String(html)}`, 'text/html');
  for (const n of doc.body.querySelectorAll(SCRIPTING)) n.remove();
  for (const el of doc.body.querySelectorAll('*')) {
    for (const { name, value } of [...el.attributes]) {
      if (/^on/i.test(name) || name === 'srcdoc' ||
        /^(javascript|vbscript|data:text\/html)/i.test(value.replace(/[\u0000-\u0020]/g, ''))) el.removeAttribute(name);
    }
  }
  // Copied in, not moved: a moved element kept the handler of an attribute
  // already removed (Chromium 156).
  return [...doc.body.childNodes].map((n) => document.importNode(n, true));
}

ipcRenderer.on('debrowser:restore-state', (_event, state) => {
  // Only on the page it was captured from (tab.js checks too).
  if (!state || state.page !== location.origin + location.pathname) return;
  const apply = () => {
    try {
      for (const field of state.fields || []) {
        if (!field.path.startsWith('#')) continue; // index paths are not stable across a reload
        const el = document.querySelector(field.path);
        if (!el) continue;
        if (field.kind === 'html') {
          el.replaceChildren(...cleanMarkup(field.value));
          // Restored input is still the user's unsubmitted input, exactly as a
          // restored text field's value still differs from its default.
          editedHosts.add(el);
        }
        else if (field.type === 'checkbox' || field.type === 'radio') el.checked = Boolean(field.value);
        else el.value = field.value;
      }
      if (state.scroll) window.scrollTo(state.scroll.x, state.scroll.y);
    } catch { /* best effort */ }
  };
  if (document.readyState === 'complete') apply();
  else window.addEventListener('load', apply, { once: true });
});

// Expose nothing to the page itself; the bridge exists only so that
// contextIsolation stays on with no main-world surface area.
/* ------------------------------------------------------------------ */
/* Saved sign-ins                                                      */
/* ------------------------------------------------------------------ */

/**
 * Offer to remember a sign-in, when the user submits one.
 *
 * Reads a password only at the moment the user has deliberately submitted it,
 * and only to ask whether to keep it. Nothing is stored unless they say yes;
 * the answer is taken in the browser process, not here, so a page cannot
 * fabricate consent.
 *
 * This does not weaken the rule above. The session snapshot still never reads
 * these fields, and a page carrying one is still never photographed - both are
 * automatic mechanisms the user did not ask for, which is exactly why they must
 * not touch credentials. This is the opposite kind of thing.
 */
function offerToSave(form) {
  try {
    const password = form.querySelector('input[type="password"]');
    if (!password || !password.value) return;

    // The username is whatever text-like field precedes the password, which is
    // what every sign-in form looks like. Guessing wrong costs a wrong label on
    // a row the user can edit; guessing at the password would be unforgivable,
    // so that is never inferred.
    let username = '';
    const candidates = form.querySelectorAll('input');
    for (const el of candidates) {
      if (el === password) break;
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['text', 'email', 'tel'].includes(type) && el.value) username = el.value;
    }

    ipcRenderer.send('debrowser:credential-offer', {
      origin: location.origin,
      username,
      password: password.value
    });
  } catch { /* a page that cannot be inspected simply gets no offer */ }
}

window.addEventListener('submit', (event) => {
  if (event.target instanceof HTMLFormElement) offerToSave(event.target);
}, true);

/**
 * Fill a saved sign-in.
 *
 * Driven from the browser process, never from the page: a page cannot ask to be
 * filled, it can only receive a fill the user's browser decided to perform.
 *
 * Synthetic `input` and `change` events are dispatched after setting the value.
 * Without them a field set this way looks empty to every framework that tracks
 * state outside the DOM - React, Vue, Angular - so the form would submit blank
 * while appearing filled, which is worse than not filling it at all.
 */
/**
 * Fields the person has typed into. A fill never overwrites one: the fill
 * comes when the page finishes loading, which can be after they started typing
 * - or the page reloads with the form after a failed attempt - and putting the
 * saved account back over the one they typed signs them into the wrong
 * account, which reads as "I can't switch accounts".
 */
const typedFields = new WeakSet();
window.addEventListener('input', (event) => {
  if (event.isTrusted && event.target instanceof HTMLInputElement) typedFields.add(event.target);
}, true);

ipcRenderer.on('debrowser:credential-fill', (_event, record) => {
  try {
    if (!record || location.origin !== record.origin) return;   // never cross-origin
    // A field the user can see: a hidden or off-screen one is where a page
    // collects a password the user never meant to type there.
    const seen = (el) => {
      const box = el.getBoundingClientRect();
      if (box.width < 4 || box.height < 4) return false;
      // Placed above or left of the page, where no scrolling reaches.
      if (box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.1;
    };
    const password = [...document.querySelectorAll('input[type="password"]')].find(seen);
    if (!password) return;
    // Already in use: typed into, or holding a password the fill did not put
    // there. Left exactly as it is.
    if (typedFields.has(password) || password.value) return;

    const setValue = (el, value) => {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    if (record.username) {
      const form = password.form || document;
      let user = null;
      for (const el of form.querySelectorAll('input')) {
        if (el === password) break;
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (['text', 'email', 'tel'].includes(type) && seen(el)) user = el;
      }
      // Someone else's account in the box - typed, or put there by the site
      // (an account chooser, a "not you?" page) - is a different sign-in in
      // progress. Neither field is touched.
      if (user && (typedFields.has(user) || (user.value && user.value !== record.username))) return;
      if (user && user.value !== record.username) setValue(user, record.username);
    }
    setValue(password, record.password);
  } catch { /* nothing fillable here */ }
});

/**
 * The fields of a form, found the way a person would: by the `autocomplete`
 * token the site gave them, else by their name, id or label. Only fields that
 * are on screen and enabled - a hidden or zero-sized field is exactly where a
 * page harvests autofill it never showed the user. `taken` holds the fields
 * this fill has already given a part to, so that one box is never two things.
 */
function findField(tokens, pattern, taken = null) {
  const shown = (el) => {
    if (el.disabled || el.readOnly || el.type === 'hidden') return false;
    // Transparent or invisible, itself or in any box around it.
    if (typeof el.checkVisibility === 'function' &&
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    let { left, top, right, bottom } = el.getBoundingClientRect();
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      // Clipped away: a clip-path, or a box around it that hides what overflows
      // it (not one that scrolls - the person can scroll to what is in that).
      if (style.clipPath && style.clipPath !== 'none') return false;
      if (node === el) continue;
      const clip = node.getBoundingClientRect();
      if (/hidden|clip/.test(style.overflowX)) { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
      if (/hidden|clip/.test(style.overflowY)) { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
    }
    if (right - left < 4 || bottom - top < 4) return false;
    // Somewhere no scrolling reaches: left of the page, or above it.
    if (right + window.scrollX <= 0 || bottom + window.scrollY <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.1;
  };
  const fields = [...document.querySelectorAll('input, select, textarea')]
    .filter((el) => !(taken && taken.has(el)) && shown(el));
  for (const token of tokens) {
    const hit = fields.find((el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).includes(token));
    if (hit) return hit;
  }
  if (!pattern) return null;
  // Each hint on its own: run together with spaces between them, an anchored
  // pattern such as ^name$ could never match.
  return fields.find((el) => {
    const label = el.labels && el.labels[0] ? el.labels[0].textContent : '';
    return [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, label]
      .some((text) => Boolean(text) && pattern.test(String(text).trim()));
  }) || null;
}

/** What a fill last put in each field, so that a later one can take it out. */
const filledByUs = new WeakMap();

/**
 * Set a field as typing would, so frameworks that keep state outside the DOM
 * (React, Vue, Angular) see it. A `<select>` takes the option whose value or
 * text matches, and is left alone when none does. With no value, a field is
 * emptied only if what is in it is what an earlier fill put there - so a
 * second address leaves none of the first behind, and nothing typed is lost.
 */
function setField(el, value) {
  if (!el) return false;
  if (!value) {
    if (!filledByUs.has(el) || filledByUs.get(el) !== el.value) return false;
    value = '';
  }
  if (el.tagName === 'SELECT') {
    const want = String(value).trim().toLowerCase();
    const option = [...el.options].find((o) => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want);
    if (!option) return false;
    el.value = option.value;
  } else {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
  }
  filledByUs.set(el, el.value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/**
 * Fill payment details, on a click the user made in the browser's own UI.
 *
 * Never on load. A page can place a payment field off-screen or at zero size
 * and harvest whatever an autofill puts in it, and unlike a password there is
 * no origin binding to make that safe - a card number is equally valid
 * everywhere. So this only ever arrives because the user asked for it while
 * looking at the page, and only fields on screen are filled.
 */
ipcRenderer.on('debrowser:payment-fill', (_event, record) => {
  try {
    if (!record) return;
    setField(findField(['cc-number'], /card.?num|cc.?num|cardnumber/i), record.number);
    setField(findField(['cc-name'], /name.?on.?card|card.?holder|cc.?name/i), record.holder);
    const [month, year] = String(record.expiry || '').split('/');
    const together = findField(['cc-exp'], /expir|exp.?date|mm.?\/?.?yy/i);
    if (together && together.tagName !== 'SELECT' && !/month|year/i.test(`${together.name} ${together.id}`)) {
      setField(together, record.expiry);
    } else {
      const monthField = findField(['cc-exp-month'], /exp.*month|month/i);
      const yearField = findField(['cc-exp-year'], /exp.*year|year/i);
      // A month list may be "01" or "1"; a year list "29" or "2029".
      if (!setField(monthField, month)) setField(monthField, String(Number(month)));
      if (yearField) {
        const long = `20${year}`;
        if (yearField.tagName === 'SELECT' || Number(yearField.maxLength) === 4) {
          if (!setField(yearField, long)) setField(yearField, year);
        } else setField(yearField, year);
      }
    }
  } catch { /* nothing fillable here */ }
});

/** A saved address, on the same terms as a card: on a click, into fields on screen. */
ipcRenderer.on('debrowser:address-fill', (_event, record) => {
  try {
    if (!record) return;
    const lines = String(record.street || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const [given, ...rest] = String(record.name || '').trim().split(/\s+/);
    // One part to a box, and the country found first: a list labelled
    // "Country/Region" is not the state, though its label says region.
    const taken = new Set();
    const find = (tokens, pattern) => {
      const el = findField(tokens, pattern, taken);
      if (el) taken.add(el);
      return el;
    };
    setField(find(['country', 'country-name'], /country/i), record.country);
    const fullName = find(['name'], /full.?name|^name$|your.?name/i);
    if (fullName) setField(fullName, record.name);
    else {
      setField(find(['given-name'], /first.?name|given.?name|fname/i), given);
      setField(find(['family-name'], /last.?name|family.?name|surname|lname/i), rest.join(' '));
    }
    setField(find(['organization'], /company|organi[sz]ation/i), record.organization);
    const street = find(['street-address'], null);
    if (street && street.tagName === 'TEXTAREA') setField(street, lines.join('\n'));
    else if (street) setField(street, lines.join(', '));
    else {
      const line1 = find(['address-line1'], /address.?(line)?.?1|street|^address$/i);
      const line2 = find(['address-line2'], /address.?(line)?.?2|apartment|suite|apt/i);
      // A box for the whole street, known only by its label, takes every line.
      if (line1 && (line1.tagName === 'TEXTAREA' || !line2)) {
        setField(line1, lines.join(line1.tagName === 'TEXTAREA' ? '\n' : ', '));
      } else {
        setField(line1, lines[0]);
        setField(line2, lines.slice(1).join(', '));
      }
    }
    setField(find(['address-level2'], /city|town|locality/i), record.city);
    setField(find(['address-level1'], /state|province|region|county/i), record.region);
    setField(find(['postal-code'], /zip|post.?code|postal/i), record.postal);
    setField(find(['email'], /e.?mail/i), record.email);
    setField(find(['tel'], /phone|tel|mobile/i), record.tel);
  } catch { /* nothing fillable here */ }
});

/* ------------------------------------------------------------------ */
/* Private windows: files dropped or pasted into a page                 */
/* ------------------------------------------------------------------ */

/*
 * The one place this file does interfere with the page, and only in a private
 * window: a file the page would receive by drag and drop or by paste does not
 * pass through the file picker, where uploads are cleaned (see
 * incognito/sanitise.js), so it is caught here instead. The original event is
 * stopped before any of the page's listeners see it - this listener is on the
 * window, in the capture phase, added before any page script ran - and the
 * same event is sent again with clean files: images without their Exif, GPS,
 * XMP or comments, and every file with its timestamp reset, because when a
 * photo was taken or a document last edited is metadata too.
 *
 * If cleaning fails the drop is dropped. A file that reached the page with
 * its metadata would be the failure this exists to prevent.
 */
function installFileCleaner() {
  /* global DataTransfer, File, DragEvent, ClipboardEvent -- page-side constructors */
  // Photos and phone videos: everything here either comes back clean or, if
  // it cannot be cleaned, is refused (main.js, debrowser:clean-files).
  const IMAGE = /\.(jpe?g|png|webp|hei[cf]|avif|tiff?|dng|mov|mp4|m4v|3gp|3g2|qt)$/i;
  const ours = new WeakSet();

  const cleanFiles = async (list) => {
    const files = [...list];
    const images = files.map((f, i) => (IMAGE.test(f.name) || /^(image\/(jpeg|png|webp|hei[cf]|avif|tiff)|video\/(mp4|quicktime|3gpp2?))$/.test(f.type) ? i : -1))
      .filter((i) => i >= 0);
    let cleaned = [];
    if (images.length) {
      const payload = await Promise.all(images.map(async (i) => ({
        // A video is refused by its name alone; its bytes need not cross over.
        name: files[i].name, type: files[i].type,
        bytes: /\.(mov|mp4|m4v|3gp|3g2|qt)$/i.test(files[i].name) || /^video\//.test(files[i].type)
          ? new Uint8Array(0) : new Uint8Array(await files[i].arrayBuffer())
      })));
      cleaned = await ipcRenderer.invoke('debrowser:clean-files', payload);
      if (!Array.isArray(cleaned) || cleaned.length !== images.length) throw new Error('not cleaned');
    }
    const now = Date.now();
    const out = new DataTransfer();
    files.forEach((f, i) => {
      const k = images.indexOf(i);
      const body = k >= 0 ? cleaned[k].bytes : f;
      out.items.add(new File([body], f.name, { type: f.type, lastModified: now }));
    });
    return out;
  };

  const intercept = (type, filesOf, remake) => {
    window.addEventListener(type, (event) => {
      if (ours.has(event)) return;
      const list = filesOf(event);
      if (!list || !list.length) return;
      // What came with the files - a spreadsheet's cells are copied as text
      // and as a picture of them - goes along too. The event handed on used to
      // carry the cleaned files alone, and a synthetic paste inserts nothing
      // by itself, so pasting such cells into a text field pasted nothing.
      const source = event.clipboardData || event.dataTransfer;
      const strings = {};
      for (const kind of ['text/plain', 'text/html', 'text/uri-list']) {
        const value = source && source.getData(kind);
        if (value) strings[kind] = value;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const target = event.target;
      cleanFiles(list).then((clean) => {
        for (const [kind, value] of Object.entries(strings)) {
          try { clean.setData(kind, value); } catch { /* read-only list */ }
        }
        if (type === 'drop' && target instanceof HTMLInputElement && target.type === 'file') {
          target.files = clean.files;
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        const again = remake(event, clean);
        ours.add(again);
        target.dispatchEvent(again);
        // Unhandled and into something editable: what a real paste would
        // have done with the text.
        const editable = target && (target.isContentEditable ||
          target.tagName === 'TEXTAREA' ||
          (target instanceof HTMLInputElement && !['file', 'checkbox', 'radio', 'button', 'submit'].includes(target.type)));
        if (type === 'paste' && !again.defaultPrevented && editable && strings['text/plain']) {
          document.execCommand('insertText', false, strings['text/plain']);
        }
      }).catch(() => { /* not cleaned: not delivered */ });
    }, true);
  };

  intercept('drop', (e) => e.dataTransfer && e.dataTransfer.files, (e, dt) => new DragEvent('drop', {
    bubbles: true, cancelable: true, composed: true, dataTransfer: dt,
    clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
    ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey
  }));
  intercept('paste', (e) => e.clipboardData && e.clipboardData.files, (e, dt) => new ClipboardEvent('paste', {
    bubbles: true, cancelable: true, composed: true, clipboardData: dt
  }));
}
if (process.argv.includes('--debrowser-private')) installFileCleaner();

/*
 * Fetch the page behind a link the user is about to follow (see
 * src/main/speculation.js). Top frame of an ordinary web page only, and never
 * in a private window.
 *
 * Intent is a pointer resting on the link for a moment, or the button going
 * down on it - a pointer passing over a list of links fetches none of them.
 * Each link is asked about once; the browser says whether this page may carry
 * a rule, and if so one rule naming that one link is added. At most a few per
 * page, so a page of links cannot be turned into a page of requests.
 */
if (!process.argv.includes('--debrowser-private') && window === window.top &&
    /^https?:$/.test(location.protocol)) {
  const DWELL_MS = 120;
  const MAX_PER_PAGE = 8;
  const asked = new Set();
  let dwell = null;
  // Once the page is navigating away, a rule added now arrives behind the
  // navigation it was meant to speed up - measured, it then made a click that
  // came too fast for it slower, 362 ms against 206. So none is added after.
  let leaving = false;
  // Leaving means a new document. A single-page app's pushState fires
  // `navigate` too, same-document, and counting it as leaving stopped every
  // prefetch on the site for good after its first route change; a same-page
  // route change starts the per-page allowance again instead.
  if (window.navigation) {
    window.navigation.addEventListener('navigate', (e) => {
      if (e.hashChange || e.downloadRequest) return;
      if (e.destination && e.destination.sameDocument) asked.clear();
      else leaving = true;
    });
  }
  window.addEventListener('pageshow', () => { leaving = false; });

  // A <meta> content security policy the response headers did not carry:
  // checked here, where it can be seen.
  const metaPolicyBlocks = () => [...document.querySelectorAll('meta[http-equiv]')]
    .some((m) => /^content-security-policy$/i.test(m.httpEquiv) &&
      /(^|;)\s*(script-src|script-src-elem|default-src)\b/i.test(m.content) &&
      !/'inline-speculation-rules'/i.test(m.content));

  const linkOf = (target) => {
    const a = target && target.closest ? target.closest('a[href]') : null;
    if (!a || a.hasAttribute('download') || (a.target && a.target !== '_self')) return null;
    let url;
    try { url = new URL(a.href, location.href); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // A jump within this page is not a navigation.
    if (url.origin === location.origin && url.pathname === location.pathname &&
        url.search === location.search) return null;
    url.hash = '';
    return url.href;
  };

  const prefetch = async (href) => {
    if (!href || asked.has(href) || asked.size >= MAX_PER_PAGE) return;
    asked.add(href);
    if (metaPolicyBlocks()) return;
    const ok = await ipcRenderer.invoke('debrowser:may-speculate', href).catch(() => false);
    if (!ok || leaving || !document.head) return;
    const rule = document.createElement('script');
    rule.type = 'speculationrules';
    rule.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: [href] }] });
    document.head.append(rule);
  };

  document.addEventListener('pointerover', (event) => {
    const href = linkOf(event.target);
    clearTimeout(dwell);
    if (href && !asked.has(href)) dwell = setTimeout(() => prefetch(href), DWELL_MS);
  }, { capture: true, passive: true });
  document.addEventListener('pointerout', () => clearTimeout(dwell), { capture: true, passive: true });
  document.addEventListener('pointerdown', (event) => {
    if (event.button === 0) prefetch(linkOf(event.target));
  }, { capture: true, passive: true });
}

/*
 * Protected video.
 *
 * This build of Electron has no Widevine, so a site that plays DRM video -
 * Netflix, Disney+, Prime Video, Spotify - is refused the key system and shows
 * its own error. The browser cannot fix that from here without shipping a
 * third-party Electron, so it says so instead, and offers to open the page in
 * a browser that can play it. `requestMediaKeySystemAccess` is watched, not
 * changed: the page gets exactly the answer it would have got, and the
 * browser hears only which key system was refused.
 *
 * Not in private windows, where there is nowhere to send the page that would
 * not leave Tor.
 */
if (!process.argv.includes('--debrowser-private') && /^https?:$/.test(location.protocol) && !untouchedPage) {
  const { contextBridge } = require('electron');
  // Only when the page got no DRM at all. Players and test pages ask about
  // every key system in turn - PlayReady, FairPlay - and go on to use the one
  // that answers; a refusal of those alongside a Widevine that works is not a
  // page that cannot play. So a refusal waits a moment, and counts only if
  // nothing was granted meanwhile.
  let told = false;
  let granted = false;
  const tell = (outcome, system) => {
    if (outcome === 'granted') { granted = true; return; }
    if (told) return;
    setTimeout(() => {
      if (told || granted) return;
      told = true;
      ipcRenderer.send('debrowser:drm-needed', String(system).slice(0, 64));
    }, 1500);
  };
  try {
    contextBridge.executeInMainWorld({
      func: (report) => {
        const proto = window.Navigator.prototype;
        const original = proto.requestMediaKeySystemAccess;
        if (typeof original !== 'function') return;
        proto.requestMediaKeySystemAccess = new Proxy(original, {
          apply(target, self, args) {
            const result = Reflect.apply(target, self, args);
            const system = String(args[0] || '');
            // Clear Key is not DRM, and it works here.
            if (system !== 'org.w3.clearkey') result.then(() => report('granted', system), () => report('refused', system));
            return result;
          }
        });
      },
      args: [tell]
    });
  } catch { /* an older bridge: no notice, and nothing else changes */ }
}

/*
 * Light graphics (src/main/graphics.js): on a machine with no graphics card,
 * YouTube is asked for H.264 rather than VP9 or AV1. All three are decoded by
 * the processor there, and H.264 costs a fraction of the others - the trick
 * the h264ify extension is known for. YouTube only, because it always has
 * H.264 to give; a site with nothing but VP9 would be left with no video.
 */
if (process.argv.includes('--debrowser-light-video') && /(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(location.hostname)) {
  const { contextBridge } = require('electron');
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        const costly = /\b(vp0?8|vp0?9|av01)\b/i;
        const ms = window.MediaSource;
        if (ms && typeof ms.isTypeSupported === 'function') {
          const original = ms.isTypeSupported.bind(ms);
          ms.isTypeSupported = (type) => !costly.test(String(type)) && original(type);
        }
        const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
        if (proto && typeof proto.canPlayType === 'function') {
          const canPlay = proto.canPlayType;
          proto.canPlayType = function (type) { return costly.test(String(type)) ? '' : canPlay.call(this, type); };
        }
        const caps = navigator.mediaCapabilities;
        if (caps && typeof caps.decodingInfo === 'function') {
          const decodingInfo = caps.decodingInfo.bind(caps);
          caps.decodingInfo = (config) => {
            const type = config && config.video && config.video.contentType;
            if (costly.test(String(type || ''))) return Promise.resolve({ supported: false, smooth: false, powerEfficient: false });
            return decodingInfo(config);
          };
        }
      },
      args: []
    });
  } catch { /* an older bridge: the page chooses as it would */ }
}

/*
 * Passkeys, in the browser's own list (src/main/passkeys.js).
 *
 * A request for "any passkey of mine for this site" is asked of the browser
 * first: it lists the site's passkeys in its own view, under the address bar
 * or under the sign-in field, and hands back only the one picked - which is
 * then requested from Windows by name, so Windows Hello asks whether it is you
 * and nothing more. Anything the browser does not take (null) goes to Chromium
 * exactly as the page wrote it. The accounts never pass through here: the page
 * learns only the credential chosen, as it would from the signed answer.
 *
 * On macOS and Linux the passkeys are Debrowser's own (passkey-store.js), so
 * a page offering to make one, or naming the one it wants, is asked about here
 * too; after Chromium has made or used it, the browser is told, and takes the
 * key back out of the tab.
 *
 * A field marked for passkeys (`autocomplete="username webauthn"`) says where
 * the dropdown goes, as it does in Chrome; its position is all that is sent.
 *
 * Not in private windows, which keep nothing and ask Windows for nothing new.
 */
if (!process.argv.includes('--debrowser-private') && /^https?:$/.test(location.protocol) && !untouchedPage) {
  const { contextBridge } = require('electron');
  const ask = (request) => ipcRenderer.invoke('debrowser:passkey-request', request);
  const canAsk = () => ipcRenderer.invoke('debrowser:passkey-available');
  const gaveUp = () => ipcRenderer.send('debrowser:passkey-abort');
  const settled = () => ipcRenderer.send('debrowser:passkey-done');
  try {
    contextBridge.executeInMainWorld({
      func: (ask, canAsk, gaveUp, settled) => {
        /* global atob, btoa, DOMException -- the page's own, in its world */
        const proto = window.CredentialsContainer && window.CredentialsContainer.prototype;
        if (!proto || typeof proto.get !== 'function') return;
        const decode = (s) => {
          const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
          const out = new Uint8Array(b.length);
          for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
          return out;
        };
        const encode = (source) => {
          try {
            const bytes = source instanceof ArrayBuffer ? new Uint8Array(source)
              : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
            let s = '';
            for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
            return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          } catch { return null; }
        };
        const ids = (list) => (Array.isArray(list) ? list.map((c) => c && c.id && encode(c.id)).filter(Boolean) : []);
        // What Chromium says when its own dialog is closed: the page cannot
        // tell a dismissal here from one there.
        const refused = () => new DOMException('The operation either timed out or was not allowed. ' +
          'See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.', 'NotAllowedError');
        const already = () => new DOMException('The user attempted to register an authenticator that contains ' +
          'one of the credentials already registered with the relying party.', 'InvalidStateError');

        // Ask the browser, then Chromium with what it answered. `then` makes
        // the call Chromium sees; a passkey kept by the browser is told when
        // that call has settled, so it can take the key back.
        const through = (target, self, args, question, then) => {
          const options = args[0];
          const signal = options.signal;
          if (signal && signal.aborted) return Reflect.apply(target, self, args);
          return new Promise((resolve, reject) => {
            let done = false;
            const onAbort = () => {
              if (done) return;
              done = true;
              gaveUp();
              reject(signal.reason !== undefined ? signal.reason : new DOMException('signal is aborted without reason', 'AbortError'));
            };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            const finish = (fn) => {
              if (done) return;
              done = true;
              if (signal) signal.removeEventListener('abort', onAbort);
              fn();
            };
            const asWritten = () => resolve(Reflect.apply(target, self, args));
            ask(question).then((answer) => finish(() => {
              if (!answer) { asWritten(); return; }
              if (answer.cancel) { reject(refused()); return; }
              if (answer.exists) { reject(already()); return; }
              const call = Reflect.apply(target, self, [then(answer)]);
              if (answer.done) call.then(settled, settled);
              resolve(call);
            }), () => finish(asWritten));
          });
        };

        proto.get = new Proxy(proto.get, {
          apply(target, self, args) {
            const options = args[0];
            const pk = options && options.publicKey;
            if (!pk || typeof pk !== 'object' || options.mediation === 'silent') return Reflect.apply(target, self, args);
            const named = ids(pk.allowCredentials);
            return through(target, self, args, {
              rpId: typeof pk.rpId === 'string' ? pk.rpId : '',
              conditional: options.mediation === 'conditional',
              allow: named.length ? named : null
            }, (answer) => {
              // Asked now, not left waiting: the user has just chosen.
              const now = Object.assign({}, options);
              delete now.mediation;
              if (!answer.native) {
                now.publicKey = Object.assign({}, pk, { allowCredentials: [{ type: 'public-key', id: decode(answer.id) }] });
              }
              return now;
            });
          }
        });

        if (typeof proto.create === 'function') {
          proto.create = new Proxy(proto.create, {
            apply(target, self, args) {
              const options = args[0];
              const pk = options && options.publicKey;
              if (!pk || typeof pk !== 'object') return Reflect.apply(target, self, args);
              return through(target, self, args, {
                rpId: pk.rp && typeof pk.rp.id === 'string' ? pk.rp.id : '',
                create: {
                  name: pk.user && typeof pk.user.name === 'string' ? pk.user.name : '',
                  exclude: ids(pk.excludeCredentials)
                }
              }, () => options);
            }
          });
        }

        // The dropdown is the browser's to show, so a page may wait on the
        // field, as it would in Chrome.
        const PKC = window.PublicKeyCredential;
        if (PKC && typeof PKC.isConditionalMediationAvailable === 'function') {
          PKC.isConditionalMediationAvailable = new Proxy(PKC.isConditionalMediationAvailable, {
            apply(target, self, args) {
              return canAsk().then((yes) => yes || Reflect.apply(target, self, args), () => Reflect.apply(target, self, args));
            }
          });
        }
      },
      args: [ask, canAsk, gaveUp, settled]
    });
  } catch { /* an older bridge: Windows' own dialog, as before */ }

  // Where the field for passkeys is, while it has the keyboard.
  const isPasskeyField = (el) => el instanceof HTMLInputElement && /\bwebauthn\b/i.test(el.getAttribute('autocomplete') || '');
  let passkeyField = null;
  let frame = 0;
  const reportField = () => {
    frame = 0;
    if (!passkeyField) return;
    const r = passkeyField.getBoundingClientRect();
    ipcRenderer.send('debrowser:passkey-field', { left: r.left, top: r.top, bottom: r.bottom, width: r.width });
  };
  const follow = () => { if (passkeyField && !frame) frame = requestAnimationFrame(reportField); };
  document.addEventListener('focusin', (e) => {
    if (!isPasskeyField(e.target)) return;
    passkeyField = e.target;
    reportField();
  }, true);
  document.addEventListener('focusout', (e) => {
    if (e.target !== passkeyField) return;
    passkeyField = null;
    ipcRenderer.send('debrowser:passkey-field', null);
  }, true);
  window.addEventListener('scroll', follow, { passive: true, capture: true });
  window.addEventListener('resize', follow, { passive: true });
  // Down from the field moves into the list, as in Chrome's.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && e.target === passkeyField && !e.altKey) ipcRenderer.send('debrowser:passkey-key');
  }, true);
}
