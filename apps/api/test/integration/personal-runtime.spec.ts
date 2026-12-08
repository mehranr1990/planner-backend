import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { testApplication } from '../support/application.js';
import { cleanupFixtureIdentities } from '../support/fixture-cleanup.js';
import { isolatedTestDatabaseUrl } from '../../../../tooling/testing/test-database.js';
import { DatabaseService } from '../../src/platform/database/database.service.js';
import { IdentityMailService } from '../../src/platform/auth/mail.service.js';
import * as c from '@mehran/api-contracts';
type Actor = { id: string; spaceId: string; cookie: string };
describe('Personal runtime and contract completion B01/B03-B07', () => {
  let app: NestExpressApplication, db: DatabaseService, a: Actor, b: Actor;
  const users: string[] = [],
    origin = 'http://localhost:3000',
    databaseUrl = isolatedTestDatabaseUrl(process.env);
  const call = (
    actor: Actor,
    method: 'get' | 'post' | 'patch',
    path: string,
    revision?: number,
  ) => {
    const r = request(app.getHttpServer())
      [method]('/api/v1' + path)
      .set('Cookie', actor.cookie)
      .set('Origin', origin);
    if (revision !== undefined) r.set('If-Match', '"' + revision + '"');
    return r;
  };
  async function identity(): Promise<Actor> {
    const email = `personal-runtime-${randomUUID()}@example.test`,
      password = 'test-only-personal-runtime-123!';
    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/sign-up/email')
      .set('Origin', origin)
      .send({ email, password, name: 'Personal fixture' })
      .expect(200);
    const id = signup.body.user.id as string;
    users.push(id);
    const link = new URL(
      app.get(IdentityMailService).latestForTest(email, 'verify-email')!.url,
    );
    link.searchParams.delete('callbackURL');
    await request(app.getHttpServer())
      .get(link.pathname + link.search)
      .expect(200);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/sign-in/email')
      .set('Origin', origin)
      .send({ email, password })
      .expect(200);
    const space = await db.client.space.findFirstOrThrow({
      where: { ownerUserId: id },
    });
    return {
      id,
      spaceId: space.id,
      cookie: (login.headers['set-cookie'] as unknown as string[])
        .map((v) => v.split(';')[0])
        .join('; '),
    };
  }
  beforeAll(async () => {
    app = await testApplication({
      databaseUrl,
      environment: {
        PERSONAL_ERASURE_POLICY_VERSION: 'test-personal-final-v1',
      },
    });
    db = app.get(DatabaseService);
    a = await identity();
    b = await identity();
  });
  afterAll(async () => {
    if (db) await cleanupFixtureIdentities(databaseUrl, { ids: users });
    await app?.close();
  });
  const content = (s: string) => ({
    format: 'MARKDOWN',
    version: 1,
    content: s,
  });
  const capture = async (text = 'Captured text', actor = a) =>
    c.CaptureSchema.parse(
      (
        await call(actor, 'post', '/capture')
          .set('Idempotency-Key', randomUUID())
          .send({ type: 'DRAFT', text, origin: 'quick-add' })
          .expect(201)
      ).body,
    );
  const convert = async (
    source: c.Capture,
    input: object,
    key = randomUUID(),
    actor = a,
  ) =>
    c.CaptureSchema.parse(
      (
        await call(
          actor,
          'post',
          `/capture/${source.id}/triage`,
          source.revision,
        )
          .set('Idempotency-Key', key)
          .send(input)
          .expect(200)
      ).body,
    );
  it.each(['focus', 'time', 'signals', 'estimates', 'habits'])(
    'B01: %s handles the exact handoff range for two empty Personal accounts',
    async (id) => {
      for (const actor of [a, b]) {
        const r = await call(actor, 'get', '/insights/patterns')
          .query({
            id,
            from: '2026-11-04',
            to: '2026-12-01',
            timezone: 'Asia/Tehran',
          })
          .set('Accept-Language', 'fa-IR')
          .expect(200);
        expect(c.InsightPatternResultSchema.parse(r.body).status).toBe(
          'collecting',
        );
      }
      await call(a, 'get', '/insights/patterns')
        .query({
          id,
          from: '2026-11-04',
          to: '2026-12-01',
          timezone: 'Invalid/Zone',
        })
        .expect(400);
      await call(a, 'get', '/insights/patterns')
        .query({
          id,
          from: '2026-12-01',
          to: '2026-11-04',
          timezone: 'Asia/Tehran',
        })
        .expect(400);
    },
  );
  it('B04: persists, clears and filters real Task metadata with revisions, history and isolation', async () => {
    const created = c.TaskSchema.parse(
      (
        await call(a, 'post', '/tasks')
          .send({ title: 'Energy task', energy: 'LOW', context: 'DEEP_WORK' })
          .expect(201)
      ).body,
    );
    expect(created).toMatchObject({ energy: 'LOW', context: 'DEEP_WORK' });
    const path = '/tasks/' + created.id;
    expect((await call(a, 'get', path).expect(200)).body).toMatchObject({
      energy: 'LOW',
      context: 'DEEP_WORK',
    });
    expect(
      (
        await call(a, 'get', '/tasks')
          .query({ energy: 'LOW', context: 'DEEP_WORK' })
          .expect(200)
      ).body.items.map((v: { id: string }) => v.id),
    ).toContain(created.id);
    expect(
      (await call(b, 'get', '/tasks').query({ energy: 'LOW' }).expect(200)).body
        .items,
    ).toEqual([]);
    await call(b, 'patch', path, created.revision)
      .send({ energy: 'HIGH' })
      .expect(404);
    const edited = (
      await call(a, 'patch', path, created.revision)
        .send({ energy: 'HIGH', context: 'ADMIN_WORK' })
        .expect(200)
    ).body;
    await call(a, 'patch', path, created.revision)
      .send({ energy: 'MEDIUM' })
      .expect(409);
    const cleared = (
      await call(a, 'patch', path, edited.revision)
        .send({ energy: null, context: null })
        .expect(200)
    ).body;
    expect(cleared).toMatchObject({ energy: null, context: null });
    expect(
      (await call(a, 'get', path + '/history').expect(200)).body.items.filter(
        (r: { fields: string[] }) => r.fields.includes('energy'),
      ),
    ).toHaveLength(3);
    await call(a, 'patch', path, cleared.revision)
      .send({ energy: 'invented' })
      .expect(400);
  });
  it('B05: Goal target text survives readback, edits and clearing with immutable history', async () => {
    const created = c.GoalSchema.parse(
      (
        await call(a, 'post', '/goals')
          .set('Idempotency-Key', randomUUID())
          .send({
            title: 'Target goal',
            horizon: 'SHORT_TERM',
            targetText: 'Read Persian poetry',
          })
          .expect(201)
      ).body,
    );
    const path = '/goals/' + created.id;
    expect((await call(a, 'get', path).expect(200)).body.targetText).toBe(
      'Read Persian poetry',
    );
    const edited = (
      await call(a, 'patch', path, created.revision)
        .send({ targetText: 'Write a reflection' })
        .expect(200)
    ).body;
    await call(a, 'patch', path, created.revision)
      .send({ targetText: 'stale' })
      .expect(409);
    expect(
      (
        await call(a, 'patch', path, edited.revision)
          .send({ targetText: null })
          .expect(200)
      ).body.targetText,
    ).toBeNull();
    const history = c.GoalTargetHistorySchema.parse(
      (await call(a, 'get', path + '/target-history').expect(200)).body,
    );
    expect(history.items.map((v) => v.targetText)).toEqual([
      'Read Persian poetry',
      'Write a reflection',
      null,
    ]);
    await call(b, 'get', path + '/target-history').expect(404);
    await call(a, 'patch', path, edited.revision + 1)
      .send({ targetText: ' ' })
      .expect(400);
    expect(
      (await call(a, 'get', path + '/metrics').expect(200)).body.items,
    ).toEqual([]);
  });
  it('B06: one-off REST is idempotent and neutral; correction preserves history and restores due statistics', async () => {
    const h = (
      await call(a, 'post', '/habits')
        .set('Idempotency-Key', randomUUID())
        .send({
          title: 'Rest policy',
          type: 'CHECKBOX',
          unit: 'COUNT',
          target: '1',
          timezone: 'Asia/Tehran',
          schedule: {
            version: 1,
            startDate: '2024-01-01',
            rule: { kind: 'DAILY' },
          },
        })
        .expect(201)
    ).body;
    const path = '/habits/' + h.id;
    for (const localDate of ['2024-01-01', '2024-01-03'])
      await call(a, 'post', path + '/entries')
        .set('Idempotency-Key', randomUUID())
        .send({ habitRevision: h.revision, localDate, action: 'LOG' })
        .expect(201);
    const key = randomUUID(),
      body = {
        habitRevision: h.revision,
        localDate: '2024-01-02',
        action: 'REST',
      };
    const rest = c.HabitEntrySchema.parse(
      (
        await call(a, 'post', path + '/entries')
          .set('Idempotency-Key', key)
          .send(body)
          .expect(201)
      ).body,
    );
    expect(rest).toMatchObject({ kind: 'REST', value: null });
    expect(
      (
        await call(a, 'post', path + '/entries')
          .set('Idempotency-Key', key)
          .send(body)
          .expect(201)
      ).body.id,
    ).toBe(rest.id);
    await call(a, 'post', path + '/entries')
      .set('Idempotency-Key', randomUUID())
      .send(body)
      .expect(409);
    const statsPath =
      path + '/stats?from=2024-01-01&to=2024-01-04&asOfDate=2024-01-03';
    const stats = c.HabitStatsSchema.parse(
      (await call(a, 'get', statsPath).expect(200)).body,
    );
    expect(stats).toMatchObject({
      completed: 2,
      missed: 0,
      currentStreak: 2,
      completionRate: { numerator: 2, denominator: 2 },
    });
    expect(stats.days[1]!.outcome).toBe('REST');
    await call(b, 'patch', path + '/entries/' + rest.id, rest.revision)
      .send({ habitRevision: h.revision, void: true })
      .expect(404);
    await call(a, 'patch', path + '/entries/' + rest.id, rest.revision)
      .send({ habitRevision: h.revision, void: true })
      .expect(200);
    expect((await call(a, 'get', statsPath).expect(200)).body).toMatchObject({
      missed: 1,
      currentStreak: 1,
    });
    await call(a, 'patch', path, h.revision)
      .send({ type: 'QUANTITY', unit: 'ML' })
      .expect(400);
    expect(
      await db.client.habitEntry.count({
        where: { habitId: h.id, logicalId: rest.id },
      }),
    ).toBe(2);
  });
  it('B03: origin, snooze, archive and drop persist and expired snoozes re-enter Inbox', async () => {
    const source = await capture();
    const path = '/capture/' + source.id;
    const snoozed = c.CaptureSchema.parse(
      (
        await call(a, 'patch', path, source.revision)
          .send({ snoozedUntil: new Date(Date.now() + 3600000).toISOString() })
          .expect(200)
      ).body,
    );
    expect((await call(a, 'get', path).expect(200)).body).toMatchObject({
      state: 'SNOOZED',
      origin: 'quick-add',
    });
    expect(
      (
        await call(a, 'get', '/capture').query({ state: 'SNOOZED' }).expect(200)
      ).body.items.map((v: { id: string }) => v.id),
    ).toContain(source.id);
    await db.client.captureItem.update({
      where: { id: source.id },
      data: { snoozedUntil: new Date(Date.now() - 1000) },
    });
    expect((await call(a, 'get', path).expect(200)).body.state).toBe('INBOX');
    expect(
      (
        await call(a, 'get', '/search/personal')
          .query({ q: source.text, types: 'CAPTURE' })
          .expect(200)
      ).body.items.map((v: { id: string }) => v.id),
    ).toContain(source.id);
    expect(
      (await call(a, 'get', '/capture').expect(200)).body.items.map(
        (v: { id: string }) => v.id,
      ),
    ).toContain(source.id);
    const dropped = (
      await call(a, 'patch', path, snoozed.revision)
        .send({ dropped: true })
        .expect(200)
    ).body;
    expect((await call(a, 'get', path).expect(200)).body.state).toBe('DROPPED');
    const restored = (
      await call(a, 'patch', path, dropped.revision)
        .send({ dropped: false })
        .expect(200)
    ).body;
    expect(
      (
        await call(a, 'patch', path, restored.revision)
          .send({ archive: true })
          .expect(200)
      ).body.state,
    ).toBe('ARCHIVED');
    await call(b, 'get', path).expect(404);
  });
  it('B01: Habit patterns exclude partial, skipped, rest, paused and voided observations using historical schedules', async () => {
    const actor = await identity();
    const h = (
      await call(actor, 'post', '/habits')
        .set('Idempotency-Key', randomUUID())
        .send({
          title: 'Measured habit',
          type: 'QUANTITY',
          unit: 'PAGE',
          target: '2',
          timezone: 'Asia/Tehran',
          schedule: {
            version: 1,
            startDate: '2024-01-01',
            rule: { kind: 'DAILY' },
          },
        })
        .expect(201)
    ).body;
    for (let d = 1; d <= 10; d++)
      await call(actor, 'post', '/moods')
        .set('Idempotency-Key', randomUUID())
        .send({
          mood: 4,
          energy: null,
          localDate: '2024-01-' + String(d).padStart(2, '0'),
          timezone: 'Asia/Tehran',
        })
        .expect(201);
    let completedId: string | undefined;
    for (const [localDate, action, value] of [
      ['2024-01-01', 'LOG', '1'],
      ['2024-01-02', 'REST', undefined],
      ['2024-01-03', 'SKIP', undefined],
      ['2024-01-04', 'LOG', '2'],
      ['2024-01-05', 'LOG', '2'],
    ] as const) {
      const e = (
        await call(actor, 'post', `/habits/${h.id}/entries`)
          .set('Idempotency-Key', randomUUID())
          .send({
            habitRevision: h.revision,
            localDate,
            action,
            ...(value ? { value } : {}),
          })
          .expect(201)
      ).body;
      if (localDate === '2024-01-04') completedId = e.id;
    }
    const paused = (
      await call(actor, 'patch', '/habits/' + h.id, h.revision)
        .send({
          status: 'PAUSED',
          effectiveFrom: '2024-01-05',
          confirmHistoricalChange: true,
        })
        .expect(200)
    ).body;
    const q = {
      id: 'habits',
      from: '2024-01-01',
      to: '2024-01-10',
      timezone: 'Asia/Tehran',
    };
    expect(
      (await call(actor, 'get', '/insights/patterns').query(q).expect(200))
        .body,
    ).toMatchObject({
      status: 'ready',
      pattern: {
        rows: [{ habitId: h.id, days: 1, doneMood: 4, notDoneMood: 4 }],
      },
    });
    await call(actor, 'patch', `/habits/${h.id}/entries/${completedId}`, 1)
      .send({ habitRevision: paused.revision, void: true })
      .expect(200);
    expect(
      (await call(actor, 'get', '/insights/patterns').query(q).expect(200))
        .body,
    ).toMatchObject({ status: 'ready', pattern: { rows: [] } });
  });
  it('B03/B07: Journal append commits once with both revisions and authoritative historical date routing', async () => {
    const journal = c.JournalEntrySchema.parse(
      (
        await call(a, 'post', '/journal/entries')
          .set('Idempotency-Key', randomUUID())
          .send({
            localDate: '2024-01-01',
            timezone: 'Asia/Tehran',
            content: content('Original reflection'),
          })
          .expect(201)
      ).body,
    );
    const source = await capture('Append reflection'),
      key = randomUUID(),
      body = {
        action: 'APPEND_JOURNAL',
        journalId: journal.id,
        targetRevision: journal.revision,
        content: content('Append reflection'),
      };
    const done = await convert(source, body, key);
    expect(done).toMatchObject({
      state: 'TRIAGED',
      targetJournalId: journal.id,
    });
    expect((await convert(source, body, key)).id).toBe(source.id);
    expect(
      (await call(a, 'get', '/journal/entries/' + journal.id).expect(200)).body
        .content.content,
    ).toBe('Original reflection\n\nAppend reflection');
    expect(
      (await call(a, 'get', '/capture/' + source.id).expect(200)).body
        .targetJournalId,
    ).toBe(journal.id);
    const stale = await capture();
    await call(a, 'post', '/capture/' + stale.id + '/triage', stale.revision)
      .set('Idempotency-Key', randomUUID())
      .send(body)
      .expect(409);
    expect(
      (await call(a, 'get', '/capture/' + stale.id).expect(200)).body.state,
    ).toBe('INBOX');
    const foreign = await capture('foreign', b);
    await call(
      b,
      'post',
      '/capture/' + foreign.id + '/triage',
      foreign.revision,
    )
      .set('Idempotency-Key', randomUUID())
      .send({ ...body, targetRevision: 2 })
      .expect(404);
    const q = {
      q: 'Append reflection',
      types: 'JOURNAL',
      includeJournal: 'true',
    };
    const found = c.PersonalSearchPageSchema.parse(
      (await call(a, 'get', '/search/personal').query(q).expect(200)).body,
    );
    expect(found.items).toContainEqual(
      expect.objectContaining({ id: journal.id, localDate: '2024-01-01' }),
    );
    expect(
      (await call(b, 'get', '/search/personal').query(q).expect(200)).body
        .items,
    ).toEqual([]);
    expect(
      (
        await call(a, 'get', '/search/personal')
          .query({ q: 'Append reflection' })
          .expect(200)
      ).body.sources,
    ).not.toContain('JOURNAL');
  });
  it('B03: links existing eligible destinations without duplication and keeps conversion immutable', async () => {
    const t = (
      await call(a, 'post', '/tasks')
        .send({ title: 'Existing target' })
        .expect(201)
    ).body;
    const source = await capture(),
      before = await db.client.task.count({ where: { spaceId: a.spaceId } });
    const done = await convert(source, {
      action: 'LINK_TASK',
      targetId: t.id,
      targetRevision: t.revision,
    });
    expect(done.targetTaskId).toBe(t.id);
    expect(await db.client.task.count({ where: { spaceId: a.spaceId } })).toBe(
      before,
    );
    await call(a, 'patch', '/capture/' + source.id, done.revision)
      .send({ archive: false })
      .expect(409);
    const foreign = await capture('foreign', b);
    await call(
      b,
      'post',
      '/capture/' + foreign.id + '/triage',
      foreign.revision,
    )
      .set('Idempotency-Key', randomUUID())
      .send({ action: 'LINK_TASK', targetId: t.id, targetRevision: t.revision })
      .expect(404);
  });
  it('B03: creates and durably links Event, Reminder and Brain Dump destinations atomically', async () => {
    const event = await convert(await capture(), {
      action: 'CREATE_EVENT',
      event: {
        title: 'Captured event',
        schedule: {
          kind: 'ALL_DAY',
          timezone: 'Asia/Tehran',
          startDate: '2026-12-04',
          endDate: '2026-12-05',
        },
      },
    });
    expect(event.targetEventId).toEqual(expect.any(String));
    const e = (
      await call(a, 'get', '/calendar/events/' + event.targetEventId).expect(
        200,
      )
    ).body;
    expect(
      (
        await convert(await capture(), {
          action: 'LINK_EVENT',
          targetId: e.id,
          targetRevision: e.revision,
        })
      ).targetEventId,
    ).toBe(e.id);
    const reminder = await convert(await capture(), {
      action: 'CREATE_REMINDER',
      reminder: {
        title: 'Captured reminder',
        rule: {
          version: 1,
          kind: 'ABSOLUTE',
          at: new Date(Date.now() + 3600000).toISOString(),
        },
      },
    });
    expect(reminder.targetReminderId).toEqual(expect.any(String));
    const r = (
      await call(a, 'get', '/reminders/' + reminder.targetReminderId).expect(
        200,
      )
    ).body;
    expect(
      (
        await convert(await capture(), {
          action: 'LINK_REMINDER',
          targetId: r.id,
          targetRevision: r.revision,
        })
      ).targetReminderId,
    ).toBe(r.id);
    const dump = await convert(await capture('Brain Dump destination'), {
      action: 'CREATE_BRAIN_DUMP',
      day: '2024-02-01',
      targetRevision: 0,
    });
    expect(dump.targetBrainDumpDay).toBe('2024-02-01');
    const page = (
      await call(a, 'get', '/brain-dump/pages/2024-02-01').expect(200)
    ).body;
    expect(page.lines).toHaveLength(1);
    const linked = await convert(await capture(), {
      action: 'LINK_BRAIN_DUMP',
      day: '2024-02-01',
      targetRevision: page.revision,
    });
    expect(linked.targetBrainDumpPageId).toBe(dump.targetBrainDumpPageId);
    expect(
      (await call(a, 'get', '/brain-dump/pages/2024-02-01').expect(200)).body
        .lines,
    ).toHaveLength(1);
    expect(
      (await call(a, 'get', '/capture/' + dump.id).expect(200)).body
        .targetBrainDumpPageId,
    ).toBe(dump.targetBrainDumpPageId);
  });
  it('C01: exposes only the approved Personal policy with owner isolation, revisions and no destructive resource policy', async () => {
    const catalog = await call(a, 'get', '/retention-policies')
      .query({ context: 'PERSONAL' })
      .expect(200);
    expect(catalog.body.items).toHaveLength(1);
    expect(catalog.body.items[0]).toMatchObject({
      version: 'test-personal-final-v1',
      automaticResourceDeletion: false,
      accountDeletionGraceDays: 7,
      backupExpiryMaximumDays: 30,
    });
    const current = await call(
      a,
      'get',
      '/spaces/' + a.spaceId + '/retention',
    ).expect(200);
    expect(current.body.kind).toBe('PERSONAL');
    expect(current.body.canChange).toBe(false);
    await call(b, 'get', '/spaces/' + a.spaceId + '/retention').expect(404);
    await request(app.getHttpServer())
      .put('/api/v1/spaces/' + a.spaceId + '/retention')
      .set('Cookie', a.cookie)
      .set('Origin', origin)
      .set('If-Match', '"' + current.body.revision + '"')
      .send({ policyVersion: 'test-personal-final-v1' })
      .expect(200);
    await request(app.getHttpServer())
      .put('/api/v1/spaces/' + a.spaceId + '/retention')
      .set('Cookie', a.cookie)
      .set('Origin', origin)
      .set('If-Match', '"' + current.body.revision + '"')
      .send({ policyVersion: 'unapproved-policy' })
      .expect(409);
    expect(
      await db.client.securityAuditEvent.count({
        where: { actorUserId: a.id, action: 'PERSONAL_RETENTION_CONFIRM' },
      }),
    ).toBe(1);
  });
  it('C03: label archive preserves assignments, rejects new assignment, restores, clears color and fences revisions', async () => {
    const task = (
      await call(a, 'post', '/tasks')
        .send({ title: 'Label archive fixture' })
        .expect(201)
    ).body;
    const label = (
      await call(a, 'post', '/labels')
        .send({ name: 'Label fixture', color: '#12aBef' })
        .expect(201)
    ).body;
    const bound = await request(app.getHttpServer())
      .put('/api/v1/tasks/' + task.id + '/labels/' + label.id)
      .set('Cookie', a.cookie)
      .set('Origin', origin)
      .set('If-Match', '"' + task.revision + '"')
      .send({})
      .expect(200);
    const archived = (
      await call(a, 'patch', '/labels/' + label.id, label.revision)
        .send({ archived: true })
        .expect(200)
    ).body;
    expect(archived.archivedAt).not.toBeNull();
    expect(
      (
        await call(a, 'get', '/tasks/' + task.id + '/labels').expect(200)
      ).body.items.map((r: { id: string }) => r.id),
    ).toContain(label.id);
    expect(
      (
        await call(a, 'get', '/labels').query({ archived: 'false' }).expect(200)
      ).body.items.map((r: { id: string }) => r.id),
    ).not.toContain(label.id);
    await request(app.getHttpServer())
      .put('/api/v1/tasks/' + task.id + '/labels/' + label.id)
      .set('Cookie', a.cookie)
      .set('Origin', origin)
      .set('If-Match', '"' + bound.body.revision + '"')
      .send({})
      .expect(200);
    const newTask = (
      await call(a, 'post', '/tasks')
        .send({ title: 'No archived assignment' })
        .expect(201)
    ).body;
    await request(app.getHttpServer())
      .put('/api/v1/tasks/' + newTask.id + '/labels/' + label.id)
      .set('Cookie', a.cookie)
      .set('Origin', origin)
      .set('If-Match', '"' + newTask.revision + '"')
      .send({})
      .expect(409);
    await call(b, 'get', '/labels/' + label.id).expect(404);
    await call(a, 'patch', '/labels/' + label.id, label.revision)
      .send({ archived: false })
      .expect(409);
    const restored = (
      await call(a, 'patch', '/labels/' + label.id, archived.revision)
        .send({ archived: false, color: null })
        .expect(200)
    ).body;
    expect(restored).toMatchObject({ archivedAt: null, color: null });
    await call(a, 'post', '/labels')
      .send({ name: 'Invalid color', color: 'red' })
      .expect(400);
  });
  it('C09: Personal projection pages bind filters and actor, retain canonical identity and exclude other owner rows', async () => {
    const first = (
      await call(a, 'post', '/tasks')
        .send({ title: 'Unified fixture A' })
        .expect(201)
    ).body;
    await call(a, 'post', '/tasks')
      .send({ title: 'Unified continuation fixture' })
      .expect(201);
    const foreign = (
      await call(b, 'post', '/tasks')
        .send({ title: 'Unified fixture B' })
        .expect(201)
    ).body;
    const page = (
      await call(a, 'get', '/me/work/aggregate')
        .query({ resourceKind: 'TASK', sourceKind: 'PERSONAL', limit: 1 })
        .expect(200)
    ).body;
    c.UnifiedPersonalPageSchema.parse(page);
    expect(page.items[0].source.contextId).toBe(a.spaceId);
    expect(page.items[0].navigation.path).toBe(
      '/api/v1/tasks/' + page.items[0].id,
    );
    expect(page.items.some((i: { id: string }) => i.id === foreign.id)).toBe(
      false,
    );
    expect(page.nextCursor).not.toBeNull();
    await call(a, 'get', '/me/work/aggregate')
      .query({
        resourceKind: 'TASK',
        sourceKind: 'PERSONAL',
        workspaceId: a.spaceId,
        limit: 1,
        cursor: page.nextCursor,
      })
      .expect(400);
    expect(
      (
        await call(a, 'get', '/me/work/aggregate')
          .query({
            resourceKind: 'TASK',
            sourceKind: 'PERSONAL',
            workspaceId: b.spaceId,
          })
          .expect(200)
      ).body.items,
    ).toEqual([]);
    await call(b, 'get', '/me/work/aggregate')
      .query({
        resourceKind: 'TASK',
        sourceKind: 'PERSONAL',
        limit: 1,
        cursor: page.nextCursor,
      })
      .expect(400);
    await call(a, 'get', '/me/work/aggregate')
      .query({
        resourceKind: 'GOAL',
        sourceKind: 'PERSONAL',
        limit: 1,
        cursor: page.nextCursor,
      })
      .expect(400);
    const all = (
      await call(a, 'get', '/me/work/aggregate')
        .query({ resourceKind: 'TASK', sourceKind: 'PERSONAL', limit: 100 })
        .expect(200)
    ).body;
    expect(all.items.some((i: { id: string }) => i.id === first.id)).toBe(true);
  });

  it('C09: Calendar occurrence paging and workload preserve timezone, overlap and unknown estimates', async () => {
    const from = '2032-01-05',
      to = '2032-01-08';
    const event = (
      await call(a, 'post', '/calendar/events')
        .set('Idempotency-Key', randomUUID())
        .send({
          title: 'Canonical recurring event',
          schedule: {
            kind: 'TIMED',
            timezone: 'UTC',
            localStart: from + 'T12:00',
            localEnd: from + 'T13:00',
          },
          recurrence: {
            version: 1,
            startDate: from,
            endDate: '2032-01-07',
            localTime: '12:00',
            timezone: 'UTC',
            rule: { kind: 'DAILY', interval: 1 },
            exclusionDates: [],
          },
        })
        .expect(201)
    ).body;
    await call(b, 'post', '/calendar/events')
      .set('Idempotency-Key', randomUUID())
      .send({
        title: 'Foreign event',
        schedule: {
          kind: 'ALL_DAY',
          timezone: 'UTC',
          startDate: from,
          endDate: to,
        },
      })
      .expect(201);
    const identities: string[] = [];
    let cursor: string | undefined;
    do {
      const result = (
        await call(a, 'get', '/me/calendar/aggregate')
          .query({
            from,
            to,
            timezone: 'UTC',
            sourceKind: 'PERSONAL',
            kind: 'EVENT',
            limit: 1,
            ...(cursor ? { cursor } : {}),
          })
          .expect(200)
      ).body;
      c.UnifiedCalendarPageSchema.parse(result);
      identities.push(
        ...result.items.map((i: c.UnifiedCalendarItem) => {
          expect(i.resourceId).toBe(event.id);
          expect(i.identity).toBe('calendar:' + i.occurrence!.identity);
          return i.identity;
        }),
      );
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(identities).size).toBe(3);
    for (const [start, end] of [
      ['09:00', '10:00'],
      ['09:30', '11:00'],
    ])
      await call(a, 'post', '/calendar/time-blocks')
        .set('Idempotency-Key', randomUUID())
        .send({
          title: 'Capacity fixture',
          schedule: {
            kind: 'TIMED',
            timezone: 'UTC',
            localStart: from + 'T' + start,
            localEnd: from + 'T' + end,
          },
        })
        .expect(201);
    const estimated = (
      await call(a, 'post', '/tasks')
        .send({
          title: 'Estimated scheduled',
          plannedStartAt: from + 'T09:00:00.000Z',
        })
        .expect(201)
    ).body;
    await call(
      a,
      'patch',
      '/tasks/' + estimated.id + '/productivity',
      estimated.revision,
    )
      .send({ estimatedMinutes: 30 })
      .expect(200);
    await call(a, 'post', '/tasks')
      .send({ title: 'Unestimated deadline', dueAt: from + 'T10:00:00.000Z' })
      .expect(201);
    const load = (
      await call(a, 'get', '/me/work/workload')
        .query({ from, to, timezone: 'UTC', sourceKind: 'PERSONAL' })
        .expect(200)
    ).body;
    expect(load).toMatchObject({
      eligibleTaskCount: 2,
      scheduledTaskCount: 1,
      unscheduledTaskCount: 1,
      estimatedTaskCount: 1,
      unestimatedTaskCount: 1,
      estimatedMinutes: 30,
      reservedMinutes: 120,
    });
  });
  it('C09: a hundred identical titles page deterministically by canonical ID with no owner leakage', async () => {
    const ids = Array.from({ length: 101 }, () => randomUUID()).sort();
    await db.client.task.createMany({
      data: ids.map((id) => ({
        id,
        spaceId: a.spaceId,
        createdByUserId: a.id,
        title: 'Same display title',
        scheduledDate: new Date('2033-06-01T00:00:00Z'),
      })),
    });
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const r = (
        await call(a, 'get', '/me/work/aggregate')
          .query({
            resourceKind: 'TASK',
            sourceKind: 'PERSONAL',
            from: '2033-06-01',
            to: '2033-06-02',
            timezone: 'UTC',
            limit: 25,
            ...(cursor ? { cursor } : {}),
          })
          .expect(200)
      ).body;
      found.push(...r.items.map((i: { id: string }) => i.id));
      cursor = r.nextCursor ?? undefined;
    } while (cursor);
    expect(found).toEqual(ids);
    expect(new Set(found).size).toBe(101);
    expect(
      (
        await call(b, 'get', '/me/work/aggregate')
          .query({
            resourceKind: 'TASK',
            sourceKind: 'PERSONAL',
            from: '2033-06-01',
            to: '2033-06-02',
            timezone: 'UTC',
          })
          .expect(200)
      ).body.items,
    ).toEqual([]);
  });
});
