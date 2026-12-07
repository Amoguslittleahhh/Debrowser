// Runs this job's slice of the Settings > Appearance walk
// (src/main/testing/features/appearance-matrix.js) in parallel instances,
// one per core, and adds up what they found.
//   node experiments/appearance-matrix.mjs <binary> <job> <jobs> [walk=all] [out=appearance-out]
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [bin, job, jobs, walk = 'all', out = 'appearance-out'] = process.argv.slice(2);
const per = Number(process.env.APPEARANCE_INSTANCES) || availableParallelism();
const wrap = process.platform === 'linux' ? ['xvfb-run', ['-a', bin]] : [bin, []];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Staggered: xvfb-run -a picks its display by looking, and two at once can pick the same one.
const runs = Array.from({ length: per }, async (_, k) => {
  await sleep(k * 4000);
  const shard = `${Number(job) * per + k}/${Number(jobs) * per}`;
  const dir = path.resolve(out, `${walk}-${shard.replace('/', '-of-')}`);
  mkdirSync(dir, { recursive: true });
  const log = createWriteStream(path.join(dir, 'log.txt'));
  const child = spawn(wrap[0], [...wrap[1], '--smoke-test', '--no-sandbox', '--disable-gpu'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DEBROWSER_SMOKE_ONLY: 'features', DEBROWSER_SMOKE_FEATURE: 'appearance-matrix',
      APPEARANCE_SHARD: shard, APPEARANCE_WALK: walk, APPEARANCE_OUT: dir }
  });
  child.stdout.on('data', (d) => {
    log.write(d);
    for (const line of String(d).split('\n')) if (/done,|combinations|PASS|FAIL/.test(line)) console.log(`[${shard}] ${line.trim()}`);
  });
  child.stderr.on('data', (d) => log.write(d));
  return new Promise((r) => child.on('exit', (code) => r({ shard, dir, code })));
});
const done = await Promise.all(runs);
let combos = 0, failed = 0, broken = 0;
const problems = {};
const where = {};
for (const { shard, dir, code } of done) {
  let s;
  try { s = JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8')); } catch { console.log(`[${shard}] no summary, exit ${code}`); broken++; continue; }
  combos += s.combos; failed += s.failed;
  for (const [k, v] of Object.entries(s.byProblem)) problems[k] = (problems[k] || 0) + v;
  for (const [k, axes] of Object.entries(s.where || {})) {
    for (const [axis, values] of Object.entries(axes)) {
      for (const [value, n] of Object.entries(values)) {
        const w = ((where[k] ||= {})[axis] ||= {});
        w[value] = (w[value] || 0) + n;
      }
    }
  }
}
writeFileSync(path.join(out, `job-${walk}-${job}.json`), JSON.stringify({ walk, job, jobs, combos, failed, broken, problems, where }, null, 1));
console.log(`\n${walk} walk, job ${job}/${jobs}: ${combos} combinations, ${failed} failing, ${broken} instances without a result`);
for (const [k, v] of Object.entries(problems).sort((a, b) => b[1] - a[1])) console.log(`  ${v}x ${k}`);
process.exit(failed || broken ? 1 : 0);
