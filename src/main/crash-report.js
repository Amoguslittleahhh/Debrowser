'use strict';

/**
 * Problems reported without a crash server: an unexpected error in the
 * browser process is kept in `last-crash.json`, and the next start offers to
 * report it - as a GitHub issue the user reads before sending, prefilled with
 * the version, the system and the error. Nothing leaves the computer unless
 * they press Submit there.
 *
 * Addresses and the home folder are taken out first: a stack trace can carry
 * the page that was open, and a path carries the user's name.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { URLSearchParams } = require('url');

const ISSUES = 'https://github.com/amoguslittleahhh/debrowser/issues/new';
const FILE = 'last-crash.json';
// For people without a GitHub account: GitHub takes no anonymous issues.
const MAIL = 'amogus36311@gmail.com';

function scrub(text) {
  let out = String(text || '');
  out = out.replace(/\b(?:https?|wss?|file|ftp):\/\/[^\s'")]+/gi, '<address>');
  const home = os.homedir();
  if (home) out = out.split(home).join('~');
  return out.slice(0, 4000);
}

function record(userData, err, version) {
  try {
    fs.writeFileSync(path.join(userData, FILE), JSON.stringify({
      version, at: Date.now(),
      message: scrub(err && err.message), stack: scrub(err && err.stack)
    // Owner-only, as every other profile file is: scrubbed or not, a crash
    // describes what the browser was doing.
    }), { mode: 0o600 });
  } catch { /* nothing more can be done from here */ }
}

/** The last crash, once: read and forgotten. */
function take(userData) {
  const file = path.join(userData, FILE);
  try {
    const crash = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    return crash && typeof crash.message === 'string' ? crash : null;
  } catch {
    return null;
  }
}

/**
 * A new-issue link on the Bug form (.github/ISSUE_TEMPLATE/bug.yml), its
 * fields filled by id: the repository takes no blank issues, and GitHub
 * answers 404 to a `labels` parameter from anyone who cannot label - the form
 * adds its own label.
 */
function issueUrl(versionLines, crash = null) {
  // Cut before encoding, so a long stack cannot split an escape; under the
  // 8 KB URL limit every browser and GitHub take.
  const error = crash ? String(crash.stack || crash.message).slice(0, 2500) : '';
  const params = new URLSearchParams({
    template: 'bug.yml',
    title: crash ? `Crash: ${crash.message.slice(0, 80)}` : '',
    what: crash ? `Debrowser hit an unexpected error. (Say what you were doing, if you remember.)\n\n\`\`\`\n${error}\n\`\`\`` : '',
    version: versionLines.join('\n')
  });
  return `${ISSUES}?${params.toString()}`;
}

/** The same report as a prefilled email, for anyone without GitHub. */
function mailUrl(versionLines) {
  const q = (v) => encodeURIComponent(v);
  // encodeURIComponent, not URLSearchParams: mail apps read '+' as a plus.
  return `mailto:${MAIL}?subject=${q('Debrowser problem')}&body=${q(['What happened:', '', '', 'Version info:', ...versionLines].join('\n'))}`;
}

module.exports = { record, take, issueUrl, mailUrl, scrub };
