import type { Prisma } from '../../../generated/prisma/client.js';
/** BE-01: custodian-visible titles for the recoverable-items directory (hints; recovery re-verifies). */
export async function conversationRecoveryTitles(
  client: Prisma.TransactionClient,
  ids: string[],
) {
  const rows = await client.conversation.findMany({
    where: { id: { in: ids } },
    select: { id: true, title: true },
  });
  return new Map(rows.map((r) => [r.id, r.title]));
}
