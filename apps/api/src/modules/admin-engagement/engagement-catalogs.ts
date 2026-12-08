import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { AdminCommand } from '../../platform/admin/admin-command.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { EngagementCore, json } from './engagement-core.js';

@Injectable()
export class EngagementCatalogs {
  constructor(@Inject(EngagementCore) private readonly core: EngagementCore) {}

  async list(support: boolean, raw: unknown, ordinary: boolean) {
    const schema = support
      ? ordinary
        ? c.ordinaryEngagementRoutes['GET support/categories'].schema
        : c.adminEngagementRoutes['GET support/categories'].schema
      : ordinary
        ? c.ordinaryEngagementRoutes['GET moderation/reasons'].schema
        : c.adminEngagementRoutes['GET moderation/reasons'].schema;
    const q = schema.parse(raw);
    const orderBy = [{ position: 'asc' as const }, { id: 'asc' as const }];
    // The cursor is an existing catalog item; continuation follows (position,id).
    const result = await this.core.db.client.$transaction(async (tx) => {
      const previous = q.after
        ? support
          ? await tx.supportCategory.findUnique({ where: { id: q.after } })
          : await tx.moderationReason.findUnique({ where: { id: q.after } })
        : null;
      if (q.after && !previous)
        throw new ConflictException({ code: 'CATALOG_CURSOR_INVALID' });
      const after = previous
        ? {
            OR: [
              { position: { gt: previous.position } },
              { position: previous.position, id: { gt: previous.id } },
            ],
          }
        : {};
      const active = ordinary ? { enabled: true, archivedAt: null } : {};
      if (support) {
        const queueId = 'queueId' in q ? q.queueId : undefined;
        const rows = await tx.supportCategory.findMany({
          where: {
            ...active,
            ...after,
            ...(queueId ? { queueId } : {}),
            ...(ordinary
              ? {
                  queueId: {
                    in: (
                      await tx.supportQueue.findMany({
                        where: {
                          ...(queueId ? { id: queueId } : {}),
                          active: true,
                        },
                        select: { id: true },
                      })
                    ).map((r) => r.id),
                  },
                }
              : {}),
          },
          orderBy,
          take: q.limit + 1,
        });
        return {
          items: rows.slice(0, q.limit),
          nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
        };
      }
      const kind = 'kind' in q ? q.kind : undefined;
      const rows = await tx.moderationReason.findMany({
        where: {
          ...active,
          ...after,
          ...(kind ? { targets: { some: { kind } } } : {}),
        },
        include: { targets: true },
        orderBy,
        take: q.limit + 1,
      });
      return {
        items: rows.slice(0, q.limit).map(({ targets, ...r }) => ({
          ...r,
          targetKinds: targets.map((t) => t.kind),
        })),
        nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
      };
    });
    return json(result);
  }

  async manage(
    support: boolean,
    id: string | undefined,
    raw: unknown,
    command: AdminCommand,
  ) {
    const result = await this.core.adminWork(command, async (tx) => {
      if (support) {
        if (!id) {
          const { reason: _reason, ...b } =
            c.SupportCategoryInputSchema.parse(raw);
          if (!(await tx.supportQueue.findUnique({ where: { id: b.queueId } })))
            throw new NotFoundException();
          const r = await tx.supportCategory.create({ data: b });
          return { id: r.id };
        }
        await this.core.lock(tx, 'support-category:' + id);
        const before = await tx.supportCategory.findUnique({ where: { id } });
        if (!before) throw new NotFoundException();
        const {
          revision,
          archived,
          reason: _reason,
          ...b
        } = c.SupportCategoryPatchSchema.parse(raw);
        if (before.revision !== revision)
          throw new ConflictException({ code: 'STALE_REVISION' });
        await tx.supportCategory.update({
          where: { id },
          data: {
            ...b,
            archivedAt: archived ? (before.archivedAt ?? new Date()) : null,
            revision: { increment: 1 },
          },
        });
        return { id };
      }
      if (!id) {
        const {
          reason: _reason,
          targetKinds,
          ...b
        } = c.ModerationReasonInputSchema.parse(raw);
        const r = await tx.moderationReason.create({
          data: {
            ...b,
            targets: { create: targetKinds.map((kind) => ({ kind })) },
          },
        });
        return { id: r.id };
      }
      await this.core.lock(tx, 'moderation-reason:' + id);
      const before = await tx.moderationReason.findUnique({ where: { id } });
      if (!before) throw new NotFoundException();
      const {
        revision,
        archived,
        reason: _reason,
        targetKinds,
        ...b
      } = c.ModerationReasonPatchSchema.parse(raw);
      if (before.revision !== revision)
        throw new ConflictException({ code: 'STALE_REVISION' });
      if (
        await tx.moderationCase.count({
          where: { reasonId: id, sourceKind: { notIn: targetKinds } },
        })
      )
        throw new ConflictException({ code: 'REASON_TARGET_IN_USE' });
      await tx.moderationReasonTarget.deleteMany({
        where: { reasonId: id, kind: { notIn: targetKinds } },
      });
      await tx.moderationReasonTarget.createMany({
        data: targetKinds.map((kind) => ({ reasonId: id, kind })),
        skipDuplicates: true,
      });
      const r = await tx.moderationReason.update({
        where: { id },
        data: {
          ...b,
          archivedAt: archived ? (before.archivedAt ?? new Date()) : null,
          revision: { increment: 1 },
        },
      });
      return { id: r.id };
    });
    const resultId = (result as { id: string }).id;
    if (support)
      return json(
        await this.core.db.client.supportCategory.findUniqueOrThrow({
          where: { id: resultId },
        }),
      );
    const { targets, ...row } =
      await this.core.db.client.moderationReason.findUniqueOrThrow({
        where: { id: resultId },
        include: { targets: true },
      });
    return json({ ...row, targetKinds: targets.map((t) => t.kind) });
  }

  async category(
    tx: Prisma.TransactionClient,
    id: string | undefined,
    queueId: string,
    legacy: string | undefined,
  ) {
    if (!id) return { category: legacy!, categoryId: null };
    await this.core.lock(tx, 'support-category:' + id);
    const r = await tx.supportCategory.findFirst({
      where: { id, queueId, enabled: true, archivedAt: null },
    });
    if (!r) throw new NotFoundException();
    return { category: r.name, categoryId: r.id };
  }
  async reason(
    tx: Prisma.TransactionClient,
    id: string | undefined,
    kind: string,
    legacy: string | undefined,
  ) {
    if (!id) return { category: legacy!, reasonId: null };
    await this.core.lock(tx, 'moderation-reason:' + id);
    const r = await tx.moderationReason.findFirst({
      where: {
        id,
        enabled: true,
        archivedAt: null,
        targets: { some: { kind } },
      },
    });
    if (!r) throw new NotFoundException();
    return { category: r.name, reasonId: r.id };
  }
}
