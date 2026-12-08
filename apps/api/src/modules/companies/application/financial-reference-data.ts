import { NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import type { CompanyFinancialApproval } from '../../../generated/prisma/client.js';
import type { StaffContext } from './company-staff.context.js';
import type { CompanyStaffContext } from './company-staff.context.js';

/** Read-only transaction-local inputs for the existing approval rules. */
export async function financialReferenceData(
  s: StaffContext,
  op: CompanyStaffContext,
  managerMember: (member: {
    accessId: string;
    generation: number;
  }) => ReturnType<CompanyStaffContext['member']>,
  rows: CompanyFinancialApproval[],
) {
  const where = op.where(s),
    limit = 20001;
  const bounded = <T>(values: T[]) => {
    if (values.length >= limit)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    return values;
  };
  const map = <T extends { id: string }>(values: T[]) =>
    new Map(bounded(values).map((v) => [v.id, v]));
  const requests = map(
    await s.tx.companyBudgetChangeRequest.findMany({
      where: {
        ...where,
        id: {
          in: rows.flatMap((r) =>
            r.budgetChangeRequestId ? [r.budgetChangeRequestId] : [],
          ),
        },
      },
      take: limit,
    }),
  );
  const budgets = map(
    await s.tx.companyBudget.findMany({
      where: {
        ...where,
        id: { in: [...requests.values()].map((r) => r.budgetId) },
      },
      take: limit,
    }),
  );
  const claims = map(
    await s.tx.companyReimbursementRequest.findMany({
      where: {
        ...where,
        id: {
          in: rows.flatMap((r) =>
            r.reimbursementId ? [r.reimbursementId] : [],
          ),
        },
      },
      take: limit,
    }),
  );
  const buckets = map(
    await s.tx.companyReimbursementBucket.findMany({
      where: {
        ...where,
        id: { in: [...claims.values()].map((r) => r.bucketId) },
      },
      take: limit,
    }),
  );
  const versionIds = [
    ...new Set([
      ...rows.flatMap((r) => (r.expenseVersionId ? [r.expenseVersionId] : [])),
      ...[...claims.values()].map((r) => r.expenseVersionId),
    ]),
  ];
  const versions = map(
    await s.tx.companyExpenseVersion.findMany({
      where: { ...where, id: { in: versionIds } },
      take: limit,
    }),
  );
  const expenses = map(
    await s.tx.companyExpense.findMany({
      where: {
        ...where,
        id: { in: [...versions.values()].map((v) => v.expenseId) },
      },
      take: limit,
    }),
  );
  const lastNumbers = await s.tx.companyExpenseVersion.groupBy({
    by: ['expenseId'],
    where: { ...where, expenseId: { in: [...expenses.keys()] } },
    _max: { number: true },
    orderBy: { expenseId: 'asc' },
    take: limit,
  });
  const latest = lastNumbers.length
    ? await s.tx.companyExpenseVersion.findMany({
        where: {
          ...where,
          OR: lastNumbers.map((v) => ({
            expenseId: v.expenseId,
            number: v._max.number!,
          })),
        },
        take: limit,
      })
    : [];
  const latestByExpense = new Map(bounded(latest).map((v) => [v.expenseId, v]));
  const receipts = bounded(
    await s.tx.companyExpenseReceipt.findMany({
      where: { versionId: { in: versionIds }, pinnedRevision: { not: null } },
      orderBy: { id: 'asc' },
      select: {
        versionId: true,
        fileId: true,
        pinnedRevision: true,
        pinnedHash: true,
      },
      take: limit,
    }),
  );
  const allocations = bounded(
    await s.tx.companyExpenseAllocation.findMany({
      where: { versionId: { in: versionIds } },
      orderBy: { id: 'asc' },
      select: {
        versionId: true,
        budgetId: true,
        commitmentId: true,
        amount: true,
      },
      take: limit,
    }),
  );
  const steps = bounded(
    await s.tx.companyFinancialWorkflowStep.findMany({
      where: {
        ...where,
        versionId: { in: [...new Set(rows.map((r) => r.workflowVersionId))] },
      },
      orderBy: { position: 'asc' },
      take: limit,
    }),
  );
  const delegations = bounded(
    await s.tx.companyApprovalDelegation.findMany({
      where: {
        ...where,
        workflowVersionId: {
          in: [...new Set(rows.map((r) => r.workflowVersionId))],
        },
        delegateAccessId: s.me.accessId,
        delegateGeneration: s.me.generation,
        validFrom: { lte: s.now },
        expiresAt: { gt: s.now },
        revokedAt: null,
      },
      take: limit,
    }),
  );
  const decisions = new Set(
    bounded(
      await s.tx.companyFinancialApprovalEvent.findMany({
        where: {
          approvalId: { in: rows.map((r) => r.id) },
          action: 'APPROVE',
          createdByActorId: s.root.actorId,
        },
        select: { approvalId: true },
        take: limit,
      }),
    ).map((e) => e.approvalId),
  );
  const members = new Map<string, ReturnType<CompanyStaffContext['member']>>(),
    managers = new Map<string, ReturnType<CompanyStaffContext['member']>>(),
    reviewers = new Map<string, Promise<boolean>>();
  const member = (r: { accessId: string; generation: number }) => {
    const key = r.accessId + ':' + r.generation;
    let value = members.get(key);
    if (!value) {
      value = op.member(s, r);
      members.set(key, value);
    }
    return value;
  };
  const manager = (r: { accessId: string; generation: number }) => {
    const key = r.accessId + ':' + r.generation;
    let value = managers.get(key);
    if (!value) {
      value = managerMember(r);
      managers.set(key, value);
    }
    return value;
  };
  const reviewer = (r: { userId: string }) => {
    let value = reviewers.get(r.userId);
    if (!value) {
      value = op.access.staffReviewer(s, r);
      reviewers.set(r.userId, value);
    }
    return value;
  };
  const get = <T>(values: Map<string, T>, id: string) => {
    const value = values.get(id);
    if (!value) throw new NotFoundException();
    return value;
  };
  return {
    requests,
    budgets,
    claims,
    buckets,
    versions,
    expenses,
    latestByExpense,
    receipts,
    allocations,
    steps,
    delegations,
    decisions,
    member,
    manager,
    reviewer,
    get,
  };
}
export type FinancialReferenceData = Awaited<
  ReturnType<typeof financialReferenceData>
>;
