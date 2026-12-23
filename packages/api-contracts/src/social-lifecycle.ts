import { z } from 'zod';
import {
  ProjectLifecycleJobSchema,
  ProjectLifecycleProofSchema,
  ProjectLifecycleRecoverySchema,
  ProjectLifecyclePasswordSchema,
  ProjectLifecycleRecoverSchema,
} from './project-lifecycle.js';
// P6-06 (ADR 0066): Social Group deletion, 30-day recovery and departure
// confirmation. Lifecycle job, proof and recovery reuse the shared shapes.
const id = z.uuid(),
  revision = z.number().int().positive().max(2147483646),
  confirmation = z.string().regex(/^[a-f0-9]{64}$/),
  Minor = z.string().regex(/^-?(0|[1-9][0-9]{0,17})$/);
export const SocialGroupLeaveSchema = z.strictObject({
  outstandingBalanceConfirmation: confirmation.optional(),
});
export const SocialGroupDeleteSchema = ProjectLifecyclePasswordSchema.extend({
  outstandingBalanceConfirmation: confirmation.optional(),
});
export const SocialGroupLifecycleChangeSchema = z.strictObject({
  id,
  groupId: id,
  revision,
});
export const SocialObligationSchema = z.strictObject({
  ledgerKind: z.enum(['GROUP', 'ACTIVITY']),
  ledgerId: id,
  currency: z.string(),
  netMinor: Minor,
  owedMinor: Minor,
  receivableMinor: Minor,
});
/** SEC-4: Social-only block record; the owner's own block target so a re-block can use the listed revision. */
export const SocialBlockSchema = z.strictObject({
  id: z.uuid().nullable(),
  conversationId: z.uuid().nullable(),
  targetUserId: z.uuid().nullable(),
  active: z.boolean(),
  revision: z.number().int().positive(),
});
export const SocialBlockPageSchema = z.strictObject({
  items: z.array(SocialBlockSchema).max(100),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});
/** BE-02: a former participant's own open balance in a ledger they can no longer enter; amounts only. */
/**
 * A person the caller may validly settle with in that ledger and currency under the
 * existing settlement rules. Send exactly one id field as the payee in the settlement
 * create body: payeeActorId for Group ledgers, payeeUserId for Activity ledgers.
 */
export const SocialFormerCounterpartySchema = z.strictObject({
  payeeActorId: id.nullable(),
  payeeUserId: id.nullable(),
  displayName: z.string().max(200).nullable(),
});
export const SocialFormerLedgerSchema = SocialObligationSchema.extend({
  /** The owning Group for an Activity ledger when it has one; never a name or content. */
  groupId: id.nullable(),
  /** Minimum counterparties for the caller's own balance (opposite sign, same currency); at most 100. */
  eligibleCounterparties: z.array(SocialFormerCounterpartySchema).max(100),
});
export const SocialFormerLedgerPageSchema = z.strictObject({
  items: z.array(SocialFormerLedgerSchema).max(100),
  nextCursor: z.string().nullable(),
});
export const SocialGroupExitCheckSchema = z.strictObject({
  groupId: id,
  /** The caller's membership revision (If-Match for leave). */
  membershipRevision: revision,
  /** The caller's own open balances only; no counterparties or content. */
  obligations: z.array(SocialObligationSchema).max(10000),
  departureConfirmation: confirmation.nullable(),
  /** Primary Owner only; counts, never identities or amounts. */
  deletion: z
    .strictObject({
      groupRevision: revision,
      outstandingLedgerCount: z.number().int().nonnegative(),
      outstandingPartyCount: z.number().int().nonnegative(),
      confirmation: confirmation.nullable(),
    })
    .nullable(),
});
export const SocialGroupLifecycleJobSchema = ProjectLifecycleJobSchema;
export const SocialGroupLifecycleProofSchema = ProjectLifecycleProofSchema;
export const SocialGroupLifecycleRecoverySchema =
  ProjectLifecycleRecoverySchema;
export const SocialGroupLifecyclePasswordSchema =
  ProjectLifecyclePasswordSchema;
export const SocialGroupLifecycleRecoverSchema = ProjectLifecycleRecoverSchema;
