import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import * as c from '@mehran/api-contracts';
import type { z } from 'zod';
import type {
  Prisma,
  TaskAssignment as Row,
} from '../../../generated/prisma/client.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import {
  SharedKernel,
  SharedAuthority,
  SpacesService,
  CollaborationService,
} from '../../spaces/public/index.js';
import type { SharedRequest } from '../../spaces/public/index.js';
import { SharedTasks } from '../../tasks/public/index.js';
import { SharedGoals } from '../../goals/public/index.js';
import { SharedScheduling } from '../../calendar/public/index.js';
import { SharedWorkNotifications } from '../../notifications/public/index.js';
import { ProjectsService } from './projects.service.js';
import { appendProjectActivity } from './project-activity.js';
import {
  respondToAssignment,
  endAssignment,
} from '../domain/task-assignment.js';
import type { TaskAssignment } from '../domain/task-assignment.js';
const hash = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
const key = (s: string | undefined) => {
  if (!s || !/^[!-~]{1,128}$/.test(s)) throw new BadRequestException();
  return hash(s);
};
const view = (r: Row) =>
  c.TaskAssignmentSchema.strip().parse({
    ...r,
    createdAt: r.createdAt.toISOString(),
    respondedAt: r.respondedAt?.toISOString() ?? null,
    endedAt: r.endedAt?.toISOString() ?? null,
  });
