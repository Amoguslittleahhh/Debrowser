'use strict';

/**
 * Each all-pairs row of settings-combos, written to a fresh profile before the
 * browser starts, then checked by the running browser (SETTINGS_WALK=boot):
 * what is read at launch only (graphics, secure DNS, extensions, start pages)
 * gets its turn. Needs the pairs walk's pairs.json first.
 *
 *   node test/settings-boot.js --out=<dir with pairs.json> [--jobs=3] [--rows=a..b] [--file=group.json]
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (name, def) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1] || def;
const out = path.resolve(arg('out', '/tmp/sc'));
const jobs = Number(arg('jobs', 3));
const file = arg('file', 'pairs.json');
const rows = JSON.parse(fs.readFileSync(path.join(out, file), 'utf8'));
const [from, to] = arg('rows', `0..${rows.length}`).split('..').map(Number);
const root = path.join(__dirname, '..');
const electron = require('electron');
// Linux CI and containers have no display; Windows and macOS have one.
const [cmd, pre] = process.platform === 'linux' && !process.env.DISPLAY ? ['xvfb-run', ['-a', electron]] : [electron, []];

function run(n) {
  return new Promise((resolve) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), `boot-${n}-`));
    const prefs = { ...rows[n] };
    if (prefs.newtabWallpaper) fs.writeFileSync(path.join(profile, 'newtab-wallpaper'), fs.readFileSync(path.join(root, 'build', 'icon.png')));
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify(prefs));
    const child = spawn(cmd, [...pre, root, '--smoke-test', '--no-sandbox', '--disable-gpu'], {
      env: { ...process.env, DEBROWSER_TEST_PROFILE: profile, DEBROWSER_SMOKE_ONLY: 'features',
        DEBROWSER_SMOKE_FEATURE: 'settings-combos', SETTINGS_WALK: 'boot', SETTINGS_BOOT_ROW: String(n), SETTINGS_BOOT_FILE: file, SETTINGS_OUT: out },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const ok = code === 0 && /PASS {2}settings-combos boot row/.test(log);
      if (!ok) fs.writeFileSync(path.join(out, `boot-${n}.log`), log);
      fs.rmSync(profile, { recursive: true, force: true });
      resolve(ok);
    });
  });
}

(async () => {
  const queue = [];
  for (let n = from; n < Math.min(to, rows.length); n++) queue.push(n);
  const failed = [];
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let n; (n = queue.shift()) !== undefined;) {
      if (!(await run(n))) failed.push(n);
      process.stdout.write(failed.includes(n) ? 'F' : '.');
    }
  }));
  console.log(`\nboot rows ${from}..${Math.min(to, rows.length) - 1}: ${failed.length} failed${failed.length ? ` (${failed.sort((a, b) => a - b).join(',')})` : ''}`);
  process.exit(failed.length ? 1 : 0);
})();
