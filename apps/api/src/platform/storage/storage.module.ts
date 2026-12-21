import { VoiceFilesController } from './voice-files.controller.js';
import { FilePortability } from './public/file-portability.js';
import { SharedFiles } from './public/shared-files.js';
import { ErasureControl } from './erasure-control.js';
import { FileCatalog } from './public/file-catalog.js';
import { DeferredFileDeletion } from './deferred-file-deletion.js';
import { Module, NotFoundException } from '@nestjs/common';
import type { DynamicModule, ModuleMetadata, Provider } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { DatabaseModule } from '../database/database.module.js';
import { AuditModule } from '../audit/audit.service.js';
import { STORAGE_PORT } from './storage.port.js';
import {
  MALWARE_SCANNER,
  DisabledMalwareScanner,
} from './malware-scanner.port.js';
import { ClamAvScanner } from './clamav-scanner.js';
import { APP_CONFIG } from '../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../bootstrap/environment.js';
import { BusinessFileStorage } from './file-content-policy.js';
import { FilesRepository } from './files.repository.js';
import { StorageAdmission } from './storage-admission.js';
import {
  StorageOperations,
  ADMIN_FILE_SCOPE_AUTHORITY,
  EXPORT_STORAGE_REFERENCES,
} from './storage-operations.js';
import { FilesService } from './files.service.js';
import { FileScanRecords } from './file-scan-records.js';
import { FileThrottleGuard, FilesController } from './files.controller.js';

@Module({})
export class StorageModule {
  static register(
    imports: ModuleMetadata['imports'],
    scopeProvider: Provider,
    adminFileScope: Provider = {
      provide: ADMIN_FILE_SCOPE_AUTHORITY,
      useValue: async () => {
        throw new NotFoundException();
      },
    },
    exportReferences: Provider = {
      provide: EXPORT_STORAGE_REFERENCES,
      useValue: async () => true,
    },
  ): DynamicModule {
    return {
      module: StorageModule,
      imports: [
        ...(imports ?? []),
        DatabaseModule,
        AuditModule,
        ThrottlerModule.forRoot({
          throttlers: [{ name: 'files', ttl: 60000, limit: 60 }],
        }),
      ],
      controllers: [FilesController, VoiceFilesController],
      providers: [
        exportReferences,
        adminFileScope,
        StorageAdmission,
        StorageOperations,
        SharedFiles,
        DeferredFileDeletion,
        FilePortability,
        ErasureControl,
        scopeProvider,
        FileCatalog,
        FileThrottleGuard,
        FilesRepository,
        FileScanRecords,
        FilesService,
        {
          provide: MALWARE_SCANNER,
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) =>
            config.MALWARE_SCANNER === 'clamav'
              ? new ClamAvScanner(config)
              : new DisabledMalwareScanner(),
        },
        { provide: STORAGE_PORT, useClass: BusinessFileStorage },
      ],
      exports: [
        StorageOperations,
        SharedFiles,
        DeferredFileDeletion,
        FileThrottleGuard,
        FilesService,
        STORAGE_PORT,
        FileCatalog,
        FilePortability,
        ErasureControl,
      ],
    };
  }
}
