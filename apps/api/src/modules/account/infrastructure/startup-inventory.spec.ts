import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { Prisma } from '../../../generated/prisma/client.js';
import { parseEnvironment } from '../../../bootstrap/environment.js';
import { PrivacyGate } from '../../../platform/authorization/privacy-gate.js';
import { LocalFileStorage } from '../../../platform/storage/local-storage.js';
import { FilePortability } from '../../../platform/storage/public/index.js';
import type { FileScanRecords } from '../../../platform/storage/file-scan-records.js';
import { EngagementData } from '../../admin-engagement/public/engagement-data.js';
import { LifecycleRepository } from './lifecycle.repository.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true });
});

it('restarts with durable support staging and published evidence while rejecting unknown blobs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'planner-inventory-'));
  roots.push(root);
  const objectKey = randomUUID(),
    attemptId = randomUUID();
  const config = parseEnvironment({
    DATABASE_URL: 'postgresql://localhost/unused_test',
    BETTER_AUTH_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'test-only-inventory-secret-32-characters',
    STORAGE_ROOT: root,
  });
  // Persist the exact files left by interruptions before and after publication.
  for (const name of [`${objectKey}.${attemptId}.part`, `${objectKey}.blob`]) {
    const interrupted = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `
      import { open } from 'node:fs/promises';
      const handle = await open(process.argv[1], 'wx', 0o600);
      await handle.writeFile('QA evidence');
      await handle.sync();
      await handle.close();
      process.kill(process.pid, 'SIGKILL');
    `,
      path.join(root, name),
    ]);
    expect(interrupted.status).not.toBe(0);
    expect(await fs.readFile(path.join(root, name), 'utf8')).toBe(
      'QA evidence',
    );
    const storage = new LocalFileStorage(config);
    await storage.onModuleInit();
    const gate = new PrivacyGate();
    const tx = {
      p4Evidence: {
        findMany: vi.fn().mockResolvedValue([{ objectKey, attemptId }]),
      },
      storedFile: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as Prisma.TransactionClient;
    const shared = { verifyRestoreFloor: vi.fn() };
    const repository = Object.assign(
      Object.create(LifecycleRepository.prototype),
      {
        control: { records: async () => [] },
        auth: { identityIds: async () => [] },
        db: {
          client: {
            $transaction: async (
              work: (client: Prisma.TransactionClient) => unknown,
            ) => work(tx),
            accountDeletionJob: { findFirst: async () => null },
            userExportJob: { findMany: async () => [] },
          },
        },
        engagement: new EngagementData(storage),
        files: new FilePortability(storage, {} as FileScanRecords),
        gate,
        shared,
      },
    ) as LifecycleRepository;
    expect(await repository.verifyControl()).toBe(true);
    expect(() => gate.assert()).not.toThrow();
    expect(shared.verifyRestoreFloor).toHaveBeenCalled();
    const unknown = path.join(root, `${randomUUID()}.blob`);
    await fs.writeFile(unknown, 'unknown');
    expect(await repository.verifyControl()).toBe(false);
    expect(() => gate.assert()).toThrow();
    expect(await fs.readFile(unknown, 'utf8')).toBe('unknown');
    await fs.unlink(unknown);
    expect(await repository.verifyControl()).toBe(true);
    expect(await repository.verifyControl()).toBe(true);
  }
});
