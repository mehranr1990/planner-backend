import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import { SharedControl } from './shared-control.js';
import type { SharedControlRecord } from './shared-control.js';
import { parseEnvironment } from '../../bootstrap/environment.js';
import {
  groupsDigest,
  replaysDigest,
} from '../lifecycle/shared-control-segment.js';

const KEYS = {
  k1: randomBytes(48).toString('base64url'),
  k2: randomBytes(48).toString('base64url'),
};
function setup(active = 'k1') {
  const root = fs.mkdtempSync(path.resolve('.tools/control-compaction-'));
  const config = parseEnvironment({
    DATABASE_URL: 'postgresql://unused@localhost/unused',
    BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
    BETTER_AUTH_URL: 'http://localhost:3000',
    STORAGE_ROOT: path.join(root, 'files'),
    SHARED_CONTROL_ROOT: path.join(root, 'control'),
    SHARED_CONTROL_KEYS: JSON.stringify(KEYS),
    SHARED_CONTROL_ACTIVE_KEY_ID: active,
  });
  return {
    root,
    config,
    dir: config.SHARED_CONTROL_ROOT!,
    make: () => new SharedControl(config),
  };
}
const at = (offset: number) =>
  new Date(Date.now() - 3600000 + offset).toISOString();
/** A replay of realistic size (~1.9 KB envelope). */
function replayFor(spaceId: string, id: string, version: string) {
  return {
    kind: 'REPLAY' as const,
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
      memberRole: 'MEMBER' as const,
      generation: 1,
      joinedAt: at(0),
      endedAt: null,
      erased: false,
    })),
    job: null,
  };
}
/** Deterministic PRNG so failures reproduce. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
async function stream(
  control: SharedControl,
  seed: number,
  groups: number,
  existing?: string[],
) {
  const rnd = prng(seed);
  const spaces =
    existing ??
    Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => randomUUID());
  let clock = 0;
  for (let i = 0; i < groups; i++) {
    const spaceId = spaces[Math.floor(rnd() * spaces.length)]!;
    const base: SharedControlRecord = {
      id: randomUUID(),
      spaceId,
      version: String(1 + Math.floor(rnd() * 50)),
      action: rnd() < 0.5 ? 'membership.change' : 'social.group.public',
      resourceId: rnd() < 0.2 ? null : randomUUID(),
      outcome: 'INTENT',
      at: at(clock++),
    };
    const kind = rnd();
    if (kind < 0.55) {
      await control.append(base);
      await control.append({ ...base, outcome: 'COMMITTED', at: at(clock++) });
      if (rnd() < 0.3)
        await control.append({
          ...base,
          outcome: 'COMMITTED',
          at: at(clock++),
        });
    } else if (kind < 0.7) {
      await control.append(base);
      await control.append({ ...base, outcome: 'ABORTED', at: at(clock++) });
    } else if (kind < 0.8)
      await control.append({ ...base, outcome: 'COMMITTED', at: at(clock++) });
    else if (kind < 0.9)
      await control.append(base); // unresolved INTENT: never folded
    else await control.append({ ...base, outcome: 'ABORTED', at: at(clock++) });
    if (rnd() < 0.5)
      await control.appendReplay(replayFor(spaceId, base.id, base.version));
  }
  return spaces;
}
/** Everything a consumer can observe, collapsed to a multiplicity-free projection. */
async function projection(control: SharedControl, spaces: string[]) {
  const records = await control.records();
  const groups = new Map<string, unknown>();
  for (const r of records) {
    const g = (groups.get(r.id) as Record<string, unknown> | undefined) ?? {
      identity: [r.spaceId, r.version, r.action, r.resourceId],
      intentAt: null,
      terminal: null,
      terminalAt: null,
    };
    if (r.outcome === 'INTENT')
      g.intentAt = [g.intentAt as string | null, r.at]
        .filter(Boolean)
        .sort()
        .at(-1);
    else {
      g.terminal = r.outcome;
      g.terminalAt = [g.terminalAt as string | null, r.at]
        .filter(Boolean)
        .sort()
        .at(-1);
    }
    groups.set(r.id, g);
  }
  const asserts: string[] = [];
  for (const space of spaces)
    for (const version of [0n, 5n, 25n, 51n]) {
      try {
        await control.assertCurrent(space, version);
        asserts.push('ok');
      } catch (error) {
        asserts.push(
          (error as { response?: { code?: string } }).response?.code ?? 'err',
        );
      }
    }
  return JSON.stringify({
    groups: [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
    replays: [
      ...new Set(
        (await control.replayEvidence()).map((r) => JSON.stringify(r)),
      ),
    ].sort(),
    floor: await control.restoreFloor(),
    asserts,
  });
}
const compactNow = (control: SharedControl, extra = {}) =>
  control.compact({
    quietMs: 0,
    now: Date.now() + 3600000,
    pauseMs: 0,
    ...extra,
  });
const count = (dir: string) => fs.readdirSync(dir).length;

describe('shared control compaction', () => {
  it('keeps the logical state identical before and after compaction for random streams (and after a second, consolidating run)', async () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const env = setup();
      const control = env.make();
      await control.initialize();
      const spaces = await stream(control, seed, 60 + seed * 15);
      const before = await projection(control, spaces);
      const filesBefore = count(env.dir);
      const report = await compactNow(control);
      expect(report.aborted).toEqual([]);
      expect(count(env.dir)).toBeLessThan(filesBefore);
      expect(await projection(control, spaces)).toBe(before);
      // A restarted process (fresh caches) sees the same state.
      expect(await projection(env.make(), spaces)).toBe(before);
      // Second run converges and keeps the state.
      await compactNow(control);
      const after = count(env.dir);
      await compactNow(control);
      expect(count(env.dir)).toBe(after);
      expect(await projection(env.make(), spaces)).toBe(before);
      const verified = await env.make().verify({ deep: true });
      expect(verified.segments).toBeGreaterThan(0);
    }
  }, 120000);

  it('never folds unresolved INTENTs, floors or the marker, and respects the quiet period', async () => {
    const env = setup();
    const control = env.make();
    await control.initialize();
    const space = randomUUID();
    const open: SharedControlRecord = {
      id: randomUUID(),
      spaceId: space,
      version: '2',
      action: 'membership.change',
      resourceId: null,
      outcome: 'INTENT',
      at: at(0),
    };
    await control.append(open);
    const closed = { ...open, id: randomUUID() };
    await control.append({ ...closed, outcome: 'COMMITTED', at: at(1) });
    const recent = { ...open, id: randomUUID() };
    await control.append({
      ...recent,
      outcome: 'COMMITTED',
      at: new Date().toISOString(),
    });
    // Default quiet period: the hour-old closed group is folded, the just-written one stays live.
    const report = await control.compact({ pauseMs: 0 });
    expect(report.segmentsWritten).toBe(1);
    expect(report.originalsDeleted).toBe(1);
    const liveRecords = fs.readdirSync(env.dir).length;
    const forced = await compactNow(control);
    expect(forced.segmentsWritten).toBeGreaterThanOrEqual(1);
    expect(fs.readdirSync(env.dir).length).toBeLessThan(liveRecords + 2);
    const records = await control.records();
    expect(records.filter((r) => r.id === open.id)).toHaveLength(1);
    expect(records.filter((r) => r.id === closed.id)).toHaveLength(1);
    await expect(control.assertCurrent(space, 5n)).rejects.toThrow();
    expect(fs.readdirSync(env.dir)).toContain(
      '00000000-0000-4000-8000-000000000031.blob',
    );
    // The open INTENT can still be resolved after other facts were folded.
    await control.append({ ...open, outcome: 'ABORTED', at: at(5) });
    await compactNow(control);
    expect(
      (await control.records()).filter((r) => r.id === open.id),
    ).toHaveLength(2);
  });

  it('keeps conflict detection across folded facts', async () => {
    const env = setup();
    const control = env.make();
    await control.initialize();
    const space = randomUUID();
    const base: SharedControlRecord = {
      id: randomUUID(),
      spaceId: space,
      version: '3',
      action: 'membership.change',
      resourceId: randomUUID(),
      outcome: 'INTENT',
      at: at(0),
    };
    await control.append(base);
    await control.append({ ...base, outcome: 'COMMITTED', at: at(1) });
    await compactNow(control);
    await control.append({ ...base, outcome: 'ABORTED', at: at(2) });
    await expect(control.records()).rejects.toThrow(
      'Conflicting shared control outcome',
    );
    const other = setup();
    const c2 = other.make();
    await c2.initialize();
    await c2.append(base);
    await c2.append({ ...base, outcome: 'COMMITTED', at: at(1) });
    await compactNow(c2);
    await c2.append({ ...base, version: '4', outcome: 'COMMITTED', at: at(2) });
    await expect(c2.records()).rejects.toThrow(
      'Conflicting shared control identity',
    );
    // A compatible late duplicate stays visible (its newer `at` is preserved) and is folded by the next run.
    const third = setup();
    const c3 = third.make();
    await c3.initialize();
    await c3.append(base);
    await c3.append({ ...base, outcome: 'COMMITTED', at: at(1) });
    await compactNow(c3);
    const late = new Date().toISOString();
    await c3.append({ ...base, outcome: 'COMMITTED', at: late });
    const merged = (await c3.records()).filter(
      (r) => r.outcome === 'COMMITTED',
    );
    expect(merged.map((r) => r.at)).toContain(late);
    await compactNow(c3);
    expect(
      (await c3.records())
        .filter((r) => r.outcome === 'COMMITTED')
        .map((r) => r.at),
    ).toContain(late);
  });

  it('survives an interruption at every step and converges on rerun', async () => {
    const steps = [
      'planned',
      'segment-written',
      'verified',
      'guarded',
      'delete-file',
      'delete-batch',
      'originals-deleted',
      'old-segments-deleted',
      'done',
    ];
    const hits = new Set<string>();
    for (const step of steps)
      for (const skip of step === 'delete-file' ? [0, 3, 10] : [0]) {
        const env = setup();
        const control = env.make();
        await control.initialize();
        const spaces = await stream(control, 77, 70);
        await compactNow(control, { quietMs: 0 }); // some segments exist, so consolidation steps are reachable
        await stream(control, 78, 40, spaces);
        await compactNow(control);
        await stream(control, 79, 30, spaces);
        const before = await projection(control, spaces);
        let seen = 0;
        await compactNow(control, {
          failpoint: (name: string) => {
            hits.add(name);
            if (name === step && seen++ === skip) throw new Error('killed');
          },
        }).catch((error) => {
          expect(String(error.message)).toContain('interrupted');
        });
        // "Restart": fresh instance, nothing cached.
        const restarted = env.make();
        expect(await projection(restarted, spaces)).toBe(before);
        await compactNow(restarted);
        await compactNow(restarted);
        expect(await projection(env.make(), spaces)).toBe(before);
      }
    expect([...steps].every((step) => hits.has(step))).toBe(true);
  }, 240000);

  it('relists when a published file vanishes mid-scan (its covering segment already exists) and fails closed on a persistent miss', async () => {
    const env = setup();
    const control = env.make();
    await control.initialize();
    const space = randomUUID();
    for (let i = 0; i < 6; i++)
      await control.append({
        id: randomUUID(),
        spaceId: space,
        version: '2',
        action: 'membership.change',
        resourceId: null,
        outcome: 'COMMITTED',
        at: at(i),
      });
    const reader = env.make();
    const expected = await projection(reader, [space]);
    const internal = reader as unknown as {
      readEnvelope: (name: string) => Promise<unknown>;
    };
    const original = internal.readEnvelope.bind(reader);
    const victim = fs
      .readdirSync(env.dir)
      .find((n) => !n.startsWith('00000000-0000-4000-8000-000000000031'))!;
    let compacted = false;
    internal.readEnvelope = async (name: string) => {
      if (name === victim && !compacted) {
        compacted = true;
        // The compactor folds and deletes the original while the reader is mid-scan.
        await compactNow(env.make());
      }
      return original(name);
    };
    expect(await projection(reader, [space])).toBe(expected);
    expect(compacted).toBe(true);
    expect(fs.existsSync(path.join(env.dir, victim))).toBe(false);
    // A name that is listed but never readable (no covering segment can ever appear) fails closed after bounded relists.
    const stuck = setup();
    const c2 = stuck.make();
    await c2.initialize();
    await c2.append({
      id: randomUUID(),
      spaceId: space,
      version: '2',
      action: 'membership.change',
      resourceId: null,
      outcome: 'COMMITTED',
      at: at(1),
    });
    const i2 = c2 as unknown as {
      readEnvelope: (name: string) => Promise<unknown>;
    };
    const real = i2.readEnvelope.bind(c2);
    let calls = 0;
    i2.readEnvelope = (name: string) => {
      if (!name.startsWith('00000000-0000-4000-8000-000000000031')) {
        calls++;
        return Promise.reject(
          Object.assign(new Error('gone'), { code: 'ENOENT' }),
        );
      }
      return real(name);
    };
    await expect(c2.records()).rejects.toThrow('gone');
    expect(calls).toBe(16); // bounded: 16 listing passes, then fail closed (each pass reads the unreadable name once)
  });

  it('rejects every tampered or malformed segment', async () => {
    const fresh = async () => {
      const env = setup();
      const control = env.make();
      await control.initialize();
      const spaces = await stream(control, 9, 40);
      await compactNow(control);
      const segment = fs
        .readdirSync(env.dir)
        .map((name) => ({
          name,
          text: fs.readFileSync(path.join(env.dir, name), 'utf8'),
        }))
        .find((f) => f.text.includes('SEGMENT') && f.text.includes('replays'))!;
      return { env, spaces, segment, file: path.join(env.dir, segment.name) };
    };
    // 1. flipped byte inside the signed body
    {
      const { env, segment, file } = await fresh();
      const e = JSON.parse(segment.text);
      e.signature = e.signature.replace(/^./, (c: string) =>
        c === '0' ? '1' : '0',
      );
      fs.writeFileSync(file, JSON.stringify(e));
      await expect(env.make().records()).rejects.toThrow();
    }
    // 2. unknown keyId
    {
      const { env, segment, file } = await fresh();
      const e = JSON.parse(segment.text);
      e.keyId = 'unknown';
      fs.writeFileSync(file, JSON.stringify(e));
      await expect(env.make().records()).rejects.toThrow(
        'Unknown shared control key ID',
      );
    }
    // 3. extra hard link (not the exact staging pair)
    {
      const { env, file } = await fresh();
      fs.linkSync(file, path.join(env.dir, randomUUID() + '.blob'));
      await expect(env.make().records()).rejects.toThrow();
    }
    // 4. symlink in place of a segment
    {
      const { env, file, segment } = await fresh();
      const target = path.join(env.root, 'elsewhere.blob');
      fs.writeFileSync(target, segment.text);
      fs.unlinkSync(file);
      try {
        fs.symlinkSync(target, file);
        await expect(env.make().records()).rejects.toThrow(
          'Invalid shared control artifact',
        );
      } catch (error) {
        if ((error as { code?: string }).code !== 'EPERM') throw error;
      }
    }
    // 5. a signed copy under another filename (segmentId must equal the filename key)
    {
      const { env, segment } = await fresh();
      fs.writeFileSync(
        path.join(env.dir, randomUUID() + '.blob'),
        segment.text,
      );
      await expect(env.make().records()).rejects.toThrow(
        'Invalid shared segment identity',
      );
    }
    // 6./7. validly signed but internally inconsistent segments (digest mismatch, tampered embedded replay)
    const craft = async (edit: (body: Record<string, unknown>) => void) => {
      const { env, segment } = await fresh();
      const body = JSON.parse(JSON.parse(segment.text).body);
      edit(body);
      const key = body.segmentId as string;
      fs.unlinkSync(path.join(env.dir, key + '.blob'));
      const text = JSON.stringify(body);
      const signature = createHmac('sha256', KEYS.k1)
        .update('shared-control-v1:' + text)
        .digest('hex');
      fs.writeFileSync(
        path.join(env.dir, key + '.blob'),
        JSON.stringify({ version: 1, keyId: 'k1', body: text, signature }),
      );
      return env;
    };
    await expect(
      (
        await craft((b) => {
          b.groupsDigest = '0'.repeat(64);
        })
      )
        .make()
        .records(),
    ).rejects.toThrow('Invalid shared segment digest');
    await expect(
      (
        await craft((b) => {
          const replays = b.replays as string[];
          const e = JSON.parse(replays[0]!);
          e.signature = '0'.repeat(64);
          replays[0] = JSON.stringify(e);
          b.replays = [...replays].sort();
          b.replaysDigest = replaysDigest(b.replays as string[]);
        })
      )
        .make()
        .records(),
    ).rejects.toThrow('Invalid shared control signature');
    // a replay of another space embedded in a segment
    await expect(
      (
        await craft((b) => {
          b.spaceId = randomUUID();
        })
      )
        .make()
        .records(),
    ).rejects.toThrow();
    void groupsDigest;
  }, 120000);

  it('deleting a segment removes facts without detection, exactly like deleting a record file today (documented limit)', async () => {
    const env = setup();
    const control = env.make();
    await control.initialize();
    const space = randomUUID();
    const id = randomUUID();
    await control.append({
      id,
      spaceId: space,
      version: '9',
      action: 'membership.change',
      resourceId: null,
      outcome: 'COMMITTED',
      at: at(0),
    });
    await compactNow(control);
    expect(await env.make().records()).toHaveLength(1);
    const segment = fs
      .readdirSync(env.dir)
      .find((n) =>
        fs.readFileSync(path.join(env.dir, n), 'utf8').includes('SEGMENT'),
      )!;
    fs.unlinkSync(path.join(env.dir, segment));
    expect(await env.make().records()).toHaveLength(0);
  });

  it("disposeEvidence removes a space's segments like its live files and key rotation keeps old artifacts verifiable", async () => {
    const env = setup('k1');
    const control = env.make();
    await control.initialize();
    const space = randomUUID(),
      other = randomUUID();
    for (const s of [space, other]) {
      const id = randomUUID();
      await control.append({
        id,
        spaceId: s,
        version: '4',
        action: 'membership.change',
        resourceId: null,
        outcome: 'COMMITTED',
        at: at(0),
      });
      await control.appendReplay(replayFor(s, id, '4'));
    }
    await compactNow(control);
    // rotate: new artifacts use k2, k1 stays for verification
    const second = new SharedControl({
      ...env.config,
      SHARED_CONTROL_ACTIVE_KEY_ID: 'k2',
    });
    await second.append({
      id: randomUUID(),
      spaceId: other,
      version: '5',
      action: 'membership.change',
      resourceId: null,
      outcome: 'COMMITTED',
      at: at(1),
    });
    await compactNow(second);
    await compactNow(second);
    const stats = await second.verify({ deep: true });
    expect(stats.keyIds.k1).toBeGreaterThan(0);
    expect(stats.keyIds.k2).toBeGreaterThan(0);
    expect(await second.disposeEvidence(space)).toBeGreaterThan(0);
    expect((await second.records()).every((r) => r.spaceId === other)).toBe(
      true,
    );
    expect(
      (await second.replayEvidence()).every((r) => r.spaceId === other),
    ).toBe(true);
  });
});
