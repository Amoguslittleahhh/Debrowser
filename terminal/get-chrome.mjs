// First run with no Chromium: download chrome-headless-shell (stable) into the
// Puppeteer cache, where findChrome() in lib.js looks. Run by debrowser-tui.js.
import os from 'node:os';
import path from 'node:path';
import { Browser, detectBrowserPlatform, resolveBuildId, install } from '@puppeteer/browsers';

const browser = Browser.CHROMEHEADLESSSHELL, platform = detectBrowserPlatform();
const buildId = await resolveBuildId(browser, platform, 'stable');
const cacheDir = path.join(os.homedir(), '.cache', 'puppeteer');
process.stderr.write(`Downloading chrome-headless-shell ${buildId} to ${cacheDir} (once, about 100 MB)...\n`);
let shown = -1;
const r = await install({ browser, buildId, platform, cacheDir, downloadProgressCallback: (done, total) => {
  const pct = Math.floor((done / total) * 100);
  if (pct !== shown && pct % 10 === 0) { shown = pct; process.stderr.write(`  ${pct}%\n`); }
} });
process.stderr.write(`Installed ${r.executablePath}\n`);
