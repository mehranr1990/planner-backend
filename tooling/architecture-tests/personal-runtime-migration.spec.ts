import fs from 'node:fs';
import { it, expect } from 'vitest';
import { reviewMigrations } from '../testing/migration-safety.js';
import {
  personalRuntimeMigrationName,
  assertReviewedPersonalRuntimeMigration,
} from '../testing/reviewed-personal-runtime-migration.js';
it('reviews only the exact additive Personal migration and refuses altered bytes', () => {
  const sql = fs.readFileSync(
    `prisma/migrations/${personalRuntimeMigrationName}/migration.sql`,
    'utf8',
  );
  expect(reviewMigrations()).toContain(personalRuntimeMigrationName);
  expect(() => assertReviewedPersonalRuntimeMigration(sql + '\n')).toThrow(
    'Unreviewed',
  );
  expect(sql).not.toMatch(/(?:DROP TABLE|TRUNCATE|DELETE FROM|UPDATE ")/i);
  for (const name of [
    'GoalTargetRevision_spaceId_goalId_fkey',
    'CaptureItem_spaceId_targetEventId_fkey',
    'CaptureItem_spaceId_targetReminderId_fkey',
    'CaptureItem_spaceId_targetBrainDumpPageId_fkey',
  ])
    expect(sql).toContain(name);
});
