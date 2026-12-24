/**
 * Kill-at-every-step test: a separate compactor PROCESS is SIGKILLed at each failpoint; afterwards a fresh process must scan
 * cleanly with an identical logical fingerprint, and re-running compaction must converge to the same fingerprint.
 *
 *   node tooling/scripts/shared-control-killtest.ts --work <new dir>
 *
 * Synthetic keys and roots only (requires the built API: apps/api/dist or PLANEXA_API_DIST).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generate, openControl, spacesOf } from './shared-control-support.ts';

const at = process.argv.indexOf('--work');
if (at < 0 || !process.argv[at + 1]) throw new Error('--work required');
const work = path.resolve(process.argv[at + 1]!);
if (fs.existsSync(work)) throw new Error('Use a new directory');
fs.mkdirSync(work, { recursive: true });
const cli = path.resolve(import.meta.dirname, 'shared-control-compact.ts');
const run = (root: string, ...extra: string[]) =>
  spawnSync(
    process.execPath,
    [
      cli,
      '--root',
      root,
      '--synthetic-keys',
      '--quiet-minutes',
      '0',
      '--pause-ms',
      '0',
      ...extra,
    ],
    { encoding: 'utf8' },
  );
const fingerprint = (root: string, deep = false) => {
  const out = run(root, deep ? '--verify-deep' : '--verify');
  if (out.status !== 0)
    throw new Error('verify failed: ' + out.stderr.slice(0, 400));
  return (JSON.parse(out.stdout) as { fingerprint: string }).fingerprint;
};
const cases: [string, number][] = [
  ['planned', 0],
  ['segment-written', 0],
  ['segment-written', 1],
  ['verified', 0],
  ['guarded', 0],
  ['delete-file', 0],
  ['delete-file', 5],
  ['delete-file', 150],
  ['delete-batch', 0],
  ['originals-deleted', 0],
  ['old-segments-deleted', 0],
  ['done', 0],
];
let failures = 0;
for (const [step, nth] of cases) {
  const root = path.join(work, step + '-' + nth);
  fs.writeFileSync(root + '.synthetic', 'synthetic\n');
  fs.mkdirSync(root);
  const control = await openControl(root, true);
  await control.initialize();
  const spaces = spacesOf(4);
  await generate(control, { groups: 120, spaces });
  await control.compact({ quietMs: 0, pauseMs: 0 });
  await generate(control, { groups: 100, spaces });
  await control.compact({ quietMs: 0, pauseMs: 0 });
  await generate(control, { groups: 100, spaces });
  const baseline = fingerprint(root);
  const killed = run(root, '--run', '--failpoint', step + ':' + nth);
  const died = killed.status !== 0;
  const afterKill = fingerprint(root, true);
  const filesAfterKill = fs.readdirSync(root).length;
  run(root, '--run');
  run(root, '--run');
  const converged = fingerprint(root, true);
  const again = run(root, '--run');
  const stable = JSON.parse(again.stdout).spacesTouched === 0;
  const ok = afterKill === baseline && converged === baseline && stable;
  if (!ok) failures++;
  process.stdout.write(
    JSON.stringify({
      step,
      nth,
      killed: died,
      equalAfterKill: afterKill === baseline,
      equalAfterRerun: converged === baseline,
      stable,
      filesAfterKill,
      filesFinal: fs.readdirSync(root).length,
    }) + '\n',
  );
}
process.stdout.write(JSON.stringify({ cases: cases.length, failures }) + '\n');
process.exit(failures ? 1 : 0);
