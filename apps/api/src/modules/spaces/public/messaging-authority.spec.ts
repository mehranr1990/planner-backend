import { it, expect, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { MessagingAuthority } from './messaging-authority.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
it('reads Insight actors within the existing fenced transaction, never reacquiring its Personal lock in another transaction', async () => {
  const personalWork = vi.fn(),
    personalIdentity = vi.fn(async () => {}),
    assertEnabled = vi.fn();
  const kernel = { personalWork, personalIdentity, assertEnabled };
  const findMany = vi.fn(async () => [{ id: 'owned-actor' }]);
  const tx = {
    sharedActor: { findMany },
  } as unknown as Prisma.TransactionClient;
  const actor = { userId: 'owner', sessionId: 'session' } as RequestActor;
  const authority = new MessagingAuthority(
    {} as ConstructorParameters<typeof MessagingAuthority>[0],
    kernel as unknown as ConstructorParameters<typeof MessagingAuthority>[1],
    {} as ConstructorParameters<typeof MessagingAuthority>[2],
  );
  expect(await authority.actors(actor, tx)).toEqual(['owned-actor']);
  expect(personalIdentity).toHaveBeenCalledWith(tx, actor);
  expect(findMany).toHaveBeenCalledWith({
    where: { userId: 'owner', state: 'ACTIVE' },
    select: { id: true },
  });
  expect(personalWork).not.toHaveBeenCalled();
  assertEnabled.mockImplementation(() => {
    throw new ForbiddenException({ code: 'RESTORE_REPLAY_REQUIRED' });
  });
  await expect(authority.actors(actor, tx)).rejects.toThrow(ForbiddenException);
  expect(findMany).toHaveBeenCalledTimes(1);
});
