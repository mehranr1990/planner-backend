import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Tx } from './social-context.js';
export type LedgerKey = { kind: 'GROUP' | 'ACTIVITY'; id: string };
const table = (k: LedgerKey) =>
  k.kind === 'GROUP' ? '"SocialGroup"' : '"SocialActivity"';
const column = (k: LedgerKey) =>
  k.kind === 'GROUP' ? '"groupId"' : '"activityId"';
/** Row lock first: every expense, settlement and currency change serializes on the ledger row. */
async function lock(tx: Tx, k: LedgerKey) {
  const rows = await tx.$queryRawUnsafe<{ ledgerCurrency: string | null }[]>(
    `SELECT "ledgerCurrency" FROM ${table(k)} WHERE id=$1::uuid FOR UPDATE`,
    k.id,
  );
  if (!rows[0]) throw new ConflictException({ code: 'LEDGER_NOT_FOUND' });
  return rows[0].ledgerCurrency;
}
/** BE-18: the ledger currency is fixed by the first expense or settlement; later records must match. */
export async function enforceLedgerCurrency(
  tx: Tx,
  k: LedgerKey,
  currency: string,
) {
  const current = await lock(tx, k);
  if (current === null) {
    await tx.$executeRawUnsafe(
      `UPDATE ${table(k)} SET "ledgerCurrency"=$2 WHERE id=$1::uuid`,
      k.id,
      currency,
    );
    return;
  }
  if (current !== currency)
    throw new UnprocessableEntityException({
      code: 'LEDGER_CURRENCY_MISMATCH',
      ledgerCurrency: current,
    });
}
/** True once any expense (any state) or settlement exists for the ledger. */
export async function ledgerHasActivity(tx: Tx, k: LedgerKey) {
  const col = column(k);
  const rows = await tx.$queryRawUnsafe<{ locked: boolean }[]>(
    `SELECT (EXISTS(SELECT 1 FROM "SocialExpense" WHERE ${col}=$1::uuid) OR EXISTS(SELECT 1 FROM "SocialSettlement" WHERE ${col}=$1::uuid)) AS locked`,
    k.id,
  );
  return rows[0]?.locked === true;
}
/** Group ids (from the page) whose ledger already has financial activity. */
export async function lockedGroups(tx: Tx, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
    `SELECT "groupId" AS id FROM "SocialExpense" WHERE "groupId"=ANY($1::uuid[]) UNION SELECT "groupId" FROM "SocialSettlement" WHERE "groupId"=ANY($1::uuid[])`,
    ids,
  );
  return new Set(rows.map((r) => r.id));
}
/** Pre-activity change; refused once any expense or settlement exists. */
export async function changeLedgerCurrency(
  tx: Tx,
  k: LedgerKey,
  currency: string | null,
) {
  const current = await lock(tx, k);
  if (current === currency) return;
  if (await ledgerHasActivity(tx, k))
    throw new ConflictException({ code: 'LEDGER_CURRENCY_LOCKED' });
  await tx.$executeRawUnsafe(
    `UPDATE ${table(k)} SET "ledgerCurrency"=$2 WHERE id=$1::uuid`,
    k.id,
    currency,
  );
}
