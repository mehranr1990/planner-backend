import { describe, expect, it, vi } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { RetentionSelectionService } from './retention-selection.service.js';

function service(version: string | null = 'personal-erasure-v1') {
  const spaces = { authorizePersonal: vi.fn() };
  const kernel = { assertEnabled: vi.fn() };
  const findMany = vi.fn().mockResolvedValue([]);
  const db = { client: { sharedRetentionPolicy: { findMany } } };
  const svc = new RetentionSelectionService(
    spaces as never,
    { PERSONAL_ERASURE_POLICY_VERSION: version ?? undefined } as never,
    db as never,
    kernel as never,
    {} as never,
  );
  return { svc, spaces, kernel, findMany };
}

describe('RetentionSelectionService admin catalog (G-1)', () => {
  it('returns the owner-approved Personal policy without any ordinary actor or account access', async () => {
    const { svc, spaces, kernel, findMany } = service();
    const { items } = await svc.adminCatalog({ context: 'PERSONAL' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      version: 'personal-erasure-v1',
      applicableContexts: ['PERSONAL'],
      marketScope: 'OWNER_APPROVED_PERSONAL',
      accountDeletionGraceDays: 7,
      backupExpiryMaximumDays: 30,
      automaticResourceDeletion: false,
    });
    expect(spaces.authorizePersonal).not.toHaveBeenCalled();
    expect(kernel.assertEnabled).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps Team/Company on the existing gated catalog path', async () => {
    const { svc, kernel, findMany } = service();
    await expect(svc.adminCatalog({ context: 'TEAM' })).resolves.toEqual({
      items: [],
    });
    expect(kernel.assertEnabled).toHaveBeenCalledOnce();
    expect(findMany).toHaveBeenCalledOnce();
  });

  it('preserves the ordinary boundary: Personal without an actor is not found', async () => {
    const { svc } = service();
    await expect(svc.catalog({ context: 'PERSONAL' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('reports an unconfigured Personal policy instead of inventing one', async () => {
    const { svc } = service(null);
    await expect(
      svc.adminCatalog({ context: 'PERSONAL' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
