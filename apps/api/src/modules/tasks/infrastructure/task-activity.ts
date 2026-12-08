import { PayloadTooLargeException } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { UnifiedProviderQuery } from '@mehran/api-contracts';

/** Owning-module read only; callers fence Personal or scoped Shared authority first. */
export async function taskActivityRows(
  tx: Prisma.TransactionClient,
  scopes: { spaceId: string; scopeId: string | null }[],
  q: UnifiedProviderQuery,
  taskIds?: string[],
) {
  if (!scopes.length || taskIds?.length === 0) return [];
  const rows = await tx.taskChange.findMany({
    where: {
      OR: scopes,
      task: { deletedAt: null },
      ...(q.after ? { id: { gt: q.after } } : {}),
      ...(q.status ? { kind: q.status } : {}),
      ...(taskIds ? { taskId: { in: taskIds } } : {}),
      ...(q.from
        ? {
            createdAt: {
              gte: new Date(Date.parse(q.from) - 86400000),
              lt: new Date(Date.parse(q.to!) + 86400000),
            },
          }
        : {}),
    },
    orderBy: { id: 'asc' },
    take: 2001,
    select: {
      id: true,
      spaceId: true,
      scopeId: true,
      taskId: true,
      kind: true,
      revision: true,
      createdAt: true,
      task: { select: { title: true } },
    },
  });
  if (rows.length > 2000)
    throw new PayloadTooLargeException({ code: 'AGGREGATION_QUERY_TOO_BROAD' });
  return rows;
}
