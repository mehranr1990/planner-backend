import { PersonalNotificationAggregation } from './public/personal-aggregation.js';
import { NotificationCustodyGraph } from './application/notifications-custody-graph.js';
import { CaptureReminders } from './public/capture-reminders.js';
import { CaptureRemindersRepository } from './infrastructure/capture-reminders.repository.js';
import { NotificationsData } from './public/personal-data.js';
import { SharedWorkNotifications } from './public/shared-work-notifications.js';
import { SharedWorkNotificationsRepository } from './infrastructure/shared-work-notifications.repository.js';
import { NotificationsDataRepository } from './infrastructure/personal-data.repository.js';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { DatabaseModule } from '../../platform/database/database.module.js';
import { AuditModule } from '../../platform/audit/audit.service.js';
import { AccountModule } from '../account/public/index.js';
import { SpacesModule } from '../spaces/public/index.js';
import { NotificationsPort } from './application/notifications.port.js';
import { NotificationsService } from './application/notifications.service.js';
import { NotificationWorker } from './application/notification-worker.js';
import { NotificationsRepository } from './infrastructure/notifications.repository.js';
import { NotificationChannelModule } from './public/messaging-push.js';
import { NotificationOutbox } from '../../platform/outbox/notification-consumer.js';
import { JobsService } from '../../platform/jobs/jobs.service.js';
import { NotificationsController } from './http/notifications.controller.js';
@Module({})
export class NotificationsModule {
  static register(tasks: DynamicModule): DynamicModule {
    return {
      module: NotificationsModule,
      imports: [
        DatabaseModule,
        AuditModule,
        AccountModule,
        SpacesModule,
        NotificationChannelModule,
        tasks,
      ],
      providers: [
        PersonalNotificationAggregation,
        NotificationCustodyGraph,
        {
          provide: SharedWorkNotifications,
          useClass: SharedWorkNotificationsRepository,
        },
        { provide: NotificationsData, useClass: NotificationsDataRepository },
        NotificationsService,
        NotificationsRepository,
        { provide: CaptureReminders, useClass: CaptureRemindersRepository },
        NotificationWorker,
        JobsService,
        NotificationOutbox,
        { provide: NotificationsPort, useExisting: NotificationsRepository },
      ],
      controllers: [NotificationsController],
      exports: [
        PersonalNotificationAggregation,
        CaptureReminders,
        NotificationCustodyGraph,
        NotificationsData,
        NotificationWorker,
        SharedWorkNotifications,
      ],
    };
  }
}
