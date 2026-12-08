import { SharedTasks } from '../../tasks/public/index.js';
import {
  Injectable,
  Inject,
  NotFoundException,
  ConflictException,
  BadRequestException,
  PayloadTooLargeException,
} from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { z } from 'zod';
import type { Prisma, Goal } from '../../../generated/prisma/client.js';
import { SharedAuthority } from '../../spaces/public/index.js';
import { SharedGoals } from '../public/shared-goals.js';
import { calculate } from '../domain/progress.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
const view = (row: Goal) =>
  c.SharedGoalSchema.strip().parse({
    ...row,
    manualProgress: row.manualProgress.toString(),
  });
@Injectable()
export class SharedGoalsRepository extends SharedGoals {
  constructor(
    @Inject(SharedTasks) private readonly tasks: SharedTasks,
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {
    super();
  }
  async scopeProjection(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopes: { spaceId: string; scopeId: string }[],
    after?: string,
  ) {
    for (const s of scopes)
      a.require(tx, s.spaceId, 'task.read', undefined, s.scopeId);
    if (!scopes.length) return [];
    const rows = await tx.goal.findMany({
      where: { OR: scopes, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' },
      take: 2001,
    });
    if (rows.length > 2000)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    return rows.map((r) => ({
      goal: view(r),
      spaceId: r.spaceId,
      scopeId: r.scopeId!,
      targetDate: r.targetDate?.toISOString().slice(0, 10) ?? null,
      timezone: r.timezone,
    }));
  }
  async periodProjection(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    sources: { spaceId: string; scopeId: string; id: string }[],
  ) {
    for (const s of sources)
      a.require(
        tx,
        s.spaceId,
        'task.read',
        { kind: 'GOAL', id: s.id },
        s.scopeId,
      );
    if (!sources.length) return new Map();
    const rows = await tx.goal.findMany({
      where: { OR: sources },
      select: { id: true, targetDate: true, timezone: true },
      take: 2001,
    });
    if (rows.length > 2000)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    return new Map(
      rows.map((r) => [
        r.id,
        {
          targetDate: r.targetDate?.toISOString().slice(0, 10) ?? null,
          timezone: r.timezone,
        },
      ]),
    );
  }
  hint(id: string, spaceId: string) {
    return this.location(this.db.client, id, spaceId);
  }
  async location(tx: Prisma.TransactionClient, id: string, spaceId: string) {
    const row = await tx.goal.findFirst({
      where: { id, spaceId, scopeId: { not: null } },
      select: { spaceId: true, scopeId: true },
    });
    if (!row?.scopeId) throw new NotFoundException();
    return { spaceId: row.spaceId, scopeId: row.scopeId };
  }
  async scopeCount(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    a.require(tx, spaceId, 'task.read');
    return tx.goal.count({
      where: { spaceId: a.space(tx, spaceId), scopeId: a.scope(tx, spaceId) },
    });
  }
  async project(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    sources: { spaceId: string; scopeId?: string; id: string }[],
    q: {
      after?: string;
      limit: number;
      status?: z.infer<typeof c.SharedGoalSchema>['status'];
    },
  ) {
    for (const s of sources)
      a.require(
        tx,
        s.spaceId,
        'task.read',
        { kind: 'GOAL', id: s.id },
        s.scopeId ?? s.spaceId,
      );
    if (!sources.length) return [];
    return (
      await tx.goal.findMany({
        where: {
          OR: sources.map((s) => ({
            id: s.id,
            spaceId: s.spaceId,
            scopeId: s.scopeId ?? s.spaceId,
          })),
          ...(q.after ? { id: { gt: q.after } } : {}),
          ...(q.status ? { status: q.status } : {}),
        },
        orderBy: { id: 'asc' },
        take: q.limit,
      })
    ).map(view);
  }
  async read(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    id: string,
  ) {
    a.require(tx, space, 'task.read', { kind: 'GOAL', id });
    const row = await tx.goal.findFirst({
      where: { id, spaceId: a.space(tx, space), scopeId: a.scope(tx, space) },
    });
    if (!row) throw new NotFoundException();
    return view(row);
  }
  async list(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    q: z.infer<typeof c.ProjectPageQuerySchema>,
  ) {
    a.require(tx, space, 'task.read');
    const rows = await tx.goal.findMany({
      where: {
        spaceId: a.space(tx, space),
        scopeId: a.scope(tx, space),
        ...(q.after ? { id: { gt: q.after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: q.limit + 1,
    });
    return {
      items: rows.slice(0, q.limit).map(view),
      nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
    };
  }
  async create(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    input: z.infer<typeof c.ProjectGoalCreateSchema>,
  ) {
    const access = a.require(tx, space, 'goal.manage');
    return view(
      await tx.goal.create({
        data: {
          id: input.id,
          spaceId: a.space(tx, space),
          scopeId: a.scope(tx, space),
          createdByUserId: null,
          createdByActorId: access.actorId,
          title: input.title,
          description: input.description ?? null,
          horizon: input.horizon,
          timezone: input.timezone,
          progressMode: 'MANUAL',
        },
      }),
    );
  }
  async update(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    id: string,
    revision: number,
    input: z.infer<typeof c.ProjectGoalPatchSchema>,
  ) {
    a.require(tx, space, 'goal.manage', { kind: 'GOAL', id });
    const before = await tx.goal.findFirst({
      where: { id, spaceId: a.space(tx, space), scopeId: a.scope(tx, space) },
    });
    if (!before) throw new NotFoundException();
    if (before.revision !== revision) throw new ConflictException();
    return view(
      await tx.goal.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.horizon !== undefined ? { horizon: input.horizon } : {}),
          ...(input.manualProgress !== undefined
            ? {
                manualProgress: calculate('MANUAL', input.manualProgress, [])
                  .percentage,
              }
            : {}),
          revision: { increment: 1 },
        },
      }),
    );
  }
  async period(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    id: string,
  ) {
    a.require(tx, space, 'task.read', { kind: 'GOAL', id });
    const row = await tx.goal.findFirst({
      where: { id, spaceId: a.space(tx, space), scopeId: a.scope(tx, space) },
    });
    if (!row) throw new NotFoundException();
    return {
      startDate: row.startDate?.toISOString().slice(0, 10) ?? null,
      targetDate: row.targetDate?.toISOString().slice(0, 10) ?? null,
      timezone: row.timezone,
      revision: row.revision,
    };
  }
  async setPeriod(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    id: string,
    revision: number,
    period: { startDate: string; targetDate: string },
  ) {
    a.require(tx, space, 'goal.manage', { kind: 'GOAL', id });
    if (period.targetDate < period.startDate) throw new BadRequestException();
    const before = await tx.goal.findFirst({
      where: { id, spaceId: a.space(tx, space), scopeId: a.scope(tx, space) },
    });
    if (!before) throw new NotFoundException();
    if (before.revision !== revision) throw new ConflictException();
    return view(
      await tx.goal.update({
        where: { id },
        data: {
          startDate: new Date(period.startDate + 'T00:00:00Z'),
          targetDate: new Date(period.targetDate + 'T00:00:00Z'),
          revision: { increment: 1 },
        },
      }),
    );
  }
  async linkedTaskIds(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    id: string,
  ) {
    a.require(tx, space, 'task.read', { kind: 'GOAL', id });
    const rows = await tx.goalTaskLink.findMany({
      where: {
        goalId: id,
        spaceId: a.space(tx, space),
        goal: { scopeId: a.scope(tx, space) },
      },
      select: { taskId: true },
      orderBy: { taskId: 'asc' },
      take: 10001,
    });
    if (rows.length > 10000) throw new PayloadTooLargeException();
    return rows.map((r) => r.taskId);
  }
  async linkTask(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    space: string,
    goalId: string,
    taskId: string,
    revision: number,
    sourceRevision: number,
  ) {
    a.require(tx, space, 'goal.manage');
    a.require(tx, space, 'task.read', { kind: 'TASK', id: taskId });
    const selectedTask = await this.tasks.read(tx, a, space, taskId);
    if (selectedTask.revision !== sourceRevision) throw new ConflictException();
    const goal = await tx.goal.findFirst({
      where: {
        id: goalId,
        spaceId: a.space(tx, space),
        scopeId: a.scope(tx, space),
      },
    });
    if (!goal) throw new NotFoundException();
    if (goal.revision !== revision) throw new ConflictException();
    await tx.goalTaskLink.upsert({
      where: { goalId_taskId: { goalId, taskId } },
      create: {
        spaceId: a.space(tx, space),
        goalId,
        taskId,
        selectedSourceRevision: sourceRevision,
      },
      update: {},
    });
    await tx.goal.update({
      where: { id: goalId },
      data: { revision: { increment: 1 } },
    });
  }
}
