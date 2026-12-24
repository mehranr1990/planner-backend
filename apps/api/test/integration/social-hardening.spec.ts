import 'reflect-metadata';
import { beforeAll, beforeEach, afterAll, describe, it, expect } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PrismaPg } from '@prisma/adapter-pg';
import request_ from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type { DatabaseService } from '../../src/platform/database/database.service.js';
import type { RequestActor } from '../../src/platform/auth/request-actor.js';
import { AuthService } from '../../src/platform/auth/auth.service.js';
import { SharedControl } from '../../src/platform/storage/shared-control.js';
import {
  SocialGroupsService,
  SocialActivitiesService,
  SocialExpensesService,
  SocialPlanningService,
  SocialLifecycle,
  SocialData,
} from '../../src/modules/social/public/index.js';
import { SocialGroupExitService } from '../../src/modules/social/application/group-exit.service.js';
import { CalendarAggregation } from '../../src/modules/personal-aggregation/calendar-aggregation.service.js';
import { SocialGroupConversationService } from '../../src/modules/social/application/group-conversation.service.js';
import { MessagingService } from '../../src/modules/messaging/public/index.js';
import { ExportBudget } from '../../src/platform/lifecycle/personal-data.js';
import { testApplication } from '../support/application.js';
import { migrationSandbox } from '../../../../tooling/testing/migration-sandbox.js';
import { isolatedTestDatabaseUrl } from '../../../../tooling/testing/test-database.js';
type Person = { actor: RequestActor; email: string };
type Ref = { kind: 'GROUP' | 'ACTIVITY'; id: string };
describe('P6-06 Social hardening: deletion, recovery, departure, erasure', () => {
  let sandbox: Awaited<ReturnType<typeof migrationSandbox>>,
    app: NestExpressApplication,
    db: PrismaClient,
    groups: SocialGroupsService,
    activities: SocialActivitiesService,
    expenses: SocialExpensesService,
    planning: SocialPlanningService,
    exit: SocialGroupExitService,
    passwordHash: string;
  let alice: Person, bob: Person, carol: Person, dave: Person;
  const origin = 'http://localhost:3000',
    password = 'synthetic-hardening-password-123!',
    version = 'hardening-' + randomUUID(),
    page = { limit: 100 },
    key = () => randomUUID();
  async function person(name: string): Promise<Person> {
    const userId = randomUUID(),
      sessionId = randomUUID(),
      email = randomUUID() + '@example.test';
    await db.user.create({
      data: { id: userId, email, name, emailVerified: true },
    });
    await db.space.create({
      data: { id: randomUUID(), kind: 'PERSONAL', ownerUserId: userId },
    });
    await db.userSettings.create({ data: { userId } });
    await db.authSession.create({
      data: {
        id: sessionId,
        userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
    await db.authAccount.create({
      data: {
        id: randomUUID(),
        userId,
        providerId: 'credential',
        accountId: userId,
        password: passwordHash,
      },
    });
    return {
      email,
      actor: {
        userId,
        sessionId,
        requestId: randomUUID(),
        correlationId: randomUUID(),
      },
    };
  }
  async function group(...members: Person[]) {
    const g = await groups.create(
      alice.actor,
      {
        id: randomUUID(),
        name: 'Private Social Group',
        description: null,
        publicSummary: '',
        discoverable: false,
        retentionPolicyVersion: version,
      },
      key(),
    );
    for (const who of members) {
      const offer = await groups.invite(
        alice.actor,
        g.id,
        {
          kind: 'MEMBERSHIP',
          memberRole: 'MEMBER',
          recipient: { userId: who.actor.userId },
        },
        key(),
      );
      await groups.decideInvitation(
        who.actor,
        offer.invitation.id,
        offer.proof!,
        1,
        true,
      );
    }
    return g;
  }
  async function seat(groupId: string, who: Person) {
    const actor = await db.sharedActor.findFirstOrThrow({
      where: { spaceId: groupId, userId: who.actor.userId },
    });
    return db.contextAccess.findFirstOrThrow({
      where: { spaceId: groupId, actorId: actor.id, scopeId: groupId },
    });
  }
  function activity(groupId: string | null, title = 'Private trip') {
    return activities.create(
      alice.actor,
      {
        id: randomUUID(),
        groupId,
        template: 'TRAVEL',
        title,
        description: 'Private plan',
        timezone: 'UTC',
        startsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
        endsAt: new Date(Date.now() + 33 * 86400000).toISOString(),
      },
      key(),
    );
  }
  async function attend(activityId: string, who: Person) {
    await activities.invite(
      alice.actor,
      activityId,
      { userId: who.actor.userId },
      key(),
    );
    await activities.rsvp(who.actor, activityId, { rsvp: 'GOING' }, key());
  }
  function propose(
    who: Person,
    ref: Ref,
    amountMinor: string,
    shares: Person[],
    title = 'Shared dinner',
  ) {
    return expenses.create(
      who.actor,
      ref,
      {
        id: randomUUID(),
        title,
        note: 'private note',
        currency: 'USD',
        amountMinor,
        payerUserId: alice.actor.userId,
        method: 'EQUAL',
        incurredOn: '2030-12-01',
        shares: shares.map((p) => ({ userId: p.actor.userId })),
      },
      key(),
    );
  }
  async function approved(ref: Ref, amountMinor: string, shares: Person[]) {
    const e = await propose(bob, ref, amountMinor, shares);
    return expenses.decide(
      alice.actor,
      ref,
      e.id,
      'approve',
      {},
      e.revision,
      key(),
    );
  }
  const status = (p: Promise<unknown>, code: number) =>
    expect(p).rejects.toMatchObject({ status: code });
  const reason = (p: Promise<unknown>, code: string) =>
    expect(p).rejects.toMatchObject({ response: { code } });
  async function denied(p: Promise<unknown>) {
    const e = (await p.then(
      () => null,
      (error: unknown) => error,
    )) as { status?: number } | null;
    expect([403, 404]).toContain(e?.status);
  }
  async function erase(who: Person) {
    const data = app.get(SocialData);
    const space = await db.space.findFirstOrThrow({
      where: { ownerUserId: who.actor.userId },
    });
    const scope = { actor: who.actor, spaceId: space.id } as never;
    await db.$transaction((tx) => data.erase(tx, scope));
  }
  async function snapshot(who: Person) {
    const data = app.get(SocialData);
    const space = await db.space.findFirstOrThrow({
      where: { ownerUserId: who.actor.userId },
    });
    const budget = new ExportBudget();
    await db.$transaction((tx) =>
      data.snapshot(
        tx,
        { actor: who.actor, spaceId: space.id } as never,
        budget,
      ),
    );
    return budget.sections;
  }
  async function drain() {
    const worker = app.get(SocialLifecycle);
    for (let i = 0; i < 80; i++) if (!(await worker.consume())) return;
    throw Error('Social cleanup did not settle');
  }
  async function expire(groupId: string) {
    // The 720-hour window is a CHECK invariant; shift the whole window back.
    await db.$executeRaw`UPDATE "SharedLifecycleJob" SET "effectiveDepartureAt"="effectiveDepartureAt"-interval '721 hours',"recoveryDeadline"="recoveryDeadline"-interval '721 hours',"nextAt"=clock_timestamp()-interval '1 minute' WHERE "custodyId"=${groupId}::uuid AND state='CLOSING_GRACE'`;
  }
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
      throw Error('Owned Social schema migration failed; credentials withheld');
    const schema = new URL(sandbox.url).searchParams.get('schema')!,
      url = isolatedTestDatabaseUrl(process.env);
    db = new PrismaClient({
      adapter: new PrismaPg(
        {
          connectionString: url,
          options: '-c timezone=UTC -c search_path=' + schema,
          max: 12,
        },
        { schema },
      ),
    });
    const instance: DatabaseService = {
      client: db,
      checkConnection: async () => {
        await db.$queryRaw`SELECT 1`;
      },
      onApplicationShutdown: () => db.$disconnect(),
    };
    const root = fs.mkdtempSync(path.resolve('.tools/p606-integration-'));
    app = await testApplication({
      databaseUrl: url,
      databaseInstance: instance,
      environment: {
        STORAGE_ROOT: path.join(root, 'files'),
        SHARED_CONTROL_ROOT: path.join(root, 'control'),
        SHARED_CONTROL_KEYS: JSON.stringify({
          k1: randomBytes(48).toString('base64url'),
        }),
        SHARED_CONTROL_ACTIVE_KEY_ID: 'k1',
        SHARED_SECURITY_ACCEPTANCE_REFERENCE: 'SYNTHETIC-P606-ONLY',
      },
    });
    await app.get(SharedControl).initialize();
    groups = app.get(SocialGroupsService);
    activities = app.get(SocialActivitiesService);
    expenses = app.get(SocialExpensesService);
    planning = app.get(SocialPlanningService);
    exit = app.get(SocialGroupExitService);
    passwordHash = await (
      await app.get(AuthService).auth.$context
    ).password.hash(password);
    const rule = {
      retainAfterClosureSeconds: 0,
      audience: ['OWNER', 'ADMIN'],
      exportAuthority: ['OWNER'],
      disposalAction: 'PURGE',
    };
    await db.sharedRetentionPolicy.create({
      data: {
        version,
        approvalReference: 'SYNTHETIC-ONLY',
        configuration: {
          policyVersion: version,
          approvalReference: 'SYNTHETIC-ONLY',
          accountableOperator: 'fixture',
          applicableContexts: ['SOCIAL_GROUP', 'CONVERSATION'],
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
          backupPolicyReference: 'synthetic control',
        },
      },
    });
  }, 60000);
  beforeEach(async () => {
    await db.sharedRateLimit.deleteMany();
    alice = await person('Alice');
    bob = await person('Bob');
    carol = await person('Carol');
    dave = await person('Dave');
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await sandbox?.close();
  });

  it('Owner deletion revokes every member; seven-day recovery restores only the Owner', async () => {
    const g = await group(bob, carol);
    const independent = await activity(null);
    await attend(independent.id, bob);
    // Only the primary Owner may delete; members and outsiders cannot.
    await denied(exit.delete(bob.actor, g.id, g.revision, { password }));
    await denied(exit.delete(dave.actor, g.id, g.revision, { password }));
    await status(
      exit.delete(alice.actor, g.id, g.revision + 5, { password }),
      409,
    );
    await expect(
      exit.delete(alice.actor, g.id, g.revision, {
        password: 'wrong-password',
      }),
    ).rejects.toBeDefined();
    const deleted = await exit.delete(alice.actor, g.id, g.revision, {
      password,
    });
    expect(deleted).toMatchObject({ id: g.id, groupId: g.id });
    expect((await seat(g.id, bob)).state).toBe('REVOKED');
    expect((await seat(g.id, carol)).state).toBe('REVOKED');
    expect((await seat(g.id, alice)).state).toBe('LEFT');
    // The deleted Group is unusable for everyone, including its Owner.
    for (const who of [alice, bob, carol])
      await denied(groups.read(who.actor, g.id));
    await denied(activity(g.id));
    await denied(exit.job(bob.actor, g.id));
    // Leaving the Group never touches an unrelated independent Activity.
    expect((await activities.read(bob.actor, independent.id)).id).toBe(
      independent.id,
    );
    const job = c(await exit.job(alice.actor, g.id));
    expect(job.state).toBe('CLOSING_GRACE');
    const window = Date.parse(job.recoveryDeadline) - Date.now();
    expect(window).toBeGreaterThan(7 * 86400000 - 120000);
    expect(window).toBeLessThanOrEqual(7 * 86400000);
    // A revoked member cannot obtain a recovery proof or restore.
    await denied(exit.proof(bob.actor, g.id, job.revision, password));
    const proof = await exit.proof(alice.actor, g.id, job.revision, password);
    await denied(
      exit.recover(
        bob.actor,
        g.id,
        proof.revision,
        proof.generation,
        proof.proof,
        password,
      ),
    );
    const restored = await exit.recover(
      alice.actor,
      g.id,
      proof.revision,
      proof.generation,
      proof.proof,
      password,
    );
    expect(restored.state).toBe('CANCELED');
    expect((await groups.read(alice.actor, g.id)).state).toBe('ACTIVE');
    // No restore-driven privilege resurrection: members need new admission.
    await denied(groups.read(bob.actor, g.id));
    expect((await seat(g.id, bob)).state).toBe('REVOKED');
    const members = await groups.members(alice.actor, g.id, page);
    expect(members.items.map((m) => m.actorId)).toEqual([
      (await seat(g.id, alice)).actorId,
    ]);
    // A replayed proof cannot restore twice.
    await expect(
      exit.recover(
        alice.actor,
        g.id,
        proof.revision,
        proof.generation,
        proof.proof,
        password,
      ),
    ).rejects.toBeDefined();
  });

  it('refuses recovery after the deadline; the idempotent purge fails closed for protected records', async () => {
    const held = await group(bob),
      plain = await group(bob);
    await approved({ kind: 'GROUP', id: held.id }, '900', [bob]);
    const check = await exit.check(alice.actor, held.id);
    await exit.delete(alice.actor, held.id, check.deletion!.groupRevision, {
      password,
      outstandingBalanceConfirmation: check.deletion!.confirmation!,
    });
    await exit.delete(alice.actor, plain.id, plain.revision, { password });
    // Nothing is disposable inside the recovery window.
    await drain();
    expect(await db.socialGroup.count({ where: { id: plain.id } })).toBe(1);
    await expire(held.id);
    await expire(plain.id);
    const job = c(await exit.job(alice.actor, held.id));
    await reason(
      exit.proof(alice.actor, held.id, job.revision, password),
      'RECOVERY_UNAVAILABLE',
    );
    await drain();
    await drain(); // restart/retry: no duplicate destructive effect
    // Eligible content without protected records is disposed of.
    expect(await db.socialGroup.count({ where: { id: plain.id } })).toBe(0);
    expect(await db.sharedCustody.count({ where: { spaceId: plain.id } })).toBe(
      0,
    );
    expect(
      (
        await db.sharedLifecycleJob.findFirstOrThrow({
          where: { custodyId: plain.id },
        })
      ).state,
    ).toBe('DELETED');
    // Financial and audit records are never deleted automatically.
    const blocked = await db.sharedLifecycleJob.findFirstOrThrow({
      where: { custodyId: held.id },
    });
    expect(blocked.state).toBe('BLOCKED_POLICY');
    expect(blocked.progress).toMatchObject({
      failureCode: 'SOCIAL_PROTECTED_RECORDS_RETAINED',
    });
    expect(await db.socialGroup.count({ where: { id: held.id } })).toBe(1);
    expect(await db.socialExpense.count({ where: { groupId: held.id } })).toBe(
      1,
    );
    expect(
      await db.socialAuditEvent.count({ where: { groupId: held.id } }),
    ).toBeGreaterThan(0);
    expect(
      await db.contextAccess.count({
        where: { spaceId: held.id, state: { in: ['ACTIVE', 'SUSPENDED'] } },
      }),
    ).toBe(0);
    await denied(groups.read(alice.actor, held.id));
  });

  const eur = (who: Person, amountMinor = '300') => ({
    id: randomUUID(),
    title: 'Currency case',
    currency: 'EUR',
    amountMinor,
    payerUserId: alice.actor.userId,
    method: 'EQUAL' as const,
    incurredOn: '2030-12-01',
    shares: [{ userId: who.actor.userId }],
  });
  it('BE-18: a ledger has one supported currency, chosen before activity or fixed by the first record, then immutable and enforced', async () => {
    const g = await group(bob),
      ref: Ref = { kind: 'GROUP', id: g.id };
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerCurrency: null,
      ledgerLocked: false,
    });
    const chosen = await groups.patch(
      alice.actor,
      g.id,
      { ledgerCurrency: 'EUR' },
      (await groups.read(alice.actor, g.id)).revision,
    );
    expect(chosen).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: false,
    });
    // A different currency is refused; the ledger stays unlocked and unchanged.
    await reason(propose(bob, ref, '900', [bob]), 'LEDGER_CURRENCY_MISMATCH');
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerLocked: false,
    });
    const e = await expenses.create(bob.actor, ref, eur(bob), key());
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: true,
    });
    // Locked: changing the currency is refused; revisions and settlements must match.
    await reason(
      groups.patch(
        alice.actor,
        g.id,
        { ledgerCurrency: 'USD' },
        (await groups.read(alice.actor, g.id)).revision,
      ),
      'LEDGER_CURRENCY_LOCKED',
    );
    await reason(
      expenses.revise(
        bob.actor,
        ref,
        e.id,
        { ...eur(bob), currency: 'USD' },
        e.revision,
        key(),
      ),
      'LEDGER_CURRENCY_MISMATCH',
    );
    // Direction rule: the EUR debt (Bob owes Alice) must be effective before Bob can pay.
    await expenses.decide(
      alice.actor,
      ref,
      e.id,
      'approve',
      {},
      e.revision,
      key(),
    );
    const settlement = {
      id: randomUUID(),
      payeeUserId: alice.actor.userId,
      amountMinor: '1',
    };
    await reason(
      expenses.settle(
        bob.actor,
        ref,
        { ...settlement, currency: 'USD' },
        key(),
      ),
      'LEDGER_CURRENCY_MISMATCH',
    );
    expect(
      await expenses.settle(
        bob.actor,
        ref,
        { ...settlement, currency: 'EUR' },
        key(),
      ),
    ).toMatchObject({ currency: 'EUR' });
    // Unset ledgers are fixed atomically by the first record; a concurrent rival is refused.
    const h = await group(bob),
      href: Ref = { kind: 'GROUP', id: h.id };
    const race = await Promise.allSettled([
      propose(bob, href, '100', [bob]),
      expenses.create(bob.actor, href, eur(bob), key()),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (race.find((r) => r.status === 'rejected') as PromiseRejectedResult)
        .reason,
    ).toMatchObject({ response: { code: 'LEDGER_CURRENCY_MISMATCH' } });
    // Creation can choose the currency, for Groups and independent Activities alike.
    const created = await groups.create(
      alice.actor,
      {
        id: randomUUID(),
        name: 'Euro group',
        description: null,
        publicSummary: '',
        discoverable: false,
        ledgerCurrency: 'EUR',
        retentionPolicyVersion: version,
      },
      key(),
    );
    expect(created).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: false,
    });
    const trip = await activities.create(
      alice.actor,
      {
        id: randomUUID(),
        groupId: null,
        template: 'TRAVEL',
        title: 'Yen trip',
        description: null,
        timezone: 'UTC',
        startsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
        endsAt: new Date(Date.now() + 33 * 86400000).toISOString(),
        ledgerCurrency: 'JPY',
      },
      key(),
    );
    expect(trip).toMatchObject({ ledgerCurrency: 'JPY', ledgerLocked: false });
    await attend(trip.id, bob);
    await reason(
      propose(bob, { kind: 'ACTIVITY', id: trip.id }, '500', [bob]),
      'LEDGER_CURRENCY_MISMATCH',
    );
  });
  it('BE-18: a Group-linked Activity keeps its own ledger, inherits the Group currency at creation and never locks the Group', async () => {
    const g = await group(bob),
      gv = await groups.read(alice.actor, g.id);
    await groups.patch(
      alice.actor,
      g.id,
      { ledgerCurrency: 'EUR' },
      gv.revision,
    );
    const input = (ledgerCurrency?: string | null) => ({
      id: randomUUID(),
      groupId: g.id,
      template: 'TRAVEL' as const,
      title: 'Linked',
      description: null,
      timezone: 'UTC',
      startsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      endsAt: new Date(Date.now() + 33 * 86400000).toISOString(),
      ...(ledgerCurrency === undefined ? {} : { ledgerCurrency }),
    });
    const inherited = await activities.create(alice.actor, input(), key());
    expect(inherited).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: false,
    });
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: false,
    });
    const own = await activities.create(alice.actor, input('USD'), key());
    expect(own).toMatchObject({ ledgerCurrency: 'USD', ledgerLocked: false });
    const unset = await activities.create(alice.actor, input(null), key());
    expect(unset.ledgerCurrency).toBeNull();
    // Activity expenses post to the Activity's ledger only; the Group stays unlocked.
    await attend(inherited.id, bob);
    await reason(
      propose(bob, { kind: 'ACTIVITY', id: inherited.id }, '500', [bob]),
      'LEDGER_CURRENCY_MISMATCH',
    );
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerLocked: false,
    });
  });
  it('BE-02: former ledgers, sent invitations and own join requests are durable, authorized reads', async () => {
    const g = await group(bob, carol),
      ref: Ref = { kind: 'GROUP', id: g.id };
    await approved(ref, '900', [bob, carol]);
    expect((await expenses.formerLedgers(bob.actor, page)).items).toEqual([]);
    const check = await exit.check(bob.actor, g.id);
    await exit.leave(bob.actor, g.id, check.membershipRevision, {
      outstandingBalanceConfirmation: check.departureConfirmation!,
    });
    const former = await expenses.formerLedgers(bob.actor, page);
    expect(former.items).toEqual([
      {
        ledgerKind: 'GROUP',
        ledgerId: g.id,
        groupId: g.id,
        currency: 'USD',
        netMinor: '-450',
        owedMinor: '450',
        receivableMinor: '0',
        eligibleCounterparties: [
          {
            payeeActorId: (
              await db.sharedActor.findFirstOrThrow({
                where: { spaceId: g.id, userId: alice.actor.userId },
              })
            ).id,
            payeeUserId: null,
            displayName: 'Alice',
          },
        ],
      },
    ]);
    // Amounts and the eligible counterparty only; nobody else sees it, and a later read is identical.
    expect(JSON.stringify(former)).not.toMatch(
      /Shared dinner|private note|Private Social Group|Carol/,
    );
    expect((await expenses.formerLedgers(carol.actor, page)).items).toEqual([]);
    expect((await expenses.formerLedgers(dave.actor, page)).items).toEqual([]);
    expect((await expenses.formerLedgers(bob.actor, page)).items).toEqual(
      former.items,
    );
    // Sent invitations: inviter-authorized roles only.
    const offer = await groups.invite(
      alice.actor,
      g.id,
      {
        kind: 'MEMBERSHIP',
        memberRole: 'MEMBER',
        recipient: { userId: dave.actor.userId },
      },
      key(),
    );
    expect(
      (
        await groups.collaboration.pendingSent(alice.actor, g.id, page)
      ).items.map((i) => i.id),
    ).toContain(offer.invitation.id);
    await denied(groups.collaboration.pendingSent(carol.actor, g.id, page));
    await denied(groups.collaboration.pendingSent(bob.actor, g.id, page));
    // Own join requests: the Group name only while it is discoverable.
    const open = await groups.create(
      alice.actor,
      {
        id: randomUUID(),
        name: 'Open Group',
        description: null,
        publicSummary: 'Public',
        discoverable: true,
        retentionPolicyVersion: version,
      },
      key(),
    );
    const joinId = randomUUID();
    await groups.join(dave.actor, open.id, { id: joinId }, key());
    expect((await groups.ownRequests(dave.actor, page)).items).toEqual([
      {
        id: joinId,
        groupId: open.id,
        groupName: 'Open Group',
        state: 'PENDING',
        revision: 1,
      },
    ]);
    expect((await groups.ownRequests(carol.actor, page)).items).toEqual([]);
    await groups.patch(
      alice.actor,
      open.id,
      { discoverable: false },
      (await groups.read(alice.actor, open.id)).revision,
    );
    expect((await groups.ownRequests(dave.actor, page)).items[0]).toMatchObject(
      {
        id: joinId,
        groupName: null,
      },
    );
  });
  it('departure with open balances needs a fresh confirmation and keeps only own obligations', async () => {
    const g = await group(bob, carol, dave);
    const ref: Ref = { kind: 'GROUP', id: g.id };
    await approved(ref, '900', [bob, carol]);
    const grouped = await activity(g.id, 'Group outing'),
      independent = await activity(null);
    await activities.join(bob.actor, grouped.id, key());
    await attend(independent.id, bob);
    const before = await exit.check(bob.actor, g.id);
    expect(before).toMatchObject({
      groupId: g.id,
      deletion: null,
      obligations: [
        {
          ledgerKind: 'GROUP',
          ledgerId: g.id,
          currency: 'USD',
          netMinor: '-450',
          owedMinor: '450',
          receivableMinor: '0',
        },
      ],
    });
    // Privacy-safe: no counterparties, names or expense content.
    expect(JSON.stringify(before)).not.toMatch(
      /Shared dinner|private note|Alice/,
    );
    const revision = before.membershipRevision;
    await reason(
      exit.leave(bob.actor, g.id, revision, undefined),
      'OUTSTANDING_BALANCE_CONFIRMATION_REQUIRED',
    );
    // A balance change invalidates the earlier confirmation.
    await approved(ref, '100', [bob]);
    await reason(
      exit.leave(bob.actor, g.id, revision, {
        outstandingBalanceConfirmation: before.departureConfirmation!,
      }),
      'OUTSTANDING_BALANCE_CONFIRMATION_REQUIRED',
    );
    const fresh = await exit.check(bob.actor, g.id);
    expect(fresh.obligations[0]!.owedMinor).toBe('550');
    await exit.leave(bob.actor, g.id, revision, {
      outstandingBalanceConfirmation: fresh.departureConfirmation!,
    });
    // Group-derived access ends immediately.
    await denied(groups.read(bob.actor, g.id));
    await denied(groups.members(bob.actor, g.id, page));
    await denied(exit.check(bob.actor, g.id));
    await status(expenses.list(bob.actor, ref, page), 404);
    await denied(activities.read(bob.actor, grouped.id));
    expect((await activities.read(bob.actor, independent.id)).id).toBe(
      independent.id,
    );
    // Only the person's own obligation stays reachable.
    const own = await expenses.balances(bob.actor, ref, false);
    expect(own.items).toEqual([
      expect.objectContaining({ userId: bob.actor.userId, owedMinor: '550' }),
    ]);
    await status(expenses.balances(bob.actor, ref, true), 403);
    const settlement = await expenses.settle(
      bob.actor,
      ref,
      {
        id: randomUUID(),
        payeeUserId: alice.actor.userId,
        currency: 'USD',
        amountMinor: '550',
        note: null,
      },
      key(),
    );
    expect(
      (await expenses.settlements(bob.actor, ref, page)).items.map((s) => s.id),
    ).toEqual([settlement.id]);
    // The remaining counterparty keeps the right to confirm.
    await expenses.decideSettlement(
      alice.actor,
      ref,
      settlement.id,
      'confirm',
      {},
      settlement.revision,
      key(),
    );
    // Group notices disappear except the person's own settlement outcome.
    const notices = (await planning.notices(bob.actor, page)).items.filter(
      (n) => n.groupId === g.id,
    );
    expect(notices.every((n) => n.kind.startsWith('SETTLEMENT_'))).toBe(true);
    // Settled: no residual ledger access remains.
    await status(expenses.balances(bob.actor, ref, false), 404);
    // Export: own obligations only, minimized, no Group content.
    const sections = await snapshot(bob);
    expect(sections.socialExpenseShares!.length).toBe(2);
    expect(sections.socialSettlements!.length).toBe(1);
    expect(JSON.stringify(sections)).not.toMatch(
      /Shared dinner|private note|Group outing/,
    );
    // A member without balances leaves without any confirmation.
    const quiet = await exit.check(dave.actor, g.id);
    expect(quiet).toMatchObject({
      obligations: [],
      departureConfirmation: null,
    });
    await exit.leave(dave.actor, g.id, quiet.membershipRevision, undefined);
    await denied(groups.read(dave.actor, g.id));
  });

  it('Owner deletion with open balances requires an explicit confirmation', async () => {
    const g = await group(bob);
    await approved({ kind: 'GROUP', id: g.id }, '500', [bob]);
    const check = await exit.check(alice.actor, g.id);
    expect(check.deletion).toMatchObject({
      outstandingLedgerCount: 1,
      outstandingPartyCount: 2,
    });
    await reason(
      exit.delete(alice.actor, g.id, check.deletion!.groupRevision, {
        password,
      }),
      'OUTSTANDING_BALANCE_CONFIRMATION_REQUIRED',
    );
    await exit.delete(alice.actor, g.id, check.deletion!.groupRevision, {
      password,
      outstandingBalanceConfirmation: check.deletion!.confirmation!,
    });
    expect(await db.socialExpense.count({ where: { groupId: g.id } })).toBe(1);
  });

  it('SH-B2: a left or deleted Group does not break the unified Social calendar, and exposes nothing', async () => {
    const calendar = app.get(CalendarAggregation);
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const social = (who: Person) =>
      calendar.read(who.actor, {
        from: day(1),
        to: day(60),
        timezone: 'UTC',
        sourceKind: 'SOCIAL',
        kind: 'SOCIAL_ACTIVITY',
        limit: 100,
      });
    const ids = async (who: Person) =>
      (await social(who)).items.map((i) => i.resourceId);
    const g = await group(bob, carol);
    const grouped = await activity(g.id, 'Group calendar outing'),
      independent = await activity(null, 'Independent calendar trip');
    await activities.join(bob.actor, grouped.id, key());
    await activities.join(carol.actor, grouped.id, key());
    await attend(independent.id, bob);
    expect(await ids(bob)).toEqual(
      expect.arrayContaining([grouped.id, independent.id]),
    );
    // Bob leaves the Group while still holding his Activity participation row.
    const check = await exit.check(bob.actor, g.id);
    await exit.leave(bob.actor, g.id, check.membershipRevision, undefined);
    const afterLeave = await ids(bob);
    expect(afterLeave).toContain(independent.id);
    expect(afterLeave).not.toContain(grouped.id);
    // The Owner deletes the Group: nobody's calendar fails, and its activity is gone for everyone.
    const owner = await exit.check(alice.actor, g.id);
    await exit.delete(alice.actor, g.id, owner.deletion!.groupRevision, {
      password,
    });
    for (const who of [alice, bob, carol]) {
      const rows = await ids(who);
      expect(rows).not.toContain(grouped.id);
      if (who !== carol) expect(rows).toContain(independent.id);
    }
  });

  it('P07: a former Group member can record a first settlement to an eligible counterparty only', async () => {
    const eve = await person('Eve');
    const g = await group(bob, carol),
      ref: Ref = { kind: 'GROUP', id: g.id };
    await approved(ref, '900', [bob, carol]);
    const check = await exit.check(bob.actor, g.id);
    await exit.leave(bob.actor, g.id, check.membershipRevision, {
      outstandingBalanceConfirmation: check.departureConfirmation!,
    });
    const [row] = (await expenses.formerLedgers(bob.actor, page)).items;
    // Only the opposite-side party is offered: no Carol (also owes), no content, no other balances.
    expect(row!.eligibleCounterparties).toEqual([
      expect.objectContaining({ payeeUserId: null, displayName: 'Alice' }),
    ]);
    expect(JSON.stringify(row)).not.toMatch(/Carol|Shared dinner|private note/);
    const payeeActorId = row!.eligibleCounterparties[0]!.payeeActorId!;
    const body = {
      id: randomUUID(),
      payeeActorId,
      currency: 'USD',
      amountMinor: '450',
      note: null,
    };
    const paid = await expenses.settle(bob.actor, ref, body, key());
    expect(paid.payeeUserId).toBe(alice.actor.userId);
    // Unrelated people: an outsider caller is refused; an outsider payee is ineligible.
    await status(
      expenses.settle(eve.actor, ref, { ...body, id: randomUUID() }, key()),
      404,
    );
    await status(
      expenses.settle(
        bob.actor,
        ref,
        {
          id: randomUUID(),
          payeeUserId: eve.actor.userId,
          currency: 'USD',
          amountMinor: '1',
          note: null,
        },
        key(),
      ),
      422,
    );
    expect((await expenses.formerLedgers(eve.actor, page)).items).toEqual([]);
    // No content or membership is restored.
    await status(expenses.list(bob.actor, ref, page), 404);
    await status(expenses.balances(bob.actor, ref, true), 403);
    await denied(groups.read(bob.actor, g.id));
    await denied(groups.members(bob.actor, g.id, page));
  });

  it('P07: a former Activity participant can record a first settlement to an eligible counterparty only', async () => {
    const eve = await person('Eve');
    const trip = await activity(null, 'Solo trip'),
      ref: Ref = { kind: 'ACTIVITY', id: trip.id };
    await attend(trip.id, bob);
    await approved(ref, '600', [bob]);
    await activities.leave(bob.actor, trip.id, key());
    const [row] = (await expenses.formerLedgers(bob.actor, page)).items;
    expect(row).toMatchObject({ ledgerKind: 'ACTIVITY', ledgerId: trip.id });
    expect(row!.eligibleCounterparties).toEqual([
      {
        payeeActorId: null,
        payeeUserId: alice.actor.userId,
        displayName: 'Alice',
      },
    ]);
    const body = {
      id: randomUUID(),
      payeeUserId: alice.actor.userId,
      currency: 'USD',
      amountMinor: '600',
      note: null,
    };
    const paid = await expenses.settle(bob.actor, ref, body, key());
    expect(paid.payeeUserId).toBe(alice.actor.userId);
    await status(
      expenses.settle(
        bob.actor,
        ref,
        { ...body, id: randomUUID(), payeeUserId: eve.actor.userId },
        key(),
      ),
      422,
    );
    await status(
      expenses.settle(eve.actor, ref, { ...body, id: randomUUID() }, key()),
      404,
    );
    await status(expenses.list(bob.actor, ref, page), 404);
  });

  describe('P07 owner decision: settlements run debtor to creditor', () => {
    type Kind = 'GROUP' | 'ACTIVITY';
    async function ledger(kind: Kind, zed: Person) {
      const ref: Ref =
        kind === 'GROUP'
          ? { kind, id: (await group(bob, carol, dave, zed)).id }
          : { kind, id: (await activity(null, 'Direction trip')).id };
      if (kind === 'ACTIVITY')
        for (const who of [bob, carol, dave, zed]) await attend(ref.id, who);
      const book = async (
        payer: Person,
        amountMinor: string,
        who: Person[],
      ) => {
        const e = await expenses.create(
          bob.actor,
          ref,
          {
            id: randomUUID(),
            title: 'Direction',
            currency: 'USD',
            amountMinor,
            payerUserId: payer.actor.userId,
            method: 'EQUAL' as const,
            incurredOn: '2030-12-01',
            shares: who.map((p) => ({ userId: p.actor.userId })),
          },
          key(),
        );
        await expenses.decide(
          alice.actor,
          ref,
          e.id,
          'approve',
          {},
          e.revision,
          key(),
        );
      };
      // Alice +900, Dave +400 (creditors); Bob -850, Carol -450 (debtors); Zed has no balance.
      await book(alice, '900', [bob, carol]);
      await book(dave, '400', [bob]);
      return ref;
    }
    async function pay(
      ref: Ref,
      from: Person,
      to: Person,
      amountMinor = '100',
    ) {
      const target =
        ref.kind === 'GROUP'
          ? {
              payeeActorId: (
                await db.sharedActor.findFirstOrThrow({
                  where: { spaceId: ref.id, userId: to.actor.userId },
                })
              ).id,
            }
          : { payeeUserId: to.actor.userId };
      return expenses.settle(
        from.actor,
        ref,
        {
          id: randomUUID(),
          ...target,
          currency: 'USD',
          amountMinor,
          note: null,
        },
        key(),
      );
    }
    for (const kind of ['GROUP', 'ACTIVITY'] as const)
      it(`${kind}: new settlements need a debtor payer and an opposite-side creditor payee; history is untouched`, async () => {
        const zed = await person('Zed'),
          eve = await person('Eve');
        const ref = await ledger(kind, zed);
        // History: a pre-existing same-side record (written before the rule) is left as is.
        const legacy = await db.socialSettlement.create({
          data: {
            id: randomUUID(),
            ...(kind === 'GROUP'
              ? { groupId: ref.id }
              : { activityId: ref.id }),
            payerUserId: bob.actor.userId,
            payeeUserId: carol.actor.userId,
            currency: 'USD',
            scale: 2,
            amountMinor: 50n,
            creationKeyHash: 'a'.repeat(64),
            creationFingerprint: 'b'.repeat(64),
          },
        });
        const refused = [
          [bob, carol], // co-debtors
          [carol, bob],
          [alice, dave], // two creditors
          [dave, alice],
          [alice, bob], // a creditor cannot be the payer
          [bob, zed], // payee without an open balance
          [zed, alice], // payer without an open balance
        ] as const;
        for (const [from, to] of refused)
          await reason(pay(ref, from, to), 'PARTICIPANT_INELIGIBLE');
        // An outsider payee is ineligible and an outsider caller cannot enter the ledger.
        await status(
          expenses.settle(
            bob.actor,
            ref,
            {
              id: randomUUID(),
              payeeUserId: eve.actor.userId,
              currency: 'USD',
              amountMinor: '1',
              note: null,
            },
            key(),
          ),
          422,
        );
        await status(pay(ref, eve, alice), 404);
        const before = (await expenses.settlements(bob.actor, ref, page)).items;
        expect(before.map((s) => s.id)).toEqual([legacy.id]);
        // Valid debtor to creditor directions are accepted.
        expect(await pay(ref, bob, alice)).toMatchObject({
          payerUserId: bob.actor.userId,
          payeeUserId: alice.actor.userId,
        });
        await pay(ref, bob, dave);
        await pay(ref, carol, alice);
        const after = (await expenses.settlements(bob.actor, ref, page)).items;
        expect(after).toHaveLength(3); // Bob sees only his own records
        expect(after.find((s) => s.id === legacy.id)).toEqual(before[0]);
        // A former debtor's first payment follows the same rule.
        if (kind === 'GROUP') {
          const check = await exit.check(bob.actor, ref.id);
          await exit.leave(bob.actor, ref.id, check.membershipRevision, {
            outstandingBalanceConfirmation: check.departureConfirmation!,
          });
        } else await activities.leave(bob.actor, ref.id, key());
        const [row] = (await expenses.formerLedgers(bob.actor, page)).items;
        expect(row!.eligibleCounterparties).toHaveLength(2);
        await reason(pay(ref, bob, carol), 'PARTICIPANT_INELIGIBLE');
        await reason(pay(ref, bob, zed), 'PARTICIPANT_INELIGIBLE');
        expect(await pay(ref, bob, dave, '10')).toMatchObject({
          payeeUserId: dave.actor.userId,
        });
      });
  });
  describe('P11 over-settlement: a new settlement may not exceed what is still owed', () => {
    const EXCEEDS = 'SETTLEMENT_EXCEEDS_BALANCE';
    type Kind = 'GROUP' | 'ACTIVITY';
    // Alice +900 and Dave +400 (creditors); Bob -850 and Carol -450 (debtors).
    async function ledger(kind: Kind) {
      const ref: Ref =
        kind === 'GROUP'
          ? { kind, id: (await group(bob, carol, dave)).id }
          : { kind, id: (await activity(null, 'Over-settlement trip')).id };
      if (kind === 'ACTIVITY')
        for (const who of [bob, carol, dave]) await attend(ref.id, who);
      const book = async (
        payer: Person,
        amountMinor: string,
        who: Person[],
      ) => {
        const e = await expenses.create(
          bob.actor,
          ref,
          {
            id: randomUUID(),
            title: 'Over-settlement',
            currency: 'USD',
            amountMinor,
            payerUserId: payer.actor.userId,
            method: 'EQUAL' as const,
            incurredOn: '2030-12-01',
            shares: who.map((p) => ({ userId: p.actor.userId })),
          },
          key(),
        );
        await expenses.decide(
          alice.actor,
          ref,
          e.id,
          'approve',
          {},
          e.revision,
          key(),
        );
      };
      await book(alice, '900', [bob, carol]);
      await book(dave, '400', [bob]);
      return ref;
    }
    async function pay(
      ref: Ref,
      from: Person,
      to: Person,
      amountMinor: string,
      idemKey = key(),
      id = randomUUID(),
    ) {
      const target =
        ref.kind === 'GROUP'
          ? {
              payeeActorId: (
                await db.sharedActor.findFirstOrThrow({
                  where: { spaceId: ref.id, userId: to.actor.userId },
                })
              ).id,
            }
          : { payeeUserId: to.actor.userId };
      return expenses.settle(
        from.actor,
        ref,
        { id, ...target, currency: 'USD', amountMinor, note: null },
        idemKey,
      );
    }
    const decide = (
      ref: Ref,
      who: Person,
      s: { id: string; revision: number },
      action: 'confirm' | 'dispute' | 'cancel',
    ) =>
      expenses.decideSettlement(
        who.actor,
        ref,
        s.id,
        action,
        action === 'dispute' ? { note: 'not received' } : {},
        s.revision,
        key(),
      );
    const bobNet = async (ref: Ref) =>
      (await expenses.balances(alice.actor, ref, true)).items.find(
        (r) => r.userId === bob.actor.userId,
      )!.netMinor;
    for (const kind of ['GROUP', 'ACTIVITY'] as const) {
      it(`${kind}: one request above the debtor's balance is refused; exact and partial are accepted`, async () => {
        const ref = await ledger(kind);
        await reason(pay(ref, bob, alice, '851'), EXCEEDS);
        await status(pay(ref, bob, alice, '851'), 422);
        await reason(pay(ref, bob, dave, '401'), EXCEEDS); // creditor is owed only 400
        expect(await pay(ref, bob, dave, '400')).toMatchObject({
          amountMinor: '400',
        });
        expect(await pay(ref, bob, alice, '100')).toMatchObject({
          amountMinor: '100',
        });
        expect(await pay(ref, bob, alice, '350')).toMatchObject({
          amountMinor: '350',
        });
        await reason(pay(ref, bob, alice, '1'), EXCEEDS); // Bob's 850 is fully pending
        expect(
          (await expenses.settlements(bob.actor, ref, page)).items,
        ).toHaveLength(3);
      });
    }
    for (const kind of ['GROUP', 'ACTIVITY'] as const)
      it(`${kind}: a plain member discovers exactly whom they owe (P11B), with no one else's balance`, async () => {
        const eve = await person('Eve');
        const ref = await ledger(kind);
        // The aggregate read stays refused for a plain member (no widening).
        await reason(
          expenses.balances(bob.actor, ref, true),
          'BALANCE_PERMISSION_REQUIRED',
        );
        const mine = await expenses.balances(bob.actor, ref, false);
        const byName = (n: string) =>
          mine.payees!.find((x) => x.displayName === n)!;
        expect(mine.payees).toHaveLength(2);
        expect(byName('Alice')).toMatchObject({
          currency: 'USD',
          amountMinor: '850',
        });
        expect(byName('Dave')).toMatchObject({ amountMinor: '400' });
        const ids = mine.payees!.map((x) =>
          kind === 'GROUP' ? x.payeeActorId : x.payeeUserId,
        );
        expect(ids.every((v) => typeof v === 'string')).toBe(true);
        // Nothing about Carol (another debtor) or any other balance leaks.
        const blob = JSON.stringify(mine.payees);
        expect(blob).not.toContain(carol.actor.userId);
        expect(blob).not.toContain('Carol');
        expect(blob).not.toContain('Bob');
        expect(blob).not.toMatch(/netMinor|owedMinor|paidMinor/);
        expect(mine.items.every((r) => r.userId === bob.actor.userId)).toBe(
          true,
        );
        // A creditor has no payees; an outsider is refused.
        expect(
          (await expenses.balances(dave.actor, ref, false)).payees,
        ).toEqual([]);
        await status(expenses.balances(eve.actor, ref, false), 404);
        // Pending settlements reduce what is still owed.
        const first = await pay(ref, bob, dave, '150');
        const after = await expenses.balances(bob.actor, ref, false);
        expect(
          after.payees!.find((x) => x.displayName === 'Dave')!.amountMinor,
        ).toBe('250');
        expect(
          after.payees!.find((x) => x.displayName === 'Alice')!.amountMinor,
        ).toBe('700');
        // The exact listed amount can be recorded; one more minor unit cannot.
        const alicePayee = after.payees!.find(
          (x) => x.displayName === 'Alice',
        )!;
        const target =
          kind === 'GROUP'
            ? { payeeActorId: alicePayee.payeeActorId! }
            : { payeeUserId: alicePayee.payeeUserId! };
        await reason(
          expenses.settle(
            bob.actor,
            ref,
            {
              id: randomUUID(),
              ...target,
              currency: 'USD',
              amountMinor: '701',
              note: null,
            },
            key(),
          ),
          EXCEEDS,
        );
        expect(
          await expenses.settle(
            bob.actor,
            ref,
            {
              id: randomUUID(),
              ...target,
              currency: 'USD',
              amountMinor: alicePayee.amountMinor,
              note: null,
            },
            key(),
          ),
        ).toMatchObject({ amountMinor: '700' });
        expect(first.state).toBe('RECORDED');
        expect(
          (await expenses.balances(bob.actor, ref, false)).payees!.find(
            (x) => x.displayName === 'Alice',
          ),
        ).toBeUndefined();
      });
    for (const kind of ['GROUP', 'ACTIVITY'] as const)
      it(`${kind}: a former member still discovers payees through the own-balance read`, async () => {
        const ref = await ledger(kind);
        if (kind === 'GROUP') {
          const check = await exit.check(bob.actor, ref.id);
          await exit.leave(bob.actor, ref.id, check.membershipRevision, {
            outstandingBalanceConfirmation: check.departureConfirmation!,
          });
        } else await activities.leave(bob.actor, ref.id, key());
        const mine = await expenses.balances(bob.actor, ref, false);
        expect(mine.payees!.map((x) => x.displayName).sort()).toEqual([
          'Alice',
          'Dave',
        ]);
        expect(JSON.stringify(mine.payees)).not.toContain('Carol');
        const dave_ = mine.payees!.find((x) => x.displayName === 'Dave')!;
        expect(
          await expenses.settle(
            bob.actor,
            ref,
            {
              id: randomUUID(),
              ...(kind === 'GROUP'
                ? { payeeActorId: dave_.payeeActorId! }
                : { payeeUserId: dave_.payeeUserId! }),
              currency: 'USD',
              amountMinor: dave_.amountMinor,
              note: null,
            },
            key(),
          ),
        ).toMatchObject({ amountMinor: '400' });
      });
    it('two concurrent requests that are each below the balance but together above it: only one is recorded', async () => {
      const ref = await ledger('GROUP');
      const results = await Promise.allSettled([
        pay(ref, bob, alice, '500'),
        pay(ref, bob, alice, '500'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const rejected = results.find((r) => r.status === 'rejected') as {
        reason: { response: { code: string } };
      };
      expect(rejected.reason.response.code).toBe(EXCEEDS);
      const rows = await db.socialSettlement.findMany({
        where: { groupId: ref.id },
      });
      expect(rows).toHaveLength(1);
      // Two debtors racing for one creditor's remaining credit (Dave is owed 400).
      const dref = await ledger('GROUP');
      const race = await Promise.allSettled([
        pay(dref, bob, dave, '300'),
        pay(dref, carol, dave, '300'),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
    });
    it('a recorded (pending) settlement counts against the balance; disputed and canceled ones do not', async () => {
      const ref = await ledger('GROUP');
      const first = await pay(ref, bob, alice, '500'); // pending
      await reason(pay(ref, bob, alice, '351'), EXCEEDS);
      // Pending payments by another debtor count against the creditor's remaining credit.
      const toDave = await pay(ref, bob, dave, '300');
      await reason(pay(ref, carol, dave, '101'), EXCEEDS);
      expect(await pay(ref, carol, dave, '100')).toMatchObject({
        amountMinor: '100',
      });
      // Dispute: Alice rejects Bob's pending 500, which stops counting.
      const disputed = await decide(ref, alice, first, 'dispute');
      expect(disputed.state).toBe('DISPUTED');
      expect(await pay(ref, bob, alice, '550')).toMatchObject({
        amountMinor: '550',
      });
      // A later confirmation of the disputed record would overshoot Bob's debt now: refused.
      await reason(decide(ref, alice, disputed, 'confirm'), EXCEEDS);
      // Cancel frees the pending amount again.
      await decide(ref, bob, toDave, 'cancel');
      expect(await pay(ref, carol, dave, '300')).toMatchObject({
        amountMinor: '300',
      });
    });
    it('confirmed settlements reduce the balance; the remainder is exact', async () => {
      const ref = await ledger('GROUP');
      const s = await pay(ref, bob, alice, '600');
      const confirmed = await decide(ref, alice, s, 'confirm');
      expect(confirmed.state).toBe('CONFIRMED');
      expect(await bobNet(ref)).toBe('-250');
      await reason(pay(ref, bob, alice, '251'), EXCEEDS);
      expect(await pay(ref, bob, alice, '250')).toMatchObject({
        amountMinor: '250',
      });
    });
    for (const kind of ['GROUP', 'ACTIVITY'] as const)
      it(`${kind}: only the payee confirms; every other caller is refused and the settlement is unchanged`, async () => {
        const ref = await ledger(kind);
        const s = await pay(ref, bob, dave, '100');
        const zed = await person('Zed'); // not a member / participant
        const row = () =>
          db.socialSettlement.findUniqueOrThrow({ where: { id: s.id } });
        const before = await row();
        expect(before.state).toBe('RECORDED');
        const listed = async () =>
          (await expenses.settlements(bob.actor, ref, page)).items.find(
            (i) => i.id === s.id,
          );
        // Payer and the ledger approver (Alice) see the record but are not the payee: 403.
        for (const who of [bob, alice]) {
          await status(decide(ref, who, s, 'confirm'), 403);
          await reason(
            decide(ref, who, s, 'confirm'),
            'SETTLEMENT_COUNTERPARTY_REQUIRED',
          );
        }
        // Another member / co-participant (Carol) and a non-member cannot even see it: 404.
        for (const who of [carol, zed])
          await status(decide(ref, who, s, 'confirm'), 404);
        expect(await row()).toEqual(before);
        expect(await listed()).toMatchObject({
          state: 'RECORDED',
          revision: s.revision,
        });
        // Unauthenticated over HTTP: 401.
        const prefix = kind === 'GROUP' ? 'social-groups' : 'social-activities';
        await request_(app.getHttpServer())
          .post(
            `/api/v1/${prefix}/${ref.id}/settlements/${s.id}/decisions/confirm`,
          )
          .set('Origin', origin)
          .set('If-Match', `"${s.revision}"`)
          .set('Idempotency-Key', key())
          .send({})
          .expect(401);
        expect(await row()).toEqual(before);
        // The payee confirms.
        const done = await decide(ref, dave, s, 'confirm');
        expect(done).toMatchObject({
          state: 'CONFIRMED',
          revision: s.revision + 1,
        });
        expect((await row()).state).toBe('CONFIRMED');
      });
    it('an idempotent replay of an accepted request returns the same result and records nothing new', async () => {
      const ref = await ledger('GROUP');
      const k = key(),
        id = randomUUID();
      const first = await pay(ref, bob, alice, '850', k, id);
      expect(await pay(ref, bob, alice, '850', k, id)).toEqual(first);
      expect(
        await db.socialSettlement.count({ where: { groupId: ref.id } }),
      ).toBe(1);
      await reason(pay(ref, bob, alice, '1'), EXCEEDS);
    });
  });
  it('BE-18: an explicit Activity currency under a Group is used, locks on its own first record and never mixes with the Group', async () => {
    const g = await group(bob),
      gv = await groups.read(alice.actor, g.id);
    await groups.patch(
      alice.actor,
      g.id,
      { ledgerCurrency: 'EUR' },
      gv.revision,
    );
    const a = await activities.create(
      alice.actor,
      {
        id: randomUUID(),
        groupId: g.id,
        template: 'TRAVEL' as const,
        title: 'Dollar leg',
        description: null,
        timezone: 'UTC',
        startsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
        endsAt: new Date(Date.now() + 33 * 86400000).toISOString(),
        ledgerCurrency: 'USD',
      },
      key(),
    );
    expect(a).toMatchObject({ ledgerCurrency: 'USD', ledgerLocked: false });
    const ref: Ref = { kind: 'ACTIVITY', id: a.id };
    await attend(a.id, bob);
    await approved(ref, '500', [bob]);
    expect(await activities.read(alice.actor, a.id)).toMatchObject({
      ledgerCurrency: 'USD',
      ledgerLocked: true,
    });
    expect(await groups.read(alice.actor, g.id)).toMatchObject({
      ledgerCurrency: 'EUR',
      ledgerLocked: false,
    });
    // No mixed currencies: the Activity ledger stays USD and the Group ledger stays EUR.
    await reason(
      expenses.create(bob.actor, ref, { ...eur(bob), id: randomUUID() }, key()),
      'LEDGER_CURRENCY_MISMATCH',
    );
    await reason(
      propose(bob, { kind: 'GROUP', id: g.id }, '100', [bob]),
      'LEDGER_CURRENCY_MISMATCH',
    );
  });
  it('after Group deletion and past the deadline, parties keep only their own ledger', async () => {
    const eve = await person('Eve');
    const g = await group(bob, carol, dave);
    const ref: Ref = { kind: 'GROUP', id: g.id };
    await approved(ref, '900', [bob, carol]);
    const grouped = await activity(g.id, 'Group outing');
    await activities.join(bob.actor, grouped.id, key());
    const aref: Ref = { kind: 'ACTIVITY', id: grouped.id };
    await approved(aref, '200', [bob]);
    const check = await exit.check(alice.actor, g.id);
    await exit.delete(alice.actor, g.id, check.deletion!.groupRevision, {
      password,
      outstandingBalanceConfirmation: check.deletion!.confirmation!,
    });
    // Own balances only, in the Group ledger and the Group Activity ledger.
    expect((await expenses.balances(bob.actor, ref, false)).items).toEqual([
      expect.objectContaining({ userId: bob.actor.userId, owedMinor: '450' }),
    ]);
    expect((await expenses.balances(bob.actor, aref, false)).items).toEqual([
      expect.objectContaining({ userId: bob.actor.userId, owedMinor: '200' }),
    ]);
    await status(expenses.balances(bob.actor, ref, true), 403);
    // No Group content, membership, expenses or Activities.
    await status(expenses.list(bob.actor, ref, page), 404);
    await denied(groups.read(bob.actor, g.id));
    await denied(groups.members(bob.actor, g.id, page));
    await denied(activities.read(bob.actor, grouped.id));
    // Unrelated people, and former members without a balance: 404.
    for (const who of [dave, eve]) {
      await status(expenses.balances(who.actor, ref, false), 404);
      await status(expenses.settlements(who.actor, ref, page), 404);
    }
    await status(
      expenses.settle(
        eve.actor,
        ref,
        {
          id: randomUUID(),
          payeeUserId: alice.actor.userId,
          currency: 'USD',
          amountMinor: '1',
          note: null,
        },
        key(),
      ),
      404,
    );
    // Recording and confirming retry without duplicate financial effects.
    const body = {
        id: randomUUID(),
        payeeUserId: alice.actor.userId,
        currency: 'USD',
        amountMinor: '450',
        note: null,
      },
      once = key();
    const first = await expenses.settle(bob.actor, ref, body, once);
    expect(await expenses.settle(bob.actor, ref, body, once)).toEqual(first);
    // Only an existing counterparty may settle; nobody else is eligible.
    await expect(
      expenses.settle(
        bob.actor,
        ref,
        { ...body, id: randomUUID(), payeeUserId: eve.actor.userId },
        key(),
      ),
    ).rejects.toMatchObject({ status: 422 });
    await status(
      expenses.decideSettlement(
        carol.actor,
        ref,
        first.id,
        'confirm',
        {},
        first.revision,
        key(),
      ),
      404,
    );
    expect(
      (await expenses.settlements(bob.actor, ref, page)).items.map((s) => s.id),
    ).toEqual([first.id]);
    const confirmKey = key();
    const confirmed = await expenses.decideSettlement(
      alice.actor,
      ref,
      first.id,
      'confirm',
      {},
      first.revision,
      confirmKey,
    );
    expect(
      await expenses.decideSettlement(
        alice.actor,
        ref,
        first.id,
        'confirm',
        {},
        first.revision,
        confirmKey,
      ),
    ).toEqual(confirmed);
    expect(confirmed.state).toBe('CONFIRMED');
    expect(await db.socialSettlement.count({ where: { groupId: g.id } })).toBe(
      1,
    );
    // Bob's Group balance is settled: Group-ledger access ends there.
    await status(expenses.balances(bob.actor, ref, false), 404);
    // Past the deadline: cleanup stays policy-gated and parked.
    await expire(g.id);
    await drain();
    const parked = await db.sharedLifecycleJob.findFirstOrThrow({
      where: { custodyId: g.id },
    });
    expect(parked.state).toBe('BLOCKED_POLICY');
    expect(parked.nextAt.getUTCFullYear()).toBe(9999);
    await drain();
    expect(
      (
        await db.sharedLifecycleJob.findFirstOrThrow({
          where: { custodyId: g.id },
        })
      ).revision,
    ).toBe(parked.revision);
    await reason(
      exit.proof(alice.actor, g.id, parked.revision, password),
      'RECOVERY_UNAVAILABLE',
    );
    // The remaining obligation is still reachable by its parties only.
    expect((await expenses.balances(carol.actor, ref, false)).items).toEqual([
      expect.objectContaining({ owedMinor: '450' }),
    ]);
    await denied(groups.read(carol.actor, g.id));
    // Erasure detaches the identity; protected records survive, nothing leaks.
    await erase(carol);
    expect(await db.socialExpense.count({ where: { groupId: g.id } })).toBe(1);
    expect(await db.socialSettlement.count({ where: { groupId: g.id } })).toBe(
      1,
    );
    expect(
      await db.socialExpenseShare.count({
        where: { userId: carol.actor.userId },
      }),
    ).toBe(0);
    await status(expenses.balances(eve.actor, ref, false), 404);
    expect((await expenses.balances(bob.actor, aref, false)).items).toEqual([
      expect.objectContaining({ owedMinor: '200' }),
    ]);
  });

  it('last organizer erasure closes independent and Group-linked Activities without promotion', async () => {
    const independent = await activity(null);
    await attend(independent.id, bob);
    await activities.invite(
      alice.actor,
      independent.id,
      { userId: carol.actor.userId },
      key(),
    );
    const pending = await propose(
      bob,
      { kind: 'ACTIVITY', id: independent.id },
      '300',
      [bob],
    );
    const g = await group(bob),
      grouped = await activity(g.id, 'Group outing');
    await activities.join(bob.actor, grouped.id, key());
    await erase(alice);
    for (const id of [independent.id, grouped.id]) {
      const row = await db.socialActivity.findUniqueOrThrow({ where: { id } });
      expect(row.state).toBe('CLOSED');
      expect(row.orphanedAt).not.toBeNull();
      expect(
        await db.socialActivityParticipant.count({
          where: { activityId: id, role: 'ORGANIZER', userId: { not: null } },
        }),
      ).toBe(0);
    }
    // Pending actions that needed the organizer end; records are preserved.
    expect(
      (
        await db.socialActivityParticipant.findFirstOrThrow({
          where: { activityId: independent.id, userId: carol.actor.userId },
        })
      ).state,
    ).toBe('DECLINED');
    expect(
      (await db.socialExpense.findUniqueOrThrow({ where: { id: pending.id } }))
        .state,
    ).toBe('WITHDRAWN');
    expect((await activities.read(bob.actor, independent.id)).id).toBe(
      independent.id,
    );
  });

  it('serves the moved leave route and the lifecycle routes over HTTP', async () => {
    const g = await group(dave);
    const login = await request_(app.getHttpServer())
      .post('/api/v1/auth/sign-in/email')
      .set('Origin', origin)
      .send({ email: dave.email, password })
      .expect(200);
    const cookie = (login.headers['set-cookie'] as unknown as string[])
      .map((v) => v.split(';')[0])
      .join('; ');
    await request_(app.getHttpServer())
      .get(`/api/v1/social-groups/${g.id}/exit-check`)
      .expect(401);
    const check = await request_(app.getHttpServer())
      .get(`/api/v1/social-groups/${g.id}/exit-check`)
      .set('Cookie', cookie)
      .expect(200);
    expect(check.body).toMatchObject({ obligations: [], deletion: null });
    await request_(app.getHttpServer())
      .post(`/api/v1/social-groups/${g.id}/delete`)
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('If-Match', `"${g.revision}"`)
      .send({})
      .expect(400);
    await request_(app.getHttpServer())
      .post(`/api/v1/social-groups/${g.id}/leave`)
      .set('Cookie', cookie)
      .set('Origin', origin)
      .send({ unexpected: true })
      .set('If-Match', `"${check.body.membershipRevision}"`)
      .expect(400);
    await request_(app.getHttpServer())
      .post(`/api/v1/social-groups/${g.id}/leave`)
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('If-Match', `"${check.body.membershipRevision}"`)
      .expect(201);
    await request_(app.getHttpServer())
      .get(`/api/v1/social-groups/${g.id}/lifecycle-job`)
      .set('Cookie', cookie)
      .expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('D3: Group ledgers resolve Group actor IDs server-side without leaking identities', async () => {
    const g = await group(bob, carol),
      other = await group(dave);
    const ref = { kind: 'GROUP' as const, id: g.id },
      actorOf = async (who: Person, id = g.id) => (await seat(id, who)).actorId;
    const [a, b, cc] = [
      await actorOf(alice),
      await actorOf(bob),
      await actorOf(carol),
    ];
    const input = (shares: { actorId?: string; userId?: string }[]) => ({
      id: randomUUID(),
      title: 'Actor split',
      currency: 'USD',
      amountMinor: '1000',
      payerActorId: a,
      method: 'EQUAL' as const,
      incurredOn: '2030-12-01',
      shares,
    });
    const e = await expenses.create(
      bob.actor,
      ref,
      input([{ actorId: a }, { actorId: b }, { actorId: cc }]),
      key(),
    );
    expect(e.pending!.payerUserId).toBe(alice.actor.userId);
    expect(e.pending!.payerActorId).toBe(a);
    const ok = await expenses.decide(
      alice.actor,
      ref,
      e.id,
      'approve',
      {},
      e.revision,
      key(),
    );
    const shares = ok.effective!.shares;
    expect(shares.map((s) => s.actorId)).toEqual([a, b, cc]);
    // Exact minor units: 1000 split three ways reconciles to the total.
    expect(shares.reduce((t, s) => t + BigInt(s.shareMinor), 0n)).toBe(1000n);
    // Cross-Group, duplicate and Activity actor references are rejected.
    await reason(
      expenses.create(
        bob.actor,
        ref,
        input([{ actorId: a }, { actorId: await actorOf(dave, other.id) }]),
        key(),
      ),
      'PARTICIPANT_INELIGIBLE',
    );
    await reason(
      expenses.create(
        bob.actor,
        ref,
        input([{ actorId: a }, { userId: alice.actor.userId }]),
        key(),
      ),
      'SHARES_DUPLICATE',
    );
    const act = await activity(null);
    await reason(
      expenses.create(
        alice.actor,
        { kind: 'ACTIVITY', id: act.id },
        input([{ actorId: a }]),
        key(),
      ),
      'ACTOR_REFERENCE_UNSUPPORTED',
    );
    // A non-member cannot probe actor IDs: authorization fails first.
    await denied(
      expenses.create(
        dave.actor,
        ref,
        input([{ actorId: randomUUID() }]),
        key(),
      ),
    );
    // Balances and settlements carry actor references; payee by actor ID.
    const mine = await expenses.balances(bob.actor, ref, false);
    expect(mine.items).toEqual([
      expect.objectContaining({ userId: bob.actor.userId, actorId: b }),
    ]);
    const settled = await expenses.settle(
      bob.actor,
      ref,
      {
        id: randomUUID(),
        payeeActorId: a,
        currency: 'USD',
        amountMinor: mine.items[0]!.owedMinor,
      },
      key(),
    );
    expect(settled).toMatchObject({
      payerUserId: bob.actor.userId,
      payeeUserId: alice.actor.userId,
      payerActorId: b,
      payeeActorId: a,
    });
    await reason(
      expenses.settle(
        bob.actor,
        ref,
        {
          id: randomUUID(),
          payeeActorId: await actorOf(dave, other.id),
          currency: 'USD',
          amountMinor: '1',
        },
        key(),
      ),
      'PARTICIPANT_INELIGIBLE',
    );
  });

  it('D7: one primary Group chat with join-time history, revocation and no resurrection', async () => {
    const chat = app.get(SocialGroupConversationService),
      messaging = app.get(MessagingService);
    const g = await group(bob);
    const open = (who: Person, revision = g.revision) =>
      chat.open(
        who.actor,
        g.id,
        { id: randomUUID(), retentionPolicyVersion: version },
        revision,
        key(),
      );
    const send = (who: Person, conversationId: string, text: string) =>
      messaging.send(
        who.actor,
        conversationId,
        { id: randomUUID(), text },
        key(),
      );
    const texts = async (who: Person, conversationId: string) =>
      (
        await messaging.messages(who.actor, conversationId, { limit: 50 })
      ).items.map((m) => (m as { text?: string | null }).text);
    const admit = async (who: Person) => {
      const offer = await groups.invite(
        alice.actor,
        g.id,
        {
          kind: 'MEMBERSHIP',
          memberRole: 'MEMBER',
          recipient: { userId: who.actor.userId },
        },
        key(),
      );
      await groups.decideInvitation(
        who.actor,
        offer.invitation.id,
        offer.proof!,
        1,
        true,
      );
    };
    expect(await chat.read(alice.actor, g.id)).toEqual({
      groupId: g.id,
      conversationId: null,
      canOpen: true,
    });
    expect((await chat.read(bob.actor, g.id)).canOpen).toBe(false);
    await status(open(bob), 403);
    await reason(chat.join(bob.actor, g.id, key()), 'CONVERSATION_NOT_OPEN');
    await denied(chat.read(dave.actor, g.id));
    // Concurrent opens converge on exactly one primary conversation.
    const settled = await Promise.allSettled([open(alice), open(alice)]);
    const ids = settled.flatMap((r) =>
      r.status === 'fulfilled' ? [r.value.conversationId] : [],
    );
    expect(ids.length).toBeGreaterThan(0);
    const conversationId = (await chat.read(alice.actor, g.id)).conversationId!;
    expect(new Set(ids)).toEqual(new Set([conversationId]));
    expect(
      await db.conversation.count({
        where: { sourceKind: 'SOCIAL_GROUP', sourceId: g.id },
      }),
    ).toBe(1);
    expect((await open(alice, g.revision + 1)).conversationId).toBe(
      conversationId,
    );
    await send(alice, conversationId, 'before bob');
    await status(messaging.get(bob.actor, conversationId), 404);
    await chat.join(bob.actor, g.id, key());
    expect(await texts(bob, conversationId)).toEqual([]);
    await send(bob, conversationId, 'hello');
    // A newly admitted member sees only messages from their join point.
    await admit(carol);
    await chat.join(carol.actor, g.id, key());
    expect(await texts(carol, conversationId)).toEqual([]);
    // Departure revokes reads, sends and list visibility immediately.
    const before = await exit.check(bob.actor, g.id);
    await exit.leave(bob.actor, g.id, before.membershipRevision, undefined);
    await status(messaging.get(bob.actor, conversationId), 404);
    await status(send(bob, conversationId, 'x'), 404);
    expect(
      (await messaging.list(bob.actor, { limit: 50 })).items.map((v) => v.id),
    ).not.toContain(conversationId);
    await send(alice, conversationId, 'while bob was away');
    // Re-admission never revives the old Messaging membership.
    await admit(bob);
    await status(messaging.get(bob.actor, conversationId), 404);
    await chat.join(bob.actor, g.id, key());
    expect(await texts(bob, conversationId)).toEqual([]);
    // Deletion disables the chat for everyone; recovery restores no member.
    const current = await groups.read(alice.actor, g.id);
    await exit.delete(alice.actor, g.id, current.revision, { password });
    for (const who of [alice, bob, carol]) {
      await status(messaging.get(who.actor, conversationId), 404);
      await status(send(who, conversationId, 'deleted'), 404);
    }
    const job = c(await exit.job(alice.actor, g.id));
    const proof = await exit.proof(alice.actor, g.id, job.revision, password);
    await exit.recover(
      alice.actor,
      g.id,
      proof.revision,
      proof.generation,
      proof.proof,
      password,
    );
    for (const who of [bob, carol])
      await status(messaging.get(who.actor, conversationId), 404);
    await denied(chat.join(carol.actor, g.id, key()));
    // The recovered Owner re-joins explicitly; history restarts there.
    await status(messaging.get(alice.actor, conversationId), 404);
    await chat.join(alice.actor, g.id, key());
    expect(await texts(alice, conversationId)).toEqual([]);
  });
});
function c<T>(v: T) {
  return v as T & {
    state: string;
    revision: number;
    recoveryDeadline: string;
  };
}
