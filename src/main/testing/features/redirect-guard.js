'use strict';

/**
 * The redirect guard's attack lab (protection/redirect-guard.js, rules in
 * native/adblock/src/redirect.rs): each trick pop-under and redirect scripts
 * play, from test/pages/guard.html, with a real click where one is needed -
 * and the moves a user makes that must still work.
 */

module.exports = async function redirectGuardFeature(t) {
  const { check, waitFor, sleep, tabs, prefs, pageUrl } = t;
  // The redirect guard's attack lab (test/pages/guard.html): each trick a
  // pop-under or redirect script plays, with a real click where it needs one,
  // and the moves a user makes that must still work.
  if (!require('../../protection/redirect-guard').available()) {
    check('Redirect guard: this build has the Rust module', false, 'no adblock.node - run npm run build:adblock');
    return;
  }
  {
    const SPOT = { link: [100, 50], button: [100, 150], blank: [700, 450] };
    const run = async (mode, { to = '', ad = '', frame = '', click = null } = {}) => {
      const start = pageUrl('guard.html');
      const url = `${start}?mode=${mode}&to=${encodeURIComponent(to)}&ad=${encodeURIComponent(ad)}&frame=${encodeURIComponent(frame)}`;
      const tab = tabs.create({ url, activate: true, realise: true });
      const events = [];
      const emit = tab.emit;
      tab.emit = function (event, payload) { if (['peek', 'open-tab', 'popup-blocked'].includes(event)) events.push(event); return emit.call(this, event, payload); };
      await waitFor(() => tab.isLive && !tab.loading && tab.wc.getURL().includes('mode='), 8000).catch(() => {});
      await sleep(500);
      if (click) {
        const [x, y] = SPOT[click];
        tab.wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        tab.wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      }
      await sleep(1500);
      const stayed = tab.wc.getURL().includes('mode=');
      const at = tab.wc.getURL();
      tabs.close(tab.id);
      return { mode, stayed, at, events };
    };
    const other = () => pageUrl('idle.html');
    const r = {
      timer: await run('timer', { to: other() }),
      meta: await run('meta', { to: other() }),
      anyclick: await run('anyclick', { to: other(), click: 'blank' }),
      overlay: await run('overlay', { to: other(), click: 'blank' }),
      swap: await run('swap', { to: other(), ad: other(), click: 'link' }),
      popupOnload: await run('popup-onload', { to: other() }),
      popupAnyclick: await run('popup-anyclick', { to: other(), click: 'blank' }),
      twoPopups: await run('two-popups', { to: other(), ad: other(), click: 'button' }),
      frame: await run('frame', { to: other(), frame: pageUrl('guard.html').split('?')[0] }),
      link: await run('', { to: other(), click: 'link' }),
      button: await run('button', { to: other(), click: 'button' }),
      buttonPopup: await run('button-popup', { to: other(), click: 'button' })
    };
    // Tab-under: the link opens its page in a new tab, and the tab behind is sent to an ad.
    {
      const start = pageUrl('guard.html');
      r.tabunder = await run('tabunder', { to: `${new URL(start).origin}/idle.html`, ad: other(), click: 'link' });
    }
    const blocked = (x) => x.events.includes('popup-blocked');
    const opened = (x) => x.events.filter((e) => e !== 'popup-blocked').length;
    const attacks = r.timer.stayed && r.meta.stayed && r.anyclick.stayed && r.overlay.stayed && r.swap.stayed &&
      blocked(r.popupOnload) && blocked(r.popupAnyclick) && opened(r.twoPopups) === 1 && blocked(r.twoPopups) &&
      r.frame.stayed && r.tabunder.stayed;
    const users = !r.link.stayed && !r.button.stayed && opened(r.buttonPopup) === 1 && !blocked(r.buttonPopup);
    check('Redirect guard: stops each trick in the attack lab (timer, refresh, click-anywhere, overlay, swapped link, pop-ups, frame, tab-under)',
      attacks, JSON.stringify(Object.values(r).map((x) => [x.mode || 'link', x.stayed, x.events.join('+')])));
    check('Redirect guard: lets the user\'s own moves through: a link, a button, a button\'s pop-up',
      users, JSON.stringify([r.link, r.button, r.buttonPopup].map((x) => [x.mode || 'link', x.stayed, x.events.join('+')])));
    // Off in Settings: the page's own redirect goes again.
    prefs.set('redirectGuard', false);
    const off = await run('timer', { to: other() });
    prefs.set('redirectGuard', true);
    check('Redirect guard: off in Settings lets a page redirect by itself', !off.stayed, off.at);
  }

};
