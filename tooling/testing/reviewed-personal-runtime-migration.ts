import { createHash } from 'node:crypto';
export const personalRuntimeMigrationName =
  '202612040131_personal_runtime_completion';
export function assertReviewedPersonalRuntimeMigration(sql: string) {
  if (
    createHash('sha256').update(sql).digest('hex') !==
    'd8cfc74e059fbbcf752c74ba91375b2f1924f304ee09db7fc6c37c91027f8465'
  )
    throw new Error('Unreviewed Personal runtime migration');
}
