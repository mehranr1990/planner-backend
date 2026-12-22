import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { SharedAuthority } from '../../spaces/public/index.js';

/**
 * A Member may change only their own tasks (created by them) or tasks assigned to them (offer pending or accepted);
 * a work manager (`work.manage`) may change any Team task. Viewers never reach this point: `task.update` is required first.
 * Applies to every field-level edit of a Team task (title / priority, schedule, estimate, points, checklist).
 */
export async function assertOwnTaskOrManager(
  tx: Prisma.TransactionClient,
  a: SharedAuthority,
  teamId: string,
  task: { id: string; createdByActorId: string },
  manager: boolean,
): Promise<void> {
  const access = a.require(tx, teamId, 'task.update');
  if (manager || task.createdByActorId === access.actorId) return;
  const assigned = await tx.teamTaskAssignment.findFirst({
    where: {
      spaceId: a.space(tx, teamId),
      scopeId: a.scope(tx, teamId),
      taskId: task.id,
      assigneeAccessId: access.accessId,
      state: { in: ['PENDING', 'ACCEPTED'] },
    },
    select: { id: true },
  });
  if (!assigned) throw new ForbiddenException();
}
