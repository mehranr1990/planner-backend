import type { Prisma } from '../../../generated/prisma/client.js';
/** BE-01: custodian-visible Group names for the recoverable-items directory (hints; recovery re-verifies). */
export async function socialGroupRecoveryTitles(
  client: Prisma.TransactionClient,
  ids: string[],
) {
  const rows = await client.socialGroup.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r.name]));
}
/**
 * BE-01: deleted Activities the caller may restore (an active organizer, or an Admin of the
 * owning Group) while the recovery window is open. Hints only; restore re-verifies.
 */
export async function socialDeletedActivities(
  client: Prisma.TransactionClient,
  userId: string,
  now: Date,
  limit: number,
) {
  const adminGroups = (
    await client.contextAccess.findMany({
      where: {
        state: 'ACTIVE',
        memberRole: 'ADMIN',
        SharedActor: { userId },
      },
      select: { spaceId: true, scopeId: true },
      take: 1000,
    })
  )
    .filter((r) => r.spaceId === r.scopeId)
    .map((r) => r.spaceId);
  return client.socialActivity.findMany({
    where: {
      state: 'DELETED',
      contentDisposedAt: null,
      recoverUntil: { gt: now },
      OR: [
        {
          participants: {
            some: { userId, role: 'ORGANIZER', state: 'ACTIVE' },
          },
        },
        ...(adminGroups.length ? [{ groupId: { in: adminGroups } }] : []),
      ],
    },
    select: { id: true, title: true, revision: true, recoverUntil: true },
    orderBy: [{ recoverUntil: 'asc' }, { id: 'asc' }],
    take: limit,
  });
}
