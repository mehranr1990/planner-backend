import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** Shared helpers for the P11 shared-control compaction tooling. Synthetic data only. */
const dist = process.env.PLANEXA_API_DIST
  ? path.resolve(process.env.PLANEXA_API_DIST)
  : path.resolve(import.meta.dirname, '../../apps/api/dist');
const load = (file: string) => import(pathToFileUrl(path.join(dist, file)));
function pathToFileUrl(file: string) {
  return new URL('file:///' + file.replace(/\\/g, '/').replace(/^\/+/, ''))
    .href;
}
export const syntheticKeys = () => ({
  k1: createHash('sha256').update('synthetic-shared-control-k1').digest('hex'),
  k2: createHash('sha256').update('synthetic-shared-control-k2').digest('hex'),
});
export type ControlLike = {
  initialize(): Promise<void>;
  append(record: Record<string, unknown>): Promise<void>;
  appendReplay(value: Record<string, unknown>): Promise<void>;
  records(): Promise<
    {
      id: string;
      outcome: string;
      spaceId: string;
      at: string;
    }[]
  >;
  replayEvidence(): Promise<{ id: string }[]>;
  compact(options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  verify(options?: { deep?: boolean }): Promise<Record<string, unknown>>;
};
export async function openControl(
  root: string,
  synthetic: boolean,
): Promise<ControlLike> {
  const { parseEnvironment } = await load('bootstrap/environment.js');
  const { SharedControl } = await load('platform/storage/shared-control.js');
  const resolved = path.resolve(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL:
      process.env.DATABASE_URL ?? 'postgresql://unused@localhost/unused',
    BETTER_AUTH_SECRET:
      process.env.BETTER_AUTH_SECRET ?? randomBytes(48).toString('base64url'),
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3000',
    SHARED_CONTROL_ROOT: resolved,
    STORAGE_ROOT: resolved + '-tool-storage',
    ERASURE_CONTROL_ROOT: resolved + '-tool-erasure',
  };
  if (synthetic) {
    env.SHARED_CONTROL_KEYS = JSON.stringify(syntheticKeys());
    env.SHARED_CONTROL_ACTIVE_KEY_ID = 'k1';
  }
  return new SharedControl(parseEnvironment(env)) as ControlLike;
}
export function replayFor(spaceId: string, id: string, version: string) {
  const when = new Date().toISOString();
  return {
    kind: 'REPLAY',
    id,
    spaceId,
    version,
    action: 'membership.change',
    resourceId: randomUUID(),
    custody: {
      state: 'ACTIVE',
      primaryOwnerAccessId: randomUUID(),
      closureGeneration: 0,
      retentionPolicyVersion: 'v1',
    },
    policy: null,
    accesses: Array.from({ length: 3 }, () => ({
      id: randomUUID(),
      actorId: randomUUID(),
      state: 'ACTIVE',
      memberRole: 'MEMBER',
      generation: 1,
      joinedAt: when,
      endedAt: null,
      erased: false,
    })),
    job: null,
  };
}
/**
 * Bulk synthetic history through the REAL signing/append code. Each group = INTENT + COMMITTED (and ~half also a replay),
 * dated in the past so it is eligible for folding. Returns the number of record files written.
 */
export async function generate(
  control: ControlLike,
  options: {
    groups: number;
    spaces: string[];
    concurrency?: number;
    ageMs?: number;
    replayEvery?: number;
  },
) {
  const concurrency = options.concurrency ?? 32;
  const base = Date.now() - (options.ageMs ?? 2 * 3600000);
  let files = 0;
  const one = async (i: number) => {
    const spaceId = options.spaces[i % options.spaces.length]!;
    const record = {
      id: randomUUID(),
      spaceId,
      version: String(1 + (i % 500)),
      action: 'membership.change',
      resourceId: randomUUID(),
      outcome: 'INTENT',
      at: new Date(base + i).toISOString(),
    };
    await control.append(record);
    await control.append({
      ...record,
      outcome: 'COMMITTED',
      at: new Date(base + i + 1).toISOString(),
    });
    files += 2;
    if (i % (options.replayEvery ?? 2) === 0) {
      await control.appendReplay(replayFor(spaceId, record.id, record.version));
      files += 1;
    }
  };
  for (let at = 0; at < options.groups; at += concurrency)
    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, options.groups - at) },
        (_, k) => one(at + k),
      ),
    );
  return files;
}
export const spacesOf = (n: number) =>
  Array.from({ length: n }, () => randomUUID());
export function mkdirFresh(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
export const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  );
};
