/**
 * Synthetic Shared control history generator (real signing code, synthetic keys, isolated root).
 *
 *   node tooling/scripts/shared-control-synth.ts --root <new dir> --groups N [--spaces 100] [--compact-every M]
 *
 * Refuses any root that was not created by this tool (sibling "<root>.synthetic" marker) and the configured live root.
 * With --compact-every M the history is compacted every M groups so the live directory stays below the 100,000-file cap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { generate, openControl, spacesOf } from './shared-control-support.ts';

const args = process.argv.slice(2);
const value = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const root = value('--root');
const groups = Number(value('--groups') ?? 1000);
if (!root || !Number.isInteger(groups) || groups < 1) {
  process.stderr.write(
    'Usage: shared-control-synth.ts --root <dir> --groups N [--spaces S] [--compact-every M]\n',
  );
  process.exit(2);
}
const resolved = path.resolve(root);
const marker = resolved + '.synthetic';
if (
  process.env.SHARED_CONTROL_ROOT &&
  path.resolve(process.env.SHARED_CONTROL_ROOT) === resolved
)
  throw new Error('Refusing the configured live root');
if (fs.existsSync(resolved) && !fs.existsSync(marker))
  throw new Error(
    'Refusing a directory not created by the synthetic generator',
  );
const fresh = !fs.existsSync(resolved);
fs.mkdirSync(resolved, { recursive: true });
fs.writeFileSync(marker, 'synthetic shared control data; safe to delete\n');
const control = await openControl(resolved, true);
if (fresh) await control.initialize();
const spaces = spacesOf(Number(value('--spaces') ?? 100));
const every = Number(value('--compact-every') ?? 0);
const started = Date.now();
let written = 0,
  total = 0;
while (written < groups) {
  const chunk = Math.min(every || groups, groups - written);
  total += await generate(control, { groups: chunk, spaces });
  written += chunk;
  let report: Record<string, unknown> | undefined;
  if (every) report = await control.compact({ quietMs: 0, pauseMs: 0 });
  process.stdout.write(
    JSON.stringify({
      groups: written,
      filesWrittenTotal: total,
      liveFiles: fs.readdirSync(resolved).length,
      ...(report
        ? {
            compacted: {
              segments: report.segmentsWritten,
              deleted: report.originalsDeleted,
            },
          }
        : {}),
      seconds: Math.round((Date.now() - started) / 1000),
    }) + '\n',
  );
}
