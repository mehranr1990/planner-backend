import { Inject, Injectable, ForbiddenException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, lstat, unlink, open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Stats } from 'node:fs';
import { z } from 'zod';
import { APP_CONFIG } from '../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../bootstrap/environment.js';
import { LocalFileStorage } from './local-storage.js';
import { SharedReplaySchema } from '../lifecycle/shared-replay.js';
import type { SharedReplay } from '../lifecycle/shared-replay.js';
import {
  checkSegment,
  mergeRow,
  packSegments,
  sameRow,
  segmentSchema,
  sha256,
  SEGMENT_CONSOLIDATE_BYTES,
} from '../lifecycle/shared-control-segment.js';
import type { GroupRow } from '../lifecycle/shared-control-segment.js';
const floorSchema = z.strictObject({
  kind: z.literal('FLOOR'),
  before: z.iso.datetime(),
});

const controlRecord = z.strictObject({
  id: z.uuid(),
  spaceId: z.uuid(),
  version: z.string().regex(/^[1-9][0-9]*$/),
  action: z.string().regex(/^[a-z.]{1,80}$/),
  resourceId: z.uuid().nullable(),
  outcome: z.enum(['INTENT', 'COMMITTED', 'ABORTED']),
  at: z.iso.datetime(),
});
export type SharedControlRecord = z.infer<typeof controlRecord>;
/** What a scan keeps of a segment: its groups only. Replay bytes stay on disk and are re-read and re-verified when needed. */
type SegmentValue = {
  segmentId: string;
  spaceId: string;
  groups: GroupRow[];
  replayCount: number;
};
type SegmentReplay = { text: string; value: SharedReplay; keyId: string };
type DecodedBody =
  | { kind: 'SEGMENT'; value: SegmentValue }
  | { kind: 'REPLAY'; value: SharedReplay }
  | { kind: 'FLOOR'; value: z.infer<typeof floorSchema> }
  | { kind: 'RECORD'; value: SharedControlRecord };
type Artifact = {
  key: string;
  kind: 'RECORD' | 'REPLAY' | 'SEGMENT';
  spaceId: string;
  mtimeMs: number;
  size: number;
  keyId: string;
  record?: SharedControlRecord;
  segment?: SegmentValue;
  replay?: SharedReplay;
};
type ControlView = {
  records: SharedControlRecord[];
  /** Cached decoded LIVE replay files (shared: clone before handing out). Segment-held replays are loaded on demand. */
  replays: SharedReplay[];
  floors: (z.infer<typeof floorSchema> & { key: string })[];
  files: { key: string; spaceId: string }[];
  artifacts: Artifact[];
  /** Union of the groups held by segments (merged by id). */
  groups: Map<string, GroupRow & { spaceId: string }>;
  liveFiles: number;
};
export type CompactionOptions = {
  dryRun?: boolean;
  /** Quiet period before a group/replay may be folded (default 15 minutes). */
  quietMs?: number;
  now?: number;
  maxSpaces?: number;
  pauseMs?: number;
  /** Test/CLI hook called at named steps; throwing simulates an interruption. */
  failpoint?: (step: string) => void | Promise<void>;
};
export type CompactionReport = {
  dryRun: boolean;
  liveFilesBefore: number;
  spacesTouched: number;
  segmentsWritten: number;
  originalsDeleted: number;
  oldSegmentsDeleted: number;
  unchanged: number;
  skipped: string[];
  aborted: string[];
};
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  keyId: z.string(),
  body: z.string().max(60000),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
});
type Envelope = z.infer<typeof envelopeSchema>;
const isMissing = (error: unknown) =>
  !!error &&
  typeof error === 'object' &&
  'code' in error &&
  error.code === 'ENOENT';
