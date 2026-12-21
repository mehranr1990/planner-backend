export * from './admin-commerce.js';
import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
]);
export const RequestIdSchema = z.string().uuid();
export const ApiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z
      .array(z.strictObject({ path: z.string(), code: z.string() }))
      .optional(),
    requestId: RequestIdSchema,
  }),
});
export const EmptyQuerySchema = z.strictObject({});
export const LiveHealthSchema = z.strictObject({ status: z.literal('ok') });
export const ReadyHealthSchema = z.strictObject({
  status: z.literal('ok'),
  checks: z.strictObject({ database: z.literal('up') }),
});
export const healthRoutes = {
  live: '/health/live',
  ready: '/health/ready',
} as const;
export type ApiError = z.infer<typeof ApiErrorSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export * from './account.js';
export * from './auth.js';
export * from './foundation.js';
export * from './files.js';
export * from './tasks.js';
export * from './task-tools.js';
export * from './recurrence.js';
export * from './planning.js';
export * from './calendar.js';
export * from './habits.js';

export * from './goals.js';

export * from './focus.js';

export * from './writing.js';
export * from './voice-files.js';

export * from './finance.js';
export * from './finance-currencies.js';

export * from './notifications.js';
export * from './insights.js';
export * from './sync.js';
export * from './lifecycle.js';
export * from './collaboration.js';
export * from './projects.js';
export * from './project-overview.js';
export * from './work.js';
export * from './project-tools.js';
export * from './project-execution.js';
export * from './project-collaboration.js';
export * from './project-transfer.js';
export * from './project-lifecycle.js';
export * from './teams.js';
export * from './team-work.js';
export * from './team-analytics.js';

export * from './team-interactions.js';
export * from './team-completion.js';

export * from './team-lifecycle.js';

export * from './companies.js';
export * from './company-staff.js';
export * from './company-finance.js';

export * from './company-settlements.js';

export * from './company-knowledge.js';
export * from './company-lifecycle.js';

export * from './company-associations.js';
export * from './company-completion.js';
export * from './messaging.js';
export * from './advanced-messaging.js';
export * from './messaging-media.js';
export * from './meetings.js';
export * from './communication-lifecycle.js';
export * from './social.js';
export * from './social-activities.js';
export * from './social-lending.js';
export * from './social-goals.js';
export * from './social-lifecycle.js';
export * from './scope-access.js';
export * from './backend-completion.js';
export * from './team-files.js';
export * from './gap-closure.js';
export * from './final-closure.js';
export * from './routine-execution.js';
export * from './working-hours.js';
export * from './project-gap-closure.js';

export * from './team-gap-closure.js';

export * from './company-gap-closure.js';
export * from './messages-meetings-gap.js';
export * from './communication-email-invitations.js';

export * from './admin.js';
export * from './admin-management.js';
export * from './team-custody.js';
export * from './admin-security.js';
export * from './admin-audit.js';
export * from './admin-user-security.js';
export * from './admin-retention.js';
export * from './admin-privacy.js';
export * from './admin-operations.js';
export * from './client-invitations.js';
export * from './recovery.js';
export * from './admin-engagement.js';
export * from './admin-configuration.js';

export * from './admin-analytics.js';

export * from './admin-email-diagnostics.js';

export * from './unified-personal.js';
