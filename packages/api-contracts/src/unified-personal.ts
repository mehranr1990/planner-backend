import { SharedTaskScheduleSchema } from './work.js';
import { z } from 'zod';
import { PlanningDateSchema } from './planning.js';
import { CalendarZoneSchema, CalendarOccurrenceSchema } from './calendar.js';
export const UnifiedContextKindSchema = z.enum([
  'PERSONAL',
  'PROJECT',
  'TEAM',
  'COMPANY',
  'SOCIAL',
  'MEETING',
  'CONVERSATION',
  'PLATFORM',
]);
export const UnifiedResourceKindSchema = z.enum([
  'TASK',
  'GOAL',
  'COMMITMENT',
  'ASSIGNMENT',
  'ACTIVITY',
  'INVITATION',
  'APPROVAL',
  'NOTIFICATION',
  'COMMUNICATION',
  'MEMBERSHIP',
]);
export const UnifiedResourceTypeSchema = z.enum([
  'TASK',
  'GOAL',
  'SOCIAL_GOAL',
  'TASK_ASSIGNMENT',
  'TEAM_TASK_ASSIGNMENT',
  'TASK_WORKFLOW_APPROVAL',
  'COMPANY_FINANCIAL_APPROVAL',
  'SOCIAL_JOIN_REQUEST',
  'NOTIFICATION',
  'SHARED_ASSIGNMENT_NOTIFICATION',
  'TEAM_NOTIFICATION',
  'COMPANY_NOTIFICATION',
  'SOCIAL_NOTICE',
  'P4_NOTICE',
  'CONTEXT_INVITATION',
  'MEETING_INVITATION',
  'CONVERSATION_INVITATION',
  'CONVERSATION',
  'ADMIN_COMMUNICATION_RECIPIENT',
  'CONTEXT_ACCESS',
  'SOCIAL_ACTIVITY',
  'SOCIAL_CHECKLIST_ITEM',
  'TASK_CHANGE',
  'COMPANY_RESOURCE_REQUEST',
  'COMPANY_RESOURCE_ALLOCATION',
  'TEAM_DISCLOSURE',
  'MESSAGE_ENTRY',
  'MESSAGE_NOTICE',
]);
export const UnifiedWorkPositionSchema = z.strictObject({
  id: z.uuid(),
  resourceType: UnifiedResourceTypeSchema,
});
type ResourceType = z.infer<typeof UnifiedResourceTypeSchema>;
function resourceTypes(
  kind: z.infer<typeof UnifiedContextKindSchema>,
  family: z.infer<typeof UnifiedResourceKindSchema>,
): ResourceType[] {
  if (
    family === 'NOTIFICATION' &&
    ['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL', 'CONVERSATION'].includes(kind)
  ) {
    const native: Partial<Record<string, ResourceType>> = {
      PROJECT: 'SHARED_ASSIGNMENT_NOTIFICATION',
      TEAM: 'TEAM_NOTIFICATION',
      COMPANY: 'COMPANY_NOTIFICATION',
      SOCIAL: 'SOCIAL_NOTICE',
    };
    return native[kind]
      ? [native[kind]!, 'MESSAGE_NOTICE']
      : ['MESSAGE_NOTICE'];
  }
  if (family === 'ACTIVITY' && ['PERSONAL', 'PROJECT', 'TEAM'].includes(kind))
    return ['TASK_CHANGE'];
  if (family === 'APPROVAL' && kind === 'COMPANY')
    return ['COMPANY_FINANCIAL_APPROVAL', 'COMPANY_RESOURCE_REQUEST'];
  if (family === 'ASSIGNMENT' && kind === 'COMPANY')
    return ['COMPANY_RESOURCE_ALLOCATION'];
  if (family === 'APPROVAL' && kind === 'TEAM') return ['TEAM_DISCLOSURE'];
  if (family === 'TASK')
    return ['PERSONAL', 'PROJECT', 'TEAM'].includes(kind) ? ['TASK'] : [];
  if (family === 'GOAL')
    return kind === 'SOCIAL'
      ? ['SOCIAL_GOAL']
      : ['PERSONAL', 'PROJECT', 'TEAM', 'COMPANY'].includes(kind)
        ? ['GOAL']
        : [];
  if (family === 'MEMBERSHIP')
    return ['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL'].includes(kind)
      ? ['CONTEXT_ACCESS']
      : [];
  if (family === 'INVITATION')
    return kind === 'MEETING'
      ? ['MEETING_INVITATION']
      : kind === 'CONVERSATION'
        ? ['CONVERSATION_INVITATION']
        : ['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL'].includes(kind)
          ? ['CONTEXT_INVITATION']
          : [];
  if (family === 'COMMUNICATION')
    return kind === 'PLATFORM'
      ? ['ADMIN_COMMUNICATION_RECIPIENT']
      : ['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL', 'CONVERSATION'].includes(kind)
        ? ['CONVERSATION', 'MESSAGE_ENTRY']
        : [];
  const map: Partial<Record<string, ResourceType>> = {
    'PROJECT:ASSIGNMENT': 'TASK_ASSIGNMENT',
    'TEAM:ASSIGNMENT': 'TEAM_TASK_ASSIGNMENT',
    'PROJECT:APPROVAL': 'TASK_WORKFLOW_APPROVAL',
    'COMPANY:APPROVAL': 'COMPANY_FINANCIAL_APPROVAL',
    'SOCIAL:APPROVAL': 'SOCIAL_JOIN_REQUEST',
    'PERSONAL:NOTIFICATION': 'NOTIFICATION',
    'PROJECT:NOTIFICATION': 'SHARED_ASSIGNMENT_NOTIFICATION',
    'TEAM:NOTIFICATION': 'TEAM_NOTIFICATION',
    'COMPANY:NOTIFICATION': 'COMPANY_NOTIFICATION',
    'SOCIAL:NOTIFICATION': 'SOCIAL_NOTICE',
    'PLATFORM:NOTIFICATION': 'P4_NOTICE',
    'SOCIAL:ACTIVITY': 'SOCIAL_ACTIVITY',
    'SOCIAL:COMMITMENT': 'SOCIAL_CHECKLIST_ITEM',
  };
  const value = map[kind + ':' + family];
  return value ? [value] : [];
}
export function unifiedSourceSupports(
  kind: z.infer<typeof UnifiedContextKindSchema>,
  family: z.infer<typeof UnifiedResourceKindSchema>,
  resourceType?: ResourceType,
) {
  const types = resourceTypes(kind, family);
  return resourceType ? types.includes(resourceType) : types.length > 0;
}
export function unifiedPositionKey(
  item: z.infer<typeof UnifiedWorkPositionSchema>,
) {
  return item.id + '|' + item.resourceType;
}
export function unifiedOrder(
  a: z.infer<typeof UnifiedWorkPositionSchema>,
  b: z.infer<typeof UnifiedWorkPositionSchema>,
) {
  const x = unifiedPositionKey(a),
    y = unifiedPositionKey(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
export const UnifiedTaskDatesSchema = SharedTaskScheduleSchema.omit({
  id: true,
  revision: true,
});
export const UnifiedPersonalQuerySchema = z
  .strictObject({
    resourceKind: UnifiedResourceKindSchema,
    resourceType: UnifiedResourceTypeSchema.optional(),
    sourceKind: UnifiedContextKindSchema.optional(),
    contextId: z.uuid().optional(),
    workspaceId: z.uuid().optional(),
    status: z.string().min(1).max(40).optional(),
    dateKind: z.enum(['PLANNED', 'DUE', 'SCHEDULED_DATE']).optional(),
    relevance: z.enum(['ASSIGNED', 'RELEVANT']).default('RELEVANT'),
    actionRequired: z.enum(['true', 'false']).optional(),
    from: PlanningDateSchema.optional(),
    to: PlanningDateSchema.optional(),
    timezone: CalendarZoneSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(16000).optional(),
  })
  .refine(
    (q) =>
      !!q.from === !!q.to &&
      (!q.from ||
        (q.to! > q.from &&
          Date.parse(q.to!) - Date.parse(q.from) <= 93 * 86400000)),
  );
export const UnifiedSourceSchema = z.strictObject({
  kind: UnifiedContextKindSchema,
  contextId: z.uuid(),
  spaceId: z.uuid().nullable(),
  displayName: z.string().nullable(),
  parentContextId: z.uuid().nullable(),
  projectId: z.uuid().nullable(),
  teamId: z.uuid().nullable(),
  companyId: z.uuid().nullable(),
  socialGroupId: z.uuid().nullable(),
});
export const UnifiedPersonalItemSchema = z
  .strictObject({
    id: z.uuid(),
    resourceKind: UnifiedResourceKindSchema,
    resourceType: UnifiedResourceTypeSchema,
    communicationReference: z
      .strictObject({
        conversationId: z.uuid(),
        messageId: z.uuid().nullable(),
        sequence: z
          .string()
          .regex(/^(0|[1-9][0-9]*)$/)
          .nullable(),
      })
      .nullable(),
    source: UnifiedSourceSchema,
    title: z.string().nullable(),
    revision: z.number().int().positive().nullable(),
    state: z.string(),
    actionRequired: z.boolean(),
    localDate: PlanningDateSchema.nullable(),
    startAt: z.iso.datetime().nullable(),
    endAt: z.iso.datetime().nullable(),
    timezone: z.string().nullable(),
    taskDates: UnifiedTaskDatesSchema.nullable(),
    estimatedMinutes: z.number().int().nonnegative().nullable(),
    dateKind: z.enum(['PLANNED', 'DUE', 'SCHEDULED_DATE']).nullable(),
    progress: z.number().min(0).max(100).nullable(),
    navigation: z.strictObject({
      method: z.literal('GET'),
      path: z.string().startsWith('/api/v1/'),
    }),
    permissions: z.strictObject({
      read: z.literal(true),
      mutation: z.literal('REVALIDATE_AT_SOURCE'),
    }),
  })
  .refine((i) =>
    resourceTypes(i.source.kind, i.resourceKind).includes(i.resourceType),
  )
  .refine(
    (i) =>
      i.resourceKind !== 'TASK' ||
      (['PERSONAL', 'PROJECT', 'TEAM'].includes(i.source.kind) &&
        i.taskDates !== null),
  );
export const UnifiedPersonalPageSchema = z.strictObject({
  items: z.array(UnifiedPersonalItemSchema).max(100),
  nextCursor: z.string().nullable(),
  sourceState: z.literal('CURRENT_AUTHORIZED_SOURCES'),
});
export type UnifiedPersonalItem = z.infer<typeof UnifiedPersonalItemSchema>;
export type UnifiedPersonalQuery = z.infer<typeof UnifiedPersonalQuerySchema>;
export type UnifiedProviderQuery = Omit<UnifiedPersonalQuery, 'cursor'> & {
  after?: string;
  position?: z.infer<typeof UnifiedWorkPositionSchema>;
};
export type UnifiedProviderPage = {
  items: UnifiedPersonalItem[];
  stamp: string;
};

/** Shared transport shaping, never an authorization decision. Call only after canonical reads. */
export function unifiedItem(
  input: Pick<UnifiedPersonalItem, 'id' | 'resourceKind' | 'state'> & {
    kind: z.infer<typeof UnifiedContextKindSchema>;
    resourceType?: ResourceType;
    communicationReference?: UnifiedPersonalItem['communicationReference'];
    contextId: string;
    spaceId: string | null;
    path: string;
    title?: string | null | undefined;
    revision?: number | null | undefined;
    displayName?: string | null | undefined;
    parentContextId?: string | null | undefined;
    projectId?: string | null | undefined;
    teamId?: string | null | undefined;
    companyId?: string | null | undefined;
    socialGroupId?: string | null | undefined;
    localDate?: string | null | undefined;
    startAt?: string | null | undefined;
    endAt?: string | null | undefined;
    timezone?: string | null | undefined;
    taskDates?: z.infer<typeof UnifiedTaskDatesSchema> | null | undefined;
    dateKind?: 'PLANNED' | 'DUE' | 'SCHEDULED_DATE' | null | undefined;
    estimatedMinutes?: number | null | undefined;
    progress?: number | null | undefined;
    actionRequired?: boolean | undefined;
  },
): UnifiedPersonalItem {
  return UnifiedPersonalItemSchema.parse({
    id: input.id,
    resourceKind: input.resourceKind,
    resourceType:
      input.resourceType ?? resourceTypes(input.kind, input.resourceKind)[0],
    communicationReference: input.communicationReference ?? null,
    state: input.state,
    title: input.title ?? null,
    revision: input.revision ?? null,
    actionRequired: input.actionRequired ?? false,
    source: {
      kind: input.kind,
      contextId: input.contextId,
      spaceId: input.spaceId,
      displayName: input.displayName ?? null,
      parentContextId: input.parentContextId ?? null,
      projectId:
        input.projectId ?? (input.kind === 'PROJECT' ? input.contextId : null),
      teamId: input.teamId ?? (input.kind === 'TEAM' ? input.contextId : null),
      companyId:
        input.companyId ?? (input.kind === 'COMPANY' ? input.spaceId : null),
      socialGroupId:
        'socialGroupId' in input
          ? (input.socialGroupId ?? null)
          : input.kind === 'SOCIAL'
            ? input.contextId
            : null,
    },
    localDate: input.localDate ?? null,
    startAt: input.startAt ?? null,
    endAt: input.endAt ?? null,
    timezone: input.timezone ?? null,
    taskDates: input.taskDates ?? null,
    dateKind: input.dateKind ?? null,
    estimatedMinutes: input.estimatedMinutes ?? null,
    progress: input.progress ?? null,
    navigation: { method: 'GET', path: input.path },
    permissions: { read: true, mutation: 'REVALIDATE_AT_SOURCE' },
  });
}
export function unifiedMatches(
  item: UnifiedPersonalItem,
  q: UnifiedProviderQuery,
) {
  if (
    (q.resourceType && item.resourceType !== q.resourceType) ||
    (q.after && item.id <= q.after) ||
    (q.position &&
      unifiedPositionKey(item) <= unifiedPositionKey(q.position)) ||
    (q.sourceKind && item.source.kind !== q.sourceKind) ||
    (q.contextId && item.source.contextId !== q.contextId) ||
    (q.workspaceId && item.source.spaceId !== q.workspaceId) ||
    (q.status && item.state !== q.status) ||
    (q.actionRequired && item.actionRequired !== (q.actionRequired === 'true'))
  )
    return false;
  const day = (at: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: q.timezone ?? 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(at));
  if (
    q.dateKind &&
    (!item.taskDates ||
      !(q.dateKind === 'PLANNED'
        ? item.taskDates.plannedStartAt
        : q.dateKind === 'DUE'
          ? item.taskDates.dueAt
          : item.taskDates.scheduledDate))
  )
    return false;
  if (q.from) {
    if (item.taskDates) {
      const d = item.taskDates;
      const dates = [
        ...(!q.dateKind || q.dateKind === 'PLANNED'
          ? [d.plannedStartAt ? day(d.plannedStartAt) : null]
          : []),
        ...(!q.dateKind || q.dateKind === 'DUE'
          ? [d.dueAt ? day(d.dueAt) : null]
          : []),
        ...(!q.dateKind || q.dateKind === 'SCHEDULED_DATE'
          ? [d.scheduledDate]
          : []),
      ];
      if (!dates.some((date) => date && date >= q.from! && date < q.to!))
        return false;
    } else {
      const date = item.startAt ? day(item.startAt) : item.localDate;
      if (!date || date >= q.to!) return false;
      if (
        ['ACTIVITY', 'ASSIGNMENT'].includes(item.resourceKind) &&
        item.endAt
      ) {
        if (day(new Date(Date.parse(item.endAt) - 1).toISOString()) < q.from)
          return false;
      } else if (date < q.from) return false;
    }
  }
  return true;
}

export const UnifiedCalendarQuerySchema = z
  .strictObject({
    from: PlanningDateSchema,
    to: PlanningDateSchema,
    timezone: CalendarZoneSchema.optional(),
    sourceKind: UnifiedContextKindSchema.optional(),
    contextId: z.uuid().optional(),
    workspaceId: z.uuid().optional(),
    kind: z
      .enum([
        'EVENT',
        'TIME_BLOCK',
        'TASK',
        'MEETING',
        'SOCIAL_ACTIVITY',
        'SOCIAL_ITEM',
        'ROOM_BOOKING',
      ])
      .optional(),
    dateKind: z.enum(['PLANNED', 'DUE', 'SCHEDULED_DATE']).optional(),
    status: z.string().min(1).max(40).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(16000).optional(),
  })
  .refine(
    (q) =>
      q.to > q.from && Date.parse(q.to) - Date.parse(q.from) <= 93 * 86400000,
  );
export const UnifiedCalendarItemSchema = z.strictObject({
  identity: z.string().min(1).max(500),
  resourceId: z.uuid(),
  source: UnifiedSourceSchema,
  kind: z.enum([
    'EVENT',
    'TIME_BLOCK',
    'TASK',
    'MEETING',
    'SOCIAL_ACTIVITY',
    'SOCIAL_ITEM',
    'ROOM_BOOKING',
  ]),
  title: z.string().nullable(),
  revision: z.number().int().positive().nullable(),
  state: z.string(),
  startAt: z.iso.datetime().nullable(),
  endAt: z.iso.datetime().nullable(),
  startDate: PlanningDateSchema.nullable(),
  endDate: PlanningDateSchema.nullable(),
  timezone: z.string().nullable(),
  dateKind: z.enum(['PLANNED', 'DUE', 'SCHEDULED_DATE']).nullable(),
  occurrence: CalendarOccurrenceSchema.nullable(),
  navigation: z.strictObject({
    method: z.literal('GET'),
    path: z.string().startsWith('/api/v1/'),
  }),
});
export const UnifiedCalendarPageSchema = z.strictObject({
  items: z.array(UnifiedCalendarItemSchema).max(100),
  nextCursor: z.string().nullable(),
  timezone: CalendarZoneSchema,
});
export type UnifiedCalendarQuery = z.infer<typeof UnifiedCalendarQuerySchema>;
export type UnifiedCalendarItem = z.infer<typeof UnifiedCalendarItemSchema>;
export const UnifiedWorkloadSchema = z.strictObject({
  from: PlanningDateSchema,
  to: PlanningDateSchema,
  timezone: CalendarZoneSchema,
  eligibleTaskCount: z.number().int().nonnegative(),
  scheduledTaskCount: z.number().int().nonnegative(),
  estimatedTaskCount: z.number().int().nonnegative(),
  unestimatedTaskCount: z.number().int().nonnegative(),
  unscheduledTaskCount: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  reservedMinutes: z.number().nonnegative(),
  definition: z.literal(
    'Open canonical Tasks; estimates remain estimates. Reserved time unions timed Personal blocks and authorized work meetings; Social activity is excluded.',
  ),
});

/**
 * BE-05: one time-ordered Notification Center feed over the existing authorized unified
 * sources (notifications and pending invitations). It is a read model: source authorization
 * is revalidated on every read, marking read stays on each source's own operation, and the
 * window is bounded (newest first within the collected window; `truncated` says when a
 * source had more than the window).
 */
export const NotificationCenterQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(16000).optional(),
  unread: z.enum(['true', 'false']).optional(),
  sourceKind: UnifiedContextKindSchema.optional(),
  resourceType: UnifiedResourceTypeSchema.optional(),
});
export const NotificationCenterPageSchema = z.strictObject({
  items: z.array(UnifiedPersonalItemSchema).max(100),
  nextCursor: z.string().nullable(),
  /** Unread notifications plus pending invitations inside the collected window. */
  unreadCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sourceState: z.literal('CURRENT_AUTHORIZED_SOURCES'),
});
export type NotificationCenterQuery = z.infer<
  typeof NotificationCenterQuerySchema
>;
