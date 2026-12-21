import { z } from 'zod';
/**
 * BE-01 (BL-01): custodian-scoped directory of items still inside their recovery window.
 * It is a discovery hint only; recovery continues through each kind's existing
 * lifecycle-job, recovery-proof and recover (or restore) operations.
 */
export const RecoverableItemKindSchema = z.enum([
  'PROJECT',
  'TEAM',
  'COMPANY',
  'SOCIAL_GROUP',
  'SOCIAL_ACTIVITY',
  'CONVERSATION',
  'MEETING',
]);
export const RecoverableItemSchema = z.strictObject({
  kind: RecoverableItemKindSchema,
  /** The id the kind's existing lifecycle-job / recover (or Activity restore) operations take. */
  id: z.uuid(),
  title: z.string().nullable(),
  state: z.enum(['CLOSING_GRACE', 'OWNER_EXIT_FROZEN', 'DELETED']),
  recoveryDeadline: z.iso.datetime(),
  /** Lifecycle job generation (body of recover); null for Social Activities. */
  generation: z.number().int().nonnegative().nullable(),
  /** Lifecycle job revision (If-Match of recovery-proof/recover) or Activity revision (If-Match of restore). */
  revision: z.number().int().positive(),
});
export const RecoverableItemQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z
    .string()
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
export const RecoverableItemPageSchema = z.strictObject({
  items: z.array(RecoverableItemSchema).max(100),
  nextCursor: z.string().nullable(),
});
