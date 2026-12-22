import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { assertOwnTaskOrManager } from './team-task-ownership.js';

const ME = { actorId: 'actor-me', accessId: 'access-me' };
const task = (createdByActorId: string) => ({ id: 'task-1', createdByActorId });
const authority = () =>
  ({
    require: vi.fn(() => ME),
    space: vi.fn(() => 'space-1'),
    scope: vi.fn(() => 'team-1'),
  }) as never;
const tx = (assigned: boolean) => {
  const findFirst = vi.fn(async () => (assigned ? { id: 'a1' } : null));
  return { client: { teamTaskAssignment: { findFirst } } as never, findFirst };
};

describe('Team task edit ownership', () => {
  it('lets a Member edit a task they created without reading assignments', async () => {
    const { client, findFirst } = tx(false);
    await expect(
      assertOwnTaskOrManager(
        client,
        authority(),
        'team-1',
        task('actor-me'),
        false,
      ),
    ).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('lets a Member edit a task assigned to them (pending or accepted offer, their own access id only)', async () => {
    const { client, findFirst } = tx(true);
    await expect(
      assertOwnTaskOrManager(
        client,
        authority(),
        'team-1',
        task('someone-else'),
        false,
      ),
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          taskId: 'task-1',
          assigneeAccessId: 'access-me',
          state: { in: ['PENDING', 'ACCEPTED'] },
          spaceId: 'space-1',
          scopeId: 'team-1',
        }),
      }),
    );
  });

  it("refuses a Member editing another person's unassigned task", async () => {
    const { client } = tx(false);
    await expect(
      assertOwnTaskOrManager(
        client,
        authority(),
        'team-1',
        task('someone-else'),
        false,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a work manager edit any task', async () => {
    const { client, findFirst } = tx(false);
    await expect(
      assertOwnTaskOrManager(
        client,
        authority(),
        'team-1',
        task('someone-else'),
        true,
      ),
    ).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('still requires the task.update capability first (a Viewer never passes)', async () => {
    const a = {
      require: vi.fn(() => {
        throw new ForbiddenException();
      }),
    } as never;
    const { client } = tx(true);
    await expect(
      assertOwnTaskOrManager(client, a, 'team-1', task('actor-me'), true),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
