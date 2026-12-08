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
  prefs.set('labRedirectGuard', true);   // a Labs setting, off by default
  {
    const SPOT = { link: [100, 50], button: [100, 150], blank: [700, 450] };
    const run = async (mode, { to = '', ad = '', frame = '', click = null } = {}) => {
      const start = pageUrl('guard.html');
      if (frame === 'self') frame = `${new URL(start).origin}/idle.html`;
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
      deadframe: await run('deadframe', { to: other() }),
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
    // A click inside a frame of the page's own site (shares its renderer, so
    // the click is real input) that the top-frame probe never sees.
    r.frameclick = await run('frameclick', { to: other(), frame: 'self', click: 'blank' });
    const blocked = (x) => x.events.includes('popup-blocked');
    const opened = (x) => x.events.filter((e) => e !== 'popup-blocked').length;
    const attacks = r.timer.stayed && r.meta.stayed && r.anyclick.stayed && r.overlay.stayed && r.swap.stayed &&
      blocked(r.popupOnload) && blocked(r.popupAnyclick) && opened(r.twoPopups) === 1 && blocked(r.twoPopups) &&
      r.frame.stayed && r.tabunder.stayed && r.deadframe.stayed && r.frameclick.stayed;
    const users = !r.link.stayed && !r.button.stayed && opened(r.buttonPopup) === 1 && !blocked(r.buttonPopup);
    check('Redirect guard: stops each trick in the attack lab (timer, refresh, click-anywhere, overlay, swapped link, pop-ups, frame, tab-under, deleted frame, click in a frame)',
      attacks, JSON.stringify(Object.values(r).map((x) => [x.mode || 'link', x.stayed, x.events.join('+')])));
    check('Redirect guard: lets the user\'s own moves through: a link, a button, a button\'s pop-up',
      users, JSON.stringify([r.link, r.button, r.buttonPopup].map((x) => [x.mode || 'link', x.stayed, x.events.join('+')])));
    // The browser's own load (address bar, bookmark) is the user's, however
    // many sites its server redirects pass through.
    {
      const hop = (u) => `${new URL(pageUrl('idle.html')).origin}/away?to=${encodeURIComponent(u)}`;
      const end = pageUrl('idle.html');
      const tab = tabs.create({ url: pageUrl('idle.html'), activate: true, realise: true });
      await waitFor(() => tab.isLive && !tab.loading, 8000).catch(() => {});
      tab.wc.loadURL(hop(hop(end))).catch(() => {});
      await waitFor(() => tab.wc.getURL() === end, 5000).catch(() => {});
      check('Redirect guard: a page you open yourself may pass through several sites\' redirects', tab.wc.getURL() === end, tab.wc.getURL());
      tabs.close(tab.id);
    }
    // Off in Settings: the page's own redirect goes again.
    prefs.set('labRedirectGuard', false);
    const off = await run('timer', { to: other() });
    check('Redirect guard: off in Settings lets a page redirect by itself', !off.stayed, off.at);
  }

};
