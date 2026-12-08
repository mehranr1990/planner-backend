import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { EngagementCore } from '../engagement-core.js';

/** Recipient-owned references only; message bodies and internal outcomes stay at source. */
@Injectable()
export class EngagementPersonalAggregation {
  constructor(@Inject(EngagementCore) private readonly core: EngagementCore) {}
  read(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    return this.core.db.client.$transaction(async (tx) => {
      await this.core.identity(tx, actor);
      const items: c.UnifiedPersonalItem[] = [];
      if (q.resourceKind === 'COMMUNICATION') {
        const rows = await tx.adminCommunicationRecipient.findMany({
          where: {
            userId: actor.userId,
            channel: 'IN_APP',
            state: 'SENT',
            ...(q.after ? { id: { gt: q.after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: 2001,
        });
        if (rows.length > 2000)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        for (const r of rows)
          items.push(
            c.unifiedItem({
              kind: 'PLATFORM',
              contextId: r.communicationId,
              spaceId: null,
              resourceKind: 'COMMUNICATION',
              id: r.id,
              state: r.readAt ? 'READ' : 'UNREAD',
              path: '/api/v1/communications/inbox',
              startAt: r.createdAt.toISOString(),
            }),
          );
      } else {
        const rows = await tx.p4Notice.findMany({
          where: {
            userId: actor.userId,
            inApp: true,
            ...(q.after ? { id: { gt: q.after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: 2001,
        });
        if (rows.length > 2000)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        for (const r of rows)
          items.push(
            c.unifiedItem({
              kind: 'PLATFORM',
              contextId: r.caseId ?? r.ticketId ?? r.id,
              spaceId: null,
              resourceKind: 'NOTIFICATION',
              id: r.id,
              title: r.kind,
              state: r.readAt ? 'READ' : 'UNREAD',
              path: '/api/v1/support/notices',
              startAt: r.createdAt.toISOString(),
            }),
          );
      }
      return {
        items: items
          .filter((i) => c.unifiedMatches(i, q))
          .slice(0, q.limit + 1),
        stamp: actor.userId,
      };
    });
  }
}
