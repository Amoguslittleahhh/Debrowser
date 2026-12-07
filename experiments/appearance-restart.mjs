// Settings > Appearance kept across restarts (src/main/testing/features/appearance-matrix.js,
// APPEARANCE_RESTART): one profile, started LAUNCHES times; each launch checks
// what the one before it chose, then chooses its own.
//   node experiments/appearance-restart.mjs <binary> [launches=40] [outDir]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [bin, launches = '40', out = path.resolve('appearance-out/restart')] = process.argv.slice(2);
const profile = mkdtempSync(path.join(tmpdir(), 'appearance-restart-'));
mkdirSync(out, { recursive: true });
const wrap = process.platform === 'linux' && !process.env.DISPLAY ? ['xvfb-run', ['-a', bin]] : [bin, []];
let failed = 0;
for (let i = 0; i <= Number(launches); i++) {
  const r = spawnSync(wrap[0], [...wrap[1], '--smoke-test', '--no-sandbox', '--disable-gpu'], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 180_000,
    env: { ...process.env, DEBROWSER_TEST_PROFILE: profile, DEBROWSER_SMOKE_ONLY: 'features',
      DEBROWSER_SMOKE_FEATURE: 'appearance-matrix', APPEARANCE_RESTART: String(i), APPEARANCE_OUT: out }
  });
  const lines = (r.stdout || '').split('\n').filter((l) => /PASS|FAIL/.test(l));
  console.log(`launch ${i}: exit ${r.status}\n${lines.join('\n')}`);
  if (r.status !== 0 || lines.some((l) => /FAIL/.test(l))) failed++;
}
rmSync(profile, { recursive: true, force: true });
console.log(failed ? `${failed} launches failed` : 'all launches passed');
process.exit(failed ? 1 : 0);
