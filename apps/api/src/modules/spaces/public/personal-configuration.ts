import type { Prisma } from '../../../generated/prisma/client.js';
/** Configuration identity only. This lookup never confers resource authority. */
export function personalConfigurationWorkspace(
  tx: Prisma.TransactionClient,
  userId: string,
) {
  return tx.space.findFirst({
    where: { kind: 'PERSONAL', ownerUserId: userId, accessClosedAt: null },
    select: { id: true },
  });
}
