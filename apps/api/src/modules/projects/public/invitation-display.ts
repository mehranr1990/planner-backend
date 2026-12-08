import type { Prisma } from '../../../generated/prisma/client.js';
import type { RecipientInvitationAuthority } from '../../spaces/public/recipient-invitation-authority.js';
export async function projectInvitationDisplay(
  tx: Prisma.TransactionClient,
  authority: RecipientInvitationAuthority,
) {
  const offer = authority.require(tx);
  return (
    await tx.project.findFirstOrThrow({
      where: { scopeId: offer.scopeId },
      select: { title: true },
    })
  ).title;
}
