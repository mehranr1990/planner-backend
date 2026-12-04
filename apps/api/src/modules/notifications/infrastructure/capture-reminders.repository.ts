import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { ReminderCreate } from '@mehran/api-contracts';
import { CaptureReminders } from '../public/capture-reminders.js';
import { NotificationsRepository } from './notifications.repository.js';
@Injectable()
export class CaptureRemindersRepository extends CaptureReminders {
  constructor(
    @Inject(NotificationsRepository)
    private readonly repo: NotificationsRepository,
  ) {
    super();
  }
  create(
    tx: Prisma.TransactionClient,
    scope: AuthorizedSpace,
    input: ReminderCreate,
  ) {
    return this.repo.captureCreate(tx, scope, input);
  }
  read(tx: Prisma.TransactionClient, scope: AuthorizedSpace, id: string) {
    return this.repo.captureRead(tx, scope, id);
  }
}
