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
 * Google's sign-in pages get the browser's own, unedited user agent, with its
 * debrowser/ and Electron/ tokens. Google refuses sign-in ("This browser or
 * app may not be secure") to the trimmed Chrome-only string, and accepted the
 * honest one every time (tested 2026-12-06; also what 1.9.0 and earlier sent,
 * when Google sign-in worked). The rest of the web keeps the Chrome string.
 *
 * Private windows set their own hints with the rest of their fixed
 * fingerprint (incognito/fingerprint.js) and do not use attach(); they do use
 * the sign-in user agent (incognito/policy.js).
 */

const { app } = require('electron');
const { WebHooks } = require('./web-hooks');

/** accounts.google.com and accounts.youtube.com (also country domains). */
const isGoogleSignIn = (url) => /^https:\/\/accounts\.(?:google\.(?:com|co)(?:\.[a-z]{2})?|google\.[a-z]{2}|youtube\.com)(?:[:/]|$)/i.test(url);

/** Electron's default user agent for this build, app and Electron tokens included. */
function honestUserAgent() {
  return app.userAgentFallback.replace(/ (?:Electron|debrowser|Debrowser)\/\S+/g, '')
    .replace(' Chrome/', ` ${app.getName()}/${app.getVersion()} Chrome/`)
    .replace(' Safari/', ` Electron/${process.versions.electron} Safari/`);
}

/** The request headers with the honest user agent, for Google's sign-in; else null. */
function signInHeaders(url, requestHeaders) {
  if (!isGoogleSignIn(url)) return null;
  const key = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'user-agent') || 'User-Agent';
  return { ...requestHeaders, [key]: honestUserAgent() };
}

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
    const base = signInHeaders(details.url, details.requestHeaders) || details.requestHeaders;
    const have = new Set(Object.keys(base).map((k) => k.toLowerCase()));
    const missing = Object.entries(add).filter(([k]) => !have.has(k));
    if (!missing.length && base === details.requestHeaders) return undefined;
    return { requestHeaders: { ...base, ...Object.fromEntries(missing) } };
  });
}

module.exports = { attach, brands, headers, secure, isGoogleSignIn, honestUserAgent, signInHeaders };
