import { taskActivityRows } from '../infrastructure/task-activity.js';
import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import { unifiedItem, unifiedMatches } from '@mehran/api-contracts';
import type {
  UnifiedProviderQuery,
  UnifiedProviderPage,
} from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { SpacesService } from '../../spaces/public/index.js';
@Injectable()
export class PersonalTaskAggregation {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SpacesService) private readonly spaces: SpacesService,
  ) {}
  async read(
    actor: RequestActor,
    q: UnifiedProviderQuery,
  ): Promise<UnifiedProviderPage> {
    const scope = await this.spaces.authorizePersonal(actor);
    return this.db.client.$transaction(async (tx) => {
      await scope.fence(tx);
      if (
        (q.workspaceId && q.workspaceId !== scope.spaceId) ||
        (q.contextId && q.contextId !== scope.spaceId)
      )
        return { items: [], stamp: scope.spaceId };
      if (q.resourceKind === 'ACTIVITY') {
        const rows = await taskActivityRows(
          tx,
          [{ spaceId: scope.spaceId, scopeId: null }],
          q,
        );
        return {
          stamp: scope.spaceId,
          items: rows
            .map((r) =>
              unifiedItem({
                kind: 'PERSONAL',
                contextId: scope.spaceId,
                spaceId: scope.spaceId,
                resourceKind: 'ACTIVITY',
                id: r.id,
                title: r.task.title,
                state: r.kind,
                revision: r.revision,
                path: '/api/v1/tasks/' + r.taskId + '/history',
                startAt: r.createdAt.toISOString(),
              }),
            )
            .filter((i) => unifiedMatches(i, q))
            .slice(0, q.limit + 1),
        };
      }
      const rows = await tx.task.findMany({
        where: {
          spaceId: scope.spaceId,
          scopeId: null,
          deletedAt: null,
          masterRecurrence: null,
          ...(q.after ? { id: { gt: q.after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 2001,
      });
      if (rows.length > 2000)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      return {
        stamp: scope.spaceId,
        items: rows
          .map((r) =>
            unifiedItem({
              kind: 'PERSONAL',
              contextId: scope.spaceId,
              spaceId: scope.spaceId,
              resourceKind: 'TASK',
              id: r.id,
              title: r.title,
              revision: r.revision,
              state: r.status,
              path: '/api/v1/tasks/' + r.id,
              taskDates: {
                plannedStartAt: r.plannedStartAt?.toISOString() ?? null,
                dueAt: r.dueAt?.toISOString() ?? null,
                scheduledDate:
                  r.scheduledDate?.toISOString().slice(0, 10) ?? null,
              },
              dateKind: r.plannedStartAt
                ? 'PLANNED'
                : r.scheduledDate
                  ? 'SCHEDULED_DATE'
                  : r.dueAt
                    ? 'DUE'
                    : null,
              localDate: r.scheduledDate?.toISOString().slice(0, 10),
              startAt:
                r.plannedStartAt?.toISOString() ?? r.dueAt?.toISOString(),
              estimatedMinutes: r.estimatedMinutes,
            }),
          )
          .filter((r) => unifiedMatches(r, q))
          .slice(0, q.limit + 1),
      };
    });
  }
}