class CompactionInterrupted extends Error {
  constructor(
    readonly step: string,
    readonly reason: unknown,
  ) {
    super('Shared control compaction interrupted at ' + step);
  }
}
class CompactionAbort extends Error {}
/** Reader-side retry trigger: a vanished file, or (Windows only) a name that is mid-deletion. Never used for writers. */
const isVanishing = (error: unknown) =>
  isMissing(error) ||
  (process.platform === 'win32' &&
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'EPERM' || error.code === 'EBUSY'));
const VERIFIED_BYTES_BUDGET = 128 * 1024 * 1024;
const LIVE_FILE_ALARM = 50000;
const markerId = '00000000-0000-4000-8000-000000000031';
const stagingArtifact =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.part$/i;
const keySchema = z.record(
  z.string().regex(/^[A-Za-z0-9._-]{1,40}$/),
  z.string().min(32),
);
/** Restrictive evidence is the sole permitted precommit filesystem effect. No business sends. */
@Injectable()
export class SharedControl {
  private readonly root: string;
  private readonly storage: LocalFileStorage;
  private readonly keys: Record<string, string>;
  private rootReady?: Promise<void>;
  private readonly verified = new Map<
    string,
    {
      stamp: string;
      envelope: { version: 1; keyId: string; body: string; signature: string };
      bytes: number;
      decoded?: DecodedBody | undefined;
    }
  >();
  private verifiedBytes = 0;
  /** LocalFileStorage publishes with link(part, blob), then unlinks part. A
   * reader may observe the exact two-name inode during that atomic publication.
   * No other hard link is valid, including links outside the control root. */
  private async artifactStat(name: string): Promise<Stats> {
    const file = path.join(this.root, name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('Invalid shared control artifact');
      if (stat.nlink === 1) return stat;
      if (stat.nlink !== 2) throw new Error('Invalid shared control artifact');
      const key = name.split('.')[0]!;
      let names: string[];
      if (name.endsWith('.part')) names = [key + '.blob'];
      else {
        const directory = await readdir(this.root);
        if (directory.length > 100000)
          throw new Error('Shared control bound exceeded');
        names = directory.filter(
          (candidate) =>
            candidate.startsWith(key + '.') && stagingArtifact.test(candidate),
        );
      }
      for (const partner of names) {
        try {
          const linked = await lstat(path.join(this.root, partner));
          if (
            linked.isFile() &&
            !linked.isSymbolicLink() &&
            linked.nlink === 2 &&
            linked.dev === stat.dev &&
            linked.ino === stat.ino
          )
            return stat;
        } catch (error) {
          if (
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'ENOENT'
          )
            throw error;
        }
      }
      // The writer may already have removed the staging name. Reread final
      // metadata once; an unpaired two-link artifact still fails closed.
    }
    throw new Error('Invalid shared control artifact');
  }
  private verifyEnvelope(text: string): Envelope {
    const envelope = envelopeSchema.parse(JSON.parse(text));
    if (
      !timingSafeEqual(
        Buffer.from(envelope.signature, 'hex'),
        Buffer.from(this.mac(envelope.body, envelope.keyId), 'hex'),
      )
    )
      throw new Error('Invalid shared control signature');
    return envelope;
  }
  private async readEnvelope(name: string) {
    const file = path.join(this.root, name),
      stat = await this.artifactStat(name);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
      throw new Error('Invalid shared control artifact');
    const stamp = [
      stat.dev,
      stat.ino,
      stat.nlink,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      stat.birthtimeMs,
    ].join(':');
    const prior = this.verified.get(name);
    if (prior?.stamp === stamp) return { envelope: prior.envelope, stat };
    const envelope = this.verifyEnvelope(await readFile(file, 'utf8'));
    const replaced = this.verified.get(name);
    if (replaced) this.verifiedBytes -= replaced.bytes;
    this.verified.delete(name);
    this.verified.set(name, { stamp, envelope, bytes: stat.size });
    this.verifiedBytes += stat.size;
    while (this.verifiedBytes > VERIFIED_BYTES_BUDGET) {
      const oldest = this.verified.keys().next().value!;
      this.verifiedBytes -= this.verified.get(oldest)!.bytes;
      this.verified.delete(oldest);
    }
    return { envelope, stat };
  }
  /** Fresh, cache-bypassing read of one artifact: exact bytes plus the verified envelope. */
  private async readFresh(name: string) {
    const stat = await this.artifactStat(name);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
      throw new Error('Invalid shared control artifact');
    const text = await readFile(path.join(this.root, name), 'utf8');
    return {
      text,
      sha: sha256(text),
      envelope: this.verifyEnvelope(text),
      stat,
    };
  }
  /**
   * P11 (capacity): the body of a verified artifact is parsed and schema-checked once per verified stamp, not once per scan
   * (5,700 JSON+zod parses were ~100 ms of main-thread time per scan). The cache entry is the same object the stamp check
   * guards: a changed artifact gets a new stamp, a new envelope and is decoded again, so tampering is still caught.
   */
  private decode(
    name: string,
    envelope: { version: 1; keyId: string; body: string; signature: string },
  ): DecodedBody {
    const entry = this.verified.get(name);
    if (entry?.envelope === envelope && entry.decoded) return entry.decoded;
    const body = JSON.parse(envelope.body) as { kind?: string };
    const decoded: DecodedBody =
      body.kind === 'SEGMENT'
        ? {
            kind: 'SEGMENT',
            value: this.decodeSegment(name, envelope.body).value,
          }
        : body.kind === 'REPLAY'
          ? { kind: 'REPLAY', value: SharedReplaySchema.parse(body) }
          : body.kind === 'FLOOR'
            ? { kind: 'FLOOR', value: floorSchema.parse(body) }
            : { kind: 'RECORD', value: controlRecord.parse(body) };
    if (entry?.envelope === envelope) {
      entry.decoded = decoded;
      if (decoded.kind === 'SEGMENT') {
        // The segment is verified; keep only its groups in memory (replay text is re-read when needed).
        const bytes = Math.max(2048, decoded.value.groups.length * 400);
        this.verifiedBytes += bytes - entry.bytes;
        entry.bytes = bytes;
        entry.envelope = { ...envelope, body: '' };
      }
    }
    return decoded;
  }
  /**
   * A SEGMENT is verified like every other artifact (its envelope signature was checked by readEnvelope) and additionally:
   * filename binding, ordering, digests, and EVERY embedded replay envelope is re-verified with its original keyId (HMAC + strict
   * schema) and must belong to the segment's single space.
   */
  private decodeSegment(
    name: string,
    bodyText: string,
  ): { value: SegmentValue; replays: SegmentReplay[] } {
    const body = segmentSchema.parse(JSON.parse(bodyText));
    checkSegment(body, name.slice(0, -5));
    const replays = body.replays.map((text) => {
      const envelope = this.verifyEnvelope(text);
      const value = SharedReplaySchema.parse(JSON.parse(envelope.body));
      if (value.spaceId !== body.spaceId)
        throw new Error('Invalid shared segment replay');
      return { text, value, keyId: envelope.keyId };
    });
    return {
      value: {
        segmentId: body.segmentId,
        spaceId: body.spaceId,
        groups: body.groups,
        replayCount: body.replays.length,
      },
      replays,
    };
  }
  /**
   * The scan view plus every segment-held replay (fresh, fully verified reads). A segment listed by the scan may be consolidated
   * away before it is read; its replacement was published first, so a newer view lists it: retry (bounded), then fail closed.
   */
  private async viewWithSegmentReplays(coalesced: boolean) {
    // Segments are immutable: what was already read for a key stays valid across retries.
    const loaded = new Map<string, SegmentReplay[]>();
    for (let attempt = 0; ; attempt++) {
      const view = coalesced ? await this.entries() : await this.scanEntries();
      try {
        const held: SegmentReplay[] = [];
        for (const a of view.artifacts)
          if (a.kind === 'SEGMENT') {
            let list = loaded.get(a.key);
            if (!list) {
              list = await this.segmentReplays(a.key);
              loaded.set(a.key, list);
            }
            held.push(...list);
          }
        return { view, held };
      } catch (error) {
        if (!isVanishing(error) || attempt >= 15) throw error;
        await sleep(5 * (attempt + 1));
      }
    }
  }
  /** Fresh, fully verified read of one segment's replays (signature, digests, every embedded envelope HMAC + schema). */
  private async segmentReplays(key: string): Promise<SegmentReplay[]> {
    const name = key + '.blob';
    const fresh = await this.readFresh(name);
    return this.decodeSegment(name, fresh.envelope.body).replays;
  }
  private ready() {
    return (this.rootReady ??= this.storage.onModuleInit());
  }
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.root = path.resolve(
      config.SHARED_CONTROL_ROOT ?? config.STORAGE_ROOT + '-shared-control',
    );
    for (const other of [
      config.STORAGE_ROOT,
      config.ERASURE_CONTROL_ROOT ?? config.STORAGE_ROOT + '-erasure-control',
    ]) {
      const a = path.relative(path.resolve(other), this.root),
        b = path.relative(this.root, path.resolve(other));
      const outside = (relative: string) =>
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative);
      if (
        !a ||
        !b ||
        !outside(a) ||
        !outside(b) ||
        this.root === path.parse(this.root).root
      )
        throw new Error('Shared control requires an independent sibling root');
    }
    this.storage = new LocalFileStorage({ ...config, STORAGE_ROOT: this.root });
    try {
      this.keys = config.SHARED_CONTROL_KEYS
        ? keySchema.parse(JSON.parse(config.SHARED_CONTROL_KEYS))
        : {};
      if (Object.values(this.keys).includes(config.BETTER_AUTH_SECRET))
        throw new Error(
          'Shared control signing requires an independent secret',
        );
    } catch {
      throw new Error(
        'Invalid shared control key configuration (values withheld)',
      );
    }
  }
  private mac(body: string, keyId: string) {
    const key = this.keys[keyId];
    if (!key)
      throw new Error(
        'Unknown shared control key ID; retain referenced verification keys',
      );
    return createHmac('sha256', key)
      .update('shared-control-v1:' + body)
      .digest('hex');
  }
  opaqueRateKey(value: string) {
    const keyId = this.config.SHARED_CONTROL_ACTIVE_KEY_ID;
    if (!keyId)
      throw new ForbiddenException({ code: 'SHARED_CONTROL_UNAVAILABLE' });
    const key = this.keys[keyId];
    if (!key) throw new Error('Unknown shared control key ID');
    return createHmac('sha256', key)
      .update('shared-abuse-v1:' + value)
      .digest('hex');
  }
  signCursor(value: unknown) {
    const keyId = this.config.SHARED_CONTROL_ACTIVE_KEY_ID,
      key = keyId && this.keys[keyId];
    if (!keyId || !key)
      throw new ForbiddenException({ code: 'SHARED_CONTROL_UNAVAILABLE' });
    const body = JSON.stringify(value),
      signature = createHmac('sha256', key)
        .update('shared-cursor-v1:' + body)
        .digest('hex');
    return Buffer.from(JSON.stringify({ keyId, body, signature })).toString(
      'base64url',
    );
  }
  verifyCursor(token: string): unknown {
    if (token.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(token))
      throw new Error('Invalid shared cursor');
    if (Buffer.from(token, 'base64url').toString('base64url') !== token)
      throw new Error('Noncanonical shared cursor');
    const envelope = z
      .strictObject({
        keyId: z.string().min(1).max(40),
        body: z.string().max(1000),
        signature: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .parse(JSON.parse(Buffer.from(token, 'base64url').toString('utf8')));
    const key = this.keys[envelope.keyId];
    if (!key) throw new Error('Unknown shared cursor key');
    const signature = createHmac('sha256', key)
      .update('shared-cursor-v1:' + envelope.body)
      .digest();
    if (!timingSafeEqual(signature, Buffer.from(envelope.signature, 'hex')))
      throw new Error('Invalid shared cursor');
    return JSON.parse(envelope.body);
  }
  private async write(id: string, body: string) {
    await this.ready();
    const keyId = this.config.SHARED_CONTROL_ACTIVE_KEY_ID;
    if (!keyId)
      throw new ForbiddenException({ code: 'SHARED_CONTROL_UNAVAILABLE' });
    const bytes = Buffer.from(
      JSON.stringify({
        version: 1,
        keyId,
        body,
        signature: this.mac(body, keyId),
      }),
    );
    await this.storage.write(
      id,
      randomUUID(),
      Readable.from(bytes),
      { size: bytes.length, mimeType: 'application/json' },
      new AbortController().signal,
    );
  }
  /** Explicit operator provisioning; never called automatically by API/worker startup. */
  async initialize() {
    await this.ready();
    await this.write(markerId, 'initialized-shared-control-v1');
  }
  async append(record: SharedControlRecord) {
    await this.write(randomUUID(), JSON.stringify(controlRecord.parse(record)));
  }
  /**
   * P11 (capacity): every Shared request re-reads and re-checks the whole control directory (one lstat per record, 0.02 ms each:
   * ~110 ms at 5,700 records), and N concurrent requests used to run N identical scans on the 4-thread libuv pool, so latency grew
   * linearly with load. Concurrent callers now share scans WITHOUT weakening anything: a caller never reuses a scan that started
   * before its own call (that scan may have listed the directory earlier), it joins the NEXT scan, which starts after the call.
   * Every caller therefore still sees a fully verified view that begins after it asked; failures (tampering) reach every joiner.
   */
  private scanning: Promise<ControlView> | undefined;
  private queued: Promise<ControlView> | undefined;
  private entries(): Promise<ControlView> {
    if (!this.scanning) return this.startScan();
    this.queued ??= this.scanning
      .catch(() => undefined)
      .then(() => {
        this.queued = undefined;
        return this.startScan();
      });
    return this.queued;
  }
  private startScan(): Promise<ControlView> {
    const scan = this.scanEntries();
    this.scanning = scan;
    const finished = () => {
      if (this.scanning === scan) this.scanning = undefined;
    };
    scan.then(finished, finished);
    return scan;
  }
  private lastAlarm = 0;
  /** Derived from the verified segment set; rebuilt only when a segment stamp changes. Records are frozen (shared between scans). */
  private segmentState?: {
    signature: string;
    groups: Map<string, GroupRow & { spaceId: string }>;
    records: SharedControlRecord[];
  };
  /**
   * Listing a directory is not an atomic snapshot, and a compactor deletes folded originals only AFTER their covering segment was
   * published. So: (1) a published file that vanishes mid-scan triggers a fresh listing, reading only names not yet read; (2) a
   * second listing always follows the first, and listing continues while a pass sees a vanished file or a segment it had not seen
   * (a segment can be created behind the enumeration cursor while its originals are deleted ahead of it); (3) every file read
   * successfully in ANY pass belongs to the view (duplicates between an original and its segment are harmless). Bounded: a
   * directory that never settles fails closed. Everything read is fully verified as before.
   */
  private async scanEntries(): Promise<ControlView> {
    await this.ready();
    await this.storage.checkRoot();
    let names: string[] = [];
    let published: string[] = [];
    let temporary: string[] = [];
    const read = new Map<
      string,
      {
        envelope: Envelope;
        stat: Awaited<ReturnType<SharedControl['artifactStat']>>;
        decoded?: DecodedBody;
      }
    >();
    const publishedName =
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.blob$/i;
    for (let attempt = 0; ; attempt++) {
      names = await readdir(this.root);
      if (names.length > 100000)
        throw new Error('Shared control bound exceeded');
      temporary = [];
      published = names.filter((name) => {
        if (stagingArtifact.test(name)) {
          temporary.push(name);
          return false;
        }
        if (!publishedName.test(name))
          throw new Error('Unknown shared control artifact');
        return true;
      });
      const pending = published.filter((name) => !read.has(name));
      let vanished: unknown;
      let sawSegment = false;
      for (let at = 0; at < pending.length; at += 32) {
        const batch = await Promise.all(
          pending.slice(at, at + 32).map(async (name) => {
            try {
              return { name, ...(await this.readEnvelope(name)) };
            } catch (error) {
              if (!isVanishing(error)) throw error;
              vanished = error;
              return undefined;
            }
          }),
        );
        // Decode each batch right away so a segment's verified, trimmed form is cached before later batches can evict it.
        for (const item of batch)
          if (item) {
            const decoded =
              item.name === markerId + '.blob'
                ? undefined
                : this.decode(item.name, item.envelope);
            if (decoded?.kind === 'SEGMENT') sawSegment = true;
            read.set(item.name, {
              envelope: item.envelope,
              stat: item.stat,
              ...(decoded ? { decoded } : {}),
            });
          }
      }
      // readdir is not an atomic snapshot: a compactor can publish a segment BEHIND the enumeration cursor and delete the
      // original AHEAD of it, so one listing can miss both. A second listing always follows, and listing continues while a pass
      // finds a vanished file or a segment it had not seen. Plain new live files (writers) never force another pass.
      if (attempt >= 1 && !vanished && !sawSegment) break;
      if (attempt >= 15)
        throw (
          vanished ?? new Error('Shared control directory is changing; retry')
        );
      // A name can stay listed briefly after its unlink (Windows delete-pending); give the removal a moment before relisting.
      if (vanished) await sleep(5 * (attempt + 1));
    }
    if (
      names.length > LIVE_FILE_ALARM &&
      Date.now() - this.lastAlarm > 600000
    ) {
      this.lastAlarm = Date.now();
      process.stderr.write(
        'Shared control live files at ' +
          names.length +
          ' of 100000; run shared control compaction.' +
          String.fromCharCode(10),
      );
    }
    let marker = false;
    const records: SharedControlRecord[] = [];
    const replays: SharedReplay[] = [];
    const floors: (z.infer<typeof floorSchema> & { key: string })[] = [];
    const files: { key: string; spaceId: string }[] = [];
    const artifacts: Artifact[] = [];
    const segments: {
      name: string;
      stat: Awaited<ReturnType<SharedControl['artifactStat']>>;
      value: SegmentValue;
    }[] = [];
    for (const name of temporary) {
      try {
        await this.artifactStat(name);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const present = new Set(published);
    for (const [name, value] of this.verified)
      if (!present.has(name)) {
        this.verifiedBytes -= value.bytes;
        this.verified.delete(name);
      }
    // Everything successfully read in ANY pass belongs to the view: a file read before a compactor deleted it is covered by a
    // segment, and dropping it because a later listing no longer shows it could lose facts if that listing also missed the segment.
    const envelopes = [...read].map(([name, value]) => ({ name, ...value }));
    for (const { name, envelope, stat, decoded: early } of envelopes) {
      if (name === markerId + '.blob') {
        if (envelope.body !== 'initialized-shared-control-v1')
          throw new Error('Invalid shared checkpoint');
        marker = true;
      } else {
        const decoded = early!;
        const key = name.slice(0, -5);
        const common = {
          key,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          keyId: envelope.keyId,
        };
        // Cached decodes are shared between scans: hand out copies of records so no caller can change what later scans return.
        if (decoded.kind === 'SEGMENT') {
          segments.push({ name, stat, value: decoded.value });
          files.push({ key, spaceId: decoded.value.spaceId });
          artifacts.push({
            ...common,
            kind: 'SEGMENT',
            spaceId: decoded.value.spaceId,
            segment: decoded.value,
          });
        } else if (decoded.kind === 'REPLAY') {
          replays.push(decoded.value);
          files.push({ key, spaceId: decoded.value.spaceId });
          artifacts.push({
            ...common,
            kind: 'REPLAY',
            spaceId: decoded.value.spaceId,
            replay: decoded.value,
          });
        } else if (decoded.kind === 'FLOOR')
          floors.push({ ...decoded.value, key });
        else {
          const r = { ...decoded.value };
          records.push(r);
          files.push({ key, spaceId: r.spaceId });
          artifacts.push({
            ...common,
            kind: 'RECORD',
            spaceId: r.spaceId,
            record: decoded.value,
          });
        }
      }
    }
    if (!marker) throw new Error('Missing current shared checkpoint');
    // Segment-derived state is rebuilt only when the verified set of segments changed (same stamps => same facts). Per-scan
    // cost is then O(live files + segments), not O(history).
    segments.sort((a, b) => (a.name < b.name ? -1 : 1));
    const signature = segments
      .map(({ name, stat }) =>
        [
          name,
          stat.dev,
          stat.ino,
          stat.nlink,
          stat.size,
          stat.mtimeMs,
          stat.ctimeMs,
          stat.birthtimeMs,
        ].join(':'),
      )
      .join(',');
    if (this.segmentState?.signature !== signature) {
      // Union by id with the same identity/outcome conflict rules as flat files.
      const groups = new Map<string, GroupRow & { spaceId: string }>();
      for (const { value } of segments)
        for (const row of value.groups) {
          const previous = groups.get(row.id);
          if (previous && previous.spaceId !== value.spaceId)
            throw new Error('Conflicting shared control identity');
          groups.set(
            row.id,
            previous
              ? { ...mergeRow(previous, row), spaceId: value.spaceId }
              : { ...row, spaceId: value.spaceId },
          );
        }
      const synthesized: SharedControlRecord[] = [];
      for (const g of groups.values()) {
        const base = {
          id: g.id,
          spaceId: g.spaceId,
          version: g.version,
          action: g.action,
          resourceId: g.resourceId,
        };
        if (g.intentAt)
          synthesized.push(
            Object.freeze({ ...base, outcome: 'INTENT', at: g.intentAt }),
          );
        synthesized.push(
          Object.freeze({ ...base, outcome: g.terminal, at: g.terminalAt }),
        );
      }
      this.segmentState = { signature, groups, records: synthesized };
    }
    const state = this.segmentState!;
    // Live files must agree with the segment rows (identity and terminal outcome) and with each other, exactly as flat files did.
    const identities = new Map<string, SharedControlRecord>();
    const terminal = new Map<string, string>();
    for (const record of records) {
      const held = state.groups.get(record.id);
      if (
        held &&
        (held.spaceId !== record.spaceId ||
          held.version !== record.version ||
          held.action !== record.action ||
          held.resourceId !== record.resourceId)
      )
        throw new Error('Conflicting shared control identity');
      if (
        held &&
        record.outcome !== 'INTENT' &&
        held.terminal !== record.outcome
      )
        throw new Error('Conflicting shared control outcome');
      const previous = identities.get(record.id);
      if (
        previous &&
        (previous.spaceId !== record.spaceId ||
          previous.version !== record.version ||
          previous.action !== record.action ||
          previous.resourceId !== record.resourceId)
      )
        throw new Error('Conflicting shared control identity');
      identities.set(record.id, record);
      if (record.outcome !== 'INTENT') {
        if (
          terminal.has(record.id) &&
          terminal.get(record.id) !== record.outcome
        )
          throw new Error('Conflicting shared control outcome');
        terminal.set(record.id, record.outcome);
      }
    }
    return {
      records: records.concat(state.records),
      replays,
      floors,
      files,
      artifacts,
      groups: state.groups,
      liveFiles: names.length,
    };
  }
  /** Directory entry durability for batched removals (Linux); Node has no portable directory fsync on Windows. */
  private async syncRoot() {
    if (process.platform === 'win32') return;
    const directory = await open(this.root, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  /** Delete exactly the listed artifacts, each re-stated and re-hashed first; never by listing or wildcard. */
  private async deleteExact(
    list: { key: string; sha: string }[],
    options: CompactionOptions,
  ) {
    const result = { deleted: 0, missing: 0, changed: [] as string[] };
    const sorted = [...list].sort((a, b) => (a.key < b.key ? -1 : 1));
    for (let at = 0; at < sorted.length; at += 200) {
      for (const item of sorted.slice(at, at + 200)) {
        const name = item.key + '.blob';
        try {
          const stat = await this.artifactStat(name);
          if (stat.size > 65536)
            throw new Error('Invalid shared control artifact');
          const sha = sha256(
            await readFile(path.join(this.root, name), 'utf8'),
          );
          if (sha !== item.sha) {
            result.changed.push(item.key);
            continue;
          }
          await options.failpoint?.('delete-file');
          await unlink(path.join(this.root, name));
          result.deleted++;
        } catch (error) {
          if (isMissing(error)) result.missing++;
          else throw error;
        }
      }
      await this.syncRoot();
      await options.failpoint?.('delete-batch');
      if (at + 200 < sorted.length && (options.pauseMs ?? 25) > 0)
        await sleep(options.pauseMs ?? 25);
    }
    return result;
  }
  /**
   * P11 (capacity): fold closed record groups and replays of each space into signed SEGMENT artifacts, verify them from disk, and
   * only then delete the exact folded originals. Idempotent; safe against concurrent readers, writers and other compactors
   * (see P11/SHARED_CONTROL_COMPACTION_DESIGN.md). A failing scan aborts everything: nothing is ever repaired by compaction.
   */
  async compact(options: CompactionOptions = {}): Promise<CompactionReport> {
    const quietMs = options.quietMs ?? 15 * 60 * 1000,
      now = options.now ?? Date.now(),
      cutoffIso = new Date(now - quietMs).toISOString();
    const hooked: CompactionOptions = {
      ...options,
      failpoint: async (step) => {
        try {
          await options.failpoint?.(step);
        } catch (error) {
          throw new CompactionInterrupted(step, error);
        }
      },
    };
    const view = await this.scanEntries();
    const report: CompactionReport = {
      dryRun: !!options.dryRun,
      liveFilesBefore: view.liveFiles,
      spacesTouched: 0,
      segmentsWritten: 0,
      originalsDeleted: 0,
      oldSegmentsDeleted: 0,
      unchanged: 0,
      skipped: [],
      aborted: [],
    };
    const closed = new Set<string>(),
      maxAt = new Map<string, string>();
    for (const r of view.records) {
      if (r.outcome !== 'INTENT') closed.add(r.id);
      const m = maxAt.get(r.id);
      if (!m || r.at > m) maxAt.set(r.id, r.at);
    }
    const spaces = new Map<string, Artifact[]>();
    for (const artifact of view.artifacts) {
      const list = spaces.get(artifact.spaceId) ?? [];
      list.push(artifact);
      spaces.set(artifact.spaceId, list);
    }
    let touched = 0;
    for (const spaceId of [...spaces.keys()].sort()) {
      if (options.maxSpaces !== undefined && touched >= options.maxSpaces)
        break;
      try {
        const worked = await this.compactSpace(
          spaceId,
          spaces.get(spaceId)!,
          view,
          closed,
          maxAt,
          { cutoffIso, mtimeCutoff: now - quietMs },
          hooked,
          report,
        );
        if (worked) touched++;
        else report.unchanged++;
      } catch (error) {
        if (error instanceof CompactionInterrupted) throw error;
        report.aborted.push(
          spaceId + ': ' + (error instanceof Error ? error.message : 'failed'),
        );
      }
    }
    report.spacesTouched = touched;
    return report;
  }
  private async compactSpace(
    spaceId: string,
    artifacts: Artifact[],
    view: ControlView,
    closed: Set<string>,
    maxAt: Map<string, string>,
    cut: { cutoffIso: string; mtimeCutoff: number },
    options: CompactionOptions,
    report: CompactionReport,
  ): Promise<boolean> {
    const fp = (step: string) => options.failpoint?.(step);
    const segments = artifacts.filter((a) => a.kind === 'SEGMENT');
    // Replay text held by this space's segments: only read (fresh, verified) when needed.
    let segmentContent: SegmentReplay[][] | undefined;
    const loadSegments = async () =>
      (segmentContent ??= await Promise.all(
        segments.map((a) => this.segmentReplays(a.key)),
      ));
    const segmentTexts = new Set<string>();
    if (
      segments.length &&
      (segments.length >= 2 ||
        artifacts.some(
          (a) => a.kind === 'REPLAY' && a.mtimeMs <= cut.mtimeCutoff,
        ))
    )
      for (const list of await loadSegments())
        for (const r of list) segmentTexts.add(r.text);
    const segmentRows = new Map(
      [...view.groups.values()]
        .filter((g) => g.spaceId === spaceId)
        .map((g) => [g.id, g] as const),
    );
    const stripped = (g: GroupRow & { spaceId: string }): GroupRow => ({
      id: g.id,
      version: g.version,
      action: g.action,
      resourceId: g.resourceId,
      intentAt: g.intentAt,
      terminal: g.terminal,
      terminalAt: g.terminalAt,
    });
    // 1. explicit folded set, each file re-read fresh and fully verified.
    const byId = new Map<string, Artifact[]>();
    for (const a of artifacts)
      if (
        a.kind === 'RECORD' &&
        closed.has(a.record!.id) &&
        maxAt.get(a.record!.id)! <= cut.cutoffIso
      )
        byId.set(a.record!.id, [...(byId.get(a.record!.id) ?? []), a]);
    const groupOriginals = new Map<string, { key: string; sha: string }[]>();
    const rowsNew = new Map<string, GroupRow>();
    for (const [id, files] of byId) {
      let acc: {
        version: string;
        action: string;
        resourceId: string | null;
        intentAt: string | null;
        terminal: 'COMMITTED' | 'ABORTED' | null;
        terminalAt: string | null;
      } | null = null;
      const originals: { key: string; sha: string }[] = [];
      for (const file of files) {
        const fresh = await this.readFresh(file.key + '.blob');
        const record = controlRecord.parse(JSON.parse(fresh.envelope.body));
        if (JSON.stringify(record) !== JSON.stringify(file.record))
          throw new Error('Shared control artifact changed during planning');
        originals.push({ key: file.key, sha: fresh.sha });
        acc ??= {
          version: record.version,
          action: record.action,
          resourceId: record.resourceId,
          intentAt: null,
          terminal: null,
          terminalAt: null,
        };
        if (record.outcome === 'INTENT')
          acc.intentAt =
            acc.intentAt && acc.intentAt >= record.at
              ? acc.intentAt
              : record.at;
        else {
          acc.terminal = record.outcome;
          acc.terminalAt =
            acc.terminalAt && acc.terminalAt >= record.at
              ? acc.terminalAt
              : record.at;
        }
      }
      const segment = segmentRows.get(id);
      if (!acc) continue;
      if (!acc.terminal && !segment) {
        report.skipped.push(id + ': closed group without terminal evidence');
        continue;
      }
      const row: GroupRow = {
        id,
        version: acc.version,
        action: acc.action,
        resourceId: acc.resourceId,
        intentAt: acc.intentAt,
        terminal: (acc.terminal ?? segment!.terminal) as
          'COMMITTED' | 'ABORTED',
        terminalAt: (acc.terminalAt ?? segment!.terminalAt) as string,
      };
      const merged = segment ? mergeRow(stripped(segment), row) : row;
      groupOriginals.set(id, originals);
      if (!segment || !sameRow(merged, stripped(segment)))
        rowsNew.set(id, merged);
    }
    const replayOriginals = new Map<string, { key: string; sha: string }[]>();
    const textsNew = new Set<string>();
    for (const a of artifacts) {
      if (a.kind !== 'REPLAY' || a.mtimeMs > cut.mtimeCutoff) continue;
      const fresh = await this.readFresh(a.key + '.blob');
      const value = SharedReplaySchema.parse(JSON.parse(fresh.envelope.body));
      if (value.spaceId !== spaceId)
        throw new Error('Shared control artifact changed during planning');
      replayOriginals.set(fresh.text, [
        ...(replayOriginals.get(fresh.text) ?? []),
        { key: a.key, sha: fresh.sha },
      ]);
      if (!segmentTexts.has(fresh.text)) textsNew.add(fresh.text);
    }
    await fp('planned');
    const fileSize = (body: string) =>
      JSON.stringify({
        version: 1,
        keyId: this.config.SHARED_CONTROL_ACTIVE_KEY_ID ?? '',
        body,
        signature: '0'.repeat(64),
      }).length;
    const newId = () => randomUUID();
    let packed = packSegments(
      spaceId,
      [...rowsNew.values()],
      [...textsNew],
      newId,
      fileSize,
    );
    // Consolidation: poorly filled or duplicate segments are rewritten into fewer ones.
    let oldSegments: Artifact[] = [];
    if (segments.length >= 2) {
      const bytes = segments.reduce((sum, a) => sum + a.size, 0);
      // Overlapping segments (two compactors folded the same facts) are merged and de-duplicated.
      const duplicated =
        segments.reduce((n, a) => n + a.segment!.groups.length, 0) >
          segmentRows.size ||
        segments.reduce((n, a) => n + a.segment!.replayCount, 0) >
          segmentTexts.size;
      if (
        duplicated ||
        segments.length + (packed.segments.length ? 1 : 0) >
          Math.ceil(bytes / SEGMENT_CONSOLIDATE_BYTES)
      ) {
        const rows = new Map<string, GroupRow>(
          [...segmentRows].map(([id, g]) => [id, stripped(g)]),
        );
        for (const [id, row] of rowsNew) rows.set(id, row);
        const all = packSegments(
          spaceId,
          [...rows.values()],
          [...new Set([...segmentTexts, ...textsNew])],
          newId,
          fileSize,
        );
        if (
          all.segments.length < segments.length ||
          (duplicated && all.segments.length <= segments.length)
        ) {
          packed = all;
          oldSegments = segments;
        }
      }
    }
    const skippedIds = new Set(packed.skippedGroups.map((g) => g.id)),
      skippedTexts = new Set(packed.skippedReplays);
    const originals: { key: string; sha: string }[] = [];
    for (const [id, list] of groupOriginals)
      if (!skippedIds.has(id)) originals.push(...list);
    for (const [text, list] of replayOriginals)
      if (!skippedTexts.has(text)) originals.push(...list);
    for (const id of skippedIds)
      report.skipped.push(id + ': group exceeds segment capacity');
    if (!packed.segments.length && !originals.length && !oldSegments.length)
      return false;
    const oldList: { key: string; sha: string }[] = [];
    for (const old of oldSegments) {
      const fresh = await this.readFresh(old.key + '.blob');
      const { value } = this.decodeSegment(
        old.key + '.blob',
        fresh.envelope.body,
      );
      if (JSON.stringify(value.groups) !== JSON.stringify(old.segment!.groups))
        throw new Error('Shared control artifact changed during planning');
      oldList.push({ key: old.key, sha: fresh.sha });
    }
    if (options.dryRun) {
      report.segmentsWritten += packed.segments.length;
      report.originalsDeleted += originals.length;
      report.oldSegmentsDeleted += oldList.length;
      return true;
    }
    // 2. write (same atomic publication), 3. verify from disk with exact set equality.
    const written: string[] = [];
    const discard = async () => {
      for (const key of written)
        await this.storage.remove(key).catch(() => undefined);
    };
    try {
      for (const segment of packed.segments) {
        await this.write(segment.segmentId, segment.body);
        written.push(segment.segmentId);
        await fp('segment-written');
      }
      for (const segment of packed.segments) {
        const name = segment.segmentId + '.blob';
        const fresh = await this.readFresh(name);
        const decoded = this.decodeSegment(name, fresh.envelope.body);
        const value = decoded.value;
        if (
          value.spaceId !== spaceId ||
          JSON.stringify(value.groups) !== JSON.stringify(segment.groups) ||
          JSON.stringify(decoded.replays.map((r) => r.text)) !==
            JSON.stringify(segment.replays) ||
          fresh.envelope.body !== segment.body
        )
          throw new Error('Shared segment verification failed');
      }
      await fp('verified');
      // 4. resurrection guard: an original that is already gone must be covered by someone else's verified segment.
      const gone: { text?: string; id?: string; segment?: Artifact }[] = [];
      const heldTexts = async (old: Artifact) =>
        ((await loadSegments())[segments.indexOf(old)] ?? []).map(
          (r) => r.text,
        );
      for (const [id, list] of groupOriginals)
        if (!skippedIds.has(id))
          for (const item of list)
            if (!(await this.exists(item.key))) gone.push({ id });
      for (const [text, list] of replayOriginals)
        if (!skippedTexts.has(text))
          for (const item of list)
            if (!(await this.exists(item.key))) gone.push({ text });
      for (const old of oldSegments)
        if (!(await this.exists(old.key))) gone.push({ segment: old });
      if (gone.length) {
        const mine = new Set(written);
        const again = await this.scanEntries();
        const otherIds = new Set<string>(),
          otherTexts = new Set<string>();
        for (const a of again.artifacts)
          if (a.kind === 'SEGMENT' && !mine.has(a.key)) {
            for (const g of a.segment!.groups) otherIds.add(g.id);
            if (a.spaceId === spaceId)
              for (const r of await this.segmentReplays(a.key))
                otherTexts.add(r.text);
          }
        for (const g of gone) {
          const covered =
            (!g.id || otherIds.has(g.id)) &&
            (!g.text || otherTexts.has(g.text)) &&
            (!g.segment ||
              (g.segment.segment!.groups.every((x) => otherIds.has(x.id)) &&
                (await heldTexts(g.segment)).every((t) => otherTexts.has(t))));
          if (!covered)
            throw new CompactionAbort(
              'folded original disappeared without a covering segment',
            );
        }
      }
      await fp('guarded');
    } catch (error) {
      await discard();
      if (error instanceof CompactionAbort) {
        report.aborted.push(spaceId + ': ' + error.message);
        return false;
      }
      throw error;
    }
    report.segmentsWritten += packed.segments.length;
    // 5. only now delete the exact folded originals, then (consolidation) the exact old segments.
    const removed = await this.deleteExact(originals, options);
    report.originalsDeleted += removed.deleted;
    for (const item of removed.changed)
      report.skipped.push(item + ': changed after planning, left in place');
    await fp('originals-deleted');
    if (oldList.length) {
      const old = await this.deleteExact(oldList, options);
      report.oldSegmentsDeleted += old.deleted;
      await fp('old-segments-deleted');
    }
    await fp('done');
    return true;
  }
  private async exists(key: string) {
    try {
      await this.artifactStat(key + '.blob');
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
  /** Operator verification: a normal scan (deep = bypass the verified cache so every artifact and embedded replay is re-verified). */
  async verify(options: { deep?: boolean } = {}) {
    if (options.deep) {
      this.verified.clear();
      this.verifiedBytes = 0;
    }
    const { view, held: heldReplays } =
      await this.viewWithSegmentReplays(false);
    const keyIds: Record<string, number> = {};
    const bump = (id: string) => (keyIds[id] = (keyIds[id] ?? 0) + 1);
    // Fresh reads: every embedded replay was re-verified (HMAC with its original keyId + schema).
    const held = heldReplays.map((r) => r.value);
    for (const a of view.artifacts) bump(a.keyId);
    if (options.deep) for (const r of heldReplays) bump(r.keyId);
    const count = (kind: Artifact['kind']) =>
      view.artifacts.filter((a) => a.kind === kind).length;
    // Multiplicity-free fingerprint of the logical state (identical before/after compaction): groups collapsed per id, unique replays.
    const grouped = new Map<string, string[]>();
    for (const r of view.records) {
      const g = grouped.get(r.id) ?? [
        r.id,
        r.spaceId,
        r.version,
        r.action,
        r.resourceId ?? '-',
        '',
        '',
        '',
      ];
      if (r.outcome === 'INTENT') g[5] = g[5]! >= r.at ? g[5]! : r.at;
      else {
        g[6] = r.outcome;
        g[7] = g[7]! >= r.at ? g[7]! : r.at;
      }
      grouped.set(r.id, g);
    }
    const fingerprint = sha256(
      [...grouped.values()]
        .map((g) => g.join('|'))
        .sort()
        .join('\n') +
        '\n--\n' +
        [
          ...new Set(
            [...view.replays, ...held].map((r) => sha256(JSON.stringify(r))),
          ),
        ]
          .sort()
          .join('\n'),
    );
    return {
      fingerprint,
      deep: !!options.deep,
      liveFiles: view.liveFiles,
      liveRecordFiles: count('RECORD'),
      liveReplayFiles: count('REPLAY'),
      segments: count('SEGMENT'),
      segmentGroups: view.groups.size,
      logicalRecords: view.records.length,
      logicalReplays: view.replays.length + held.length,
      floors: view.floors.length,
      keyIds,
      alarm: view.liveFiles > LIVE_FILE_ALARM,
    };
  }
  async records() {
    return (await this.entries()).records;
  }
  async currentEvidence() {
    const view = await this.entries();
    return {
      records: view.records,
      floor: view.floors.reduce(
        (latest, f) => (f.before > latest ? f.before : latest),
        '1970-01-01T00:00:00.000Z',
      ),
    };
  }
  async replayEvidence() {
    const { view, held } = await this.viewWithSegmentReplays(true);
    return [...view.replays, ...held.map((r) => r.value)].map((r) =>
      structuredClone(r),
    );
  }
  async appendReplay(value: SharedReplay) {
    const body = JSON.stringify(SharedReplaySchema.parse(value));
    if (Buffer.byteLength(body) > 60000)
      throw new Error('Shared replay evidence exceeds safe envelope');
    await this.write(randomUUID(), body);
  }
  async restoreFloor() {
    return (await this.entries()).floors.reduce(
      (latest, f) => (f.before > latest ? f.before : latest),
      '1970-01-01T00:00:00.000Z',
    );
  }
  async advanceRestoreFloor(before: Date, approvalReference: string) {
    if (
      !Number.isFinite(before.getTime()) ||
      before.getTime() > Date.now() - 30 * 86400000
    )
      throw new Error('Backup expiry horizon has not elapsed');
    if (!approvalReference.trim() || approvalReference.length > 200)
      throw new Error('Disposal approval reference required');
    if (before.toISOString() <= (await this.restoreFloor())) return;
    await this.write(
      randomUUID(),
      JSON.stringify(
        floorSchema.parse({
          kind: 'FLOOR',
          before: before.toISOString(),
        }),
      ),
    );
    const floors = (await this.entries()).floors.toSorted(
      (a, b) => a.before.localeCompare(b.before) || a.key.localeCompare(b.key),
    );
    for (const old of floors.slice(0, -1).slice(0, 25))
      await this.storage.remove(old.key);
  }

  async disposeEvidence(spaceId: string) {
    const rows = (await this.entries()).files
      .filter((f) => f.spaceId === spaceId)
      .slice(0, 25);
    for (const f of rows) await this.storage.remove(f.key);
    return rows.length;
  }
  async assertCurrent(
    spaceId: string,
    version: bigint,
    current?: SharedControlRecord[],
  ) {
    const records = (current ?? (await this.records())).filter(
      (r) => r.spaceId === spaceId,
    );
    const outcomes = new Map(
      records
        .filter((r) => r.outcome !== 'INTENT')
        .map((r) => [r.id, r.outcome]),
    );
    for (const r of records) {
      if (r.outcome === 'ABORTED' || outcomes.get(r.id) === 'ABORTED') continue;
      if (BigInt(r.version) > version)
        throw new ForbiddenException({
          code: 'SHARED_RESTORE_REPLAY_REQUIRED',
        });
    }
    // An intent at or behind the DB version still requires a terminal outcome.
    for (const r of records)
      if (r.outcome === 'INTENT' && !outcomes.has(r.id))
        throw new ForbiddenException({
          code: 'SHARED_CONTROL_RECONCILIATION_REQUIRED',
        });
  }
}
