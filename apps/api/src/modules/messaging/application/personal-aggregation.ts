import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { MessagingService } from './messaging.service.js';
import { AdvancedMessagingService } from './advanced-messaging.service.js';
import { MessageMediaService } from './message-media.service.js';
import { MessageNotices } from './message-notices.service.js';

@Injectable()
export class MessagingPersonalAggregation {
  constructor(
    @Inject(MessagingService) private readonly base: MessagingService,
    @Inject(AdvancedMessagingService)
    private readonly advanced: AdvancedMessagingService,
    @Inject(MessageMediaService) private readonly media: MessageMediaService,
    @Inject(MessageNotices) private readonly notices: MessageNotices,
  ) {}
  async read(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    if (q.resourceKind === 'NOTIFICATION')
      return this.notices.unified(actor, q);
    const items: c.UnifiedPersonalItem[] = [];
    if (!q.resourceType || q.resourceType === 'CONVERSATION')
      items.push(...(await this.base.unified(actor, q)).items);
    if (!q.resourceType || q.resourceType === 'MESSAGE_ENTRY') {
      // Parent discovery must not inherit message UUID, lifecycle or date filters.
      const {
        after: _after,
        position: _position,
        resourceType: _type,
        status: _status,
        actionRequired: _action,
        from: _from,
        to: _to,
        dateKind: _date,
        ...parent
      } = q;
      const conversations = await this.base.unified(actor, {
        ...parent,
        limit: 200,
      });
      if (conversations.items.length > 25)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      for (const origin of conversations.items)
        await this.advanced.run(
          actor,
          origin.id,
          'messaging.mentions.read',
          async (s, m) => {
            const rows = await s.tx.messageEntry.findMany({
              where: {
                conversationId: origin.id,
                sequence: { gt: m.historyAfter },
                deletedAt: null,
                MessageHidden_message: { none: { memberId: m.id } },
                MessageMention_message: {
                  some: { memberId: m.id, generation: m.generation },
                },
                ...(q.after ? { id: { gt: q.after } } : {}),
              },
              orderBy: { id: 'asc' },
              take: 2001,
            });
            if (rows.length > 2000)
              throw new PayloadTooLargeException({
                code: 'AGGREGATION_QUERY_TOO_BROAD',
              });
            const states = await this.media.referenceStates(s, m, rows);
            for (const row of rows) {
              const state = states.get(row.id)!;
              if (state === 'HIDDEN' || state === 'DELETED') continue;
              const item = c.unifiedItem({
                kind: origin.source.kind,
                contextId: origin.source.contextId,
                spaceId: origin.source.spaceId,
                displayName: origin.source.displayName,
                parentContextId: origin.source.parentContextId,
                projectId: origin.source.projectId,
                teamId: origin.source.teamId,
                companyId: origin.source.companyId,
                socialGroupId: origin.source.socialGroupId,
                resourceKind: 'COMMUNICATION',
                resourceType: 'MESSAGE_ENTRY',
                id: row.id,
                state,
                revision: row.revision,
                startAt: row.createdAt.toISOString(),
                communicationReference: {
                  conversationId: origin.id,
                  messageId: row.id,
                  sequence: String(row.sequence),
                },
                path:
                  '/api/v1/conversations/' +
                  origin.id +
                  '/media-messages/' +
                  row.id,
              });
              if (c.unifiedMatches(item, q)) items.push(item);
            }
          },
        );
    }
    return {
      items: items.sort(c.unifiedOrder).slice(0, q.limit + 1),
      stamp: actor.userId,
    };
  }
}
