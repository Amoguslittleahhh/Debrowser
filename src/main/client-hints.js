'use strict';

/**
 * The low-entropy client hints Chrome sends on every secure request:
 * Sec-CH-UA, Sec-CH-UA-Mobile and Sec-CH-UA-Platform.
 *
 * Electron never sends them, and a Chrome user agent without them is what
 * bot walls (Akamai on microsoft.com and outlook.live.com) take for an
 * automated client: "Your request has been blocked". The values are the
 * engine's own, the same brands navigator.userAgentData already gives every
 * page, so nothing here claims to be another browser.
 *
 * Private windows set their own hints with the rest of their fixed
 * fingerprint (incognito/fingerprint.js) and do not use this.
 */

const { WebHooks } = require('./web-hooks');

// Chromium's GREASE brand (components/embedder_support/user_agent_utils.cc),
// seeded by the major version as Chromium seeds it.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];

/** The engine's brand list, in the order navigator.userAgentData gives it. */
function brands(major = Number(process.versions.chrome.split('.')[0])) {
  const grease = {
    brand: `Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand`,
    version: GREASE_VERSIONS[major % 3]
  };
  const chromium = { brand: 'Chromium', version: String(major) };
  return major % 2 === 0 ? [grease, chromium] : [chromium, grease];
}

const PLATFORM = { win32: 'Windows', darwin: 'macOS' }[process.platform] || 'Linux';

function headers() {
  return {
    'sec-ch-ua': brands().map((b) => `"${b.brand}";v="${b.version}"`).join(', '),
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': `"${PLATFORM}"`
  };
}

/** Chrome sends them only where the page would be a secure context. */
function secure(url) {
  return /^(?:https|wss):/.test(url) || /^(?:http|ws):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/)/.test(url);
}

function attach(session) {
  const add = headers();
  WebHooks.for(session).onBeforeSendHeaders((details) => {
    if (!secure(details.url)) return undefined;
    const have = new Set(Object.keys(details.requestHeaders).map((k) => k.toLowerCase()));
    const missing = Object.entries(add).filter(([k]) => !have.has(k));
    if (!missing.length) return undefined;
    return { requestHeaders: { ...details.requestHeaders, ...Object.fromEntries(missing) } };
  });
}

module.exports = { attach, brands, headers, secure };
