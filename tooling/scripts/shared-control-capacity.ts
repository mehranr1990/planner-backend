/**
 * Capacity measurement (run from a THROWAWAY container on its OWN volume, never against real data):
 *
 *   docker run --rm --network none -v <new volume>:/synthetic -e PLANEXA_API_DIST=/app/apps/api/dist \
 *     <api image> node tooling/scripts/shared-control-capacity.ts \
 *     --work /synthetic/capacity [--flat 5000,50000,95000] [--compacted 130000]
 *
 * (the script and shared-control-support.ts must be present in the container, e.g. docker cp or a read-only bind mount.)
 * Prints scan p50/p95 (cold = new instance, warm = repeated scans, concurrent = 50 callers) for flat directories of ~N files
 * and for a compacted history of M groups (compaction runs as the history grows, so the live directory never exceeds the
 * cap), plus RSS and file counts. Synthetic keys and roots only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  generate,
  openControl,
  percentile,
  spacesOf,
} from './shared-control-support.ts';

const args = process.argv.slice(2);
const value = (name: string, fallback: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1]! : fallback;
};
const ms = (t: number) => Math.round(t * 100) / 100;
if (value('--measure', '')) {
  // Child mode: a fresh process measures one existing directory (so RSS is not inflated by generation).
  await measure(
    path.resolve(value('--measure', '')),
    value('--label', 'dir'),
    JSON.parse(value('--extra', '{}')),
  );
  process.exit(0);
}
if (!value('--work', '')) throw new Error('--work required');
const work = path.resolve(value('--work', ''));
fs.mkdirSync(work, { recursive: true });
async function measure(
  root: string,
  label: string,
  extra: Record<string, unknown>,
) {
  const cold: number[] = [],
    warm: number[] = [];
  for (let i = 0; i < 3; i++) {
    const control = await openControl(root, true);
    const t = performance.now();
    await control.records();
    cold.push(performance.now() - t);
  }
  const control = await openControl(root, true);
  await control.records();
  for (let i = 0; i < 30; i++) {
    const t = performance.now();
    await control.records();
    warm.push(performance.now() - t);
  }
  const t = performance.now();
  await Promise.all(Array.from({ length: 50 }, () => control.records()));
  const concurrent = performance.now() - t;
  process.stdout.write(
    JSON.stringify({
      label,
      liveFiles: fs.readdirSync(root).length,
      coldP50: ms(percentile(cold, 0.5)),
      coldMax: ms(Math.max(...cold)),
      warmP50: ms(percentile(warm, 0.5)),
      warmP95: ms(percentile(warm, 0.95)),
      concurrent50Ms: ms(concurrent),
      rssMB: Math.round(process.memoryUsage().rss / 1048576),
      ...extra,
    }) + '\n',
  );
}
for (const size of value('--flat', '5000,50000,95000')
  .split(',')
  .filter(Boolean)
  .map(Number)) {
  const root = path.join(work, 'flat-' + size);
  if (fs.existsSync(root)) continue;
  fs.mkdirSync(root, { recursive: true });
  const control = await openControl(root, true);
  await control.initialize();
  // INTENT + COMMITTED per group, plus a replay for every other group: 2.5 files per group.
  await generate(control, {
    groups: Math.ceil(size / 2.5),
    spaces: spacesOf(100),
  });
  measureInChild(root, 'flat', { target: size });
}
if (args.includes('--over-cap')) {
  // Flat directory above the 100,000-file cap: the scan must fail closed (the cap is NOT raised), and compaction cannot start.
  const root = path.join(work, 'flat-over-cap');
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
    const control = await openControl(root, true);
    await control.initialize();
    await generate(control, { groups: 40100, spaces: spacesOf(100) });
    const files = fs.readdirSync(root).length;
    let scan = 'ok';
    let compaction = 'ok';
    try {
      await (await openControl(root, true)).records();
    } catch (error) {
      scan = error instanceof Error ? error.message : String(error);
    }
    try {
      await (await openControl(root, true)).compact({ quietMs: 0 });
    } catch (error) {
      compaction = error instanceof Error ? error.message : String(error);
    }
    process.stdout.write(
      JSON.stringify({ label: 'flat-over-cap', files, scan, compaction }) +
        '\n',
    );
  }
}
const history = Number(value('--compacted', '130000'));
if (history > 0) {
  const root = path.join(work, 'compacted-' + history);
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
    const control = await openControl(root, true);
    await control.initialize();
    const spaces = spacesOf(100);
    const chunk = 20000;
    let done = 0,
      peak = 0;
    while (done < history) {
      const n = Math.min(chunk, history - done);
      await generate(control, { groups: n, spaces });
      done += n;
      peak = Math.max(peak, fs.readdirSync(root).length);
      await control.compact({ quietMs: 0, pauseMs: 0 });
    }
    measureInChild(root, 'compacted', {
      groups: history,
      recordFileEquivalent: Math.round(history * 2.5),
      peakLiveFiles: peak,
    });
  }
}

function measureInChild(
  root: string,
  label: string,
  extra: Record<string, unknown>,
) {
  const out = spawnSync(
    process.execPath,
    [
      process.argv[1]!,
      '--measure',
      root,
      '--label',
      label,
      '--extra',
      JSON.stringify(extra),
    ],
    { encoding: 'utf8' },
  );
  process.stdout.write(out.stdout + (out.status ? out.stderr : ''));
}
