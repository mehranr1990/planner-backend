import { teamCompletionPaths } from './team-completion-openapi.js';
import {
  UnifiedPersonalPageSchema,
  UnifiedPersonalQuerySchema,
  UnifiedCalendarQuerySchema,
  UnifiedCalendarPageSchema,
  UnifiedWorkloadSchema,
  NotificationCenterPageSchema,
  NotificationCenterQuerySchema,
} from './unified-personal.js';
export function unifiedPersonalPaths() {
  return teamCompletionPaths(
    [
      {
        path: '/me/work/aggregate',
        method: 'get',
        query: UnifiedPersonalQuerySchema,
        output: UnifiedPersonalPageSchema,
      },
      {
        path: '/me/notification-center',
        method: 'get',
        query: NotificationCenterQuerySchema,
        output: NotificationCenterPageSchema,
      },
      {
        path: '/me/calendar/aggregate',
        method: 'get',
        query: UnifiedCalendarQuerySchema,
        output: UnifiedCalendarPageSchema,
      },
      {
        path: '/me/work/workload',
        method: 'get',
        query: UnifiedCalendarQuerySchema,
        output: UnifiedWorkloadSchema,
      },
    ],
    {
      prefix: 'personalAggregation',
      tag: 'personal-aggregation',
      description:
        'Canonical source projections. Source authorization is revalidated on every read; a cursor grants no access.',
    },
  );
}
