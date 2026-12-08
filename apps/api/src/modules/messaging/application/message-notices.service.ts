import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hasInvitationPushIntent } from '../../notifications/public/enqueue-invitation-push.js';
import type { z } from 'zod';
import * as c from '@mehran/api-contracts';
import type {
  MessageActivity,
  MessageNotice,
} from '../../../generated/prisma/client.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { writeAudit } from '../../../platform/audit/audit.service.js';
import { MessagingPush } from '../../notifications/public/index.js';
import { MessagingAuthority, SharedKernel } from '../../spaces/public/index.js';
import {
  MessagingService,
  type MessageOperation as Op,
} from './messaging.service.js';
import { AdvancedMessagingService } from './advanced-messaging.service.js';
import {
  MessageMediaService,
  messageFingerprint,
  messageVersion,
} from './message-media.service.js';
const inaccessible = (e: unknown) =>
  e instanceof NotFoundException || e instanceof ForbiddenException;
type Page = z.infer<typeof c.ConversationPageQuerySchema>;
@Injectable()
export class MessageNotices {
  constructor(
    @Inject(DatabaseService) readonly db: DatabaseService,
    @Inject(MessagingService) readonly base: MessagingService,
    @Inject(AdvancedMessagingService)
    readonly advanced: AdvancedMessagingService,
    @Inject(MessageMediaService) readonly media: MessageMediaService,
    @Inject(MessagingAuthority) readonly authority: MessagingAuthority,
    @Inject(MessagingPush) readonly push: MessagingPush,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
  ) {}
  async operation<T>(
    activity: MessageActivity,
    userId: string,
    work: (s: Op) => Promise<T>,
    actor?: RequestActor,
    additionalActivities: MessageActivity[] = [],
  ) {
    const activities = [activity, ...additionalActivities];
    const sources = activities.some((a) => a.kind === 'MESSAGE')
      ? await this.advanced.dependencies(activity.conversationId)
      : [];
    const invitations = activities.some((a) => a.kind === 'INVITATION')
      ? await this.db.client.conversationInvitation.findMany({
          where: {
            id: {
              in: activities.flatMap((a) =>
                a.invitationId ? [a.invitationId] : [],
              ),
            },
          },
          select: { recipientActorId: true },
        })
      : [];
    const recipients = await this.authority.hints(
      invitations.map((i) => i.recipientActorId),
    );
    const authors = activities.some((a) => a.messageId)
      ? await this.db.client.messageEntry.findMany({
          where: {
            id: {
              in: activities.flatMap((a) => (a.messageId ? [a.messageId] : [])),
            },
          },
          select: {
            author: { select: { Member: { select: { actorId: true } } } },
          },
        })
      : [];
    const senders = await this.authority.hints(
      authors.map((a) => a.author.Member.actorId),
    );
    return this.base.operation(
      actor ?? { userId, requestId: randomUUID(), correlationId: randomUUID() },
      activity.conversationId,
      'messaging.notice.check',
      async (s) => {
        if (activities.some((a) => a.kind === 'MESSAGE'))
          await this.advanced.validateSources(s, sources);
        return work(s);
      },
      [userId, ...recipients, ...senders],
      true,
      sources,
      !actor,
    );
  }
  async context(
    s: Op,
    activity: MessageActivity,
    actorId: string,
    memberId: string | null,
    generation: number | null,
    strict = false,
  ) {
    try {
      const userId = await this.authority.user(s.tx, s.conv.spaceId, actorId);
      let member: null | Awaited<
          ReturnType<MessagingService['currentMember']>
        > = null,
        mentioned = false;
      if (activity.kind === 'MESSAGE') {
        const proof = await this.base.proof(s, userId),
          receiver: Op = { ...s, actor: { ...s.actor, userId }, proof };
        member = await this.base.currentMember(receiver);
        if (member.id !== memberId || member.generation !== generation)
          return null;
        const e = await this.advanced.entry(
          receiver,
          member,
          activity.messageId!,
        );
        if (e.memberId === member.id) return null;
        const sender = await s.tx.conversationMember.findUniqueOrThrow({
          where: { id: e.memberId },
        });
        const senderUser = await this.authority.user(
          s.tx,
          s.conv.spaceId,
          sender.actorId,
        );
        if (
          !(await this.base.contacts.allowed(
            s.tx,
            senderUser,
            userId,
            s.locked,
            activity.createdAt,
          ))
        )
          return null;
        if ((await this.media.view(receiver, member, e)).state !== 'VISIBLE')
          return null;
        mentioned = !!(await s.tx.messageMention.findFirst({
          where: {
            messageId: e.id,
            memberId: member.id,
            generation: member.generation,
          },
        }));
      } else {
        const invitation = await s.tx.conversationInvitation.findFirst({
          where: {
            id: activity.invitationId!,
            conversationId: s.conv.id,
            recipientActorId: actorId,
            state: 'PENDING',
            expiresAt: { gt: s.now },
          },
        });
        if (!invitation) return null;
        const issuer = await this.authority.user(
            s.tx,
            s.conv.spaceId,
            invitation.inviterActorId,
          ),
          proof = await this.base.proof(s, issuer);
        if (
          !(await this.base.contacts.allowed(
            s.tx,
            issuer,
            userId,
            s.locked,
            activity.createdAt,
          ))
        )
          return null;
        if (
          invitation.inviterAccessId !== proof.accessId ||
          invitation.inviterGeneration !== proof.generation ||
          invitation.restoreGeneration !== proof.restoreGeneration
        )
          return null;
        const administrator = await this.base.administer(s, proof);
        if (
          invitation.inviterMemberId &&
          (administrator?.id !== invitation.inviterMemberId ||
            administrator.generation !== invitation.inviterMemberGeneration)
        )
          return null;
        if (invitation.recipientAccessId) {
          const recipient = await this.base.proof(s, userId);
          if (
            recipient.accessId !== invitation.recipientAccessId ||
            recipient.generation !== invitation.recipientGeneration
          )
            return null;
        }
      }
      const owner = await this.authority.personal(s.tx, userId),
        preferences = await this.push.preferences(s.tx, owner),
        settings = member
          ? await s.tx.messageNoticePreference.findUnique({
              where: {
                memberId_generation: {
                  memberId: member.id,
                  generation: member.generation,
                },
              },
            })
          : null;
      const mode = settings?.mode ?? 'ALL',
        effectiveAt =
          settings?.effectiveAt ?? member?.joinedAt ?? activity.createdAt;
      const quietStart = settings?.quietStart ?? preferences.quietStart,
        quietEnd = settings?.quietEnd ?? preferences.quietEnd;
      const notBefore = this.push.quiet(
        s.now,
        owner.timezone,
        quietStart,
        quietEnd,
        mentioned && !!settings?.mentionQuiet,
      );
      const pushAllowed =
        preferences.available &&
        preferences.webPush &&
        preferences.messagingWebPush &&
        !!preferences.enabledAt &&
        activity.createdAt > preferences.enabledAt &&
        (!member || activity.createdAt > effectiveAt) &&
        mode !== 'MUTED' &&
        (mode !== 'MENTIONS_ONLY' || mentioned) &&
        s.now.getTime() <= activity.createdAt.getTime() + 7 * 86400000;
      return { owner, preferences, member, mentioned, pushAllowed, notBefore };
    } catch (error) {
      if (!strict && inaccessible(error)) return null;
      throw error;
    }
  }
  async fanout() {
    const hint = await this.db.client.messageActivity.findFirst({
      where: { processed: false },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!hint) return false;
    const conv = await this.db.client.conversation.findUnique({
        where: { id: hint.conversationId },
      }),
      operator = conv ? await this.authority.operator(conv.scopeId) : null;
    if (!operator) {
      await this.db.client.messageActivity.updateMany({
        where: { id: hint.id, processed: false },
        data: { processed: true },
      });
      return true;
    }
    try {
      return await this.operation(hint, operator, async (s) => {
        const activity = await s.tx.messageActivity.findUniqueOrThrow({
          where: { id: hint.id },
        });
        if (activity.processed) return true;
        if (activity.createdAt.getTime() + 7 * 86400000 < s.now.getTime()) {
          await s.tx.messageActivity.update({
            where: { id: hint.id },
            data: { processed: true },
          });
          return true;
        }
        const recipients: Array<{
          actorId: string;
          memberId: string | null;
          generation: number | null;
        }> = [];
        if (activity.kind === 'MESSAGE') {
          const e = await s.tx.messageEntry.findUniqueOrThrow({
              where: { id: activity.messageId! },
            }),
            members = await s.tx.conversationMember.findMany({
              where: {
                conversationId: s.conv.id,
                state: 'ACTIVE',
                historyAfter: { lt: e.sequence },
                id: { not: e.memberId },
              },
              orderBy: { id: 'asc' },
              take: 200,
            });
          for (const m of members)
            recipients.push({
              actorId: m.actorId,
              memberId: m.id,
              generation: m.generation,
            });
        } else {
          const invitation =
            await s.tx.conversationInvitation.findUniqueOrThrow({
              where: { id: activity.invitationId! },
            });
          recipients.push({
            actorId: invitation.recipientActorId,
            memberId: null,
            generation: null,
          });
        }
        for (const recipient of recipients) {
          if (
            !(await this.context(
              s,
              activity,
              recipient.actorId,
              recipient.memberId,
              recipient.generation,
            ))
          )
            continue;
          await s.tx.messageNotice.upsert({
            where: {
              activityId_actorId: {
                activityId: activity.id,
                actorId: recipient.actorId,
              },
            },
            create: {
              id: randomUUID(),
              spaceId: s.conv.spaceId,
              conversationId: s.conv.id,
              activityId: activity.id,
              ...recipient,
            },
            update: {},
          });
        }
        await s.tx.messageActivity.update({
          where: { id: hint.id },
          data: { processed: true },
        });
        return true;
      });
    } catch (error) {
      if (!inaccessible(error)) throw error;
      await this.db.client.messageActivity.updateMany({
        where: { id: hint.id, processed: false },
        data: { processed: true },
      });
      return true;
    }
  }
  async prepare() {
    const hint = await this.db.client.messageNotice.findFirst({
      where: { state: 'PENDING' },
      include: { activity: true },
      orderBy: { id: 'asc' },
    });
    if (!hint) return false;
    const userId = (await this.authority.hints([hint.actorId]))[0];
    if (!userId) {
      await this.cancel(hint.id);
      return true;
    }
    try {
      return await this.operation(hint.activity, userId, async (s) => {
        const notice = await s.tx.messageNotice.findUniqueOrThrow({
          where: { id: hint.id },
        });
        if (notice.state !== 'PENDING') return true;
        const context = await this.context(
          s,
          hint.activity,
          notice.actorId,
          notice.memberId,
          notice.generation,
        );
        if (
          !context ||
          hint.activity.createdAt.getTime() + 7 * 86400000 < s.now.getTime()
        ) {
          await s.tx.messageNotice.update({
            where: { id: notice.id },
            data: { state: 'CANCELED' },
          });
          return true;
        }
        await s.tx.messageNotice.update({
          where: { id: notice.id },
          data: { state: 'PUBLISHED', inApp: context.preferences.inApp },
        });
        if (context.pushAllowed) {
          for (const subscription of await this.push.subscriptions(
            s.tx,
            context.owner,
            hint.activity.createdAt,
          )) {
            if (
              hint.activity.kind === 'INVITATION' &&
              (await hasInvitationPushIntent(
                s.tx,
                hint.activity.invitationId!,
                subscription.id,
              ))
            )
              continue;
            await s.tx.messageNoticeAttempt.upsert({
              where: {
                noticeId_subscriptionId: {
                  noticeId: notice.id,
                  subscriptionId: subscription.id,
                },
              },
              create: {
                id: randomUUID(),
                noticeId: notice.id,
                subscriptionId: subscription.id,
                subscriptionRevision: subscription.revision,
                notBefore: context.notBefore,
              },
              update: {},
            });
          }
        }
        return true;
      });
    } catch (error) {
      if (!inaccessible(error)) throw error;
      await this.cancel(hint.id);
      return true;
    }
  }
  async cancel(id: string) {
    await this.db.client.$transaction(async (tx) => {
      await tx.messageNotice.updateMany({
        where: { id },
        data: { state: 'CANCELED', inApp: false },
      });
      await tx.messageNoticeAttempt.updateMany({
        where: {
          noticeId: id,
          state: { in: ['PENDING', 'PROCESSING', 'RETRY'] },
        },
        data: {
          state: 'CANCELED',
          canceledAt: new Date(),
          code: 'SOURCE_UNAVAILABLE',
        },
      });
      await tx.messageNoticeAttempt.updateMany({
        where: { noticeId: id, state: 'NETWORK' },
        data: { canceledAt: new Date() },
      });
    });
  }
  private dto(notice: MessageNotice, activity: MessageActivity) {
    return c.MessageNoticeSchema.parse({
      id: notice.id,
      conversationId: notice.conversationId,
      kind: activity.kind,
      messageId: activity.messageId,
      invitationId: activity.invitationId,
      read: notice.read,
      revision: notice.revision,
      createdAt: notice.createdAt.toISOString(),
    });
  }
  /** Current recipient references, grouped into one fenced operation per conversation. */
  async unified(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const actors = await this.authority.actors(actor);
    const conversation = {
      ...(q.workspaceId ? { spaceId: q.workspaceId } : {}),
      ...(q.contextId
        ? {
            OR: [
              { id: q.contextId },
              { scopeId: q.contextId },
              { sourceId: q.contextId },
            ],
          }
        : {}),
      ...(q.sourceKind === 'SOCIAL'
        ? { sourceKind: { not: null } }
        : q.sourceKind === 'CONVERSATION'
          ? { kind: { in: ['DM', 'PRIVATE_GROUP'] }, sourceKind: null }
          : q.sourceKind
            ? { kind: q.sourceKind }
            : {}),
    };
    const rows = await this.db.client.messageNotice.findMany({
      where: {
        actorId: { in: actors },
        state: 'PUBLISHED',
        inApp: true,
        activity: { conversation },
        ...(q.after ? { id: { gt: q.after } } : {}),
      },
      include: { activity: true },
      orderBy: { id: 'asc' },
      take: 2001,
    });
    if (rows.length > 2000)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const group = groups.get(row.conversationId) ?? [];
      group.push(row);
      groups.set(row.conversationId, group);
    }
    if (groups.size > 25)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const items: c.UnifiedPersonalItem[] = [];
    for (const notices of groups.values())
      await this.operation(
        notices[0]!.activity,
        actor.userId,
        async (s) => {
          const messageIds = notices.flatMap((n) =>
            n.activity.messageId ? [n.activity.messageId] : [],
          );
          const proof = messageIds.length ? await this.base.proof(s) : null;
          const member = proof
            ? await this.base.currentMember({ ...s, proof })
            : null;
          const entries = member
            ? await s.tx.messageEntry.findMany({
                where: {
                  id: { in: messageIds },
                  conversationId: s.conv.id,
                  sequence: { gt: member.historyAfter },
                  deletedAt: null,
                  MessageHidden_message: { none: { memberId: member.id } },
                },
              })
            : [];
          const states = member
            ? await this.media.referenceStates({ ...s, proof }, member, entries)
            : new Map<string, string>();
          const messages = new Map(entries.map((e) => [e.id, e]));
          const senders = await s.tx.conversationMember.findMany({
            where: { id: { in: [...new Set(entries.map((e) => e.memberId))] } },
            select: { id: true, actorId: true },
          });
          const allowed = new Map<string, boolean>();
          for (const sender of senders) {
            const user = await this.authority.user(
              s.tx,
              s.conv.spaceId,
              sender.actorId,
            );
            const times = notices
              .filter(
                (n) =>
                  n.activity.messageId &&
                  messages.get(n.activity.messageId)?.memberId === sender.id,
              )
              .map((n) => n.activity.createdAt);
            const pair = await this.base.contacts.pair(
              s.tx,
              user,
              actor.userId,
              s.locked,
            );
            for (const time of times)
              allowed.set(
                sender.id + ':' + time.toISOString(),
                !pair.blocked && (!pair.cutoff || time > pair.cutoff),
              );
          }
          for (const notice of notices) {
            const activity = notice.activity;
            let sequence: string | null = null;
            if (activity.kind === 'MESSAGE') {
              const entry = activity.messageId
                ? messages.get(activity.messageId)
                : null;
              if (
                !entry ||
                !member ||
                member.id !== notice.memberId ||
                member.generation !== notice.generation ||
                entry.memberId === member.id ||
                states.get(entry.id) !== 'VISIBLE' ||
                !allowed.get(
                  entry.memberId + ':' + activity.createdAt.toISOString(),
                )
              )
                continue;
              if (member.hiddenAt || member.archived) continue;
              sequence = String(entry.sequence);
            } else if (
              !(await this.context(
                s,
                activity,
                notice.actorId,
                notice.memberId,
                notice.generation,
                true,
              ))
            )
              continue;
            const r = s.conv,
              independent = ['DM', 'PRIVATE_GROUP'].includes(r.kind);
            const kind = r.sourceKind
              ? 'SOCIAL'
              : independent
                ? 'CONVERSATION'
                : c.UnifiedContextKindSchema.parse(r.kind);
            const item = c.unifiedItem({
              kind,
              contextId: r.sourceKind
                ? r.sourceId!
                : independent
                  ? r.id
                  : r.scopeId,
              spaceId: r.spaceId,
              socialGroupId:
                r.sourceKind === 'SOCIAL_GROUP' ? r.sourceId : null,
              resourceKind: 'NOTIFICATION',
              resourceType: 'MESSAGE_NOTICE',
              id: notice.id,
              state: notice.read ? 'READ' : 'UNREAD',
              revision: notice.revision,
              startAt: notice.createdAt.toISOString(),
              communicationReference: {
                conversationId: r.id,
                messageId: activity.messageId,
                sequence,
              },
              path: '/api/v1/messaging-notifications',
            });
            if (c.unifiedMatches(item, q)) items.push(item);
          }
        },
        actor,
        notices.slice(1).map((n) => n.activity),
      );
    return {
      items: items.sort(c.unifiedOrder).slice(0, q.limit + 1),
      stamp: messageFingerprint(actors.sort()),
    };
  }
  private async owned(actor: RequestActor, id: string) {
    const actors = await this.authority.actors(actor),
      notice = await this.db.client.messageNotice.findFirst({
        where: { id, actorId: { in: actors }, state: 'PUBLISHED' },
        include: { activity: true },
      });
    if (!notice) throw new NotFoundException();
    return notice;
  }
  list(actor: RequestActor, q: Page) {
    return this.listCurrent(actor, q);
  }
  private async listCurrent(actor: RequestActor, q: Page) {
    const actors = await this.authority.actors(actor),
      context = 'messaging-notices',
      stamp = messageFingerprint(actors.sort()),
      after = this.kernel.opaquePosition(
        context,
        stamp,
        actor.userId,
        q.cursor,
      );
    if (
      after !== undefined &&
      !c.MessageNoticeSchema.shape.id.safeParse(after).success
    )
      throw new BadRequestException();
    const rows = await this.db.client.messageNotice.findMany({
        where: {
          actorId: { in: actors },
          state: 'PUBLISHED',
          inApp: true,
          ...(after ? { id: { gt: after } } : {}),
        },
        include: { activity: true },
        orderBy: { id: 'asc' },
        take: q.limit + 1,
      }),
      items = [];
    for (const notice of rows.slice(0, q.limit)) {
      try {
        const value = await this.operation(
          notice.activity,
          actor.userId,
          async (s) =>
            (await this.context(
              s,
              notice.activity,
              notice.actorId,
              notice.memberId,
              notice.generation,
            ))
              ? this.dto(notice, notice.activity)
              : null,
          actor,
        );
        if (value) items.push(value);
      } catch (error) {
        if (!inaccessible(error)) throw error;
      }
    }
    return c.MessageNoticePageSchema.parse({
      items,
      nextCursor:
        rows.length > q.limit
          ? this.kernel.opaqueCursor(
              context,
              stamp,
              actor.userId,
              rows[q.limit - 1]!.id,
            )
          : null,
      hasMore: rows.length > q.limit,
    });
  }
  async read(actor: RequestActor, id: string, expected: number | undefined) {
    const hint = await this.owned(actor, id);
    return this.operation(
      hint.activity,
      actor.userId,
      async (s) => {
        const notice = await s.tx.messageNotice.findUniqueOrThrow({
          where: { id },
        });
        if (
          !(await this.context(
            s,
            hint.activity,
            notice.actorId,
            notice.memberId,
            notice.generation,
          ))
        )
          throw new NotFoundException();
        if (notice.read) return this.dto(notice, hint.activity);
        messageVersion(expected, notice.revision);
        const next = await s.tx.messageNotice.update({
          where: { id },
          data: { read: true, revision: { increment: 1 } },
        });
        await s.tx.messageNoticeAttempt.updateMany({
          where: {
            noticeId: id,
            state: { in: ['PENDING', 'PROCESSING', 'RETRY'] },
          },
          data: { state: 'CANCELED', canceledAt: s.now, code: 'NOTICE_READ' },
        });
        await s.tx.messageNoticeAttempt.updateMany({
          where: { noticeId: id, state: 'NETWORK' },
          data: { canceledAt: s.now },
        });
        await writeAudit(s.tx, {
          action: 'NOTIFICATION_CHANGE',
          outcome: 'SUCCEEDED',
          actorUserId: actor.userId,
          requestId: actor.requestId,
          correlationId: actor.correlationId,
          resourceId: id,
        });
        return this.dto(next, hint.activity);
      },
      actor,
    );
  }
  async attempts(actor: RequestActor, id: string) {
    const hint = await this.owned(actor, id);
    return this.operation(
      hint.activity,
      actor.userId,
      async (s) => {
        if (
          !(await this.context(
            s,
            hint.activity,
            hint.actorId,
            hint.memberId,
            hint.generation,
          ))
        )
          throw new NotFoundException();
        const rows = await s.tx.messageNoticeAttempt.findMany({
          where: { noticeId: id },
          orderBy: { id: 'asc' },
          take: 20,
        });
        return {
          items: rows.map((v) => ({
            id: v.id,
            state: v.state,
            attempts: v.attempts,
            notBefore: v.notBefore.toISOString(),
            code: v.code,
          })),
        };
      },
      actor,
    );
  }
}
