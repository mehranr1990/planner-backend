import 'reflect-metadata';
import { it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { SharedControl } from './shared-control.js';
import { parseEnvironment } from '../../bootstrap/environment.js';
it('rechecks immutable evidence metadata and rejects tampering after signature verification was cached', async () => {
  const root = fs.mkdtempSync(path.resolve('.tools/control-integrity-'));
  const config = parseEnvironment({
    DATABASE_URL: 'postgresql://unused@localhost/unused',
    BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
    BETTER_AUTH_URL: 'http://localhost:3000',
    STORAGE_ROOT: path.join(root, 'files'),
    SHARED_CONTROL_ROOT: path.join(root, 'control'),
    SHARED_CONTROL_KEYS: JSON.stringify({
      k1: randomBytes(48).toString('base64url'),
    }),
    SHARED_CONTROL_ACTIVE_KEY_ID: 'k1',
  });
  const control = new SharedControl(config),
    spaceId = randomUUID();
  await control.initialize();
  await control.append({
    id: randomUUID(),
    spaceId,
    version: '2',
    action: 'membership.change',
    resourceId: randomUUID(),
    outcome: 'COMMITTED',
    at: new Date().toISOString(),
  });
  await expect(control.assertCurrent(spaceId, 1n)).rejects.toThrow();
  expect(await control.records()).toHaveLength(1);
  const file = fs
    .readdirSync(config.SHARED_CONTROL_ROOT!)
    .find((f) => !f.startsWith('00000000-0000-4000-8000-000000000031'))!;
  const filename = path.join(config.SHARED_CONTROL_ROOT!, file),
    envelope = JSON.parse(fs.readFileSync(filename, 'utf8'));
  envelope.signature = '0'.repeat(64);
  fs.writeFileSync(filename, JSON.stringify(envelope));
  await expect(control.records()).rejects.toThrow(
    'Invalid shared control signature',
  );
});

it('accepts only the exact signed staging/publication hard-link pair during atomic publication', async () => {
  const root = fs.mkdtempSync(path.resolve('.tools/control-publication-'));
  const config = parseEnvironment({
    DATABASE_URL: 'postgresql://unused@localhost/unused',
    BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
    BETTER_AUTH_URL: 'http://localhost:3000',
    STORAGE_ROOT: path.join(root, 'files'),
    SHARED_CONTROL_ROOT: path.join(root, 'control'),
    SHARED_CONTROL_KEYS: JSON.stringify({
      k1: randomBytes(48).toString('base64url'),
    }),
    SHARED_CONTROL_ACTIVE_KEY_ID: 'k1',
  });
  const control = new SharedControl(config),
    spaceId = randomUUID();
  await control.initialize();
  await control.append({
    id: randomUUID(),
    spaceId,
    version: '2',
    action: 'membership.change',
    resourceId: randomUUID(),
    outcome: 'COMMITTED',
    at: new Date().toISOString(),
  });
  expect(await control.records()).toHaveLength(1);
  const name = fs
      .readdirSync(config.SHARED_CONTROL_ROOT!)
      .find((name) => !name.startsWith('00000000-'))!,
    final = path.join(config.SHARED_CONTROL_ROOT!, name),
    part = path.join(
      config.SHARED_CONTROL_ROOT!,
      name.slice(0, -5) + '.' + randomUUID() + '.part',
    );
  fs.linkSync(final, part);
  expect(fs.lstatSync(final).nlink).toBe(2);
  // This is the precise filesystem state held between link() and unlink().
  expect(await control.records()).toHaveLength(1);
  await expect(control.assertCurrent(spaceId, 1n)).rejects.toThrow();
  const original = fs.readFileSync(final, 'utf8'),
    forged = JSON.parse(original);
  forged.signature = '0'.repeat(64);
  fs.writeFileSync(final, JSON.stringify(forged));
  await expect(control.records()).rejects.toThrow(
    'Invalid shared control signature',
  );
  fs.writeFileSync(final, original);
  fs.unlinkSync(part);
  expect(await control.records()).toHaveLength(1);
  const unexpected = path.join(root, 'unexpected-link');
  fs.linkSync(final, unexpected);
  fs.writeFileSync(part, 'unrelated staging inode');
  await expect(control.records()).rejects.toThrow(
    'Invalid shared control artifact',
  );
  fs.unlinkSync(part);
  fs.unlinkSync(unexpected);
  fs.linkSync(final, part);
  fs.linkSync(final, unexpected);
  expect(fs.lstatSync(final).nlink).toBe(3);
  await expect(control.records()).rejects.toThrow(
    'Invalid shared control artifact',
  );
  fs.unlinkSync(part);
  fs.unlinkSync(unexpected);
  expect(await control.records()).toHaveLength(1);
});

it('shares scans between concurrent callers without ever serving a view that began before the call', async () => {
  const root = fs.mkdtempSync(path.resolve('.tools/control-coalesce-'));
  const config = parseEnvironment({
    DATABASE_URL: 'postgresql://unused@localhost/unused',
    BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
    BETTER_AUTH_URL: 'http://localhost:3000',
    STORAGE_ROOT: path.join(root, 'files'),
    SHARED_CONTROL_ROOT: path.join(root, 'control'),
    SHARED_CONTROL_KEYS: JSON.stringify({
      k1: randomBytes(48).toString('base64url'),
    }),
    SHARED_CONTROL_ACTIVE_KEY_ID: 'k1',
  });
  const control = new SharedControl(config);
  await control.initialize();
  const spaceId = randomUUID();
  const record = () => ({
    id: randomUUID(),
    spaceId,
    version: '2',
    action: 'membership.change',
    resourceId: randomUUID(),
    outcome: 'COMMITTED' as const,
    at: new Date().toISOString(),
  });
  for (let i = 0; i < 20; i++) await control.append(record());
  // Count real directory scans.
  let scans = 0;
  const original = (
    control as unknown as { scanEntries: () => Promise<unknown> }
  ).scanEntries.bind(control);
  (control as unknown as { scanEntries: () => Promise<unknown> }).scanEntries =
    () => {
      scans += 1;
      return original();
    };
  // 40 concurrent readers: far fewer scans than callers, all views complete and valid.
  const views = await Promise.all(
    Array.from({ length: 40 }, () => control.records()),
  );
  expect(views.every((v) => v.length === 20)).toBe(true);
  expect(scans).toBeLessThanOrEqual(3);
  // A write that completes while a scan is running must be visible to a caller that asks after the write.
  const before = scans;
  const running = control.records();
  await control.append(record());
  const after = await control.records();
  expect(after).toHaveLength(21);
  expect((await running).length).toBeGreaterThanOrEqual(20);
  expect(scans).toBeGreaterThan(before);
  // A failing scan (tampering) reaches every joined caller and does not poison later scans after repair.
  const file = fs
    .readdirSync(config.SHARED_CONTROL_ROOT!)
    .find((f) => !f.startsWith('00000000-0000-4000-8000-000000000031'))!;
  const filename = path.join(config.SHARED_CONTROL_ROOT!, file);
  const good = fs.readFileSync(filename, 'utf8');
  const envelope = JSON.parse(good);
  envelope.signature = '1'.repeat(64);
  fs.chmodSync(filename, 0o600);
  fs.writeFileSync(filename, JSON.stringify(envelope));
  const settled = await Promise.allSettled(
    Array.from({ length: 10 }, () => control.records()),
  );
  expect(settled.every((s) => s.status === 'rejected')).toBe(true);
  fs.writeFileSync(filename, good);
  await expect(control.records()).resolves.toHaveLength(21);
});
