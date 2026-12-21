import { MessagingModule } from '../messaging/public/index.js';
import { SocialModule } from '../social/public/index.js';
import { CalendarAggregation } from './calendar-aggregation.service.js';
import { MeetingsModule } from '../meetings/public/index.js';
import {
  Controller,
  Get,
  Inject,
  Module,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Response } from 'express';
import * as c from '@mehran/api-contracts';
import { VerifiedSessionGuard } from '../../platform/auth/session.guard.js';
import { CurrentActor } from '../../platform/auth/request-actor.js';
import type { RequestActor } from '../../platform/auth/request-actor.js';
import { ZodValidationPipe } from '../../bootstrap/zod-validation.pipe.js';
import { AuditModule } from '../../platform/audit/audit.service.js';
import { SpacesModule } from '../spaces/public/index.js';
import { AccountModule } from '../account/public/index.js';
import { PersonalAggregation } from './personal-aggregation.service.js';
@Controller('me/work')
@UseGuards(VerifiedSessionGuard)
export class PersonalAggregationController {
  constructor(
    @Inject(PersonalAggregation)
    private readonly aggregation: PersonalAggregation,
    @Inject(CalendarAggregation) private readonly calendar: CalendarAggregation,
  ) {}
  @Get('workload') async workload(
    @CurrentActor() actor: RequestActor,
    @Query(new ZodValidationPipe(c.UnifiedCalendarQuerySchema))
    q: c.UnifiedCalendarQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.calendar.workload(actor, q);
  }
  @Get('aggregate') async read(
    @CurrentActor() actor: RequestActor,
    @Query(new ZodValidationPipe(c.UnifiedPersonalQuerySchema))
    q: c.UnifiedPersonalQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.aggregation.read(actor, q);
  }
}
/** BE-05: newest-first Notification Center over the unified authorized sources. */
@Controller('me/notification-center')
@UseGuards(VerifiedSessionGuard)
export class NotificationCenterController {
  constructor(
    @Inject(PersonalAggregation)
    private readonly aggregation: PersonalAggregation,
  ) {}
  @Get() async read(
    @CurrentActor() actor: RequestActor,
    @Query(new ZodValidationPipe(c.NotificationCenterQuerySchema))
    q: c.NotificationCenterQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.aggregation.notificationCenter(actor, q);
  }
}
@Controller('me/calendar')
@UseGuards(VerifiedSessionGuard)
export class PersonalCalendarAggregationController {
  constructor(
    @Inject(CalendarAggregation) private readonly calendar: CalendarAggregation,
  ) {}
  @Get('aggregate') async read(
    @CurrentActor() actor: RequestActor,
    @Query(new ZodValidationPipe(c.UnifiedCalendarQuerySchema))
    q: c.UnifiedCalendarQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.calendar.read(actor, q);
  }
}
@Module({})
export class PersonalAggregationModule {
  static register(imports: DynamicModule[]): DynamicModule {
    return {
      module: PersonalAggregationModule,
      imports: [
        AuditModule,
        AccountModule,
        SpacesModule,
        MeetingsModule,
        MessagingModule,
        SocialModule,
        ...imports,
      ],
      providers: [PersonalAggregation, CalendarAggregation],
      controllers: [
        PersonalAggregationController,
        PersonalCalendarAggregationController,
        NotificationCenterController,
      ],
    };
  }
}
