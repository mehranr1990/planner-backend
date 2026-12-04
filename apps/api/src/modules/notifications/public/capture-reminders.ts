import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { ReminderCreate } from '@mehran/api-contracts';
export abstract class CaptureReminders {
  abstract create(
    tx: Prisma.TransactionClient,
    scope: AuthorizedSpace,
    input: ReminderCreate,
  ): Promise<{ id: string; revision: number }>;
  abstract read(
    tx: Prisma.TransactionClient,
    scope: AuthorizedSpace,
    id: string,
  ): Promise<{ id: string; revision: number }>;
}
