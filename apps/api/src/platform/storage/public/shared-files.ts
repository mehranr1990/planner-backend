import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { FileUpload } from '@mehran/api-contracts';
import type { Prisma, StoredFile } from '../../../generated/prisma/client.js';
import {
  snapshotCustodyGraph,
  moveCustodyGraph,
} from '../../database/custody-graph.js';
import type { CustodyGraphScope } from '../../database/custody-graph.js';
import { APP_CONFIG } from '../../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../../bootstrap/environment.js';
import { STORAGE_PORT, StorageFailure } from '../storage.port.js';
import type {
  StoragePort,
  FileEvidence,
  ReadExpectation,
} from '../storage.port.js';
import { FileScanRecords } from '../file-scan-records.js';
import { safeCommunicationContent } from '../communication-content.js';
import { assertFileContentAvailable } from '../file-content-policy.js';
import { OperationsControl } from '../../operations/operations-control.js';
import { sharedDeleteBatch } from '../../lifecycle/shared-cleanup.js';
import type { SharedRestoreScope } from '../../lifecycle/shared-replay.js';
import type {
  SharedCleanupScope,
  CleanupFile,
} from '../../lifecycle/shared-cleanup.js';
/** Caller owns source authority/fencing. Verification is required in every DB phase.
 * This callback must reject use outside its issuing transaction. No Personal scope is accepted. */
