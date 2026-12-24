import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * P11 (capacity): a SEGMENT is an ordinary signed shared-control artifact (same envelope, same HMAC, same size caps) that holds
 * the folded facts of ONE space: closed record groups (identity + terminal outcome) and replay envelopes carried VERBATIM
 * (original text, original signature and keyId). See P11/SHARED_CONTROL_COMPACTION_DESIGN.md.
 */
export const SEGMENT_BODY_TARGET = 55000;
export const SEGMENT_FILE_TARGET = 64000;
/** Consolidation threshold: more segments than ceil(bytes / this) means segments are poorly filled or duplicated. */
export const SEGMENT_CONSOLIDATE_BYTES = 40000;

const uuid = z.uuid();
const instant = z.iso.datetime();
export const groupRowSchema = z.strictObject({
  id: uuid,
  version: z.string().regex(/^[1-9][0-9]*$/),
  action: z.string().regex(/^[a-z.]{1,80}$/),
  resourceId: uuid.nullable(),
  intentAt: instant.nullable(),
  terminal: z.enum(['COMMITTED', 'ABORTED']),
  terminalAt: instant,
});
export type GroupRow = z.infer<typeof groupRowSchema>;
export const segmentSchema = z.strictObject({
  kind: z.literal('SEGMENT'),
  format: z.literal(1),
  segmentId: uuid,
  spaceId: uuid,
  groups: z.array(groupRowSchema).max(1000),
  replays: z.array(z.string().max(65536)).max(1000),
  groupsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  replaysDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SegmentBody = z.infer<typeof segmentSchema>;

export const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const rowText = (g: GroupRow) =>
  [
    g.id,
    g.version,
    g.action,
    g.resourceId ?? '-',
    g.intentAt ?? '-',
    g.terminal,
    g.terminalAt,
  ].join('|');
export const groupsDigest = (rows: readonly GroupRow[]) =>
  sha256('groups-v1\n' + rows.map(rowText).join('\n'));
export const replaysDigest = (texts: readonly string[]) =>
  sha256('replays-v1\n' + texts.map(sha256).join('\n'));
export const sameRow = (a: GroupRow, b: GroupRow) => rowText(a) === rowText(b);

export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const later = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : a >= b ? a : b;

/** Union two rows of one id; the SAME conflict rules the flat scan applies to record files. */
export function mergeRow(previous: GroupRow, next: GroupRow): GroupRow {
  if (
    previous.version !== next.version ||
    previous.action !== next.action ||
    previous.resourceId !== next.resourceId
  )
    throw new Error('Conflicting shared control identity');
  if (previous.terminal !== next.terminal)
    throw new Error('Conflicting shared control outcome');
  return {
    ...previous,
    intentAt: later(previous.intentAt, next.intentAt),
    terminalAt: later(previous.terminalAt, next.terminalAt)!,
  };
}

/** Structural segment checks beyond the schema (ordering, uniqueness, digests, filename binding). */
export function checkSegment(body: SegmentBody, key: string) {
  if (body.segmentId !== key)
    throw new Error('Invalid shared segment identity');
  for (let i = 1; i < body.groups.length; i++)
    if (compare(body.groups[i - 1]!.id, body.groups[i]!.id) >= 0)
      throw new Error('Invalid shared segment ordering');
  for (let i = 1; i < body.replays.length; i++)
    if (compare(body.replays[i - 1]!, body.replays[i]!) >= 0)
      throw new Error('Invalid shared segment ordering');
  if (
    groupsDigest(body.groups) !== body.groupsDigest ||
    replaysDigest(body.replays) !== body.replaysDigest
  )
    throw new Error('Invalid shared segment digest');
}

export function segmentBody(
  segmentId: string,
  spaceId: string,
  groups: GroupRow[],
  replays: string[],
): string {
  const sortedGroups = [...groups].sort((a, b) => compare(a.id, b.id));
  const sortedReplays = [...replays].sort(compare);
  return JSON.stringify(
    segmentSchema.parse({
      kind: 'SEGMENT',
      format: 1,
      segmentId,
      spaceId,
      groups: sortedGroups,
      replays: sortedReplays,
      groupsDigest: groupsDigest(sortedGroups),
      replaysDigest: replaysDigest(sortedReplays),
    }),
  );
}

/**
 * Greedy packing into segments that fit the existing envelope caps. `fileSize(body)` is the REAL envelope length for a body.
 * Items that cannot fit in an otherwise empty segment are returned as `skipped` and simply stay live.
 */
export function packSegments(
  spaceId: string,
  groups: readonly GroupRow[],
  replays: readonly string[],
  newId: () => string,
  fileSize: (body: string) => number,
) {
  const items: ({ g: GroupRow } | { r: string })[] = [
    ...[...groups].sort((a, b) => compare(a.id, b.id)).map((g) => ({ g })),
    ...[...replays].sort(compare).map((r) => ({ r })),
  ];
  const segments: {
    segmentId: string;
    body: string;
    groups: GroupRow[];
    replays: string[];
  }[] = [];
  const skippedGroups: GroupRow[] = [];
  const skippedReplays: string[] = [];
  let g: GroupRow[] = [],
    r: string[] = [],
    estimate = 0;
  const fits = (gg: GroupRow[], rr: string[]) => {
    const body = segmentBody(
      '00000000-0000-4000-8000-000000000000',
      spaceId,
      gg,
      rr,
    );
    return (
      body.length <= SEGMENT_BODY_TARGET &&
      fileSize(body) <= SEGMENT_FILE_TARGET
    );
  };
  const close = () => {
    if (!g.length && !r.length) return;
    const segmentId = newId();
    segments.push({
      segmentId,
      body: segmentBody(segmentId, spaceId, g, r),
      groups: g,
      replays: r,
    });
    g = [];
    r = [];
    estimate = 0;
  };
  for (const item of items) {
    const size = 'g' in item ? 330 : item.r.length * 2 + 8;
    const add = () => {
      if ('g' in item) g.push(item.g);
      else r.push(item.r);
      estimate += size;
    };
    const undo = () => {
      if ('g' in item) g.pop();
      else r.pop();
    };
    // Cheap estimate first; the exact check only near the cap.
    if (estimate + size < 30000) {
      add();
      continue;
    }
    add();
    if (fits(g, r)) continue;
    undo();
    if (g.length || r.length) {
      close();
      add();
      if (fits(g, r)) continue;
      undo();
    }
    if ('g' in item) skippedGroups.push(item.g);
    else skippedReplays.push(item.r);
  }
  close();
  return { segments, skippedGroups, skippedReplays };
}
