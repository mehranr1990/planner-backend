import { RewardPreferencesAccess } from './public/reward-preferences.js';
import { RewardPreferencesRepository } from './infrastructure/reward-preferences.repository.js';
import { FinancePreferences } from './public/finance-preferences.js';
import { NotificationIdentity } from './public/notification-identity.js';
import { NotificationIdentityRepository } from './infrastructure/notification-identity.repository.js';
import { FinancePreferencesRepository } from './infrastructure/finance-preferences.repository.js';
import { Module } from '@nestjs/common';
import { AdminAccounts } from './infrastructure/admin-accounts.js';
import { DatabaseModule } from '../../platform/database/database.module.js';
import { SpacesModule } from '../spaces/public/index.js';
import { SettingsRepository } from './infrastructure/settings.repository.js';
import { AccountService } from './application/account.service.js';
import { MeController } from './http/me.controller.js';
import { SETTINGS_REPOSITORY } from './application/settings.port.js';
import { AuditModule } from '../../platform/audit/audit.service.js';
import { PlanningPreferences } from './public/planning-preferences.js';
import { PlanningPreferencesRepository } from './infrastructure/planning-preferences.repository.js';

@Module({
  imports: [DatabaseModule, SpacesModule, AuditModule],
  providers: [
    AdminAccounts,
    { provide: RewardPreferencesAccess, useClass: RewardPreferencesRepository },
    { provide: NotificationIdentity, useClass: NotificationIdentityRepository },
    { provide: SETTINGS_REPOSITORY, useClass: SettingsRepository },
    AccountService,
    { provide: FinancePreferences, useClass: FinancePreferencesRepository },
    { provide: PlanningPreferences, useClass: PlanningPreferencesRepository },
  ],
  controllers: [MeController],
  exports: [
    AccountService,
    AdminAccounts,
    PlanningPreferences,
    FinancePreferences,
    NotificationIdentity,
    RewardPreferencesAccess,
  ],
})
export class AccountModule {}
