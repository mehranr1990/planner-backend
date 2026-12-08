import { TeamCareService } from '../application/team-care.service.js';
import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { SharedKernel } from '../../spaces/public/index.js';
import { SharedTasks } from '../../tasks/public/index.js';
import { SharedGoals } from '../../goals/public/index.js';
@Injectable()
export class TeamPersonalAggregation {
  constructor(
    @Inject(TeamCareService) private readonly care: TeamCareService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(SharedTasks) private readonly tasks: SharedTasks,
    @Inject(SharedGoals) private readonly goals: SharedGoals,
  ) {}
  async read(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const h = await this.kernel.readableContextHints(actor, 'TEAM', {
      limit: 101,
      contextId: q.contextId,
      workspaceId: q.workspaceId,
    });
    if (h.members.length > 100)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    if (q.resourceKind === 'APPROVAL') {
      const items: c.UnifiedPersonalItem[] = [];
      for (const m of h.members)
        items.push(...(await this.care.unifiedReferences(actor, m.id, q)));
      return {
        items: items.sort(c.unifiedOrder).slice(0, q.limit + 1),
        stamp: h.stamp,
      };
    }
    if (!h.members.length)
      return this.kernel.personalWork(actor, async () => ({
        items: [],
        stamp: h.stamp,
      }));
    const requests = h.members.map((m) => ({
      spaceId: m.spaceId,
      scopeId: m.id,
      capability: 'task.read' as const,
      allowArchived: true,
    }));
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: requests.map((r) => r.spaceId) },
      requests,
      async (tx, a) => {
        const names = new Map(
          (
            await tx.team.findMany({
              where: { scopeId: { in: h.ids } },
              select: { scopeId: true, title: true },
            })
          ).map((t) => [t.scopeId, t.title]),
        );
        const items: c.UnifiedPersonalItem[] = [];
        if (q.resourceKind === 'ACTIVITY') {
          const assignments =
            q.relevance === 'ASSIGNED'
              ? await tx.teamTaskAssignment.findMany({
                  where: {
                    OR: h.members.map((m) => ({
                      spaceId: m.spaceId,
                      scopeId: m.id,
                      assigneeAccessId: m.accessId,
                      assigneeGeneration: m.generation,
                    })),
                    state: 'ACCEPTED',
                  },
                  select: { taskId: true },
                  take: 2001,
                })
              : undefined;
          if (assignments && assignments.length > 2000)
            throw new PayloadTooLargeException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const rows = await this.tasks.activityProjection(
            tx,
            a,
            h.members.map((m) => ({ spaceId: m.spaceId, scopeId: m.id })),
            q,
            assignments?.map((r) => r.taskId),
          );
          for (const r of rows)
            items.push(
              c.unifiedItem({
                kind: 'TEAM',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'ACTIVITY',
                id: r.id,
                title: r.title,
                state: r.kind,
                revision: r.revision,
                displayName: names.get(r.scopeId),
                path: '/api/v1/teams/' + r.scopeId + '/tasks/' + r.taskId,
                startAt: r.createdAt.toISOString(),
              }),
            );
        } else if (q.resourceKind === 'MEMBERSHIP') {
          const rows = await tx.contextAccess.findMany({
            where: { id: { in: h.members.map((m) => m.accessId) } },
            take: 101,
          });
          for (const r of rows)
            items.push(
              c.unifiedItem({
                kind: 'TEAM',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'MEMBERSHIP',
                id: r.id,
                state: r.state,
                revision: r.revision,
                displayName: names.get(r.scopeId),
                path: '/api/v1/teams/' + r.scopeId + '/access/me',
                startAt: r.joinedAt.toISOString(),
              }),
            );
        } else if (q.resourceKind === 'TASK') {
          const rows = await tx.teamTaskAssignment.findMany({
            where: {
              OR: h.members.map((m) => ({
                spaceId: m.spaceId,
                scopeId: m.id,
                assigneeAccessId: m.accessId,
                assigneeGeneration: m.generation,
              })),
              state: 'ACCEPTED',
              ...(q.after ? { taskId: { gt: q.after } } : {}),
            },
            take: 2001,
          });
          if (rows.length > 2000)
            throw new PayloadTooLargeException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const byId = new Map(rows.map((r) => [r.taskId, r]));
          const sources = await this.tasks.project(
            tx,
            a,
            [...byId.values()].map((r) => ({
              spaceId: r.spaceId,
              scopeId: r.scopeId,
              id: r.taskId,
            })),
            { limit: 2001, ...(q.after ? { after: q.after } : {}) },
          );
          for (const s of sources) {
            const r = byId.get(s.task.id)!;
            items.push(
              c.unifiedItem({
                kind: 'TEAM',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'TASK',
                id: s.task.id,
                title: s.task.title,
                revision: s.task.revision,
                state: s.task.status,
                displayName: names.get(r.scopeId),
                companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                path: '/api/v1/teams/' + r.scopeId + '/tasks/' + s.task.id,
                taskDates: {
                  plannedStartAt: s.schedule.plannedStartAt,
                  dueAt: s.schedule.dueAt,
                  scheduledDate: s.schedule.scheduledDate,
                },
                estimatedMinutes: s.task.estimatedMinutes,
                dateKind: s.schedule.plannedStartAt
                  ? 'PLANNED'
                  : s.schedule.scheduledDate
                    ? 'SCHEDULED_DATE'
                    : s.schedule.dueAt
                      ? 'DUE'
                      : null,
                localDate: s.schedule.scheduledDate,
                startAt: s.schedule.plannedStartAt ?? s.schedule.dueAt,
              }),
            );
          }
        } else if (q.resourceKind === 'NOTIFICATION') {
          const rows = await tx.teamNotification.findMany({
            where: {
              OR: h.members.map((m) => ({
                spaceId: m.spaceId,
                scopeId: m.id,
                recipientAccessId: m.accessId,
                recipientGeneration: m.generation,
              })),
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
                kind: 'TEAM',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'NOTIFICATION',
                id: r.id,
                state: r.readAt ? 'READ' : 'UNREAD',
                displayName: names.get(r.scopeId),
                companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                path: '/api/v1/teams/' + r.scopeId + '/notifications',
                startAt: r.createdAt.toISOString(),
              }),
            );
        } else if (q.resourceKind === 'ASSIGNMENT') {
          const rows = await tx.teamTaskAssignment.findMany({
            where: {
              OR: h.members.map((m) => ({
                spaceId: m.spaceId,
                scopeId: m.id,
                assigneeAccessId: m.accessId,
                assigneeGeneration: m.generation,
              })),
              state: 'PENDING',
              ...(q.after ? { id: { gt: q.after } } : {}),
            },
            orderBy: { id: 'asc' },
            take: 2001,
          });
          if (rows.length > 2000)
            throw new PayloadTooLargeException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const tasks = await this.tasks.project(
            tx,
            a,
            rows.map((r) => ({
              spaceId: r.spaceId,
              scopeId: r.scopeId,
              id: r.taskId,
            })),
            { limit: 2001 },
          );
          const titles = new Map(tasks.map((t) => [t.task.id, t.task.title]));
          for (const r of rows)
            if (titles.has(r.taskId))
              items.push(
                c.unifiedItem({
                  kind: 'TEAM',
                  contextId: r.scopeId,
                  spaceId: r.spaceId,
                  resourceKind: 'ASSIGNMENT',
                  id: r.id,
                  state: r.state,
                  revision: r.revision,
                  title: titles.get(r.taskId),
                  displayName: names.get(r.scopeId),
                  companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                  path: '/api/v1/teams/' + r.scopeId + '/assignments',
                  actionRequired: true,
                }),
              );
        } else if (q.resourceKind === 'GOAL') {
          const goals = await this.goals.scopeProjection(
            tx,
            a,
            h.members.map((m) => ({ spaceId: m.spaceId, scopeId: m.id })),
            q.after,
          );
          for (const {
            goal: g,
            spaceId,
            scopeId,
            targetDate,
            timezone,
          } of goals)
            items.push(
              c.unifiedItem({
                kind: 'TEAM',
                contextId: scopeId,
                spaceId,
                resourceKind: 'GOAL',
                id: g.id,
                title: g.title,
                revision: g.revision,
                state: g.status,
                progress: Number(g.manualProgress),
                displayName: names.get(scopeId),
                companyId: spaceId !== scopeId ? spaceId : null,
                path: '/api/v1/teams/' + scopeId + '/goals/' + g.id,
                localDate: targetDate,
                timezone,
              }),
            );
        }
        const lineage = await this.kernel.aggregationLineage(
          tx,
          a,
          h.members.map((m) => ({ spaceId: m.spaceId, scopeId: m.id })),
        );
        for (const i of items) {
          const l = lineage.get(i.source.contextId);
          if (l) Object.assign(i.source, l);
        }
        return {
          items: items
            .filter((i) => c.unifiedMatches(i, q))
            .sort((x, y) => x.id.localeCompare(y.id))
            .slice(0, q.limit + 1),
          stamp: h.stamp,
        };
      },
    );
  }
}
