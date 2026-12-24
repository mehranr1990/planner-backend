import { cleanupFixtureIdentities } from '../support/fixture-cleanup.js';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as c from '@mehran/api-contracts';
import { testApplication } from '../support/application.js';
import { isolatedTestDatabaseUrl } from '../../../../tooling/testing/test-database.js';
import { DatabaseService } from '../../src/platform/database/database.service.js';
import { IdentityMailService } from '../../src/platform/auth/mail.service.js';
type Actor = { id: string; spaceId: string; cookie: string };
describe('P11 focus time entry client operation identity', () => {
  let app: NestExpressApplication, db: DatabaseService, a: Actor, b: Actor;
  const users: string[] = [],
    origin = 'http://localhost:3000',
    databaseUrl = isolatedTestDatabaseUrl(process.env);
  const call = (
    actor: Actor,
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    revision?: number,
  ) => {
    const req = request(app.getHttpServer())
      [method]('/api/v1' + path)
      .set('Cookie', actor.cookie)
      .set('Origin', origin);
    if (revision !== undefined) req.set('If-Match', '"' + revision + '"');
    return req;
  };
  async function identity(): Promise<Actor> {
    const email = `p11op-${randomUUID()}@example.test`,
      password = 'test-only-habits-password-123!';
    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/sign-up/email')
      .set('Origin', origin)
      .send({ email, password, name: 'Focus fixture' })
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
    const cookie = (login.headers['set-cookie'] as unknown as string[])
        .map((v) => v.split(';')[0])
        .join('; '),
      space = await db.client.space.findFirstOrThrow({
        where: { ownerUserId: id },
      });
    return { id, spaceId: space.id, cookie };
  }

  beforeAll(async () => {
    app = await testApplication({ databaseUrl });
    db = app.get(DatabaseService);
    a = await identity();
    b = await identity();
  });
  afterAll(async () => {
    if (db) await cleanupFixtureIdentities(databaseUrl, { ids: users });
    await app?.close();
  });
  const body = (extra: object = {}) => ({
    startAt: '2024-02-01T10:00:00Z',
    endAt: '2024-02-01T11:00:00Z',
    note: 'cycle',
    ...extra,
  });
  const post = (
    actor: Actor,
    extra: object,
    key: string = randomUUID(),
    status = 201,
  ) =>
    call(actor, 'post', '/time-entries')
      .set('Idempotency-Key', key)
      .send(body(extra))
      .expect(status);
  const parse = (r: { body: unknown }) => c.TimeEntrySchema.parse(r.body);
  const count = (actor: Actor, op: string) =>
    db.client.timeEntry.count({
      where: { spaceId: actor.spaceId, clientOperationId: op },
    });
  const total = (actor: Actor) =>
    db.client.timeEntry.count({ where: { spaceId: actor.spaceId } });
  const expireIdempotency = () =>
    db.client.idempotencyRecord.deleteMany({ where: { actorUserId: a.id } });

  it('creates with an id, replays the same key and survives expiry of the idempotency record', async () => {
    const op = 'cycle-' + randomUUID(),
      key = randomUUID();
    const first = parse(await post(a, { clientOperationId: op }, key));
    expect(parse(await post(a, { clientOperationId: op }, key)).id).toBe(
      first.id,
    );
    await expireIdempotency();
    const again = parse(await post(a, { clientOperationId: op }, randomUUID()));
    expect(again.id).toBe(first.id);
    expect(await count(a, op)).toBe(1);
    expect(JSON.stringify(first)).not.toContain(op);
  });

  it('returns the current edited entry after a server-side edit without overwriting or duplicating', async () => {
    const op = 'cycle-' + randomUUID();
    const first = parse(await post(a, { clientOperationId: op }));
    const edited = parse(
      await call(a, 'patch', '/time-entries/' + first.id, first.revision)
        .send({ endAt: '2024-02-01T11:30:00Z', note: 'edited' })
        .expect(200),
    );
    await expireIdempotency();
    const retry = parse(await post(a, { clientOperationId: op }));
    expect(retry.id).toBe(first.id);
    expect(retry.revision).toBe(edited.revision);
    expect(retry.endAt).toBe('2024-02-01T11:30:00.000Z');
    expect(retry.note).toBe('edited');
    expect(await count(a, op)).toBe(1);
    const history = await call(
      a,
      'get',
      '/time-entries/' + first.id + '/history',
    ).expect(200);
    expect(c.TimePageSchema.parse(history.body).items).toHaveLength(2);
  });

  it('does not resurrect an intentionally deleted entry', async () => {
    const op = 'cycle-' + randomUUID(),
      key = randomUUID();
    const first = parse(await post(a, { clientOperationId: op }, key));
    await call(a, 'delete', '/time-entries/' + first.id, first.revision).expect(
      200,
    );
    const before = await total(a);
    // Same key inside the window and a fresh key after expiry both answer the VOID entry.
    expect(parse(await post(a, { clientOperationId: op }, key)).state).toBe(
      'VOID',
    );
    await expireIdempotency();
    const retry = parse(await post(a, { clientOperationId: op }));
    expect(retry.state).toBe('VOID');
    expect(retry.id).toBe(first.id);
    expect(await total(a)).toBe(before);
    const live = c.TimePageSchema.parse(
      (
        await call(a, 'get', '/time-entries')
          .query({ state: 'RECORDED' })
          .expect(200)
      ).body,
    );
    expect(live.items.some((e) => e.id === first.id)).toBe(false);
  });

  it('creates exactly one row for concurrent identical submissions', async () => {
    const op = 'cycle-' + randomUUID();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        // Half share a key, half use distinct keys: both paths must converge on one row.
        post(
          a,
          { clientOperationId: op },
          i % 2 ? randomUUID() : 'shared-key-' + op,
        ),
      ),
    );
    expect(new Set(results.map((r) => parse(r).id)).size).toBe(1);
    expect(await count(a, op)).toBe(1);
  });

  it('keeps the identity independent per user', async () => {
    const op = 'cycle-' + randomUUID();
    const mine = parse(await post(a, { clientOperationId: op }));
    const theirs = parse(await post(b, { clientOperationId: op }));
    expect(theirs.id).not.toBe(mine.id);
    expect(await count(a, op)).toBe(1);
    expect(await count(b, op)).toBe(1);
  });

  it('keeps existing behaviour when the id is absent and rejects malformed ids', async () => {
    const key = randomUUID();
    const one = parse(await post(a, {}, key));
    expect(parse(await post(a, {}, key)).id).toBe(one.id);
    const two = parse(await post(a, {}));
    expect(two.id).not.toBe(one.id);
    for (const bad of [
      'short',
      'has space in it',
      'x'.repeat(129),
      'bad/char/id!!',
    ]) {
      await post(a, { clientOperationId: bad }, randomUUID(), 400);
    }
    await call(a, 'post', '/time-entries')
      .send(body({ clientOperationId: 'valid-op-id-1' }))
      .expect(400);
  });
});
