import { CompanyPersonalAggregation } from '../companies/public/index.js';
import {
  BadRequestException,
  Inject,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as c from '@mehran/api-contracts';
import type { RequestActor } from '../../platform/auth/request-actor.js';
import { SpacesService, SharedKernel } from '../spaces/public/index.js';
import { AccountService } from '../account/public/index.js';
import { CalendarService, dayBoundary } from '../calendar/public/index.js';
import { TeamWorkService } from '../teams/public/index.js';
import { MeetingsService } from '../meetings/public/index.js';
import { SocialPlanningService } from '../social/public/index.js';
import { PersonalAggregation } from './personal-aggregation.service.js';
type Source = c.UnifiedPersonalItem['source'];
type Occurrence = c.UnifiedCalendarItem['occurrence'];
const source = (
  kind: Source['kind'],
  contextId: string,
  spaceId: string | null,
): Source => ({
  kind,
  contextId,
  spaceId,
  displayName: null,
  parentContextId: null,
  projectId: kind === 'PROJECT' ? contextId : null,
  teamId: kind === 'TEAM' ? contextId : null,
  companyId:
    kind === 'COMPANY'
      ? spaceId
      : kind === 'TEAM' && spaceId !== contextId
        ? spaceId
        : null,
  socialGroupId: kind === 'SOCIAL' ? contextId : null,
});
const hash = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
@Injectable()
export class CalendarAggregation {
  constructor(
    @Inject(CompanyPersonalAggregation)
    private readonly companies: CompanyPersonalAggregation,
    @Inject(PersonalAggregation) private readonly work: PersonalAggregation,
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(AccountService) private readonly account: AccountService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(CalendarService) private readonly personal: CalendarService,
    @Inject(TeamWorkService) private readonly teams: TeamWorkService,
    @Inject(MeetingsService) private readonly meetings: MeetingsService,
    @Inject(SocialPlanningService)
    private readonly social: SocialPlanningService,
  ) {}
  private occurrence(
    o: NonNullable<Occurrence>,
    s: Source,
    path: string,
    meeting?: { id: string; revision: number },
  ): c.UnifiedCalendarItem {
    return c.UnifiedCalendarItemSchema.parse({
      identity: 'calendar:' + o.identity,
      resourceId: meeting?.id ?? o.resourceId,
      source: s,
      kind: meeting ? 'MEETING' : o.kind,
      title: o.title,
      revision: meeting?.revision ?? o.revision,
      state: o.status,
      startAt: o.schedule.startAt,
      endAt: o.schedule.endAt,
      startDate: o.schedule.kind === 'ALL_DAY' ? o.schedule.startDate : null,
      endDate: o.schedule.kind === 'ALL_DAY' ? o.schedule.endDate : null,
      timezone: o.schedule.timezone,
      dateKind: null,
      occurrence: o,
      navigation: { method: 'GET', path },
    });
  }
  private summary(i: c.UnifiedPersonalItem): c.UnifiedCalendarItem {
    return c.UnifiedCalendarItemSchema.parse({
      identity: i.resourceKind.toLowerCase() + ':' + i.id,
      resourceId: i.id,
      source: i.source,
      kind: i.resourceKind === 'TASK' ? 'TASK' : 'SOCIAL_ACTIVITY',
      title: i.title,
      revision: i.revision,
      state: i.state,
      startAt: i.startAt,
      endAt: i.endAt,
      startDate: i.localDate,
      endDate: null,
      timezone: i.timezone,
      dateKind: i.dateKind,
      occurrence: null,
      navigation: i.navigation,
    });
  }
  async collect(
    actor: RequestActor,
    q: c.UnifiedCalendarQuery & { timezone: string },
  ) {
    const scope = await this.spaces.authorizePersonal(actor);
    const items: c.UnifiedCalendarItem[] = [];
    const range = (cursor?: string) =>
      c.CalendarRangeQuerySchema.parse({
        from: q.from,
        to: q.to,
        timezone: q.timezone,
        limit: '100',
        ...(cursor ? { cursor } : {}),
      });
    // Each canonical source supplies its own fenced, recurrence-aware pages.
    const calendarPages = async (
      load: (cursor?: string) => Promise<unknown>,
      s: Source,
      path: (o: NonNullable<Occurrence>) => string,
      meeting?: { id: string; revision: number },
    ) => {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = c.CalendarViewSchema.parse(await load(cursor));
        for (const o of result.items)
          items.push(this.occurrence(o, s, path(o), meeting));
        if (items.length > 5000)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        if (!result.nextCursor) return;
        cursor = result.nextCursor;
      }
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    };
    if (
      (!q.sourceKind || q.sourceKind === 'PERSONAL') &&
      (!q.contextId || q.contextId === scope.spaceId) &&
      (!q.workspaceId || q.workspaceId === scope.spaceId) &&
      (!q.kind || ['EVENT', 'TIME_BLOCK'].includes(q.kind))
    )
      await calendarPages(
        (cursor) => this.personal.view(scope, range(cursor)),
        source('PERSONAL', scope.spaceId, scope.spaceId),
        (o) =>
          '/api/v1/calendar/' +
          (o.kind === 'EVENT' ? 'events/' : 'time-blocks/') +
          o.resourceId,
      );
    if (
      (!q.sourceKind || q.sourceKind === 'TEAM') &&
      (!q.kind || q.kind === 'EVENT')
    ) {
      const h = await this.kernel.readableContextHints(actor, 'TEAM', {
        limit: 101,
        contextId: q.contextId,
        workspaceId: q.workspaceId,
      });
      if (h.members.length > 25)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      for (const m of h.members) {
        if (q.contextId && q.contextId !== m.id) continue;
        await calendarPages(
          (cursor) =>
            this.teams.calendarCommand(actor, m.id, {
              kind: 'VIEW',
              query: range(cursor),
            }),
          source('TEAM', m.id, m.spaceId),
          (o) => '/api/v1/teams/' + m.id + '/calendar/events/' + o.resourceId,
        );
      }
    }
    if (
      (!q.sourceKind || q.sourceKind === 'COMPANY') &&
      (!q.kind || q.kind === 'ROOM_BOOKING')
    )
      items.push(...(await this.companies.calendar(actor, q)));
    if (!q.kind || q.kind === 'TASK') {
      const rows = await this.work.collect(actor, {
        resourceKind: 'TASK',
        relevance: 'ASSIGNED',
        limit: 2000,
        from: q.from,
        to: q.to,
        timezone: q.timezone,
        ...(q.sourceKind ? { sourceKind: q.sourceKind } : {}),
        ...(q.contextId ? { contextId: q.contextId } : {}),
        ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}),
      });
      if (rows.length > 2000)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      for (const row of rows) {
        const d = row.taskDates;
        if (!d) continue;
        const day = (at: string) =>
          new Intl.DateTimeFormat('en-CA', {
            timeZone: q.timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date(at));
        const dates: [
          NonNullable<c.UnifiedPersonalItem['dateKind']>,
          string | null,
          boolean,
        ][] = [
          ['PLANNED', d.plannedStartAt, true],
          ['SCHEDULED_DATE', d.scheduledDate, false],
          ['DUE', d.dueAt, true],
        ];
        const chosen = dates.find(
          ([kind, at, instant]) =>
            at &&
            (!q.dateKind || kind === q.dateKind) &&
            (instant ? day(at) : at) >= q.from &&
            (instant ? day(at) : at) < q.to,
        );
        if (chosen)
          items.push(
            this.summary({
              ...row,
              dateKind: chosen[0],
              localDate: chosen[2] ? null : chosen[1],
              startAt: chosen[2] ? chosen[1] : null,
            }),
          );
      }
    }
    if (
      (!q.sourceKind || q.sourceKind === 'SOCIAL') &&
      (!q.kind || ['SOCIAL_ACTIVITY', 'SOCIAL_ITEM'].includes(q.kind))
    ) {
      const rows = await this.work.collect(actor, {
        resourceKind: 'ACTIVITY',
        relevance: 'RELEVANT',
        sourceKind: 'SOCIAL',
        limit: 2000,
        from: q.from,
        to: q.to,
        timezone: q.timezone,
        ...(q.contextId ? { contextId: q.contextId } : {}),
        ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}),
      });
      if (rows.length > 2000)
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      if (!q.kind || q.kind === 'SOCIAL_ACTIVITY')
        items.push(...rows.map((i) => this.summary(i)));
      if (
        (!q.kind || q.kind === 'SOCIAL_ITEM') &&
        rows.filter((i) => !i.actionRequired).length > 25
      )
        throw new PayloadTooLargeException({
          code: 'AGGREGATION_QUERY_TOO_BROAD',
        });
      if (!q.kind || q.kind === 'SOCIAL_ITEM')
        for (const act of rows.filter((i) => !i.actionRequired)) {
          let after: string | undefined;
          for (let page = 0; page < 10; page++) {
            const result = await this.social.items(actor, act.id, {
              limit: 100,
              ...(after ? { after } : {}),
            });
            for (const r of result.items)
              if (r.startsAt)
                items.push(
                  c.UnifiedCalendarItemSchema.parse({
                    identity: 'social-item:' + r.id,
                    resourceId: r.id,
                    source: act.source,
                    kind: 'SOCIAL_ITEM',
                    title: r.title,
                    revision: r.revision,
                    state: r.done ? 'DONE' : 'OPEN',
                    startAt: r.startsAt,
                    endAt: r.endsAt,
                    startDate: r.localDate,
                    endDate: null,
                    timezone: act.timezone,
                    dateKind: null,
                    occurrence: null,
                    navigation: {
                      method: 'GET',
                      path: '/api/v1/social-activities/' + act.id + '/items',
                    },
                  }),
                );
            if (items.length > 5000)
              throw new PayloadTooLargeException({
                code: 'AGGREGATION_QUERY_TOO_BROAD',
              });
            if (!result.nextCursor) break;
            if (page === 9)
              throw new PayloadTooLargeException({
                code: 'AGGREGATION_QUERY_TOO_BROAD',
              });
            after = result.nextCursor;
          }
        }
    }
    if (
      (!q.kind || q.kind === 'MEETING') &&
      (!q.sourceKind ||
        ['MEETING', 'PROJECT', 'TEAM', 'COMPANY'].includes(q.sourceKind))
    ) {
      let cursor: string | undefined;
      let meetingCount = 0;
      for (let page = 0; page < 10; page++) {
        const result = await this.meetings.list(
          actor,
          {
            limit: 25,
            ...(cursor ? { cursor } : {}),
          },
          {
            kind: q.sourceKind === 'MEETING' ? 'INDEPENDENT' : q.sourceKind,
            contextId: q.contextId,
            workspaceId: q.workspaceId,
          },
        );
        for (const m of result.items) {
          if (++meetingCount > 25)
            throw new PayloadTooLargeException({
              code: 'AGGREGATION_QUERY_TOO_BROAD',
            });
          const s = source(
            m.kind === 'INDEPENDENT' ? 'MEETING' : m.kind,
            m.sourceId ?? m.id,
            m.spaceId ?? m.sourceId ?? m.id,
          );
          if (
            (q.sourceKind && s.kind !== q.sourceKind) ||
            (q.contextId && s.contextId !== q.contextId) ||
            (q.workspaceId && s.spaceId !== q.workspaceId)
          )
            continue;
          await calendarPages(
            (next) =>
              this.meetings.calendarOccurrences(actor, m.id, range(next)),
            s,
            () => '/api/v1/meetings/' + m.id,
            { id: m.id, revision: m.revision },
          );
        }
        if (!result.nextCursor) break;
        if (page === 9)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        cursor = result.nextCursor;
      }
    }
    if (items.length > 5000)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    return [...new Map(items.map((i) => [i.identity, i])).values()].filter(
      (i) =>
        (!q.kind || i.kind === q.kind) &&
        (!q.status || i.state === q.status) &&
        (!q.dateKind || i.dateKind === q.dateKind) &&
        (!q.workspaceId || i.source.spaceId === q.workspaceId),
    );
  }
  async read(actor: RequestActor, query: c.UnifiedCalendarQuery) {
    const { cursor, ...input } = query;
    const timezone =
      input.timezone ??
      (await this.account.preferences(actor.userId)).data.timezone;
    const q = { ...input, timezone };
    const context = 'personal-calendar:' + hash(q);
    const after = this.work.position(actor, context, cursor);
    const key = (i: c.UnifiedCalendarItem) => {
      const date =
        i.startDate ??
        (i.startAt
          ? new Intl.DateTimeFormat('en-CA', {
              timeZone: timezone,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
            }).format(new Date(i.startAt))
          : (i.occurrence?.displayStart.slice(0, 10) ?? ''));
      return date + '|' + (i.startAt ?? '') + '|' + i.identity;
    };
    const rows = (await this.collect(actor, q))
      .sort((a, b) => key(a).localeCompare(key(b)))
      .filter((i) => !after || key(i) > after);
    const items = rows.slice(0, q.limit);
    return c.UnifiedCalendarPageSchema.parse({
      items,
      timezone,
      nextCursor:
        rows.length > q.limit
          ? this.work.cursor(actor, context, key(items.at(-1)!))
          : null,
    });
  }
  async workload(actor: RequestActor, query: c.UnifiedCalendarQuery) {
    if (query.cursor || query.kind || query.status || query.dateKind)
      throw new BadRequestException();
    const timezone =
      query.timezone ??
      (await this.account.preferences(actor.userId)).data.timezone;
    const q = { ...query, timezone };
    const tasks = (
      await this.work.collect(actor, {
        resourceKind: 'TASK',
        relevance: 'ASSIGNED',
        limit: 2000,
        from: q.from,
        to: q.to,
        timezone,
        ...(q.sourceKind ? { sourceKind: q.sourceKind } : {}),
        ...(q.contextId ? { contextId: q.contextId } : {}),
        ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}),
      })
    ).filter((t) => !['DONE', 'CANCELED'].includes(t.state));
    if (tasks.length > 2000)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const calendar = [
      ...(await this.collect(actor, { ...q, kind: 'TIME_BLOCK' })),
      ...(await this.collect(actor, { ...q, kind: 'MEETING' })),
    ];
    const lower = dayBoundary(q.from, timezone),
      upper = dayBoundary(q.to, timezone);
    const spans = calendar
      .filter(
        (i) =>
          (i.kind === 'TIME_BLOCK' ||
            (i.kind === 'MEETING' &&
              ['PROJECT', 'TEAM', 'COMPANY'].includes(i.source.kind))) &&
          i.state === 'ACTIVE' &&
          i.startAt &&
          i.endAt,
      )
      .map((i) => ({
        start: Math.max(lower, Date.parse(i.startAt!)),
        end: Math.min(upper, Date.parse(i.endAt!)),
      }))
      .filter((s) => s.end > s.start)
      .sort((a, b) => a.start - b.start);
    let end = lower,
      reserved = 0;
    for (const s of spans) {
      reserved += Math.max(0, s.end - Math.max(s.start, end));
      end = Math.max(end, s.end);
    }
    const scheduled = tasks.filter(
      (t) => t.taskDates?.plannedStartAt || t.taskDates?.scheduledDate,
    ).length;
    return c.UnifiedWorkloadSchema.parse({
      from: q.from,
      to: q.to,
      timezone,
      eligibleTaskCount: tasks.length,
      scheduledTaskCount: scheduled,
      unscheduledTaskCount: tasks.length - scheduled,
      estimatedTaskCount: tasks.filter((t) => t.estimatedMinutes !== null)
        .length,
      unestimatedTaskCount: tasks.filter((t) => t.estimatedMinutes === null)
        .length,
      estimatedMinutes: tasks.reduce(
        (n, t) => n + (t.estimatedMinutes ?? 0),
        0,
      ),
      reservedMinutes: reserved / 60000,
      definition:
        'Open canonical Tasks; estimates remain estimates. Reserved time unions timed Personal blocks and authorized work meetings; Social activity is excluded.',
    });
  }
}
