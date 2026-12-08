import { it, expect } from 'vitest';
import {
  unifiedItem,
  unifiedMatches,
  UnifiedPersonalItemSchema,
  UnifiedPersonalQuerySchema,
} from './unified-personal.js';
const id = '20000000-0000-4000-8000-000000000001';
const task = () =>
  unifiedItem({
    kind: 'PROJECT',
    contextId: id,
    spaceId: id,
    resourceKind: 'TASK',
    id,
    state: 'OPEN',
    path: '/api/v1/projects/' + id + '/tasks/' + id,
    taskDates: {
      plannedStartAt: '2030-03-10T07:30:00.000Z',
      dueAt: '2030-03-11T00:30:00.000Z',
      scheduledDate: '2030-03-12',
    },
  });
it.each([
  ['2030-03-10', '2030-03-11', 'PLANNED', true],
  ['2030-03-10', '2030-03-11', 'DUE', true], // Local date is March 10 in New York.
  ['2030-03-11', '2030-03-12', 'DUE', false],
  ['2030-03-12', '2030-03-13', 'SCHEDULED_DATE', true],
  ['2030-03-13', '2030-03-14', 'SCHEDULED_DATE', false],
] as const)(
  'uses actual %s..%s %s dates across DST',
  (from, to, dateKind, expected) => {
    expect(
      unifiedMatches(
        task(),
        UnifiedPersonalQuerySchema.parse({
          resourceKind: 'TASK',
          from,
          to,
          dateKind,
          timezone: 'America/New_York',
        }),
      ),
    ).toBe(expected);
  },
);
it('retains a Social activity overlapping a range and treats the upper boundary as exclusive', () => {
  const activity = unifiedItem({
    kind: 'SOCIAL',
    contextId: id,
    spaceId: null,
    socialGroupId: null,
    resourceKind: 'ACTIVITY',
    id,
    state: 'ACTIVE',
    path: '/api/v1/social-activities/' + id,
    startAt: '2030-04-01T22:00:00.000Z',
    endAt: '2030-04-03T00:00:00.000Z',
  });
  expect(
    unifiedMatches(
      activity,
      UnifiedPersonalQuerySchema.parse({
        resourceKind: 'ACTIVITY',
        from: '2030-04-02',
        to: '2030-04-03',
        timezone: 'UTC',
      }),
    ),
  ).toBe(true);
  expect(
    unifiedMatches(
      activity,
      UnifiedPersonalQuerySchema.parse({
        resourceKind: 'ACTIVITY',
        from: '2030-04-03',
        to: '2030-04-04',
        timezone: 'UTC',
      }),
    ),
  ).toBe(false);
});
it('rejects fabricated Social Tasks and retains canonical Task date facts', () => {
  const t = task();
  expect(t.id).toBe(id);
  expect(t.taskDates?.scheduledDate).toBe('2030-03-12');
  expect(
    UnifiedPersonalItemSchema.safeParse({
      ...t,
      source: { ...t.source, kind: 'SOCIAL' },
    }).success,
  ).toBe(false);
});
it('requires complete bounded date ranges and rejects unknown query fields', () => {
  for (const q of [
    { from: '2030-01-01' },
    { from: '2030-01-01', to: '2031-01-01' },
    { sourceOwner: id },
    { resourceKind: 'CALENDAR' },
  ])
    expect(
      UnifiedPersonalQuerySchema.safeParse({ resourceKind: 'TASK', ...q })
        .success,
    ).toBe(false);
});
it('applies source, state, cursor and action filters without interpreting display titles as identity', () => {
  const t = task();
  for (const q of [
    { after: id },
    { sourceKind: 'SOCIAL' },
    { workspaceId: '20000000-0000-4000-8000-000000000002' },
    { contextId: '20000000-0000-4000-8000-000000000002' },
    { status: 'DONE' },
    { actionRequired: 'true' },
  ])
    expect(
      unifiedMatches(t, {
        ...UnifiedPersonalQuerySchema.parse({ resourceKind: 'TASK' }),
        ...q,
      } as Parameters<typeof unifiedMatches>[1]),
    ).toBe(false);
});