export type SharedFileScope = {
  spaceId: string;
  scopeId: string;
  actorId: string;
  verify: (tx: Prisma.TransactionClient, write: boolean) => void;
};
export type SharedUploadTicket = { file: StoredFile; attempt: string };
@Injectable()
export class SharedFiles {
  async custodySnapshot(
    tx: Prisma.TransactionClient,
    scope: CustodyGraphScope,
  ) {
    scope.verify(tx, false);
    const files = await tx.storedFile.findMany({
      where: { spaceId: scope.sourceSpaceId },
      select: {
        id: true,
        status: true,
        uploadAttemptId: true,
        sha256: true,
        actualSize: true,
        purgedAt: true,
      },
      take: 2001,
      orderBy: { id: 'asc' },
    });
    if (files.length > 2000)
      throw new PayloadTooLargeException({ code: 'CUSTODY_GRAPH_LIMIT' });
    if (
      files.some(
        (f) =>
          f.status === 'INITIATED' ||
          f.uploadAttemptId ||
          (f.status === 'READY' && (!f.sha256 || f.actualSize === null)),
      )
    )
      throw new ConflictException({
        code: 'CUSTODY_FILE_RECONCILIATION_REQUIRED',
      });
    return {
      parts: await snapshotCustodyGraph(tx, scope, [
        { table: 'StoredFile', select: ['spaceId'], move: ['spaceId'] },
      ]),
      files: files.map((f) => ({
        id: f.id,
        sha256: f.sha256,
        size: f.actualSize,
        purged: f.purgedAt !== null,
      })),
    };
  }
  custodyMove(tx: Prisma.TransactionClient, scope: CustodyGraphScope) {
    return moveCustodyGraph(tx, scope, [
      { table: 'StoredFile', select: ['spaceId'], move: ['spaceId'] },
    ]);
  }
  constructor(
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(FileScanRecords) private readonly scans: FileScanRecords,
  ) {}
  private async configurationContext(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
  ) {
    const actor = await tx.sharedActor.findUniqueOrThrow({
      where: { id: s.actorId },
      select: { userId: true },
    });
    return {
      workspaceId: s.scopeId,
      ...(actor.userId ? { userId: actor.userId } : {}),
      clientVersion: 1,
    };
  }
  async restoreDeleted(
    tx: Prisma.TransactionClient,
    scope: SharedRestoreScope,
    id: string | null,
    allScopes = false,
  ) {
    scope.verify(tx);
    if (id)
      await tx.storedFile.updateMany({
        where: {
          id,
          spaceId: scope.spaceId,
          ...(allScopes ? {} : { scopeId: scope.spaceId }),
          ownerUserId: null,
          status: { not: 'DELETED' },
        },
        data: {
          status: 'DELETED',
          deletedAt: new Date(),
          revision: { increment: 1 },
        },
      });
    return tx.storedFile.findMany({
      where: {
        spaceId: scope.spaceId,
        ...(allScopes ? {} : { scopeId: scope.spaceId }),
        ownerUserId: null,
        status: 'DELETED',
        purgedAt: null,
      },
      orderBy: { id: 'asc' },
      take: 25,
    });
  }
  async restoreRemoved(
    tx: Prisma.TransactionClient,
    scope: SharedRestoreScope,
    rows: StoredFile[],
  ) {
    scope.verify(tx);
    if (rows.length > 25) throw new ConflictException();
    for (const row of rows)
      await tx.storedFile.updateMany({
        where: {
          id: row.id,
          spaceId: scope.spaceId,
          ownerUserId: null,
          status: 'DELETED',
          objectKey: row.objectKey,
          uploadAttemptId: row.uploadAttemptId,
        },
        data: {
          purgedAt: new Date(),
          uploadAttemptId: null,
          uploadStartedAt: null,
        },
      });
  }
  async purgePlan(
    tx: Prisma.TransactionClient,
    s: SharedCleanupScope,
    allScopes = false,
  ): Promise<CleanupFile[]> {
    s.verify(tx);
    const rows = await tx.storedFile.findMany({
      where: {
        spaceId: s.spaceId,
        ...(s.scopeId
          ? { scopeId: s.scopeId }
          : allScopes
            ? {}
            : { scopeId: s.spaceId }),
        ownerUserId: null,
        purgedAt: null,
      },
      orderBy: { id: 'asc' },
      take: 25,
    });
    await tx.storedFile.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, spaceId: s.spaceId },
      data: {
        status: 'DELETED',
        deletedAt: new Date(),
        revision: { increment: 1 },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      key: r.objectKey,
      attempt: r.uploadAttemptId,
    }));
  }
  async purgeRemove(files: CleanupFile[]) {
    if (files.length > 25) throw new ConflictException();
    for (const file of files) await this.storage.remove(file.key, file.attempt);
  }
  async purgeAck(
    tx: Prisma.TransactionClient,
    s: SharedCleanupScope,
    files: CleanupFile[],
    allScopes = false,
  ) {
    s.verify(tx);
    if (files.length > 25) throw new ConflictException();
    for (const file of files) {
      const row = await tx.storedFile.findFirst({
        where: {
          id: file.id,
          spaceId: s.spaceId,
          ...(s.scopeId
            ? { scopeId: s.scopeId }
            : allScopes
              ? {}
              : { scopeId: s.spaceId }),
          ownerUserId: null,
          status: 'DELETED',
          objectKey: file.key,
          uploadAttemptId: file.attempt,
        },
      });
      if (!row) throw new ConflictException();
      await tx.storedFile.update({
        where: { id: row.id },
        data: {
          purgedAt: new Date(),
          uploadAttemptId: null,
          uploadStartedAt: null,
        },
      });
    }
  }
  async purgeRows(tx: Prisma.TransactionClient, s: SharedCleanupScope) {
    s.verify(tx);
    if (
      await tx.storedFile.count({
        where: {
          spaceId: s.spaceId,
          ...(s.scopeId ? { scopeId: s.scopeId } : {}),
          purgedAt: null,
        },
      })
    )
      throw new ConflictException();
    return sharedDeleteBatch(tx, s, ['StoredFile']);
  }
  async row(tx: Prisma.TransactionClient, s: SharedFileScope, id: string) {
    s.verify(tx, false);
    assertFileContentAvailable(this.config);
    const row = await tx.storedFile.findFirst({
      where: { id, spaceId: s.spaceId, scopeId: s.scopeId, ownerUserId: null },
    });
    if (!row) throw new NotFoundException();
    return row;
  }
  async describeMany(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    ids: string[],
  ) {
    s.verify(tx, false);
    if (ids.length) assertFileContentAvailable(this.config);
    return tx.storedFile.findMany({
      where: {
        spaceId: s.spaceId,
        scopeId: s.scopeId,
        ownerUserId: null,
        id: { in: ids },
        status: { not: 'DELETED' },
      },
      orderBy: { id: 'asc' },
    });
  }
  async reconcile(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    now: Date,
    claim: boolean,
    ids?: string[],
  ) {
    s.verify(tx, true);
    const cutoff = new Date(
        now.getTime() - this.config.FILE_UPLOAD_TIMEOUT_MS - 30000,
      ),
      rows = await tx.storedFile.findMany({
        where: {
          spaceId: s.spaceId,
          scopeId: s.scopeId,
          ownerUserId: null,
          ...(ids ? { id: { in: ids } } : {}),
          purgedAt: null,
          OR: [
            { status: 'INITIATED', uploadExpiresAt: { lt: cutoff } },
            { status: 'REJECTED' },
            // BE-07: bytes inside an Undo window are never reconciled away.
            {
              status: 'DELETED',
              OR: [{ undoUntil: null }, { undoUntil: { lte: now } }],
            },
          ],
          AND: [
            {
              OR: [
                { uploadStartedAt: null },
                { uploadStartedAt: { lt: cutoff } },
              ],
            },
          ],
        },
        orderBy: { id: 'asc' },
        take: 25,
      });
    if (claim)
      for (const row of rows)
        await tx.storedFile.update({
          where: { id: row.id },
          data: {
            status: row.status === 'DELETED' ? 'DELETED' : 'REJECTED',
            revision: { increment: 1 },
          },
        });
    return rows;
  }
  async initiate(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    id: string,
    input: Omit<FileUpload, 'mimeType'> & {
      mimeType: FileUpload['mimeType'] | 'audio/wav';
    },
    now: Date,
  ) {
    s.verify(tx, true);
    assertFileContentAvailable(this.config);
    const configurationContext = await this.configurationContext(tx, s);
    await assertRuntimeConfiguration(tx, configurationContext, {
      module: 'files',
      operation: 'upload',
    });
    await assertConfiguredUpload(tx, configurationContext, input.expectedSize);
    if (input.expectedSize > this.config.FILE_MAX_BYTES)
      throw new PayloadTooLargeException();
    return tx.storedFile.create({
      data: {
        id,
        spaceId: s.spaceId,
        scopeId: s.scopeId,
        ownerUserId: null,
        createdByActorId: s.actorId,
        objectKey: randomUUID(),
        filename: input.filename,
        mimeType: input.mimeType,
        expectedSize: input.expectedSize,
        expectedSha256: input.sha256 ?? null,
        uploadExpiresAt: new Date(
          now.getTime() + this.config.FILE_UPLOAD_TTL_SECONDS * 1000,
        ),
      },
    });
  }
  async claim(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    id: string,
    now: Date,
  ): Promise<SharedUploadTicket> {
    s.verify(tx, true);
    const file = await this.row(tx, s, id);
    const configurationContext = await this.configurationContext(tx, s);
    await assertRuntimeConfiguration(tx, configurationContext, {
      module: 'files',
      operation: 'upload',
    });
    await assertConfiguredUpload(tx, configurationContext, file.expectedSize);
    if (file.createdByActorId !== s.actorId) throw new ForbiddenException();
    // Never reclaim a live/stale attempt into a new writer. Reconcile first, then initiate a new file.
    if (
      file.status !== 'INITIATED' ||
      file.uploadAttemptId ||
      file.uploadExpiresAt <= now
    )
      throw new ConflictException();
    const attempt = randomUUID();
    await tx.storedFile.update({
      where: { id },
      data: {
        uploadAttemptId: attempt,
        uploadStartedAt: now,
        revision: { increment: 1 },
      },
    });
    return { file, attempt };
  }
  async write(
    ticket: SharedUploadTicket,
    source: Readable,
    length: string | undefined,
    signal: AbortSignal,
    limits: {
      maxDurationMs?: number;
      maxBytes?: number;
      communication?: boolean;
    } = {},
  ) {
    assertFileContentAvailable(this.config);
    if (
      length !== undefined &&
      (!/^\d+$/.test(length) || Number(length) !== ticket.file.expectedSize)
    )
      throw new BadRequestException();
    try {
      const evidence = await this.storage.write(
        ticket.file.objectKey,
        ticket.attempt,
        source,
        {
          size: ticket.file.expectedSize,
          mimeType: ticket.file.mimeType,
          sha256: ticket.file.expectedSha256,
          ...limits,
        },
        signal,
      );
      // Just written and scanned CLEAN: the structural pass needs no rescan.
      if (limits.communication)
        await this.inspect(
          ticket.file,
          { ...evidence, verified: !!evidence.scan },
          signal,
        );
      return evidence;
    } catch (error) {
      if (error instanceof StorageFailure) {
        if (error.code === 'LIMIT') throw new PayloadTooLargeException();
        if (error.code === 'INVALID') throw new BadRequestException();
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }
  async ready(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    ticket: SharedUploadTicket,
    e: FileEvidence,
    now: Date,
  ) {
    s.verify(tx, true);
    assertFileContentAvailable(this.config);
    await new OperationsControl(this.config).assert({
      module: 'files',
      operation: 'upload',
    });
    const configurationContext = await this.configurationContext(tx, s);
    await assertRuntimeConfiguration(tx, configurationContext, {
      module: 'files',
      operation: 'upload',
    });
    await assertConfiguredUpload(tx, configurationContext, e.size);
    const file = await this.row(tx, s, ticket.file.id);
    if (
      file.status !== 'INITIATED' ||
      file.createdByActorId !== s.actorId ||
      file.uploadAttemptId !== ticket.attempt ||
      file.uploadExpiresAt <= now
    )
      throw new ConflictException();
    const ready = await tx.storedFile.update({
      where: { id: file.id },
      data: {
        status: 'READY',
        actualSize: e.size,
        sha256: e.sha256,
        completedAt: now,
        uploadAttemptId: null,
        uploadStartedAt: null,
        revision: { increment: 1 },
      },
    });
    await this.scans.recordUpload(tx, file.id, e);
    return ready;
  }
  async reject(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    id: string,
    attempt: string,
  ) {
    s.verify(tx, true);
    const row = await this.row(tx, s, id);
    if (row.status === 'READY' || row.uploadAttemptId !== attempt) return null;
    if (row.createdByActorId !== s.actorId) throw new ForbiddenException();
    return tx.storedFile.update({
      where: { id },
      data: {
        status: row.status === 'DELETED' ? 'DELETED' : 'REJECTED',
        revision: { increment: 1 },
      },
    });
  }
  /** Server-authoritative Undo deadline for a delete accepted at `now` (BE-07). */
  undoDeadline(now: Date) {
    return new Date(
      now.getTime() + this.config.FILE_DELETE_UNDO_SECONDS * 1000,
    );
  }
  /**
   * `undoUntil` (BE-07): only a READY file gets an Undo window; the caller then must not remove
   * its bytes (the worker purges after the deadline). Any other state is purged as before.
   */
  async deleted(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    id: string,
    revision: number,
    now: Date,
    undoUntil?: Date,
  ) {
    s.verify(tx, true);
    const row = await this.row(tx, s, id);
    if (row.revision !== revision) throw new ConflictException();
    if (row.status === 'DELETED') return row;
    return tx.storedFile.update({
      where: { id },
      data: {
        status: 'DELETED',
        deletedAt: now,
        undoUntil: row.status === 'READY' ? (undoUntil ?? null) : null,
        revision: { increment: 1 },
      },
    });
  }
  /**
   * BE-07 Undo: restores every listed row atomically while the server deadline holds. The
   * deadline is compared with the database clock at execution (re-evaluated after any lock
   * wait), and the worker purges only rows whose deadline has passed under a row lock, so an
   * Undo and the final purge cannot both succeed. All-or-nothing: otherwise 409.
   */
  async undoDeleted(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    ids: string[],
  ) {
    s.verify(tx, true);
    if (!ids.length || ids.length > 100) throw new ConflictException();
    const rows = await tx.$queryRaw<{ id: string }[]>`UPDATE "StoredFile"
      SET status = 'READY', "deletedAt" = NULL, "undoUntil" = NULL, revision = revision + 1, "updatedAt" = clock_timestamp()
      WHERE id = ANY(${ids}::uuid[]) AND "spaceId" = ${s.spaceId}::uuid AND "scopeId" = ${s.scopeId}::uuid
        AND "ownerUserId" IS NULL AND status = 'DELETED' AND "purgedAt" IS NULL
        AND "undoUntil" IS NOT NULL AND "undoUntil" > clock_timestamp()
      RETURNING id`;
    if (rows.length !== ids.length)
      throw new ConflictException({ code: 'UNDO_UNAVAILABLE' });
  }
  private async inspect(
    file: StoredFile,
    evidence: ReadExpectation,
    signal?: AbortSignal,
  ) {
    if (evidence.size > 20 * 1024 * 1024) throw new PayloadTooLargeException();
    const input = await this.storage.open(file.objectKey, evidence);
    const parts: Buffer[] = [];
    let size = 0;
    try {
      for await (const part of input) {
        if (signal?.aborted) throw new StorageFailure('INVALID');
        const bytes = Buffer.from(part as Uint8Array);
        size += bytes.length;
        if (size > 20 * 1024 * 1024) throw new PayloadTooLargeException();
        parts.push(bytes);
      }
    } finally {
      input.destroy();
    }
    if (signal?.aborted) throw new StorageFailure('INVALID');
    if (!safeCommunicationContent(file.mimeType, Buffer.concat(parts)))
      throw new BadRequestException({ code: 'UNSAFE_COMMUNICATION_FILE' });
  }
  async open(file: StoredFile, communication = false) {
    assertFileContentAvailable(this.config);
    if (file.status !== 'READY' || file.actualSize === null || !file.sha256)
      throw new NotFoundException();
    try {
      const expected = await this.scans.expectation(file);
      if (communication) {
        await this.inspect(file, expected);
        // The structural pass already scanned and recorded unverified bytes.
        expected.verified = true;
      }
      return await this.storage.open(file.objectKey, expected);
    } catch (error) {
      if (error instanceof StorageFailure)
        throw new ServiceUnavailableException();
      throw error;
    }
  }
  async remove(file: StoredFile) {
    await this.storage.remove(file.objectKey, file.uploadAttemptId);
  }
  async cleanupFinished(
    tx: Prisma.TransactionClient,
    s: SharedFileScope,
    id: string,
    attempt: string | null,
  ) {
    s.verify(tx, true);
    return tx.storedFile.updateMany({
      where: {
        id,
        spaceId: s.spaceId,
        scopeId: s.scopeId,
        ownerUserId: null,
        status: { in: ['DELETED', 'REJECTED'] },
        uploadAttemptId: attempt,
      },
      data: {
        purgedAt: new Date(),
        uploadAttemptId: null,
        uploadStartedAt: null,
      },
    });
  }
}
import {
  assertRuntimeConfiguration,
  assertConfiguredUpload,
} from '../../configuration/runtime.js';
