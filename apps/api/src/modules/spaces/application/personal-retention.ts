import { ConflictException } from '@nestjs/common';
import { PersonalRetentionPolicySchema } from '@mehran/api-contracts';

/** The owner approved this single policy, not resource-age based deletion. */
export function personalRetentionPolicy(version: string | undefined) {
  if (!version)
    throw new ConflictException({ code: 'ERASURE_POLICY_UNAVAILABLE' });
  const rule = (
    resource: string,
    behavior:
      | 'RECOVERABLE_DELETE'
      | 'SOFT_DELETE'
      | 'ARCHIVE'
      | 'PERMANENT_DELETE'
      | 'NO_DELETE'
      | 'STATE_TRANSITION',
    recoveryDays: 7 | null = null,
  ) => ({ resource, behavior, recoveryDays });
  return PersonalRetentionPolicySchema.parse({
    version,
    applicableContexts: ['PERSONAL'],
    marketScope: 'OWNER_APPROVED_PERSONAL',
    accountDeletionGraceDays: 7,
    backupExpiryMaximumDays: 30,
    retentionAcknowledgementRequired: true,
    automaticResourceDeletion: false,
    resourceRules: [
      rule('TASK', 'RECOVERABLE_DELETE', 7),
      rule('NOTE', 'SOFT_DELETE'),
      rule('JOURNAL', 'SOFT_DELETE'),
      rule('MOOD', 'SOFT_DELETE'),
      rule('TIME_ENTRY', 'SOFT_DELETE'),
      rule('HABIT', 'ARCHIVE'),
      rule('GOAL', 'ARCHIVE'),
      rule('FINANCE', 'ARCHIVE'),
      rule('CAPTURE', 'STATE_TRANSITION'),
      rule('FOCUS_SESSION', 'NO_DELETE'),
      rule('PRIVATE_FILE', 'PERMANENT_DELETE'),
      rule('HISTORICAL_RECORD', 'NO_DELETE'),
    ],
  });
}
