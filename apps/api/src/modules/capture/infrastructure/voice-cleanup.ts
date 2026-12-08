import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { FilesService } from '../../../platform/storage/files.service.js';
import { PrivacyGate } from '../../../platform/authorization/privacy-gate.js';
import { SpacesService } from '../../spaces/public/index.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { CaptureVoiceCleanup } from '../../../generated/prisma/client.js';
import { idempotent } from '../../../platform/database/idempotency.js';

const view = (r: CaptureVoiceCleanup) => ({
  id: r.id,
  captureId: r.captureId,
  fileId: r.fileId,
  state: r.state,
  attempts: r.attempts,
  failureCode: r.failureCode,
  createdAt: r.createdAt.toISOString(),
  completedAt: r.completedAt?.toISOString() ?? null,
});
@Injectable()
export class VoiceCleanup {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(PrivacyGate) private readonly privacy: PrivacyGate,
  ) {}
  async status(scope: AuthorizedSpace, captureId: string) {
    return this.db.client.$transaction(async (tx) => {
      await scope.fence(tx);
      if (
        !(await tx.captureItem.findFirst({
          where: { spaceId: scope.spaceId, id: captureId },
        }))
      )
        throw new NotFoundException();
      const rows = await tx.captureVoiceCleanup.findMany({
        where: { spaceId: scope.spaceId, captureId },
        orderBy: { createdAt: 'desc' },
        take: 101,
      });
      return {
        items: rows.slice(0, 100).map(view),
        truncated: rows.length > 100,
      };
    });
  }
  async retry(
    scope: AuthorizedSpace,
    captureId: string,
    id: string,
    key: string,
  ) {
    await idempotent(
      this.db.client,
      scope,
      'post.capture.voice-cleanup.retry',
      key,
      { captureId, id },
      async (tx) => {
        await scope.fence(tx);
        const row = await tx.captureVoiceCleanup.findFirst({
          where: { id, spaceId: scope.spaceId, captureId },
        });
        if (!row) throw new NotFoundException();
        if (row.state === 'FAILED')
          await tx.captureVoiceCleanup.updateMany({
            where: { id, state: 'FAILED' },
            data: {
              state: 'PENDING',
              attempts: 0,
              nextAt: new Date(),
              failureCode: null,
            },
          });
        return { resultId: id, statusCode: 200 };
      },
    );
    return this.status(scope, captureId);
  }
  /** Existing pg-boss worker sweep is a durable dispatcher; rows are authoritative. */
  async consume(onlyId?: string) {
    this.privacy.assert();
    const row = await this.db.client.$transaction(async (tx) => {
      const r = (
        await tx.$queryRaw<
          CaptureVoiceCleanup[]
        >`SELECT * FROM "CaptureVoiceCleanup" WHERE (${onlyId ?? null}::uuid IS NULL OR id=${onlyId ?? null}::uuid) AND "nextAt"<=now() AND ((state='PENDING' AND attempts<5) OR (state='RUNNING' AND "leaseUntil"<now())) ORDER BY "nextAt",id FOR UPDATE SKIP LOCKED LIMIT 1`
      )[0];
      if (!r) return null;
      const claimed = await tx.captureVoiceCleanup.update({
        where: { id: r.id },
        data: {
          state: 'RUNNING',
          ...(r.attempts < 5 ? { attempts: { increment: 1 } } : {}),
          leaseUntil: new Date(Date.now() + 60000),
        },
      });
      return { ...claimed, reconcileOnly: r.attempts >= 5 };
    });
    if (!row) return false;
    try {
      const scope = await this.db.client.$transaction((tx) =>
        this.spaces.background(tx, row.spaceId, row.id, row.id),
      );
      if (!scope) throw new ConflictException();
      const complete = row.reconcileOnly
        ? await this.files.voiceCleanupCompleted(scope, row.fileId)
        : await this.files.cleanupDetachedVoice(scope, row.fileId);
      if (!complete) throw new ConflictException();
      await this.db.client.captureVoiceCleanup.updateMany({
        where: { id: row.id, state: 'RUNNING', attempts: row.attempts },
        data: {
          state: 'COMPLETED',
          completedAt: new Date(),
          leaseUntil: null,
          failureCode: null,
        },
      });
    } catch (error) {
      const code =
        error instanceof ConflictException &&
        (error.getResponse() as { code?: string }).code === 'FILE_REFERENCED'
          ? 'FILE_REFERENCED'
          : 'VOICE_CLEANUP_RETRY_REQUIRED';
      await this.db.client.captureVoiceCleanup.updateMany({
        where: { id: row.id, state: 'RUNNING', attempts: row.attempts },
        data: {
          state: row.attempts >= 5 ? 'FAILED' : 'PENDING',
          leaseUntil: null,
          nextAt: new Date(
            Date.now() + Math.min(3600000, 30000 * 2 ** row.attempts),
          ),
          failureCode: code,
        },
      });
    }
    return true;
  }
}
