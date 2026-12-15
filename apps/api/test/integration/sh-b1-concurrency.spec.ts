import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { PrismaPg } from '@prisma/adapter-pg';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type { DatabaseService } from '../../src/platform/database/database.service.js';
import { AuthService } from '../../src/platform/auth/auth.service.js';
import { SharedControl } from '../../src/platform/storage/shared-control.js';
import { ProjectsService } from '../../src/modules/projects/public/index.js';
import { ProjectOverviewService } from '../../src/modules/projects/application/project-overview.service.js';
import type { RequestActor } from '../../src/platform/auth/request-actor.js';
import { testApplication } from '../support/application.js';
import { migrationSandbox } from '../../../../tooling/testing/migration-sandbox.js';
import { isolatedTestDatabaseUrl } from '../../../../tooling/testing/test-database.js';

/*
 * SH-B1 local reproduction (isolated sandbox schema, synthetic data only). The database client mirrors the
 * production DatabaseService exactly (pg pool max 5; connection / query / statement timeouts =
 * DB_HEALTH_TIMEOUT_MS = 2000 ms; interactive transaction timeout 15000 ms, Prisma default maxWait) so the
 * concurrency behaviour is representative. One user reads `GET /projects/{id}/access/me` for 50 projects at once.
 */
describe('SH-B1 concurrent access/me reads', () => {
  let sandbox: Awaited<ReturnType<typeof migrationSandbox>>,
    app: NestExpressApplication,
    client: PrismaClient,
    projects: ProjectsService,
    cookie: string,
    actor: RequestActor;
  const origin = 'http://localhost:3000',
    password = 'synthetic-sh-b1-password-123!',
    version = 'sh-b1-' + randomUUID(),
    ids: string[] = [];
  beforeAll(async () => {
    sandbox = await migrationSandbox(process.env);
    const migrated = spawnSync(
      process.execPath,
      [
        'node_modules/prisma/build/index.js',
        'migrate',
        'deploy',
        '--config',
        'prisma.config.ts',
      ],
      { env: { ...process.env, DATABASE_URL: sandbox.url }, encoding: 'utf8' },
    );
    if (migrated.status !== 0)
      throw new Error('SH-B1 sandbox migration failed (credentials withheld)');
    const schema = new URL(sandbox.url).searchParams.get('schema')!,
      base = isolatedTestDatabaseUrl(process.env),
      timeout = 2000;
    // Production DatabaseService settings (database.service.ts), only the schema differs.
    client = new PrismaClient({
      adapter: new PrismaPg(
        {
          connectionString: base,
          options: '-c timezone=UTC -c search_path=' + schema,
          max: 5,
          connectionTimeoutMillis: timeout,
          query_timeout: timeout,
          statement_timeout: timeout,
        },
        { schema },
      ),
      log: [],
      transactionOptions: { timeout: 15000 },
    });
    const db: DatabaseService = {
      client,
      checkConnection: async () => {
        await client.$queryRaw`SELECT 1`;
      },
      onApplicationShutdown: () => client.$disconnect(),
    };
    const root = fs.mkdtempSync(path.resolve('.tools/sh-b1-'));
    app = await testApplication({
      databaseUrl: base,
      databaseInstance: db,
      environment: {
        DB_HEALTH_TIMEOUT_MS: String(timeout),
        STORAGE_ROOT: path.join(root, 'files'),
        SHARED_CONTROL_ROOT: path.join(root, 'control'),
        SHARED_CONTROL_KEYS: JSON.stringify({
          k1: randomBytes(48).toString('base64url'),
        }),
        SHARED_CONTROL_ACTIVE_KEY_ID: 'k1',
        SHARED_SECURITY_ACCEPTANCE_REFERENCE: 'SYNTHETIC-SH-B1-ONLY',
      },
    });
    await app.get(SharedControl).initialize();
    projects = app.get(ProjectsService);
    const auth = app.get(AuthService);
    const rule = {
      retainAfterClosureSeconds: 0,
      audience: ['OWNER', 'ADMIN'],
      exportAuthority: ['OWNER'],
      disposalAction: 'PURGE',
    };
    await client.sharedRetentionPolicy.create({
      data: {
        version,
        approvalReference: 'SYNTHETIC-ONLY',
        configuration: {
          policyVersion: version,
          approvalReference: 'SYNTHETIC-ONLY',
          accountableOperator: 'synthetic operator',
          applicableContexts: ['PROJECT'],
          marketScope: 'isolated fixture',
          sharedRecoverySeconds: 2592000,
          classRules: {
            workContent: rule,
            commentsHistory: rule,
            filesDerivatives: rule,
            exports: rule,
            accessAuditLifecycle: rule,
          },
          obligations: [],
          holds: [],
          backupPolicyReference: 'synthetic current independent control',
        },
      },
    });
    const email = randomUUID() + '@example.test',
      userId = randomUUID();
    await client.user.create({
      data: { id: userId, name: 'SH-B1 fixture', email, emailVerified: true },
    });
    await client.space.create({
      data: { id: randomUUID(), kind: 'PERSONAL', ownerUserId: userId },
    });
    await client.userSettings.create({ data: { userId } });
    await client.authAccount.create({
      data: {
        id: randomUUID(),
        userId,
        accountId: userId,
        providerId: 'credential',
        password: await (await auth.auth.$context).password.hash(password),
      },
    });
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/sign-in/email')
      .set('Origin', origin)
      .send({ email, password })
      .expect(200);
    cookie = (login.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const session = await client.authSession.findFirstOrThrow({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    actor = {
      userId,
      sessionId: session.id,
      requestId: randomUUID(),
      correlationId: randomUUID(),
    };
    for (let i = 0; i < 50; i++)
      ids.push(
        (
          await projects.create(
            actor,
            {
              id: randomUUID(),
              title: 'SH-B1 ' + i,
              retentionPolicyVersion: version,
            },
            randomUUID(),
          )
        ).id,
      );
  }, 300000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await client?.$disconnect();
    await sandbox?.close();
  });

  it('50 concurrent access/me reads by one user: pool / transaction-start waits are 503, never 500', async () => {
    await client.sharedRateLimit.deleteMany();
    const overview = app.get(ProjectOverviewService, { strict: false });
    const original = overview.accessMe.bind(overview);
    const causes = new Set<string>();
    vi.spyOn(overview, 'accessMe').mockImplementation(
      async (...args: Parameters<typeof original>) => {
        try {
          return await original(...args);
        } catch (error) {
          const e = error as { code?: string; message?: string };
          causes.add(e.code ?? String(e.message));
          throw error;
        }
      },
    );
    const responses = await Promise.all(
      ids.map((id) =>
        request(app.getHttpServer())
          .get('/api/v1/projects/' + id + '/access/me')
          .set('Cookie', cookie)
          .set('Origin', origin),
      ),
    );
    const statuses = responses.map((r) => r.status);
    // Reproduced root cause (before the fix every refusal below was a 500): ~300 ms transactions on a
    // 5-connection pool; the queue wait exceeds the 2 s pool acquisition / transaction-start limits.
    expect(
      [...causes].every(
        (c) => c === 'timeout exceeded when trying to connect' || c === 'P2028',
      ),
    ).toBe(true);
    expect(statuses.filter((s) => s !== 200 && s !== 503)).toEqual([]);
    expect(statuses).toContain(200);
    for (const r of responses.filter((x) => x.status === 503))
      expect(r.body.error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        requestId: expect.any(String),
      });
  }, 300000);
});
