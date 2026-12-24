/**
 * Operator tool for Shared control compaction (see P11/SHARED_CONTROL_COMPACTION_DESIGN.md).
 *
 *   node tooling/scripts/shared-control-compact.ts --root <control dir> (--dry-run | --run | --verify | --verify-deep)
 *        [--quiet-minutes 15] [--loop] [--synthetic-keys] [--yes-i-am-sure] [--failpoint step[:n]]
 *
 * Keys come from SHARED_CONTROL_KEYS / SHARED_CONTROL_ACTIVE_KEY_ID (the app's own configuration) unless --synthetic-keys.
 * The configured live root (SHARED_CONTROL_ROOT) is refused unless --yes-i-am-sure. Compaction of production data is the
 * owner's decision; run --dry-run and --verify against a COPY first. Requires the API to be built (apps/api/dist, or
 * PLANEXA_API_DIST).
 */
import fs from 'node:fs';
import path from 'node:path';
import { openControl } from './shared-control-support.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const root = value('--root');
const modes = ['--dry-run', '--run', '--verify', '--verify-deep'].filter(flag);
if (!root || modes.length !== 1) {
  process.stderr.write(
    'Usage: shared-control-compact.ts --root <dir> (--dry-run|--run|--verify|--verify-deep) [--quiet-minutes N] [--loop] [--synthetic-keys] [--yes-i-am-sure]\n',
  );
  process.exit(2);
}
const resolved = path.resolve(root);
if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
  process.stderr.write('Control root does not exist.\n');
  process.exit(2);
}
const configured = process.env.SHARED_CONTROL_ROOT
  ? path.resolve(process.env.SHARED_CONTROL_ROOT)
  : undefined;
if (configured === resolved && !flag('--yes-i-am-sure')) {
  process.stderr.write(
    'Refusing to touch the configured live Shared control root without --yes-i-am-sure.\n',
  );
  process.exit(2);
}
const control = await openControl(resolved, flag('--synthetic-keys'));
const quietMs = Number(value('--quiet-minutes') ?? 15) * 60000;
let failpoint: ((step: string) => void) | undefined;
const fail = value('--failpoint');
if (fail) {
  const [step, nth] = fail.split(':');
  let seen = 0;
  failpoint = (name) => {
    // Simulated kill: no cleanup, no flush of anything pending.
    if (name === step && seen++ === Number(nth ?? 0))
      process.kill(process.pid, 'SIGKILL');
  };
}
const once = async () => {
  if (flag('--verify') || flag('--verify-deep'))
    return control.verify({ deep: flag('--verify-deep') });
  return control.compact({
    dryRun: flag('--dry-run'),
    quietMs,
    ...(failpoint ? { failpoint } : {}),
    ...(value('--pause-ms') ? { pauseMs: Number(value('--pause-ms')) } : {}),
  });
};
if (flag('--loop') && flag('--run')) {
  const until = Date.now() + Number(value('--for-seconds') ?? 60) * 1000;
  let runs = 0,
    failures = 0;
  const messages: string[] = [];
  while (Date.now() < until) {
    try {
      await once();
    } catch (error) {
      failures++;
      if (messages.length < 3)
        messages.push(error instanceof Error ? error.message : String(error));
    }
    runs++;
    await new Promise((r) =>
      setTimeout(r, Number(value('--interval-ms') ?? 200)),
    );
  }
  process.stdout.write(
    JSON.stringify({ loop: true, runs, failures, messages }) + '\n',
  );
} else process.stdout.write(JSON.stringify(await once(), null, 2) + '\n');
