import { CompanyPersonalAggregation } from '../companies/public/index.js';
import { EngagementPersonalAggregation } from '../admin-engagement/public/index.js';
import {
  MessagingService,
  MessagingPersonalAggregation,
} from '../messaging/public/index.js';
import { MeetingsService } from '../meetings/public/index.js';
import { CollaborationService, CompanyAccess } from '../spaces/public/index.js';
import { projectInvitationDisplay } from '../projects/public/invitation-display.js';
import { teamInvitationDisplay } from '../teams/public/invitation-display.js';
import { companyInvitationDisplay } from '../companies/public/invitation-display.js';
import { SocialGroupsService } from '../social/public/index.js';
import { PayloadTooLargeException } from '@nestjs/common';
import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import * as c from '@mehran/api-contracts';
import { APP_CONFIG } from '../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../bootstrap/environment.js';
import type { RequestActor } from '../../platform/auth/request-actor.js';
import { SpacesService } from '../spaces/public/index.js';
import { AccountService } from '../account/public/index.js';
import { PersonalTaskAggregation } from '../tasks/public/index.js';
import { PersonalGoalAggregation } from '../goals/public/index.js';
import { PersonalNotificationAggregation } from '../notifications/public/index.js';
import { WorkService } from '../projects/public/index.js';
import { TeamPersonalAggregation } from '../teams/public/index.js';
import { CompanyGoalsService } from '../companies/public/index.js';
import {
  SocialActivitiesService,
  SocialGoalsService,
  SocialPlanningService,
} from '../social/public/index.js';
/** Pages (of 100) collected per family for the Notification Center window. */
const NOTIFICATION_WINDOW_PAGES = 2;
const hash = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');
@Injectable()
export class PersonalAggregation {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AccountService) private readonly account: AccountService,
    @Inject(CollaborationService) private readonly offers: CollaborationService,
    @Inject(CompanyAccess) private readonly companyAccess: CompanyAccess,
    @Inject(EngagementPersonalAggregation)
    private readonly engagement: EngagementPersonalAggregation,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(MessagingPersonalAggregation)
    private readonly messageItems: MessagingPersonalAggregation,
    @Inject(MeetingsService) private readonly meetings: MeetingsService,
    @Inject(SocialGroupsService) private readonly groups: SocialGroupsService,
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(PersonalNotificationAggregation)
    private readonly notifications: PersonalNotificationAggregation,
    @Inject(SocialPlanningService)
    private readonly socialPlanning: SocialPlanningService,
    @Inject(PersonalTaskAggregation)
    private readonly tasks: PersonalTaskAggregation,
    @Inject(PersonalGoalAggregation)
    private readonly goals: PersonalGoalAggregation,
    @Inject(WorkService) private readonly projects: WorkService,
    @Inject(TeamPersonalAggregation)
    private readonly teams: TeamPersonalAggregation,
    @Inject(CompanyPersonalAggregation)
    private readonly companyItems: CompanyPersonalAggregation,
    @Inject(CompanyGoalsService)
    private readonly companies: CompanyGoalsService,
    @Inject(SocialActivitiesService)
    private readonly activities: SocialActivitiesService,
    @Inject(SocialGoalsService)
    private readonly socialGoals: SocialGoalsService,
  ) {}
  async read(actor: RequestActor, query: c.UnifiedPersonalQuery) {
    await this.spaces.authorizePersonal(actor);
    const { cursor, ...submitted } = query;
    const filter = {
      ...submitted,
      timezone:
        submitted.timezone ??
        (await this.account.preferences(actor.userId)).data.timezone,
    };
    const context = 'personal-aggregate:v2:' + hash(filter);
    // Providers always reauthorize. The signed cursor is a position, never a permission.
    const raw = this.position(actor, context, cursor);
    let position: c.UnifiedProviderQuery['position'];
    let after: string | undefined;
    if (raw) {
      const [id, resourceType, ...extra] = raw.split('|');
      const parsed = c.UnifiedWorkPositionSchema.safeParse({
        id,
        resourceType,
      });
      if (extra.length || !parsed.success)
        throw new BadRequestException({ code: 'INVALID_CURSOR' });
      position = parsed.data;
      // Query an inclusive UUID boundary without changing released owner cursors.
      const n = BigInt('0x' + position.id.replaceAll('-', ''));
      if (n > 0n) {
        const hex = (n - 1n).toString(16).padStart(32, '0');
        after =
          hex.slice(0, 8) +
          '-' +
          hex.slice(8, 12) +
          '-' +
          hex.slice(12, 16) +
          '-' +
          hex.slice(16, 20) +
          '-' +
          hex.slice(20);
      }
    }
    const q: c.UnifiedProviderQuery = {
      ...filter,
      ...(after ? { after } : {}),
      ...(position ? { position } : {}),
    };
    const rows = await this.collect(actor, q);
    const items = rows.slice(0, q.limit);
    const nextCursor =
      rows.length > q.limit
        ? this.cursor(actor, context, c.unifiedPositionKey(items.at(-1)!))
        : null;
    return c.UnifiedPersonalPageSchema.parse({
      items,
      nextCursor,
      sourceState: 'CURRENT_AUTHORIZED_SOURCES',
    });
  }
  /**
   * BE-05: newest-first Notification Center over the existing unified providers. It adds no
   * source of its own: every provider re-authorizes, items are deduplicated by canonical
   * (resourceType, id), and the cursor is the signed position (time, key) of the last item.
   * Collection is bounded to NOTIFICATION_WINDOW_PAGES pages per family; `truncated` is
   * reported instead of silently dropping older items.
   */
  async notificationCenter(
    actor: RequestActor,
    query: c.NotificationCenterQuery,
  ) {
    await this.spaces.authorizePersonal(actor);
    const { cursor, limit, unread, ...filter } = query;
    const timezone = (await this.account.preferences(actor.userId)).data
      .timezone;
    const context = 'notification-center:v1:' + hash({ unread, ...filter });
    const raw = this.position(actor, context, cursor);
    const collected = new Map<string, c.UnifiedPersonalItem>();
    let truncated = false;
    for (const resourceKind of ['NOTIFICATION', 'INVITATION'] as const) {
      let next: string | undefined;
      for (let page = 0; page < NOTIFICATION_WINDOW_PAGES; page += 1) {
        const result = await this.read(actor, {
          resourceKind,
          ...filter,
          relevance: 'RELEVANT',
          limit: 100,
          timezone,
          ...(next ? { cursor: next } : {}),
        });
        for (const item of result.items)
          collected.set(item.resourceType + ':' + item.id, item);
        if (!result.nextCursor) break;
        next = result.nextCursor;
        if (page === NOTIFICATION_WINDOW_PAGES - 1) truncated = true;
      }
    }
    const pending = (i: c.UnifiedPersonalItem) =>
      i.state === 'UNREAD' ||
      (i.resourceKind === 'INVITATION' && i.actionRequired);
    const at = (i: c.UnifiedPersonalItem) =>
      i.startAt ?? '1970-01-01T00:00:00.000Z';
    // Newest first; the canonical key breaks ties so the order (and cursor) is total.
    const key = (i: c.UnifiedPersonalItem) =>
      at(i) + '|' + i.resourceType + ':' + i.id;
    const all = [...collected.values()]
      .filter((i) =>
        unread === undefined ? true : pending(i) === (unread === 'true'),
      )
      .sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
    const start = raw === undefined ? 0 : all.findIndex((i) => key(i) < raw);
    const rest = start < 0 ? [] : all.slice(start);
    const items = rest.slice(0, limit);
    return c.NotificationCenterPageSchema.parse({
      items,
      nextCursor:
        rest.length > limit
          ? this.cursor(actor, context, key(items.at(-1)!))
          : null,
      unreadCount: [...collected.values()].filter(pending).length,
      truncated,
      sourceState: 'CURRENT_AUTHORIZED_SOURCES',
    });
  }
  position(actor: RequestActor, context: string, cursor?: string) {
    if (!cursor) return undefined;
    try {
      const [body, signature, ...extra] = cursor.split('.');
      if (!body || !signature || extra.length) throw new Error();
      const expected = createHmac('sha256', this.config.BETTER_AUTH_SECRET)
        .update('personal-aggregation:v1:' + body)
        .digest('hex');
      if (
        signature.length !== expected.length ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
      )
        throw new Error();
      const value = JSON.parse(
        Buffer.from(body, 'base64url').toString('utf8'),
      ) as { actor: string; context: string; after: string };
      if (
        value.actor !== actor.userId ||
        value.context !== context ||
        typeof value.after !== 'string' ||
        value.after.length > 6000
      )
        throw new Error();
      return value.after;
    } catch {
      throw new BadRequestException({ code: 'INVALID_CURSOR' });
    }
  }
  cursor(actor: RequestActor, context: string, after: string) {
    const body = Buffer.from(
      JSON.stringify({ actor: actor.userId, context, after }),
    ).toString('base64url');
    return (
      body +
      '.' +
      createHmac('sha256', this.config.BETTER_AUTH_SECRET)
        .update('personal-aggregation:v1:' + body)
        .digest('hex')
    );
  }
  private async invitations(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const items: c.UnifiedPersonalItem[] = [];
    for (const kind of ['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL'] as const) {
      if (
        (q.sourceKind && q.sourceKind !== kind) ||
        !c.unifiedSourceSupports(kind, q.resourceKind, q.resourceType)
      )
        continue;
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        const query = { limit: 100, ...(after ? { after } : {}) };
        const result =
          kind === 'SOCIAL'
            ? await this.groups.pendingInvitations(actor, query)
            : kind === 'COMPANY'
              ? await this.companyAccess.pending(
                  actor,
                  query,
                  companyInvitationDisplay,
                )
              : await this.offers.pendingOffers(
                  actor,
                  kind,
                  query,
                  undefined,
                  kind === 'TEAM'
                    ? teamInvitationDisplay
                    : projectInvitationDisplay,
                );
        const locations = new Map(
          (
            await this.offers.invitationLocations(
              actor,
              result.items.map((i) => i.id),
            )
          ).map((i) => [i.id, i]),
        );
        for (const row of result.items) {
          const l = locations.get(row.id);
          if (!l) continue;
          items.push(
            c.unifiedItem({
              kind,
              contextId: l.companyScopeId ?? l.scopeId,
              spaceId: l.spaceId,
              resourceKind: 'INVITATION',
              id: row.id,
              title: row.notification?.targetDisplayName,
              displayName: row.notification?.targetDisplayName,
              revision: row.revision,
              state: 'PENDING',
              actionRequired: true,
              path:
                '/api/v1/' +
                (kind === 'SOCIAL' ? 'social-group' : kind.toLowerCase()) +
                '-invitations',
              startAt: row.notification?.createdAt,
              endAt: row.expiresAt,
            }),
          );
        }
        if (!result.nextCursor) break;
        if (page === 19)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        after = result.nextCursor;
      }
    }
    for (const kind of ['MEETING', 'CONVERSATION'] as const) {
      if (
        (q.sourceKind && q.sourceKind !== kind) ||
        !c.unifiedSourceSupports(kind, q.resourceKind, q.resourceType)
      )
        continue;
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result =
          kind === 'MEETING'
            ? await this.meetings.invitations(
                actor,
                {
                  limit: 100,
                  ...(cursor ? { cursor } : {}),
                },
                true,
              )
            : await this.messaging.invitations(
                actor,
                {
                  limit: 100,
                  ...(cursor ? { cursor } : {}),
                },
                true,
              );
        for (const row of result.items) {
          if (row.state !== 'PENDING') continue;
          items.push(
            c.unifiedItem({
              kind,
              contextId:
                'meetingId' in row ? row.meetingId : row.conversationId,
              spaceId: null,
              resourceKind: 'INVITATION',
              id: row.id,
              title: row.notification?.targetDisplayName,
              revision: row.revision,
              state: row.state,
              actionRequired: true,
              path:
                '/api/v1/' +
                (kind === 'MEETING'
                  ? 'meeting-invitations'
                  : 'conversation-invitations'),
              startAt: row.notification?.createdAt,
              endAt: row.expiresAt,
            }),
          );
        }
        if (!result.nextCursor) break;
        if (page === 19)
          throw new PayloadTooLargeException({
            code: 'AGGREGATION_QUERY_TOO_BROAD',
          });
        cursor = result.nextCursor;
      }
    }
    return {
      items: items
        .filter((i) => c.unifiedMatches(i, q))
        .sort(c.unifiedOrder)
        .slice(0, q.limit + 1),
      stamp: hash(actor.userId),
    };
  }
  async collect(actor: RequestActor, q: c.UnifiedProviderQuery) {
    const pages: c.UnifiedProviderPage[] = [];
    const wants = (kind: c.UnifiedPersonalItem['source']['kind']) =>
      (!q.sourceKind || q.sourceKind === kind) &&
      c.unifiedSourceSupports(kind, q.resourceKind, q.resourceType);
    if (q.resourceKind === 'INVITATION')
      pages.push(await this.invitations(actor, q));
    if (
      wants('PERSONAL') &&
      ['TASK', 'ACTIVITY', 'GOAL', 'NOTIFICATION'].includes(q.resourceKind)
    )
      pages.push(
        await (
          ['TASK', 'ACTIVITY'].includes(q.resourceKind)
            ? this.tasks
            : q.resourceKind === 'GOAL'
              ? this.goals
              : this.notifications
        ).read(actor, q),
      );
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('PROJECT') &&
      [
        'TASK',
        'ACTIVITY',
        'GOAL',
        'ASSIGNMENT',
        'NOTIFICATION',
        'APPROVAL',
        'MEMBERSHIP',
      ].includes(q.resourceKind)
    )
      pages.push(await this.projects.unified(actor, q));
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('TEAM') &&
      [
        'TASK',
        'ACTIVITY',
        'GOAL',
        'ASSIGNMENT',
        'NOTIFICATION',
        'APPROVAL',
        'MEMBERSHIP',
      ].includes(q.resourceKind)
    )
      pages.push(await this.teams.read(actor, q));
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('COMPANY') &&
      q.resourceKind === 'GOAL'
    )
      pages.push(await this.companies.unified(actor, q));
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('COMPANY') &&
      ['ASSIGNMENT', 'NOTIFICATION', 'APPROVAL', 'MEMBERSHIP'].includes(
        q.resourceKind,
      )
    )
      pages.push(await this.companyItems.read(actor, q));
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('SOCIAL') &&
      ['GOAL', 'ACTIVITY', 'NOTIFICATION', 'COMMITMENT'].includes(
        q.resourceKind,
      )
    )
      pages.push(
        await (
          q.resourceKind === 'GOAL'
            ? this.socialGoals
            : q.resourceKind === 'ACTIVITY'
              ? this.activities
              : this.socialPlanning
        ).unified(actor, q),
      );
    if (
      q.resourceType !== 'MESSAGE_NOTICE' &&
      wants('SOCIAL') &&
      ['MEMBERSHIP', 'APPROVAL'].includes(q.resourceKind)
    )
      pages.push(await this.groups.unified(actor, q));
    if (
      ['COMMUNICATION', 'NOTIFICATION'].includes(q.resourceKind) &&
      (['PROJECT', 'TEAM', 'COMPANY', 'SOCIAL', 'CONVERSATION'] as const).some(
        wants,
      ) &&
      (!q.resourceType ||
        ['CONVERSATION', 'MESSAGE_ENTRY', 'MESSAGE_NOTICE'].includes(
          q.resourceType,
        ))
    )
      pages.push(await this.messageItems.read(actor, q));
    if (
      wants('PLATFORM') &&
      ['NOTIFICATION', 'COMMUNICATION'].includes(q.resourceKind)
    )
      pages.push(await this.engagement.read(actor, q));
    const unique = new Map<string, c.UnifiedPersonalItem>();
    for (const page of pages)
      for (const item of page.items)
        unique.set(item.resourceType + ':' + item.id, item);
    return [...unique.values()].sort(c.unifiedOrder);
  }
}
