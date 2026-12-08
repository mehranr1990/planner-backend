import { GoalSchema } from '@mehran/api-contracts';
import { PayloadTooLargeException, NotFoundException } from '@nestjs/common';
import type { Goal, Prisma } from '../../../generated/prisma/client.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { PlanningTasks } from '../../tasks/public/index.js';
import type { GoalHabits } from '../../habits/public/index.js';
import {
  calculate,
  metric,
  percentage,
  type Ratio,
} from '../domain/progress.js';

/** Same canonical formulas as GoalsService.compute, with set-based source reads. */
export async function aggregationProgress(
  tx: Prisma.TransactionClient,
  scope: AuthorizedSpace,
  rows: Goal[],
  tasks: PlanningTasks,
  habits: GoalHabits,
  now: Date,
) {
  const ids = rows.filter((g) => g.progressMode !== 'MANUAL').map((g) => g.id);
  if (!ids.length)
    return new Map(
      rows.map((g) => [
        g.id,
        Number(calculate('MANUAL', g.manualProgress.toString(), []).percentage),
      ]),
    );
  const where = { spaceId: scope.spaceId, goalId: { in: ids } },
    limit = 10001;
  const metrics = await tx.goalMetric.findMany({ where, take: limit });
  const milestones = await tx.goalMilestone.findMany({
    where: { ...where, contributes: true },
    take: limit,
  });
  const taskLinks = await tx.goalTaskLink.findMany({
    where: { ...where, contributes: true },
    take: limit,
  });
  const habitLinks = await tx.goalHabitLink.findMany({
    where: { ...where, contributes: true },
    take: limit,
  });
  if (
    metrics.length + milestones.length + taskLinks.length + habitLinks.length >
    10000
  )
    throw new PayloadTooLargeException({ code: 'AGGREGATION_QUERY_TOO_BROAD' });
  const sources = new Map(
    (
      await tasks.describe(tx, scope, [
        ...new Set(taskLinks.map((l) => l.taskId)),
      ])
    ).map((t) => [t.id, t]),
  );
  const habitSources = await habits.describeMany(
    tx,
    scope,
    habitLinks.map((l) => ({
      id: l.id,
      habitId: l.habitId,
      from: l.from.toISOString().slice(0, 10),
      to: l.to.toISOString().slice(0, 10),
    })),
    now,
  );
  return new Map(
    rows.map((g) => {
      const values: Array<{ weight: string; value: Ratio }> = [];
      if (g.progressMode !== 'MANUAL')
        for (const m of metrics.filter(
          (m) =>
            m.goalId === g.id &&
            (g.progressMode === 'METRIC' ? m.id === g.metricId : m.contributes),
        ))
          values.push({
            weight: m.weight.toString(),
            value: metric(
              m.current.toString(),
              m.baseline.toString(),
              m.target.toString(),
            ),
          });
      if (g.progressMode === 'WEIGHTED') {
        for (const m of milestones.filter((m) => m.goalId === g.id))
          values.push({
            weight: m.weight.toString(),
            value: percentage(m.status === 'COMPLETED' ? 1 : 0, 1),
          });
        for (const l of taskLinks.filter((l) => l.goalId === g.id)) {
          const t = sources.get(l.taskId);
          if (!t) throw new NotFoundException();
          values.push({
            weight: l.weight.toString(),
            value: percentage(
              !t.deleted &&
                !t.isMaster &&
                !['SKIPPED', 'CANCELED'].includes(t.occurrenceState ?? '') &&
                t.status === 'DONE'
                ? 1
                : 0,
              1,
            ),
          });
        }
        for (const l of habitLinks.filter((l) => l.goalId === g.id)) {
          const h = habitSources.get(l.id)!;
          values.push({
            weight: l.weight.toString(),
            value: percentage(h.numerator, h.denominator),
          });
        }
      }
      return [
        g.id,
        Number(
          calculate(
            GoalSchema.shape.progressMode.parse(g.progressMode),
            g.manualProgress.toString(),
            values,
          ).percentage,
        ),
      ];
    }),
  );
}
