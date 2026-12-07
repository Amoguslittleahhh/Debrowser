'use strict';

/**
 * Known fingerprinters and cryptominers, the ones Firefox blocks by default.
 *
 * A fingerprinting script reads the canvas, fonts, audio and hardware to tell
 * one browser from every other without a cookie. EasyPrivacy catches some;
 * Disconnect's "FingerprintingInvasive" and "Cryptomining" lists - what
 * Firefox's Standard protection blocks - had 197 more that it did not
 * (measured 2026-12-01). Fetched with the other lists, turned into a
 * third-party rule per domain, and left out on the owner's own sites (a CDN
 * of Alibaba's on Alibaba's shop is not a third party), as Firefox does with
 * the same entity list.
 *
 * Disconnect's lists are CC BY-NC-SA 4.0: fetched by the browser like the
 * other lists, never shipped in it.
 */

const BASE = 'https://raw.githubusercontent.com/mozilla-services/shavar-prod-lists/master/';
const URL_ = `${BASE}disconnect-blacklist.json`;
const ENTITIES = `${BASE}disconnect-entitylist.json`;
const CATEGORIES = ['FingerprintingInvasive', 'Cryptomining'];
const DOMAIN = /^[a-z0-9.-]+$/i;

/** Filter-list text from Disconnect's tracker list and its entity list. */
function toFilters(list, entities = {}) {
  const lines = [];
  for (const category of CATEGORIES) {
    for (const entry of list?.categories?.[category] || []) {
      for (const [entity, sites] of Object.entries(entry)) {
        // Checked like the domains below: these come off the network and go
        // into filter syntax, where a `$`, `,` or `|` would change the rule.
        const own = (entities[entity]?.properties || []).filter((d) => DOMAIN.test(d));
        const except = own.length ? `,domain=${own.map((d) => `~${d}`).join('|')}` : '';
        for (const domains of Object.values(sites)) {
          if (!Array.isArray(domains)) continue;   // "performance": "true" and the like
          for (const d of domains) if (DOMAIN.test(d)) lines.push(`||${d}^$third-party${except}`);
        }
      }
    }
  }
  return [...new Set(lines)].join('\n');
}

/**
 * The lists' fetch, answering for this list's address with the converted
 * rules. If Disconnect cannot be reached the rest still compile: an empty
 * list, rather than a failed refresh.
 */
function withFingerprinters(fetch) {
  return async (url, init) => {
    if (url !== URL_) return fetch(url, init);
    try {
      const get = async (u) => { const r = await fetch(u, init); if (!r.ok) throw new Error(`${r.status}`); return r.json(); };
      const [list, ents] = await Promise.all([get(URL_), get(ENTITIES).catch(() => ({}))]);
      return new Response(toFilters(list, ents.entities));
    } catch {
      return new Response('');
    }
  };
}

module.exports = { URL: URL_, toFilters, withFingerprinters };
