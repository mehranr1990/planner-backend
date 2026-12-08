import { createHash } from 'node:crypto';
export const personalFinalMigrationHashes: Record<string, string> = {
  '202612070132_personal_label_metadata':
    'ef15bed65c2f714bb51a89031864588873d10779341888b84277fb6c0ae58cb9',
  '202612070133_engagement_catalogs':
    'd72c0dd7fb8f69e7560b0be9d98c91cb365daa79da3ca94e9df20cc27cd65b94',
  '202612070134_account_locale_precedence':
    'dc605bbca71fc5bd447c2f9d790839f9e995338f52e70a57d69b62dee2a5273f',
  '202612070135_durable_voice_cleanup':
    'a7cd7af23186089d1371cfecff4ca875f4bc325eed673abcc8044d102ccf7f67',
};
export function assertReviewedPersonalFinalMigration(
  name: string,
  sql: string,
) {
  if (
    createHash('sha256').update(sql).digest('hex') !==
    personalFinalMigrationHashes[name]
  )
    throw new Error('Unreviewed Personal final migration');
}
