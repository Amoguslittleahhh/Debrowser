'use strict';

/**
 * Where the blocker's lists come from: their publishers. Ghostery's package
 * names its own copies (packages/adblocker/assets on GitHub), but those stopped
 * updating in August 2026 and predate uBlock's 2025/2026 files, so a refresh
 * fetched the same four-month-old rules every week.
 *
 * uBlock's filters.txt and privacy.txt pull in sibling files with `!#include`,
 * which Ghostery's parser skips; withIncludes() splices them in where they
 * stand, so `!#if env_mobile` around one still applies.
 */

const UBO = 'https://ublockorigin.github.io/uAssets/filters/';
const EASY = 'https://easylist.to/easylist/';
const ADS = [
  `${EASY}easylist.txt`,
  'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
  `${UBO}filters.txt`,     // includes filters-general, filters-2020...2026, link shorteners
  `${UBO}badware.txt`,
  `${UBO}quick-fixes.txt`,
  `${UBO}unbreak.txt`,
  `${EASY}easyprivacy.txt`,
  `${UBO}privacy.txt`,     // includes resource-abuse
];
const COOKIES = ['https://secure.fanboy.co.nz/fanboy-cookiemonster.txt', `${UBO}annoyances-cookies.txt`];
const INCLUDE = /^!#include +([\w.-]+\.txt)[ \t]*$/gm;   // same folder only: no paths, no other hosts

/** A fetch whose uBlock lists come back with their `!#include`s filled in. */
function withIncludes(fetch) {
  return async (url, init) => {
    const res = await fetch(url, init);
    if (!url.startsWith(UBO) || !res.ok) return res;
    const text = await res.text();
    const names = [...new Set([...text.matchAll(INCLUDE)].map((m) => m[1]))];
    const parts = new Map(await Promise.all(names.map(async (name) => {
      // One missing part costs its rules, not the whole list.
      try { const r = await fetch(UBO + name, init); return [name, r.ok ? await r.text() : '']; } catch { return [name, '']; }
    })));
    return new Response(text.replace(INCLUDE, (_, name) => parts.get(name)));
  };
}

module.exports = { ADS, COOKIES, withIncludes };