const page = <T extends { id: string }>(rows: T[], limit: number) => ({
  items: rows.slice(0, limit),
  nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
});
function rule<T>(work: () => T) {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('INVALID_'))
      throw new BadRequestException();
    throw new ConflictException();
  }
}
@Injectable()
export class WorkService {
  async unified(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const h = await this.kernel.workHints(actor, q.resourceKind === 'GOAL', {
      limit: 101,
      contextId: q.contextId,
      workspaceId: q.workspaceId,
    });
    if (h.members.length > 100)
      throw new BadRequestException({ code: 'AGGREGATION_QUERY_TOO_BROAD' });
    if (!h.requests.length)
      return this.kernel.personalWork(actor, async () => ({
        items: [],
        stamp: h.stamp,
      }));
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: h.spaceIds },
      h.requests,
      async (tx, a) => {
        const items: c.UnifiedPersonalItem[] = [];
        const projects = await tx.project.findMany({
          where: { scopeId: { in: h.ids } },
          select: { id: true, spaceId: true, scopeId: true, title: true },
        });
        const names = new Map(projects.map((p) => [p.id, p.title]));
        if (q.resourceKind === 'ACTIVITY') {
          const assignments =
            q.relevance === 'ASSIGNED'
              ? await this.ownAssignments(tx, a, h, 'ACCEPTED', undefined, {
                  byTask: true,
                  limit: 2001,
                })
              : undefined;
          if (assignments && assignments.length > 2000)
            throw new BadRequestException({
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
                kind: 'PROJECT',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'ACTIVITY',
                id: r.id,
                title: r.title,
                state: r.kind,
                revision: r.revision,
                displayName: names.get(r.scopeId),
                path: '/api/v1/projects/' + r.scopeId + '/tasks/' + r.taskId,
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
                kind: 'PROJECT',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'MEMBERSHIP',
                id: r.id,
                state: r.state,
                revision: r.revision,
                displayName: names.get(r.scopeId),
                path: '/api/v1/projects/' + r.scopeId + '/access/me',
                startAt: r.joinedAt.toISOString(),
              }),
            );
        } else if (q.resourceKind === 'TASK') {
          const rows = await this.ownAssignments(
            tx,
            a,
            h,
            'ACCEPTED',
            undefined,
            { after: q.after, byTask: true, limit: 2001 },
          );
          if (rows.length > 2000)
            throw new BadRequestException({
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
          if (sources.length > 2000)
            throw new BadRequestException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          for (const s of sources) {
            const r = byId.get(s.task.id)!;
            items.push(
              c.unifiedItem({
                kind: 'PROJECT',
                contextId: r.projectId,
                spaceId: r.spaceId,
                resourceKind: 'TASK',
                id: s.task.id,
                title: s.task.title,
                revision: s.task.revision,
                state: s.task.status,
                displayName: names.get(r.projectId),
                companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                path: '/api/v1/projects/' + r.projectId + '/tasks/' + s.task.id,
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
        } else if (q.resourceKind === 'APPROVAL') {
          const rows = await this.tasks.workflowInbox(
            tx,
            a,
            h.members,
            q.after,
          );
          for (const r of rows)
            items.push(
              c.unifiedItem({
                kind: 'PROJECT',
                contextId: r.scopeId,
                spaceId: r.spaceId,
                resourceKind: 'APPROVAL',
                id: r.id,
                title: r.title,
                revision: r.revision,
                state: r.state,
                actionRequired: r.actionRequired,
                displayName: names.get(r.scopeId),
                companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                path:
                  '/api/v1/projects/' +
                  r.scopeId +
                  '/tasks/' +
                  r.taskId +
                  '/workflow/approvals',
                startAt: r.createdAt.toISOString(),
                endAt: r.expiresAt.toISOString(),
              }),
            );
        } else if (
          q.resourceKind === 'ASSIGNMENT' ||
          q.resourceKind === 'NOTIFICATION'
        ) {
          const notices =
            q.resourceKind === 'NOTIFICATION'
              ? await this.notifications.list(tx, a, h.ids, null, q.after, 2001)
              : [];
          const rows =
            q.resourceKind === 'ASSIGNMENT'
              ? await this.ownAssignments(tx, a, h, 'PENDING', undefined, {
                  after: q.after,
                  byTask: false,
                  limit: 2001,
                })
              : await tx.taskAssignment.findMany({
                  where: { id: { in: notices.map((n) => n.assignmentId) } },
                  take: 2001,
                });
          if (rows.length > 2000)
            throw new BadRequestException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const byTask = new Map(rows.map((r) => [r.taskId, r]));
          const tasks = await this.tasks.project(
            tx,
            a,
            [...byTask.values()].map((r) => ({
              spaceId: r.spaceId,
              scopeId: r.scopeId,
              id: r.taskId,
            })),
            { limit: 2001 },
          );
          const available = new Map(tasks.map((t) => [t.task.id, t.task]));
          const visible = rows.filter((r) => available.has(r.taskId));
          if (q.resourceKind === 'ASSIGNMENT')
            for (const r of visible)
              items.push(
                c.unifiedItem({
                  kind: 'PROJECT',
                  contextId: r.projectId,
                  spaceId: r.spaceId,
                  resourceKind: 'ASSIGNMENT',
                  id: r.id,
                  title: available.get(r.taskId)!.title,
                  revision: r.revision,
                  state: r.decision,
                  displayName: names.get(r.projectId),
                  companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                  path:
                    '/api/v1/projects/' +
                    r.projectId +
                    '/tasks/' +
                    r.taskId +
                    '/assignments/' +
                    r.id,
                  actionRequired: true,
                }),
              );
          else {
            const byId = new Map(visible.map((r) => [r.id, r]));
            for (const n of notices.filter((n) => byId.has(n.assignmentId))) {
              const r = byId.get(n.assignmentId)!;
              items.push(
                c.unifiedItem({
                  kind: 'PROJECT',
                  contextId: r.projectId,
                  spaceId: r.spaceId,
                  resourceKind: 'NOTIFICATION',
                  id: n.id,
                  revision: n.revision,
                  state: n.readAt ? 'READ' : 'UNREAD',
                  displayName: names.get(r.projectId),
                  companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                  path: '/api/v1/me/work/notifications',
                  startAt: n.createdAt,
                }),
              );
            }
          }
        } else if (q.resourceKind === 'GOAL') {
          const links = await tx.projectGoal.findMany({
            where: {
              OR: [
                { scopeId: { in: h.ids } },
                ...h.resources.map((r) => ({
                  spaceId: r.spaceId,
                  scopeId: r.scopeId,
                  goalId: r.id,
                })),
              ],
              ...(q.after ? { goalId: { gt: q.after } } : {}),
            },
            take: 2001,
          });
          if (links.length > 2000)
            throw new BadRequestException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const byId = new Map(links.map((l) => [l.goalId, l]));
          const goals = await this.goals.project(
            tx,
            a,
            links.map((l) => ({
              spaceId: l.spaceId,
              scopeId: l.scopeId,
              id: l.goalId,
            })),
            { limit: 2001, ...(q.after ? { after: q.after } : {}) },
          );
          const periods = await this.goals.periodProjection(
            tx,
            a,
            links.map((l) => ({
              id: l.goalId,
              spaceId: l.spaceId,
              scopeId: l.scopeId,
            })),
          );
          for (const g of goals) {
            const r = byId.get(g.id)!;
            items.push(
              c.unifiedItem({
                kind: 'PROJECT',
                contextId: r.projectId,
                spaceId: r.spaceId,
                resourceKind: 'GOAL',
                id: g.id,
                title: g.title,
                revision: g.revision,
                state: g.status,
                progress: Number(g.manualProgress),
                localDate: periods.get(g.id)?.targetDate,
                timezone: periods.get(g.id)?.timezone,
                displayName: names.get(r.projectId),
                companyId: r.spaceId !== r.scopeId ? r.spaceId : null,
                path: '/api/v1/projects/' + r.projectId + '/goals/' + g.id,
              }),
            );
          }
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
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(CollaborationService)
    private readonly collaboration: CollaborationService,
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(SharedTasks) private readonly tasks: SharedTasks,
    @Inject(SharedGoals) private readonly goals: SharedGoals,
    @Inject(SharedScheduling) private readonly scheduling: SharedScheduling,
    @Inject(SharedWorkNotifications)
    private readonly notifications: SharedWorkNotifications,
  ) {}
  private request(
    spaceId: string,
    capability: SharedRequest['capability'],
    archived = false,
  ): SharedRequest {
    return { spaceId, scopeId: spaceId, capability, allowArchived: archived };
  }
  private async source(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    pid: string,
    taskId: string,
  ) {
    const link = await tx.projectTask.findFirst({
      where: {
        projectId: pid,
        taskId,
        spaceId: a.space(tx, pid),
        scopeId: pid,
      },
    });
    if (!link) throw new NotFoundException();
    return this.tasks.read(tx, a.forScope(tx, link.spaceId, pid), pid, taskId);
  }
  private async row(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    pid: string,
    taskId: string,
    id: string,
  ) {
    const row = await tx.taskAssignment.findFirst({
      where: {
        id,
        projectId: pid,
        taskId,
        spaceId: a.space(tx, pid),
        scopeId: pid,
      },
    });
    if (!row) throw new NotFoundException();
    return row;
  }
  private async command<T>(
    actor: RequestActor,
    pid: string,
    cap: SharedRequest['capability'],
    users: string[],
    action: string,
    target: string,
    work: (
      tx: Prisma.TransactionClient,
      a: SharedAuthority,
      now: Date,
      begin: () => Promise<string>,
    ) => Promise<T>,
  ) {
    await this.projects.hint(pid);
    return this.collaboration.signed(
      actor,
      pid,
      users,
      action,
      target,
      async (tx, now, locked, begin) => {
        const request = this.request(pid, cap);
        const access = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          request,
          locked,
        );
        const read = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          this.request(pid, 'task.read'),
          locked,
        );
        const authority = new SharedAuthority(tx, [access, read], pid);
        try {
          let changed = false;
          const result = await work(tx, authority, now, async () => {
            const id = await begin();
            changed = true;
            return id;
          });
          if (changed) {
            const assignment = await tx.taskAssignment.findFirst({
              where: { id: target, projectId: pid },
            });
            const taskId = assignment?.taskId ?? target;
            await appendProjectActivity(
              tx,
              pid,
              access.actorId,
              action,
              target,
              { kind: 'TASK', id: taskId },
            );
          }
          return result;
        } finally {
          authority.close();
        }
      },
    );
  }
  async create(
    actor: RequestActor,
    pid: string,
    taskId: string,
    sourceRevision: number,
    input: z.infer<typeof c.TaskAssignmentCreateSchema>,
    rawKey: string | undefined,
    replaces?: { id: string; revision: number },
  ) {
    const creationKey = key(rawKey),
      fingerprint = hash({
        pid,
        taskId,
        sourceRevision,
        input,
        replaces: replaces ?? null,
      });
    const recipientUser = await this.kernel.memberUserHint(
      pid,
      input.recipientAccessId,
    );
    return this.command(
      actor,
      pid,
      'assignment.assign',
      recipientUser ? [recipientUser] : [],
      replaces ? 'assignment.reassign' : 'assignment.create',
      input.id,
      async (tx, a, now, begin) => {
        const access = a.require(tx, pid, 'assignment.assign');
        const source = await this.source(tx, a, pid, taskId);
        const previous = await tx.taskAssignment.findFirst({
          where: {
            issuerAccessId: access.accessId,
            issuerGeneration: access.generation,
            creationKey,
          },
        });
        if (previous) {
          if (previous.id !== input.id || previous.fingerprint !== fingerprint)
            throw new ConflictException();
          return view(previous);
        }
        if (source.revision !== sourceRevision) throw new ConflictException();
        const recipient = await this.kernel.assignmentRecipient(
          tx,
          pid,
          input.recipientAccessId,
          input.recipientGeneration,
          recipientUser,
        );
        if (
          (await tx.taskAssignment.count({
            where: {
              spaceId: a.space(tx, pid),
              scopeId: pid,
              taskId,
              endedAt: null,
            },
          })) >= 100
        )
          throw new BadRequestException({ code: 'ASSIGNMENT_SAFETY_LIMIT' });
        if (await tx.taskAssignment.findUnique({ where: { id: input.id } }))
          throw new ConflictException();
        let old: Row | null = null;
        if (replaces) {
          old = await this.row(tx, a, pid, taskId, replaces.id);
          if (old.kind !== input.kind || old.revision !== replaces.revision)
            throw new ConflictException();
        }
        const current = await tx.taskAssignment.findFirst({
          where: {
            spaceId: a.space(tx, pid),
            scopeId: pid,
            taskId,
            endedAt: null,
            OR: [
              { recipientAccessId: input.recipientAccessId },
              ...(input.kind === 'PRIMARY' ? [{ kind: 'PRIMARY' }] : []),
            ],
          },
        });
        if (current?.id !== old?.id && current) throw new ConflictException();
        await this.kernel.featureGrowth(tx, pid, 'task.assignment');
        const auditId = await begin();
        if (old && !old.endedAt) {
          const ended = rule(() =>
            endAssignment(
              old as TaskAssignment,
              old!.revision,
              'REASSIGNED',
              now,
            ),
          );
          await tx.taskAssignment.update({
            where: { id: old.id },
            data: {
              endedAt: ended.endedAt,
              endReason: ended.endReason,
              revision: ended.revision,
            },
          });
          const oldActor = await this.kernel.localActor(
            tx,
            pid,
            old.recipientAccessId,
          );
          if (oldActor)
            await this.notifications.append(tx, a, {
              spaceId: pid,
              assignmentId: old.id,
              recipientActorId: oldActor,
              kind: 'REASSIGNED',
              assignmentRevision: ended.revision,
            });
        }
        const created = await tx.taskAssignment.create({
          data: {
            ...input,
            spaceId: a.space(tx, pid),
            scopeId: pid,
            projectId: pid,
            taskId,
            createdByActorId: access.actorId,
            issuerAccessId: access.accessId,
            issuerGeneration: access.generation,
            creationKey,
            fingerprint,
            selectedTaskRevision: source.revision,
            createdAt: now,
          },
        });
        await this.notifications.append(tx, a, {
          spaceId: pid,
          assignmentId: created.id,
          recipientActorId: recipient.actorId,
          kind: 'ASSIGNED',
          assignmentRevision: 1,
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          pid,
          access.actorId,
          replaces ? 'assignment.reassign' : 'assignment.create',
          created.id,
          auditId,
          { actorId: access.actorId, feature: 'task.assignment', delta: 1 },
        );
        return view(created);
      },
    );
  }
  async reassign(
    actor: RequestActor,
    pid: string,
    taskId: string,
    id: string,
    revision: number,
    input: z.infer<typeof c.TaskAssignmentReassignSchema>,
    rawKey: string | undefined,
  ) {
    const hint = await this.db.client.taskAssignment.findFirst({
      where: { id, projectId: pid, taskId },
    });
    if (!hint) throw new NotFoundException();
    return this.create(
      actor,
      pid,
      taskId,
      input.sourceRevision,
      {
        id: input.id,
        recipientAccessId: input.recipientAccessId,
        recipientGeneration: input.recipientGeneration,
        kind: hint.kind as 'PRIMARY' | 'CONTRIBUTOR',
      },
      rawKey,
      { id, revision },
    );
  }
  async get(actor: RequestActor, pid: string, taskId: string, id: string) {
    await this.projects.hint(pid);
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [pid] },
      [this.request(pid, 'task.read', true)],
      async (tx, a) => {
        const source = await this.source(tx, a, pid, taskId),
          row = await this.row(tx, a, pid, taskId, id);
        if (
          !(await this.kernel.audienceMatches(tx, a, pid, {
            accessId: row.recipientAccessId,
            generation: row.recipientGeneration,
          }))
        ) {
          // A current assignment administrator may inspect its source-scoped history.
          const manager = await this.kernel.assignmentManager(tx, a, pid);
          if (!manager) throw new NotFoundException();
        }
        return {
          assignment: view(row),
          preview: {
            id: source.id,
            spaceId: source.spaceId,
            title: source.title,
            revision: source.revision,
          },
        };
      },
    );
  }
  async list(
    actor: RequestActor,
    pid: string,
    taskId: string,
    q: z.infer<typeof c.ProjectPageQuerySchema>,
  ) {
    await this.projects.hint(pid);
    const r = this.request(pid, 'assignment.assign');
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [pid] },
      [r, this.request(pid, 'task.read')],
      async (tx, a) => {
        await this.source(tx, a, pid, taskId);
        const b = this.kernel.scopeCursor(tx, a, r, 'assignments:' + taskId),
          after = this.kernel.cursorPosition(
            b.context,
            b.stamp,
            actor.userId,
            q.after,
          );
        const rows = await tx.taskAssignment.findMany({
          where: {
            projectId: pid,
            taskId,
            ...(after ? { id: { gt: after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: q.limit + 1,
        });
        return this.kernel.cursorPage(
          b.context,
          b.stamp,
          actor.userId,
          page(rows.map(view), q.limit),
        );
      },
    );
  }
  async respond(
    actor: RequestActor,
    pid: string,
    taskId: string,
    id: string,
    revision: number,
    response:
      { decision: 'ACCEPTED' } | { decision: 'DECLINED'; reason: string },
  ) {
    const cap =
        response.decision === 'ACCEPTED'
          ? 'assignment.accept'
          : 'assignment.decline',
      action =
        response.decision === 'ACCEPTED'
          ? 'assignment.accept'
          : 'assignment.decline';
    return this.command(
      actor,
      pid,
      cap,
      [],
      action,
      id,
      async (tx, a, now, begin) => {
        await this.source(tx, a, pid, taskId);
        const before = await this.row(tx, a, pid, taskId, id),
          access = a.require(tx, pid, cap);
        if (
          !(await this.kernel.audienceMatches(tx, a, pid, {
            accessId: before.recipientAccessId,
            generation: before.recipientGeneration,
          }))
        )
          throw new NotFoundException();
        if (
          before.decision === response.decision &&
          (!before.endedAt || before.endReason === 'DECLINED')
        ) {
          if (
            response.decision === 'DECLINED' &&
            before.declineReason !== response.reason.trim()
          )
            throw new ConflictException();
          return view(before);
        }
        const result = rule(() =>
          respondToAssignment(
            before as TaskAssignment,
            {
              spaceId: before.spaceId,
              scopeId: before.scopeId,
              accessId: before.recipientAccessId,
              generation: before.recipientGeneration,
            },
            revision,
            response,
            now,
          ),
        );
        const auditId = await begin();
        const row = await tx.taskAssignment.update({
          where: { id },
          data: {
            decision: result.decision,
            respondedAt: result.respondedAt,
            declineReason: result.declineReason,
            endedAt: result.endedAt,
            endReason: result.endReason,
            revision: result.revision,
          },
        });
        await this.notifications.append(tx, a, {
          spaceId: pid,
          assignmentId: id,
          recipientActorId: before.createdByActorId,
          assignmentRevision: row.revision,
          kind: response.decision,
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          pid,
          access.actorId,
          action,
          id,
          auditId,
        );
        return view(row);
      },
    );
  }
  async revoke(
    actor: RequestActor,
    pid: string,
    taskId: string,
    id: string,
    revision: number,
  ) {
    return this.command(
      actor,
      pid,
      'assignment.assign',
      [],
      'assignment.revoke',
      id,
      async (tx, a, now, begin) => {
        await this.source(tx, a, pid, taskId);
        const row = await this.row(tx, a, pid, taskId, id),
          access = a.require(tx, pid, 'assignment.assign');
        if (row.endReason === 'REVOKED') return view(row);
        const ended = rule(() =>
          endAssignment(row as TaskAssignment, revision, 'REVOKED', now),
        );
        const auditId = await begin();
        const updated = await tx.taskAssignment.update({
          where: { id },
          data: {
            endedAt: ended.endedAt,
            endReason: ended.endReason,
            revision: ended.revision,
          },
        });
        // A retained local actor reference is enough for the durable inbox event.
        const recipientActor = await this.kernel.localActor(
          tx,
          pid,
          row.recipientAccessId,
        );
        if (recipientActor)
          await this.notifications.append(tx, a, {
            spaceId: pid,
            assignmentId: id,
            recipientActorId: recipientActor,
            assignmentRevision: updated.revision,
            kind: 'REVOKED',
          });
        await this.kernel.offerEffect(
          tx,
          actor,
          pid,
          access.actorId,
          'assignment.revoke',
          id,
          auditId,
        );
        return view(updated);
      },
    );
  }
  async revert(
    actor: RequestActor,
    pid: string,
    taskId: string,
    id: string,
    revision: number,
    raw: string | undefined,
  ) {
    const creationKey = key(raw),
      fingerprint = hash({ id, revision, action: 'REVERT' });
    const hint = await this.db.client.taskAssignment.findUnique({
        where: { id },
      }),
      issuer = hint
        ? await this.kernel.memberUserHint(pid, hint.issuerAccessId)
        : null;
    return this.command(
      actor,
      pid,
      'assignment.accept',
      issuer ? [issuer] : [],
      'assignment.revert',
      id,
      async (tx, a, now, begin) => {
        await this.source(tx, a, pid, taskId);
        const old = await this.row(tx, a, pid, taskId, id);
        if (
          !(await this.kernel.audienceMatches(tx, a, pid, {
            accessId: old.recipientAccessId,
            generation: old.recipientGeneration,
          }))
        )
          throw new NotFoundException();
        const previous = await tx.taskAssignment.findFirst({
          where: {
            spaceId: old.spaceId,
            scopeId: old.scopeId,
            issuerAccessId: old.issuerAccessId,
            issuerGeneration: old.issuerGeneration,
            creationKey,
          },
        });
        if (previous) {
          if (previous.fingerprint !== fingerprint)
            throw new ConflictException();
          return { previous: view(old), current: view(previous) };
        }
        const source = await this.source(tx, a, pid, taskId);
        if (
          old.revision !== revision ||
          old.endedAt ||
          old.decision !== 'ACCEPTED' ||
          !['OPEN', 'IN_PROGRESS'].includes(source.status)
        )
          throw new ConflictException({
            code: 'ASSIGNMENT_WITHDRAWAL_UNAVAILABLE',
          });
        if (!issuer)
          throw new ConflictException({
            code: 'ASSIGNMENT_ISSUER_UNAVAILABLE',
          });
        await this.kernel.toolParticipant(
          tx,
          pid,
          old.issuerAccessId,
          old.issuerGeneration,
          issuer,
          ['task.read', 'assignment.assign'],
        );
        const audit = await begin();
        const ended = await tx.taskAssignment.update({
          where: { id },
          data: {
            endedAt: now,
            endReason: 'REASSIGNED',
            revision: { increment: 1 },
          },
        });
        const next = await tx.taskAssignment.create({
          data: {
            id: randomUUID(),
            spaceId: old.spaceId,
            scopeId: old.scopeId,
            projectId: pid,
            taskId,
            kind: old.kind,
            recipientAccessId: old.recipientAccessId,
            recipientGeneration: old.recipientGeneration,
            createdByActorId: old.createdByActorId,
            issuerAccessId: old.issuerAccessId,
            issuerGeneration: old.issuerGeneration,
            selectedTaskRevision: source.revision,
            creationKey,
            fingerprint,
          },
        });
        await this.notifications.append(tx, a, {
          spaceId: pid,
          assignmentId: id,
          recipientActorId: old.createdByActorId,
          assignmentRevision: ended.revision,
          kind: 'WITHDRAWN',
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          pid,
          a.require(tx, pid, 'assignment.accept').actorId,
          'assignment.revert',
          id,
          audit,
        );
        return { previous: view(ended), current: view(next) };
      },
    );
  }
  async remind(
    actor: RequestActor,
    pid: string,
    taskId: string,
    id: string,
    revision: number,
    raw: string | undefined,
  ) {
    const receiptKey = key(raw);
    const hint = await this.db.client.taskAssignment.findUnique({
      where: { id },
    });
    const recipient = hint
      ? await this.kernel.memberUserHint(pid, hint.recipientAccessId)
      : null;
    return this.command(
      actor,
      pid,
      'assignment.assign',
      recipient ? [recipient] : [],
      'assignment.remind',
      id,
      async (tx, a, now, begin) => {
        const source = await this.source(tx, a, pid, taskId),
          row = await this.row(tx, a, pid, taskId, id),
          me = a.require(tx, pid, 'assignment.assign');
        const target = await this.kernel.localActor(
          tx,
          pid,
          row.recipientAccessId,
        );
        if (!target || target === me.actorId) throw new ForbiddenException();
        if (
          !recipient ||
          !(await this.kernel.visibleWorkMember(
            tx,
            a,
            pid,
            row.recipientAccessId,
            row.recipientGeneration,
          ))
        )
          throw new NotFoundException();
        const r = this.request(pid, 'assignment.assign');
        await this.kernel.receipt(
          tx,
          a,
          r,
          {
            operation: 'project.assignment.remind',
            key: receiptKey,
            fingerprint: hash({ id, revision }),
          },
          async () => {
            if (
              row.revision !== revision ||
              row.endedAt ||
              !['OPEN', 'IN_PROGRESS'].includes(source.status) ||
              !(
                row.decision === 'PENDING' ||
                (row.decision === 'ACCEPTED' &&
                  (await this.tasks.schedule(tx, a, pid, taskId)).dueAt !==
                    null &&
                  new Date(
                    (await this.tasks.schedule(tx, a, pid, taskId)).dueAt!,
                  ) < now)
              )
            )
              throw new ConflictException({ code: 'REMINDER_NOT_APPLICABLE' });
            // Reuse Team's one reminder per UTC date, without inventing a new window.
            if (
              row.remindedAt?.toISOString().slice(0, 10) ===
              now.toISOString().slice(0, 10)
            )
              throw new ConflictException({
                code: 'ASSIGNMENT_REMINDER_COOLDOWN',
              });
            const audit = await begin(),
              updated = await tx.taskAssignment.update({
                where: { id },
                data: { remindedAt: now, revision: { increment: 1 } },
              });
            await this.notifications.append(tx, a, {
              spaceId: pid,
              assignmentId: id,
              recipientActorId: target,
              assignmentRevision: updated.revision,
              kind: 'REMINDER',
            });
            await this.kernel.offerEffect(
              tx,
              actor,
              pid,
              me.actorId,
              'assignment.remind',
              id,
              audit,
            );
            return { id, statusCode: 200 };
          },
        );
        return view(await this.row(tx, a, pid, taskId, id));
      },
    );
  }
  async policy(actor: RequestActor, pid: string) {
    await this.projects.hint(pid);
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [pid] },
      [this.request(pid, 'task.read')],
      (tx, a) => this.kernel.assignmentPolicy(tx, a, pid),
    );
  }
  async schedule(
    actor: RequestActor,
    pid: string,
    taskId: string,
    input?: {
      revision: number;
      value: z.infer<typeof c.SharedTaskScheduleInputSchema>;
    },
  ) {
    await this.projects.hint(pid);
    const r = this.request(pid, input ? 'task.update' : 'task.read', !input);
    r.resource = { kind: 'TASK', id: taskId };
    const read: SharedRequest = {
      spaceId: pid,
      scopeId: pid,
      capability: 'task.read',
      resource: { kind: 'TASK', id: taskId },
      allowArchived: !input,
    };
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [pid] },
      input ? [r, read] : [r],
      async (tx, a) => {
        if (
          !(await tx.projectTask.findFirst({
            where: { taskId, projectId: pid },
          }))
        )
          throw new NotFoundException();
        const value = await this.tasks.schedule(tx, a, pid, taskId, input);
        if (input)
          await this.kernel.offerEffect(
            tx,
            actor,
            pid,
            a.require(tx, pid, 'task.update', { kind: 'TASK', id: taskId })
              .actorId,
            'task.schedule',
            taskId,
            randomUUID(),
          );
        if (input)
          await appendProjectActivity(
            tx,
            pid,
            a.require(tx, pid, 'task.update', { kind: 'TASK', id: taskId })
              .actorId,
            'task.schedule',
            taskId,
            { kind: 'TASK', id: taskId },
          );
        return value;
      },
    );
  }
  private async projection<T>(
    actor: RequestActor,
    kind: string,
    q: object & { after?: string | undefined },
    goals: boolean,
    work: (
      tx: Prisma.TransactionClient,
      a: SharedAuthority,
      hints: Awaited<ReturnType<SharedKernel['workHints']>>,
      after: string | undefined,
    ) => Promise<{ items: T[]; nextCursor: string | null }>,
  ) {
    const hints = await this.kernel.workHints(actor, goals),
      { after: _cursor, ...filter } = q,
      context = 'work:' + kind + ':' + hash(filter).slice(0, 24);
    const after = this.kernel.cursorPosition(
      context,
      hints.stamp,
      actor.userId,
      q.after,
    );
    if (!hints.requests.length)
      return this.kernel.personalWork(actor, async () => ({
        items: [] as T[],
        nextCursor: null,
      }));
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: hints.spaceIds },
      hints.requests,
      async (tx, a) => {
        for (const r of hints.requests) {
          const access = a.require(
              tx,
              r.spaceId,
              r.capability,
              r.resource,
              r.scopeId,
            ),
            member = hints.members.find((m) => m.id === r.scopeId),
            resource = hints.resources.find(
              (s) =>
                s.spaceId === r.spaceId &&
                s.scopeId === r.scopeId &&
                s.id === r.resource?.id,
            );
          if (
            String(access.authorizationVersion) !==
              (member?.version ?? resource?.version) ||
            (member && access.generation !== member.generation)
          )
            throw new ConflictException({ code: 'CURSOR_AUTHORITY_CHANGED' });
        }
        return this.kernel.cursorPage(
          context,
          hints.stamp,
          actor.userId,
          await work(tx, a, hints, after),
        );
      },
    );
  }
  private async ownAssignments(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    hints: Awaited<ReturnType<SharedKernel['workHints']>>,
    decision?: string,
    projectId?: string,
    bound?: { after?: string | undefined; byTask: boolean; limit: number },
  ) {
    const targets = await Promise.all(
      hints.members.map(async (m) => ({
        spaceId: m.spaceId,
        scopeId: m.id,
        OR: (await this.kernel.historicalAudience(tx, a, m.id)).map((pair) => ({
          recipientAccessId: pair.accessId,
          recipientGeneration: pair.generation,
        })),
      })),
    );
    return tx.taskAssignment.findMany({
      where: {
        OR: targets,
        ...(bound?.after
          ? bound.byTask
            ? { taskId: { gt: bound.after } }
            : { id: { gt: bound.after } }
          : {}),
        ...(decision ? { decision, endedAt: null } : {}),
        ...(projectId ? { projectId } : {}),
      },
      orderBy: bound && !bound.byTask ? { id: 'asc' } : { taskId: 'asc' },
      ...(bound ? { take: bound.limit } : {}),
    });
  }
  async pending(
    actor: RequestActor,
    q: z.infer<typeof c.ProjectPageQuerySchema>,
  ) {
    return this.projection(
      actor,
      'pending',
      q,
      false,
      async (tx, a, h, after) => {
        const rows = await this.ownAssignments(tx, a, h, 'PENDING'),
          items = [];
        for (const row of rows
          .filter((r) => !after || r.id > after)
          .sort((x, y) => x.id.localeCompare(y.id))) {
          try {
            const source = await this.source(tx, a, row.projectId, row.taskId);
            items.push({
              id: row.id,
              assignment: view(row),
              preview: {
                id: source.id,
                spaceId: source.spaceId,
                title: source.title,
                revision: source.revision,
              },
            });
          } catch (e) {
            if (!(e instanceof NotFoundException)) throw e;
          }
          if (items.length > q.limit) break;
        }
        const result = page(items, q.limit);
        return {
          items: result.items.map(({ id: _id, ...v }) => v),
          nextCursor: result.nextCursor,
        };
      },
    );
  }
  async taskProjection(
    actor: RequestActor,
    q: z.infer<typeof c.WorkTaskQuerySchema>,
  ) {
    return this.projection(
      actor,
      'tasks',
      q,
      false,
      async (tx, a, h, after) => {
        const rows = await this.ownAssignments(
            tx,
            a,
            h,
            'ACCEPTED',
            q.projectId,
          ),
          byTask = new Map(rows.map((r) => [r.taskId, r]));
        const sources = await this.tasks.project(
          tx,
          a,
          [...byTask.values()].map((r) => ({
            spaceId: r.spaceId,
            scopeId: r.scopeId,
            id: r.taskId,
          })),
          {
            limit: q.limit + 1,
            ...(after ? { after } : {}),
            ...(q.status ? { status: q.status } : {}),
          },
        );
        return page(
          sources.map((s) => ({
            id: s.task.id,
            projectId: byTask.get(s.task.id)!.projectId,
            ...s,
            assignment: view(byTask.get(s.task.id)!),
          })),
          q.limit,
        );
      },
    );
  }
  async goalProjection(
    actor: RequestActor,
    q: z.infer<typeof c.WorkGoalQuerySchema>,
  ) {
    return this.projection(actor, 'goals', q, true, async (tx, a, h, after) => {
      const links = await tx.projectGoal.findMany({
        where: {
          OR: [
            { scopeId: { in: h.ids } },
            ...h.resources.map((r) => ({
              spaceId: r.spaceId,
              scopeId: r.scopeId,
              goalId: r.id,
            })),
          ],
          ...(q.projectId ? { projectId: q.projectId } : {}),
        },
      });
      const byId = new Map(links.map((l) => [l.goalId, l])),
        goals = await this.goals.project(
          tx,
          a,
          links.map((l) => ({
            spaceId: l.spaceId,
            scopeId: l.scopeId,
            id: l.goalId,
          })),
          {
            limit: q.limit + 1,
            ...(after ? { after } : {}),
            ...(q.status ? { status: q.status } : {}),
          },
        );
      return page(
        goals.map((goal) => ({
          id: goal.id,
          projectId: byId.get(goal.id)!.projectId,
          goal,
        })),
        q.limit,
      );
    });
  }
  async overlays(
    actor: RequestActor,
    q: z.infer<typeof c.WorkOverlayQuerySchema>,
  ) {
    return this.projection(
      actor,
      'overlays',
      q,
      false,
      async (tx, a, h, after) => {
        const assignments = (
          await this.ownAssignments(tx, a, h, 'ACCEPTED')
        ).filter((r) => !q.projectIds || q.projectIds.includes(r.projectId));
        const byId = new Map(assignments.map((r) => [r.taskId, r]));
        const sources = await this.tasks.project(
          tx,
          a,
          assignments.map((r) => ({
            spaceId: r.spaceId,
            scopeId: r.scopeId,
            id: r.taskId,
          })),
          {
            limit: q.limit + 1,
            ...(after ? { after } : {}),
            range: { from: q.from, to: q.to, timezone: q.timezone },
          },
        );
        const items = [];
        const format = new Intl.DateTimeFormat('en-CA', {
          timeZone: q.timezone,
          calendar: 'iso8601',
          numberingSystem: 'latn',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        });
        for (const s of sources) {
          const instant = s.schedule.plannedStartAt ?? s.schedule.dueAt;
          const parts = instant
            ? Object.fromEntries(
                format
                  .formatToParts(new Date(instant))
                  .map((p) => [p.type, p.value]),
              )
            : null;
          const date = instant
            ? `${parts!.year}-${parts!.month}-${parts!.day}`
            : s.schedule.scheduledDate;
          if (!date || date < q.from || date >= q.to) continue;
          items.push({
            id: s.task.id,
            projectId: byId.get(s.task.id)!.projectId,
            spaceId: s.task.spaceId,
            sourceRevision: s.task.revision,
            title: s.task.title,
            kind: instant ? ('TIMED' as const) : ('ALL_DAY' as const),
            date,
            startAt: instant,
            endAt: instant ? s.schedule.dueAt : null,
          });
          if (items.length > q.limit) break;
        }
        return page(items, q.limit);
      },
    );
  }
  async inbox(
    actor: RequestActor,
    q: z.infer<typeof c.ProjectPageQuerySchema>,
  ) {
    return this.projection(
      actor,
      'notifications',
      q,
      false,
      async (tx, a, h, after) => {
        const assignments = await tx.taskAssignment.findMany({
            where: { spaceId: { in: h.ids } },
          }),
          visible = [];
        for (const row of assignments) {
          try {
            await this.source(tx, a, row.projectId, row.taskId);
            visible.push(row.id);
          } catch (e) {
            if (!(e instanceof NotFoundException)) throw e;
          }
        }
        return page(
          await this.notifications.list(
            tx,
            a,
            h.ids,
            visible,
            after,
            q.limit + 1,
          ),
          q.limit,
        );
      },
    );
  }
  async markNotification(
    actor: RequestActor,
    pid: string,
    id: string,
    revision: number,
  ) {
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [pid] },
      [this.request(pid, 'task.read')],
      async (tx, a) => {
        const notice = await this.notifications.read(tx, a, pid, id, revision);
        const row = await tx.taskAssignment.findFirst({
          where: {
            id: notice.assignmentId,
            spaceId: a.space(tx, pid),
            scopeId: pid,
          },
        });
        if (!row) throw new NotFoundException();
        await this.source(tx, a, row.projectId, row.taskId);
        return notice;
      },
    );
  }
  async block(
    actor: RequestActor,
    id: string,
    change?: {
      revision: number;
      value: z.infer<typeof c.SharedTaskBlockInputSchema> | null;
    },
  ) {
    const scope = await this.spaces.authorizePersonal(actor);
    if (change?.value) {
      const input = change.value,
        location = await this.tasks.hint(input.taskId, input.spaceId),
        r: SharedRequest = {
          spaceId: input.spaceId,
          scopeId: location.scopeId,
          capability: 'task.read',
          resource: { kind: 'TASK', id: input.taskId },
        };
      return this.kernel.run(
        actor,
        { userIds: [], spaceIds: [input.spaceId] },
        [r],
        async (tx, a) => {
          const current = await this.tasks.location(
            tx,
            input.taskId,
            input.spaceId,
          );
          if (current.scopeId !== r.scopeId) throw new NotFoundException();
          const source = await this.tasks.read(tx, a, r.scopeId, input.taskId);
          if (source.revision !== input.sourceRevision)
            throw new ConflictException();
          const row = await this.scheduling.change(
            tx,
            scope,
            id,
            change.revision,
            input,
          );
          return { ...row, source, availability: 'AVAILABLE' as const };
        },
      );
    }
    const row = await this.kernel.personalWork(actor, (tx) =>
      change
        ? this.scheduling.change(tx, scope, id, change.revision, null)
        : this.scheduling.read(tx, scope, id),
    );
    if (!row.link)
      return { ...row, source: null, availability: 'UNLINKED' as const };
    try {
      const location = await this.tasks.hint(row.link.taskId, row.link.spaceId);
      const r: SharedRequest = {
        spaceId: row.link.spaceId,
        scopeId: location.scopeId,
        capability: 'task.read',
        resource: { kind: 'TASK', id: row.link.taskId },
        allowArchived: true,
      };
      const source = await this.kernel.run(
        actor,
        { userIds: [], spaceIds: [r.spaceId] },
        [r],
        (tx, a) => this.tasks.read(tx, a, r.scopeId, row.link!.taskId),
      );
      return { ...row, source, availability: 'AVAILABLE' as const };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException
      )
        return { ...row, source: null, availability: 'UNAVAILABLE' as const };
      throw error;
    }
  }
}
