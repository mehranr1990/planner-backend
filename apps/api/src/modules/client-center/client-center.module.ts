import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../platform/database/database.module.js';
import { AuditModule } from '../../platform/audit/audit.service.js';
import { SpacesModule } from '../spaces/public/index.js';
import { RecoverableItemsController } from './recoverable-items.controller.js';
import { RecoverableItemsService } from './recoverable-items.service.js';
/** Client-facing cross-workspace read models: the recoverable-items directory (BE-01). */
@Module({
  imports: [DatabaseModule, AuditModule, SpacesModule],
  providers: [RecoverableItemsService],
  controllers: [RecoverableItemsController],
})
export class ClientCenterModule {}
