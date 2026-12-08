'use strict';

/**
 * Every built-in page opens with nothing in its console marked as an error:
 * a blocked font (the new tab page's CSP once had no font-src) or a missing
 * site icon answered with a 404 (icons.js answers 204 now) is noise a person
 * opening DevTools takes for a fault. Read through the DevTools protocol,
 * which sees what the console shows, network errors included.
 */

const pages = require('../../pages');

module.exports = async function pageConsole(t) {
  const { check, tabs, waitFor, sleep, history, bookmarks } = t;
  const now = Date.now();
  // Something for the lists to draw, including a site with no icon at all.
  const sites = ['github.com', 'example.com', 'nonexistent-site.invalid'].map((h) => `https://${h}/`);
  history.merge(sites.map((url, i) => ({ url, title: url, visitedAt: now - i * 1000, visits: 3 })));
  bookmarks.add({ url: sites[2], title: 'No icon' });
  const found = [];
  for (const name of Object.keys(pages.PAGES)) {
    const tab = tabs.create({ url: `${pages.SCHEME}://${name}`, activate: true, realise: true });
    await waitFor(() => tab.isLive, { timeoutMs: 10_000 });
    const errors = new Set();
    try {
      tab.wc.debugger.attach('1.3');
      tab.wc.debugger.on('message', (_e, method, params) => {
        if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.add(params.entry.text.slice(0, 120));
        if (method === 'Runtime.exceptionThrown') errors.add(String(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text).slice(0, 120));
      });
      await tab.wc.debugger.sendCommand('Log.enable');
      await tab.wc.debugger.sendCommand('Runtime.enable');
      tab.wc.reload();
      await waitFor(() => !tab.wc.isLoading(), { timeoutMs: 10_000 });
      await sleep(2500);   // the icon fetches finish after load
    } catch (e) { errors.add(`could not watch: ${e.message}`); }
    for (const e of errors) found.push(`${name}: ${e}`);
    tabs.close(tab.id);
  }
  // Leave the stores as found, for the features after this one.
  for (const url of sites) history.forgetSite(url);
  bookmarks.remove(sites[2]);
  check('every built-in page opens with no console errors', !found.length, found.slice(0, 6).join('; '));
};
