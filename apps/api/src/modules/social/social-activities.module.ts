import { Inject, Module } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { DatabaseModule } from '../../platform/database/database.module.js';
import { AuditModule } from '../../platform/audit/audit.service.js';
import { SpacesModule } from '../spaces/public/index.js';
import {
  MessagingModule,
  ConversationSources,
} from '../messaging/public/index.js';
import { SocialModule } from './social.module.js';
import {
  ActivityRuntime,
  ActivityConversationGuard,
} from './application/activity-runtime.js';
import { SocialActivitiesService } from './application/activities.service.js';
import { SocialPlanningService } from './application/activity-planning.service.js';
import { SocialExpensesService } from './application/expenses.service.js';
import {
  SocialActivitiesController,
  SocialNoticesController,
  SocialFormerLedgersController,
  SocialGroupLedgerController,
  SocialActivityLedgerController,
} from './http/activities.controller.js';
import { LendingKit } from './application/lending-kit.js';
import { SocialLendingService } from './application/lending.service.js';
import { SocialLostFoundService } from './application/lost-found.service.js';
import {
  SocialAssetsController,
  SocialLoansController,
  SocialLostFoundController,
} from './http/lending.controller.js';
import { SocialGoalsService } from './application/goals.service.js';
import { SocialGoalsController } from './http/goals.controller.js';
import { SocialGroupExitService } from './application/group-exit.service.js';
import { SocialGroupExitController } from './http/group-exit.controller.js';
import {
  SocialGroupConversationService,
  GroupConversationGuard,
} from './application/group-conversation.service.js';
import { SocialGroupConversationController } from './http/group-conversation.controller.js';
/** P6-02/P6-03 (and P6-04 lending, Lost & Found; P6-05 goals): needs the composed Task and Calendar owners, as Meetings does. */
@Module({})
export class SocialActivitiesModule implements OnModuleInit {
  constructor(
    @Inject(ConversationSources) private readonly sources: ConversationSources,
    @Inject(ActivityConversationGuard)
    private readonly guard: ActivityConversationGuard,
    @Inject(GroupConversationGuard)
    private readonly groupGuard: GroupConversationGuard,
  ) {}
  /** ADR 0062: Messaging asks this guard on every Activity chat operation. */
  onModuleInit() {
    this.sources.register('SOCIAL_ACTIVITY', this.guard);
    this.sources.register('SOCIAL_GROUP', this.groupGuard);
  }
  static register(
    tasks: DynamicModule,
    calendar: DynamicModule,
    finance: DynamicModule,
  ): DynamicModule {
    return {
      module: SocialActivitiesModule,
      imports: [
        DatabaseModule,
        AuditModule,
        SpacesModule,
        MessagingModule,
        SocialModule,
        tasks,
        calendar,
        finance,
      ],
      providers: [
        ActivityRuntime,
        ActivityConversationGuard,
        SocialActivitiesService,
        SocialPlanningService,
        SocialExpensesService,
        LendingKit,
        SocialLendingService,
        SocialLostFoundService,
        SocialGoalsService,
        SocialGroupExitService,
        GroupConversationGuard,
        SocialGroupConversationService,
      ],
      controllers: [
        SocialActivitiesController,
        SocialNoticesController,
        SocialFormerLedgersController,
        SocialGroupLedgerController,
        SocialActivityLedgerController,
        SocialAssetsController,
        SocialLoansController,
        SocialLostFoundController,
        SocialGoalsController,
        SocialGroupExitController,
        SocialGroupConversationController,
      ],
      exports: [
        SocialActivitiesService,
        SocialPlanningService,
        SocialExpensesService,
        SocialLendingService,
        SocialLostFoundService,
        SocialGoalsService,
      ],
    };
  }
}
