// First run with no Chromium: download chrome-headless-shell (stable) into the
// Puppeteer cache, where findChrome() in lib.js looks. Run by debrowser-tui.js.
// `--update <in use>`: run quietly in the background once a day, it fetches a newer stable
// for the next start and removes older copies this package fetched itself, never the one in
// use and never one some other tool (a Puppeteer project) put there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Browser, detectBrowserPlatform, resolveBuildId, install, uninstall } from '@puppeteer/browsers';

const [flag, inUse] = process.argv.slice(2), update = flag === '--update';
const say = (s) => { if (!update) process.stderr.write(s); };
const browser = Browser.CHROMEHEADLESSSHELL, platform = detectBrowserPlatform();
const buildId = await resolveBuildId(browser, platform, 'stable');
const cacheDir = path.join(os.homedir(), '.cache', 'puppeteer');
const ours = path.join(cacheDir, '.terminal-debrowser.json'); // the builds this package fetched
let mine = [];
try { mine = JSON.parse(fs.readFileSync(ours, 'utf8')).installed || []; } catch { /* none yet */ }
say(`Downloading chrome-headless-shell ${buildId} to ${cacheDir} (once, about 100 MB)...\n`);
let shown = -1;
const r = await install({ browser, buildId, platform, cacheDir, downloadProgressCallback: (done, total) => {
  const pct = Math.floor((done / total) * 100);
  if (pct !== shown && pct % 10 === 0) { shown = pct; say(`  ${pct}%\n`); }
} });
say(`Installed ${r.executablePath}\n`);
if (!mine.includes(buildId)) mine.push(buildId);
if (update) {
  for (const old of mine.filter((id) => id !== buildId)) {
    if (inUse && inUse.includes(`${path.sep}${platform}-${old}${path.sep}`)) continue;
    try { await uninstall({ browser, buildId: old, platform, cacheDir }); mine = mine.filter((id) => id !== old); } catch { /* in use: next time */ }
  }
}
fs.writeFileSync(ours, JSON.stringify({ installed: mine }));
