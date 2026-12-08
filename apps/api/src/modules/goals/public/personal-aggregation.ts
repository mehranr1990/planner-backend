import { Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import { unifiedItem, unifiedMatches } from '@mehran/api-contracts';
import type {
  UnifiedProviderQuery,
  UnifiedProviderPage,
} from '@mehran/api-contracts';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { SpacesService } from '../../spaces/public/index.js';
import { PlanningTasks } from '../../tasks/public/index.js';
import { GoalHabits } from '../../habits/public/index.js';
import { aggregationProgress } from '../infrastructure/aggregation-progress.js';
@Injectable()
export class PersonalGoalAggregation {
  constructor(
    @Inject(PlanningTasks) private readonly tasks: PlanningTasks,
    @Inject(GoalHabits) private readonly habits: GoalHabits,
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
      const rows = await tx.goal.findMany({
        where: {
          spaceId: scope.spaceId,
          scopeId: null,
          ...(q.after ? { id: { gt: q.after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 2001,
      });
      if (rows.length > 2000)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      const progress = await aggregationProgress(
        tx,
        scope,
        rows,
        this.tasks,
        this.habits,
        new Date(),
      );
      return {
        stamp: scope.spaceId,
        items: rows
          .map((r) =>
            unifiedItem({
              kind: 'PERSONAL',
              contextId: scope.spaceId,
              spaceId: scope.spaceId,
              resourceKind: 'GOAL',
              id: r.id,
              title: r.title,
              revision: r.revision,
              state: r.status,
              progress: progress.get(r.id),
              path: '/api/v1/goals/' + r.id,
              localDate: r.targetDate?.toISOString().slice(0, 10),
              timezone: r.timezone,
            }),
          )
          .filter((r) => unifiedMatches(r, q))
          .slice(0, q.limit + 1),
      };
    });
  }
}
