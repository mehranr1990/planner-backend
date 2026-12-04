import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { CalendarEventCreate } from '@mehran/api-contracts';
import { CaptureCalendar } from '../public/capture-calendar.js';
import { CalendarRepository } from './calendar.repository.js';
import { CalendarService } from '../application/calendar.service.js';
@Injectable()
export class CaptureCalendarRepository extends CaptureCalendar {
  constructor(
    @Inject(CalendarRepository) private readonly repo: CalendarRepository,
    @Inject(CalendarService) private readonly service: CalendarService,
  ) {
    super();
  }
  async create(
    tx: Prisma.TransactionClient,
    scope: AuthorizedSpace,
    input: CalendarEventCreate,
  ) {
    return this.service.create(await this.repo.store(tx, scope), input);
  }
  async read(tx: Prisma.TransactionClient, scope: AuthorizedSpace, id: string) {
    const e = await (await this.repo.store(tx, scope)).event(id);
    if (e.deletedAt || e.status !== 'ACTIVE') throw new NotFoundException();
    return e;
  }
}
