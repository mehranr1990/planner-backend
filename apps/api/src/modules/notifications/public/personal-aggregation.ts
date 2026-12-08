import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { SpacesService } from '../../spaces/public/index.js';
@Injectable()
export class PersonalNotificationAggregation {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SpacesService) private readonly spaces: SpacesService,
  ) {}
  async read(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const scope = await this.spaces.authorizePersonal(actor);
    return this.db.client.$transaction(async (tx) => {
      await scope.fence(tx);
      if (
        (q.workspaceId && q.workspaceId !== scope.spaceId) ||
        (q.contextId && q.contextId !== scope.spaceId)
      )
        return { items: [], stamp: scope.spaceId };
      const rows = await tx.notification.findMany({
        where: {
          spaceId: scope.spaceId,
          ownerUserId: actor.userId,
          inbox: true,
          dismissedAt: null,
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
            c.unifiedItem({
              kind: 'PERSONAL',
              contextId: scope.spaceId,
              spaceId: scope.spaceId,
              resourceKind: 'NOTIFICATION',
              id: r.id,
              title: r.title,
              revision: r.revision,
              state: r.readAt ? 'READ' : 'UNREAD',
              path: '/api/v1/notifications',
              startAt: r.createdAt.toISOString(),
              localDate: r.localDate.toISOString().slice(0, 10),
              timezone: r.timezone,
            }),
          )
          .filter((i) => c.unifiedMatches(i, q))
          .slice(0, q.limit + 1),
      };
    });
  }
}
