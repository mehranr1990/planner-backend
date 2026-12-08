import { CompanyResourceRequestsService } from './company-resource-requests.service.js';
import { CompanyRoomsService } from './company-rooms.service.js';
import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { CompanyStaffContext } from './company-staff.context.js';
import { CompanyFinancialApprovalsService } from './company-financial-approvals.service.js';

@Injectable()
export class CompanyPersonalAggregation {
  constructor(
    @Inject(CompanyRoomsService) private readonly rooms: CompanyRoomsService,
    @Inject(CompanyResourceRequestsService)
    private readonly resourceRequests: CompanyResourceRequestsService,
    @Inject(CompanyStaffContext) private readonly op: CompanyStaffContext,
    @Inject(CompanyFinancialApprovalsService)
    private readonly approvals: CompanyFinancialApprovalsService,
  ) {}
  async calendar(
    actor: RequestActor,
    q: c.UnifiedCalendarQuery & { timezone: string },
  ) {
    const h = await this.op.access.kernel.readableContextHints(
      actor,
      'COMPANY',
      { limit: 26, workspaceId: q.workspaceId },
    );
    if (h.members.length > 25)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const items: c.UnifiedCalendarItem[] = [];
    for (const m of h.members)
      for (const id of await this.op.personalContexts(actor, m.spaceId)) {
        if (q.contextId && id !== q.contextId) continue;
        items.push(
          ...(await this.rooms.unifiedCalendar(actor, m.spaceId, id, q)),
        );
        if (items.length > 5000)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
      }
    return items;
  }
  async read(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const h = await this.op.access.kernel.readableContextHints(
      actor,
      'COMPANY',
      { limit: 26, workspaceId: q.workspaceId },
    );
    if (h.members.length > 25)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const items: c.UnifiedPersonalItem[] = [];
    for (const m of h.members)
      for (const contextId of await this.op.personalContexts(
        actor,
        m.spaceId,
      )) {
        if (q.contextId && q.contextId !== contextId) continue;
        const path =
          '/api/v1/companies/' + m.spaceId + '/contexts/' + contextId;
        if (q.resourceKind === 'APPROVAL') {
          if (!q.resourceType || q.resourceType === 'COMPANY_RESOURCE_REQUEST')
            for (const r of await this.resourceRequests.unifiedReferences(
              actor,
              m.spaceId,
              contextId,
              q.after,
            ))
              items.push(
                c.unifiedItem({
                  kind: 'COMPANY',
                  contextId,
                  spaceId: m.spaceId,
                  resourceKind: 'APPROVAL',
                  resourceType: 'COMPANY_RESOURCE_REQUEST',
                  id: r.id,
                  state: r.state,
                  revision: r.revision,
                  actionRequired: r.actionRequired,
                  path: path + '/resource-requests/' + r.id,
                  startAt: r.createdAt,
                }),
              );
          if (
            !q.resourceType ||
            q.resourceType === 'COMPANY_FINANCIAL_APPROVAL'
          )
            for (const r of await this.approvals.unifiedReferences(
              actor,
              m.spaceId,
              contextId,
              q.after,
            ))
              items.push(
                c.unifiedItem({
                  kind: 'COMPANY',
                  contextId,
                  spaceId: m.spaceId,
                  resourceKind: 'APPROVAL',
                  id: r.id,
                  state: r.state,
                  revision: r.revision,
                  actionRequired: r.actionRequired,
                  path: path + '/finance/approvals/' + r.id,
                  startAt: r.createdAt,
                }),
              );
        } else
          await this.op.read(actor, m.spaceId, contextId, async (s) => {
            if (q.resourceKind === 'ASSIGNMENT') {
              const rows = await s.tx.companyResourceAllocation.findMany({
                where: {
                  spaceId: s.spaceId,
                  scopeId: s.scopeId,
                  memberAccessId: s.me.accessId,
                  memberGeneration: s.me.generation,
                  state: { in: ['ALLOCATED', 'RETURNED'] },
                  ...(q.after ? { id: { gt: q.after } } : {}),
                },
                orderBy: { id: 'asc' },
                take: 2001,
              });
              if (rows.length > 2000)
                throw new PayloadTooLargeException({
                  code: 'AGGREGATION_QUERY_TOO_BROAD',
                });
              const names = new Map(
                (
                  await s.tx.companyResource.findMany({
                    where: {
                      spaceId: s.spaceId,
                      scopeId: s.scopeId,
                      id: { in: rows.map((r) => r.resourceId) },
                    },
                    select: { id: true, title: true },
                  })
                ).map((r) => [r.id, r.title]),
              );
              for (const r of rows)
                items.push(
                  c.unifiedItem({
                    kind: 'COMPANY',
                    contextId,
                    spaceId: s.spaceId,
                    resourceKind: 'ASSIGNMENT',
                    id: r.id,
                    title: names.get(r.resourceId),
                    state: r.state,
                    revision: r.revision,
                    path: path + '/allocations/' + r.id,
                    startAt: r.startAt.toISOString(),
                    endAt: r.endAt.toISOString(),
                  }),
                );
            } else if (q.resourceKind === 'MEMBERSHIP') {
              const r = await s.tx.contextAccess.findUniqueOrThrow({
                where: { id: s.me.accessId },
              });
              items.push(
                c.unifiedItem({
                  kind: 'COMPANY',
                  contextId,
                  spaceId: m.spaceId,
                  resourceKind: 'MEMBERSHIP',
                  id: r.id,
                  state: r.state,
                  revision: r.revision,
                  path: path + '/access/me',
                  startAt: r.joinedAt.toISOString(),
                }),
              );
            } else {
              const rows = await s.tx.companyNotification.findMany({
                where: {
                  spaceId: s.spaceId,
                  scopeId: s.scopeId,
                  recipientAccessId: s.me.accessId,
                  recipientGeneration: s.me.generation,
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
                    kind: 'COMPANY',
                    contextId,
                    spaceId: m.spaceId,
                    resourceKind: 'NOTIFICATION',
                    id: r.id,
                    title: r.kind,
                    state: r.readAt ? 'READ' : 'UNREAD',
                    path: path + '/notifications',
                    startAt: r.createdAt.toISOString(),
                  }),
                );
            }
          });
      }
    return {
      items: items
        .filter((i) => c.unifiedMatches(i, q))
        .sort(c.unifiedOrder)
        .slice(0, q.limit + 1),
      stamp: h.stamp,
    };
  }
}
