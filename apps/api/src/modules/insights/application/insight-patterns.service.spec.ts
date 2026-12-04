import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { InsightPatternsService } from './insight-patterns.service.js';
import {
  InsightPatternQuerySchema,
  InsightPatternResultSchema,
} from '@mehran/api-contracts';
import type { AuthorizedSpace } from '../../../platform/authorization/authorized-space.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';

const ids = ['focus', 'time', 'signals', 'estimates', 'habits'] as const;
function fixture() {
  const entries = vi.fn(
    async (
      _tx: unknown,
      _scope: unknown,
      _from: Date,
      _to: Date,
    ): Promise<
      { kind: 'MANUAL' | 'TRACKED'; startAt: string; endAt: string }[]
    > => [],
  );
  const moods = vi.fn(
    async (): Promise<
      { localDate: string; mood: number; energy: number | null }[]
    > => [],
  );
  const habits = vi.fn(
    async (): Promise<
      { habitId: string; title: string; localDate: string }[]
    > => [],
  );
  const tasks = vi.fn(
    async (): Promise<
      {
        taskId: string;
        category: string | null;
        estimatedMinutes: number | null;
      }[]
    > => [],
  );
  const taskMinutes = vi.fn(async () => new Map<string, number>());
  const actors = vi.fn(async (): Promise<string[]> => []);
  const args = [
    { $transaction: async (work: (tx: object) => unknown) => work({}) },
    { entries, taskMinutes },
    { entries: habits },
    { moods },
    { actorEffort: async () => [] },
    { actors, scope: async () => ({ kind: 'PROJECT' }) },
    { completedEstimates: tasks },
  ];
  const service = new InsightPatternsService(
    { client: args[0] } as unknown as ConstructorParameters<
      typeof InsightPatternsService
    >[0],
    ...(args.slice(1) as unknown as [
      ConstructorParameters<typeof InsightPatternsService>[1],
      ConstructorParameters<typeof InsightPatternsService>[2],
      ConstructorParameters<typeof InsightPatternsService>[3],
      ConstructorParameters<typeof InsightPatternsService>[4],
      ConstructorParameters<typeof InsightPatternsService>[5],
      ConstructorParameters<typeof InsightPatternsService>[6],
    ]),
  );
  const scope = { fence: async () => {} } as unknown as AuthorizedSpace;
  const query = {
    from: '2026-11-04',
    to: '2026-12-01',
    timezone: 'Asia/Tehran',
  };
  const run = (id: (typeof ids)[number], q = query) =>
    service.pattern(scope, {} as RequestActor, { id, ...q });
  return { run, entries, moods, habits, tasks, taskMinutes, actors };
}
describe('Personal pattern runtime regressions', () => {
  it('keeps Personal time available without Shared activation and preserves privacy denials', async () => {
    const f = fixture();
    f.actors.mockRejectedValue(
      new ForbiddenException({ code: 'SHARED_ACTIVATION_GATED' }),
    );
    expect(await f.run('time')).toEqual({
      status: 'collecting',
      have: 0,
      need: 1,
    });
    f.actors.mockRejectedValue(
      new ForbiddenException({ code: 'RESTORE_REPLAY_REQUIRED' }),
    );
    await expect(f.run('time')).rejects.toThrow(ForbiddenException);
  });
  it.each(ids)(
    '%s: empty and sparse accounts return documented data states',
    async (id) => {
      const f = fixture();
      expect(InsightPatternResultSchema.parse(await f.run(id)).status).toBe(
        'collecting',
      );
      f.entries.mockResolvedValue([
        {
          kind: 'MANUAL',
          startAt: '2026-11-04T06:30:00Z',
          endAt: '2026-11-04T07:00:00Z',
        },
      ]);
      f.moods.mockResolvedValue([
        { localDate: '2026-11-04', mood: 3, energy: null },
      ]);
      f.tasks.mockResolvedValue([
        { taskId: randomUUID(), category: null, estimatedMinutes: null },
      ]);
      const result = InsightPatternResultSchema.parse(await f.run(id));
      expect(result.status).toBe(id === 'time' ? 'ready' : 'collecting');
    },
  );
  it('attributes Tehran half-hour offsets to their actual wall hours and clips range edges', async () => {
    const f = fixture();
    f.entries.mockResolvedValue(
      Array.from({ length: 5 }, () => ({
        kind: 'MANUAL',
        startAt: '2026-11-04T06:00:00Z',
        endAt: '2026-11-04T07:00:00Z',
      })),
    );
    const r = await f.run('focus');
    expect(r.status).toBe('ready');
    if (r.status !== 'ready' || r.pattern.id !== 'focus')
      throw new Error('Expected focus');
    expect(r.pattern.minutesByWeekdayHour[3]![9]).toBe(150);
    expect(r.pattern.minutesByWeekdayHour[3]![10]).toBe(150);
    expect(r.pattern.totalMinutes).toBe(300);
    f.entries.mockResolvedValue([
      {
        kind: 'MANUAL',
        startAt: '2026-11-03T19:30:00Z',
        endAt: '2026-11-03T21:30:00Z',
      },
    ]);
    const clipped = await f.run('time');
    if (clipped.status !== 'ready' || clipped.pattern.id !== 'time')
      throw new Error('Expected time');
    expect(clipped.pattern.totals.personal).toBe(60);
  });
  it.each(['2024-03-10', '2024-11-03'])(
    'uses equal civil-date comparison periods across DST on %s',
    async (day) => {
      const f = fixture();
      await f.run('time', { from: day, to: day, timezone: 'America/New_York' });
      const calls = f.entries.mock.calls;
      const previousFrom = calls[1]![2],
        previousTo = calls[1]![3];
      const previousDay = new Date(Date.parse(day) - 86400000)
        .toISOString()
        .slice(0, 10);
      expect(
        new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/New_York',
          dateStyle: 'short',
        }).format(previousFrom),
      ).toBe(
        new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/New_York',
          dateStyle: 'short',
        }).format(new Date(previousDay + 'T12:00:00Z')),
      );
      expect(previousTo.getTime()).toBe(calls[0]![2].getTime());
      expect(previousTo.getTime() - previousFrom.getTime()).toBe(86400000);
    },
  );
  it('preserves missing mood/energy values and does not fabricate group means', async () => {
    const f = fixture();
    f.moods.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({
        localDate: '2026-11-' + String(i + 4).padStart(2, '0'),
        mood: 4,
        energy: null,
      })),
    );
    const result = await f.run('signals');
    if (result.status !== 'ready' || result.pattern.id !== 'signals')
      throw new Error('Expected signals');
    expect(result.pattern.days[0]!.energy).toBeNull();
    expect(result.pattern.days.at(-1)!.mood).toBeNull();
    expect(result.pattern.moodWithFocus).toBeNull();
    expect(result.pattern.moodWithoutFocus).toBe(4);
    const habitId = randomUUID();
    f.habits.mockResolvedValue([
      { habitId, title: 'Habit', localDate: '2026-11-04' },
    ]);
    expect(await f.run('habits')).toMatchObject({
      status: 'ready',
      pattern: {
        id: 'habits',
        rows: [{ habitId, doneMood: 4, notDoneMood: 4, days: 1 }],
      },
    });
  });
  it('returns ready estimates only for measured tasks and no invented recommendation', async () => {
    const f = fixture(),
      samples = Array.from({ length: 5 }, () => ({
        taskId: randomUUID(),
        category: 'admin',
        estimatedMinutes: 60,
      }));
    f.tasks.mockResolvedValue(samples);
    f.taskMinutes.mockResolvedValue(
      new Map(samples.map((t) => [t.taskId, 30])),
    );
    expect(await f.run('estimates')).toMatchObject({
      status: 'ready',
      pattern: {
        id: 'estimates',
        categories: [{ tasks: 5, ratio: 0.5 }],
        suggestion: null,
      },
    });
    f.taskMinutes.mockResolvedValue(new Map());
    expect(await f.run('estimates')).toEqual({
      status: 'collecting',
      have: 0,
      need: 5,
    });
  });
  it('rejects invalid timezone and unsupported date bounds before Intl and preserves Gregorian API dates', () => {
    expect(
      InsightPatternQuerySchema.safeParse({
        id: 'focus',
        from: '2026-11-04',
        to: '2026-12-01',
        timezone: 'invalid/zone',
      }).success,
    ).toBe(false);
    expect(
      InsightPatternQuerySchema.safeParse({
        id: 'focus',
        from: '0000-01-01',
        to: '2026-12-01',
        timezone: 'Asia/Tehran',
      }).success,
    ).toBe(false);
    expect(
      InsightPatternQuerySchema.parse({
        id: 'focus',
        from: '2026-11-04',
        to: '2026-12-01',
        timezone: 'Asia/Tehran',
      }).from,
    ).toBe('2026-11-04');
  });
});
