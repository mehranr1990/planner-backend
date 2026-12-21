import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { STORAGE_PORT } from './storage.port.js';
import type { StoragePort } from './storage.port.js';
/**
 * BE-07: final deletion of ordinary shared files whose Undo window has expired. PostgreSQL
 * is authoritative (the DELETED row carries `undoUntil`), so deletion completes even if the
 * browser, tab or API process is gone, and survives a worker restart: a row whose bytes were
 * removed but not yet marked is simply retried (removal is idempotent).
 *
 * Each file is handled in one transaction that holds the row lock across byte removal, so a
 * concurrent Undo (which needs that lock and re-checks the deadline with the database clock)
 * either wins before the lock is taken or fails after it. `SKIP LOCKED` keeps a row an Undo is
 * holding out of this pass; if that Undo succeeds the row is no longer DELETED.
 */
@Injectable()
export class DeferredFileDeletion {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}
  /** Processes a bounded batch; returns true when more due work may remain. */
  async consume(limit = 10): Promise<boolean> {
    for (let done = 0; done < limit; done += 1) {
      const worked = await this.db.client.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<
            { id: string; objectKey: string; uploadAttemptId: string | null }[]
          >`SELECT id, "objectKey", "uploadAttemptId" FROM "StoredFile"
            WHERE status = 'DELETED' AND "purgedAt" IS NULL AND "ownerUserId" IS NULL
              AND "undoUntil" IS NOT NULL AND "undoUntil" <= clock_timestamp()
            ORDER BY "undoUntil" ASC, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
          const row = rows[0];
          if (!row) return false;
          await this.storage.remove(row.objectKey, row.uploadAttemptId);
          await tx.storedFile.update({
            where: { id: row.id },
            data: {
              purgedAt: new Date(),
              uploadAttemptId: null,
              uploadStartedAt: null,
            },
          });
          return true;
        },
        { timeout: 30000 },
      );
      if (!worked) return false;
    }
    return true;
  }
}
