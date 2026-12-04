import { it, expect } from 'vitest';
import { PersonalTaskTransferRepository } from './personal-transfer.repository.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
it('blocks unsupported private metadata transfer during preview and preserves the existing null-metadata path', async () => {
  const row = {
    id: 'task',
    revision: 1,
    createdByUserId: 'owner',
    energy: 'LOW' as string | null,
    context: null,
    parentTaskId: null,
    masterRecurrence: null,
    occurrence: null,
    changes: [],
    checklistItems: [],
    _count: { changes: 0, checklistItems: 0 },
  };
  const tx = {
    $queryRaw: async () => [],
    task: { findFirst: async () => row },
  } as unknown as Prisma.TransactionClient;
  const scope = {
    actor: { userId: 'owner' },
    fence: async () => {},
  } as unknown as AuthorizedSpace;
  const repo = new PersonalTaskTransferRepository({
    personalTaskReferences: async () => 0,
  } as unknown as ConstructorParameters<
    typeof PersonalTaskTransferRepository
  >[0]);
  const selected = [{ id: 'task', kind: 'TASK' as const, revision: 1 }];
  const consent = { includeTaskHistory: true } as Parameters<
    PersonalTaskTransferRepository['preview']
  >[3];
  expect(
    (await repo.preview(tx, scope, selected, consent))[0]!.blockers,
  ).toContain('PERSONAL_METADATA_TRANSFER_UNAPPROVED');
  row.energy = null;
  expect(
    (await repo.preview(tx, scope, selected, consent))[0]!.blockers,
  ).toEqual([]);
});
