'use strict';

/**
 * Preload for `debrowser --terminal` tabs: only what the redirect guard needs
 * to know about what the user pressed (protection/redirect-guard.js). The
 * browser window's tabs get the same from probe-preload.js.
 */

const { ipcRenderer } = require('electron');

/*
 * What the user pressed, for the redirect guard (protection/redirect-guard.js):
 * a link and where it pointed, a control the page offers, or nothing in
 * particular - and whether the thing under the pointer was an invisible layer
 * over the whole page, the way pop-under scripts catch the first click. Sent
 * at pointerdown, so it is there before the page can act on the click, and
 * again at click if the link's address changed in between. Trusted events
 * only; the main frame only. Kept in step with probe-preload.js.
 */
if (window.top === window) {
  const CONTROL = 'button,input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[contenteditable=""],[contenteditable=true]';
  const linkIn = (path) => path.find((n) => n instanceof window.Element && n.matches('a[href],area[href]'));
  // Off (the default), a press costs the page nothing (as in probe-preload.js).
  let guardOn = false;
  ipcRenderer.invoke('debrowser:guard-on').then((on) => { guardOn = on === true; }, () => {});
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
