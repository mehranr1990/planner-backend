/**
 * Concurrency stress: API-style readers + writers in this process while TWO separate compactor processes loop.
 *
 *   node tooling/scripts/shared-control-stress.ts --root <new dir> [--seconds 60] [--writers 4] [--readers 6]
 *
 * Checks (non-zero exit on violation): no scan error, every fact acknowledged before a scan started is visible to it,
 * no fact ever disappears, every acknowledged replay stays visible. Synthetic keys, isolated root only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { openControl, replayFor, spacesOf } from './shared-control-support.ts';

const args = process.argv.slice(2);
const value = (name: string, fallback: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1]! : fallback;
};
if (!value('--root', '')) throw new Error('--root required');
const root = path.resolve(value('--root', ''));
if (fs.existsSync(root)) throw new Error('Use a new directory');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(root + '.synthetic', 'synthetic\n');
const seconds = Number(value('--seconds', '60'));
// --aged: facts are dated an hour ago and the compactors use a zero quiet period (harsh: every fact is foldable at once).
// Default: facts carry the real clock and compactors fold after --quiet-seconds (default 3).
const aged = args.includes('--aged');
const quietSeconds = Number(value('--quiet-seconds', '3'));
const past = aged ? 3600000 : 0;
const control = await openControl(root, true);
await control.initialize();
const spaces = spacesOf(12);
const acked = new Set<string>(); // "id:OUTCOME"
const ackedReplays = new Set<string>();
const errors: string[] = [];
let scans = 0,
  appended = 0,
  maxScanMs = 0;
const stopAt = Date.now() + seconds * 1000;
const compactors = [0, 1].map((n) =>
  spawn(
    process.execPath,
    [
      path.resolve(import.meta.dirname, 'shared-control-compact.ts'),
      '--root',
      root,
      '--run',
      '--loop',
      '--synthetic-keys',
      '--quiet-minutes',
      aged ? '0' : String(quietSeconds / 60),
      '--for-seconds',
      String(seconds + 2),
      '--interval-ms',
      String(50 + n * 30),
      '--pause-ms',
      '5',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  ),
);
const compactorOutput: string[] = [];
const exits = compactors.map(
  (c) =>
    new Promise<number | null>((resolve) =>
      c.once('exit', (code) => resolve(code)),
    ),
);
for (const c of compactors) {
  c.stdout.on('data', (d) => compactorOutput.push(String(d)));
  c.stderr.on('data', (d) => compactorOutput.push('STDERR ' + String(d)));
}
const writer = async () => {
  while (Date.now() < stopAt) {
    const spaceId = spaces[Math.floor(Math.random() * spaces.length)]!;
    const record = {
      id: randomUUID(),
      spaceId,
      version: String(1 + Math.floor(Math.random() * 99)),
      action: 'membership.change',
      resourceId: randomUUID(),
      outcome: 'INTENT',
      at: new Date(Date.now() - past).toISOString(),
    };
    await control.append(record);
    acked.add(record.id + ':INTENT');
    if (Math.random() < 0.6) {
      await control.appendReplay(replayFor(spaceId, record.id, record.version));
      ackedReplays.add(record.id);
    }
    const terminal = Math.random() < 0.8 ? 'COMMITTED' : 'ABORTED';
    await control.append({
      ...record,
      outcome: terminal,
      at: new Date(Date.now() - past + 1).toISOString(),
    });
    acked.add(record.id + ':' + terminal);
    appended++;
  }
};
const seen = new Set<string>();
const reader = async () => {
  while (Date.now() < stopAt) {
    const before = [...acked];
    const beforeReplays = [...ackedReplays];
    const t = Date.now();
    try {
      const records = await control.records();
      const have = new Set(records.map((r) => r.id + ':' + r.outcome));
      for (const f of before)
        if (!have.has(f)) errors.push('missing acknowledged fact ' + f);
      for (const f of seen)
        if (!have.has(f)) {
          const id = f.split(':')[0]!;
          const holders = fs.readdirSync(root).filter((n) => {
            try {
              return fs.readFileSync(path.join(root, n), 'utf8').includes(id);
            } catch {
              return false;
            }
          });
          const again = (await control.records()).some(
            (r) => r.id + ':' + r.outcome === f,
          );
          errors.push(
            'fact disappeared ' +
              f +
              ' holders=' +
              holders.length +
              ' presentOnRescan=' +
              again +
              ' scanFiles=' +
              records.length,
          );
        }
      for (const f of have) seen.add(f);
      if (Math.random() < 0.25) {
        const replays = new Set(
          (await control.replayEvidence()).map((r) => r.id),
        );
        for (const id of beforeReplays)
          if (!replays.has(id))
            errors.push('missing acknowledged replay ' + id);
      }
      scans++;
      maxScanMs = Math.max(maxScanMs, Date.now() - t);
    } catch (error) {
      errors.push(
        'scan error: ' +
          (error instanceof Error
            ? error.message + (errors.length < 2 ? ' ' + error.stack : '')
            : String(error)),
      );
    }
  }
};
await Promise.all([
  ...Array.from({ length: Number(value('--writers', '4')) }, writer),
  ...Array.from({ length: Number(value('--readers', '6')) }, reader),
]);
const exitCodes = await Promise.all(exits);
if (exitCodes.some((code) => code !== 0))
  errors.push('compactor exit ' + exitCodes.join(','));
const final = await (await openControl(root, true)).verify({ deep: true });
process.stdout.write(
  JSON.stringify(
    {
      seconds,
      groupsAppended: appended,
      scans,
      maxScanMs,
      errors: errors.length,
      errorKinds: Object.fromEntries(
        [...new Set(errors.map((e) => e.slice(0, 40)))].map((k) => [
          k,
          errors.filter((e) => e.startsWith(k)).length,
        ]),
      ),
      firstErrors: errors.slice(0, 5),
      finalVerify: final,
      compactors: compactorOutput.join('').slice(0, 1500),
    },
    null,
    2,
  ) + '\n',
);
process.exit(errors.length ? 1 : 0);
