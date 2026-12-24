import type { SharedTraffic } from '../../spaces/public/index.js';
import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import * as c from '@mehran/api-contracts';
import type {
  Prisma,
  Conversation,
  ConversationMember,
  ConversationInvitation,
  ConversationMessage,
} from '../../../generated/prisma/client.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { persistenceStatus } from '../../../platform/database/persistence-error.js';
import {
  SharedKernel,
  CollaborationService,
  MessagingAuthority,
} from '../../spaces/public/index.js';
import { managesChannel, sameAdmission } from '../domain/messaging-policy.js';
import { DmContacts } from './dm-contacts.service.js';
import { ConversationSources } from './conversation-sources.js';
import type { ConversationSourceKind } from './conversation-sources.js';
import { purgeMessaging } from './messaging-cleanup.js';
import {
  invitationProof,
  invitationProofHash,
  invitationProofMatches,
} from '../../../platform/auth/invitation-proof.js';
import { InvitationMailService } from '../../spaces/public/index.js';
import { enqueueInvitationPush } from '../../notifications/public/enqueue-invitation-push.js';
import type { SharedCleanupScope } from '../../../platform/lifecycle/shared-cleanup.js';

type Tx = Prisma.TransactionClient;
type Proof = Awaited<ReturnType<MessagingAuthority['proof']>>;
type Page = z.infer<typeof c.ConversationPageQuerySchema>;
export type MessageOperation = {
  open?: boolean;
  tx: Tx;
  actor: RequestActor;
  conv: Conversation;
  now: Date;
  locked: string[];
  begin: (resourceId?: string) => Promise<string>;
  proof: Proof | null;
  /** Sourced conversations: memberships admitted before this are stale. */
  since?: Date | null;
};
type Operation = MessageOperation;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const fingerprint = (value: unknown) => hash(JSON.stringify(value));
const independent = (kind: string) => kind === 'DM' || kind === 'PRIVATE_GROUP';
const SOURCED_ADMIT = 'messaging.member.admit.sourced';
function keyHash(key: string | undefined) {
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key))
    throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  return hash(key);
}
function match(expected: number, actual: number) {
  if (expected !== actual)
    throw new ConflictException({ code: 'REVISION_CONFLICT' });
}
function hidden(error: unknown) {
  return (
    error instanceof NotFoundException || error instanceof ForbiddenException
  );
}
const memberView = (m: ConversationMember) =>
  c.ConversationMemberSchema.parse({
    id: m.id,
    conversationId: m.conversationId,
    actorId: m.actorId,
    role: m.role,
    state: m.state,
    generation: m.generation,
    revision: m.revision,
    historyAfter: String(m.historyAfter),
    joinedAt: m.joinedAt.toISOString(),
  });
const messageView = (m: ConversationMessage) =>
  c.ConversationMessageSchema.parse({
    id: m.id,
    conversationId: m.conversationId,
    sequence: String(m.sequence),
    memberId: m.memberId,
    memberGeneration: m.memberGeneration,
    text: m.text,
    createdAt: m.createdAt.toISOString(),
  });

@Injectable()
export class MessagingService {
  constructor(
    @Inject(InvitationMailService)
    private readonly emailDelivery: InvitationMailService,
    @Inject(DmContacts) readonly contacts: DmContacts,
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(CollaborationService)
    private readonly collaboration: CollaborationService,
    @Inject(MessagingAuthority) private readonly authority: MessagingAuthority,
    @Inject(ConversationSources) readonly sources: ConversationSources,
  ) {}
  /** ADR 0067: the conversation bound to an owner source, if any (no authority implied). */
  async unified(
    actor: RequestActor,
    q: c.UnifiedProviderQuery,
  ): Promise<c.UnifiedProviderPage> {
    const actors = await this.authority.actors(actor);
    const rows = await this.db.client.conversation.findMany({
      where: {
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
        Members: {
          some: {
            state: 'ACTIVE',
            actorId: { in: actors },
            hiddenAt: null,
            archived: false,
          },
        },
        ...(q.after ? { id: { gt: q.after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: 201,
    });
    if (rows.length > 200)
      throw new PayloadTooLargeException({
        code: 'AGGREGATION_QUERY_TOO_BROAD',
      });
    const items: c.UnifiedPersonalItem[] = [];
    for (const row of rows)
      items.push(
        await this.operation(actor, row.id, 'messaging.read', async (s) => {
          const view = await this.view(s),
            r = s.conv;
          const kind = r.sourceKind
            ? 'SOCIAL'
            : independent(r.kind)
              ? 'CONVERSATION'
              : c.UnifiedContextKindSchema.parse(r.kind);
          return c.unifiedItem({
            kind,
            contextId: r.sourceKind
              ? r.sourceId!
              : independent(r.kind)
                ? r.id
                : r.scopeId,
            spaceId: r.spaceId,
            socialGroupId: r.sourceKind === 'SOCIAL_GROUP' ? r.sourceId : null,
            resourceKind: 'COMMUNICATION',
            communicationReference: {
              conversationId: r.id,
              messageId: null,
              sequence: null,
            },
            id: r.id,
            title: view.title,
            revision: view.revision,
            state: view.writable ? 'WRITABLE' : 'READ_ONLY',
            path: '/api/v1/conversations/' + r.id,
            startAt: view.createdAt,
          });
        }),
      );
    return {
      items: items
        .filter((i) => c.unifiedMatches(i, q))
        .sort((x, y) => x.id.localeCompare(y.id))
        .slice(0, q.limit + 1),
      stamp: hash(JSON.stringify(actors)),
    };
  }
  async sourcedConversationId(kind: ConversationSourceKind, sourceId: string) {
    return (
      (
        await this.db.client.conversation.findUnique({
          where: { sourceKind_sourceId: { sourceKind: kind, sourceId } },
          select: { id: true },
        })
      )?.id ?? null
    );
  }
  /** ADR 0062: open (once) the Messaging-owned private conversation bound to an owner source. */
  async openSourced(
    actor: RequestActor,
    input: {
      id: string;
      sourceKind: ConversationSourceKind;
      sourceId: string;
      title: string;
      retentionPolicyVersion: string;
    },
    key: string | undefined,
  ) {
    const bound = await this.db.client.conversation.findUnique({
      where: {
        sourceKind_sourceId: {
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
        },
      },
    });
    if (bound) return bound.id;
    await this.create(
      actor,
      {
        id: input.id,
        kind: 'PRIVATE_GROUP',
        title: input.title,
        participants: [],
        retentionPolicyVersion: input.retentionPolicyVersion,
      },
      key,
    );
    return this.operation(actor, input.id, SOURCED_ADMIT, async (s) => {
      const member = await this.currentMember(s);
      const role = await this.sources.check(
        s.tx,
        { sourceKind: input.sourceKind, sourceId: input.sourceId },
        actor.userId,
      );
      if (member.role !== 'ADMIN' || role !== 'ADMIN')
        throw new ForbiddenException();
      if (s.conv.sourceKind) {
        if (s.conv.sourceId !== input.sourceId)
          throw new ConflictException({ code: 'CONVERSATION_SOURCE_CONFLICT' });
        return s.conv.id;
      }
      await s.tx.conversation.update({
        where: { id: s.conv.id },
        data: { sourceKind: input.sourceKind, sourceId: input.sourceId },
      });
      return s.conv.id;
    });
  }
  /** Explicit self-join: the owner guard decides admission; history starts at join (OD-10 default). */
  admitSourced(actor: RequestActor, id: string) {
    return this.operation(
      actor,
      id,
      SOURCED_ADMIT,
      async (s) => {
        const grant = await this.sources.grant(s.tx, s.conv, actor.userId);
        if (!grant) throw new NotFoundException();
        const role = grant.role;
        s.since = grant.since;
        await this.authority.independentSeat(
          s.tx,
          s.conv.spaceId,
          actor.userId,
          s.now,
        );
        s.proof = await this.proof(s);
        let current = true;
        try {
          await this.currentMember(s);
        } catch (error) {
          if (!hidden(error)) throw error;
          current = false;
        }
        if (!current) {
          await this.admit(s, s.proof, role);
          await s.tx.conversation.update({
            where: { id },
            data: { revision: { increment: 1 } },
          });
          await this.effect(
            s,
            'messaging.member.admit',
            id,
            'messaging.participant',
          );
        }
        return this.view(s);
      },
      [],
      true,
    );
  }
  request(
    ip: string,
    actor?: RequestActor,
    preview = false,
    traffic?: SharedTraffic,
  ) {
    return this.collaboration.request(ip, actor, preview, traffic);
  }
  cleanup(tx: Tx, s: SharedCleanupScope) {
    return purgeMessaging(tx, s);
  }
  async reconcileSeats(after?: string) {
    const rows = await this.authority.independentSeatHints(
      'CONVERSATION',
      after,
    );
    let worked = false;
    const ended = new Set(
      (
        await this.db.client.conversationMember.findMany({
          where: {
            sourceAccessId: { in: rows.map((r) => r.id) },
            state: { not: 'ACTIVE' },
          },
          select: { sourceAccessId: true },
          take: 25,
        })
      ).map((r) => r.sourceAccessId),
    );
    for (const hint of rows) {
      if (!ended.has(hint.id)) continue;
      worked =
        (await this.authority.reconcileIndependentSeat(
          'CONVERSATION',
          hint,
          async (tx) => {
            const member = await tx.conversationMember.findUnique({
              where: {
                conversationId_actorId: {
                  conversationId: hint.spaceId,
                  actorId: hint.actorId,
                },
              },
            });
            if (
              !member ||
              member.state === 'ACTIVE' ||
              member.sourceAccessId !== hint.id ||
              member.sourceGeneration !== hint.generation
            )
              return null;
            return (
              (
                await tx.conversationAdmission.findUnique({
                  where: {
                    memberId_generation: {
                      memberId: member.id,
                      generation: member.generation,
                    },
                  },
                })
              )?.endedAt ?? null
            );
          },
        )) || worked;
    }
    return { after: rows.length === 25 ? rows.at(-1)!.id : undefined, worked };
  }
  async recoverMember(tx: Tx, actor: RequestActor, id: string, now: Date) {
    const conv = await tx.conversation.findUniqueOrThrow({ where: { id } });
    if (!independent(conv.kind) || conv.spaceId !== id || conv.scopeId !== id)
      throw new NotFoundException();
    const locked = [actor.userId],
      proof = await this.authority.proof(tx, actor, id, actor.userId, locked);
    await this.admit(
      {
        tx,
        actor,
        conv,
        now,
        locked,
        proof,
        begin: async () => {
          throw new ForbiddenException();
        },
      },
      proof,
      'ADMIN',
    );
    await tx.conversationInvitation.updateMany({
      where: { conversationId: id, state: 'PENDING' },
      data: {
        state: 'REVOKED',
        invitedEmail: null,
        revision: { increment: 1 },
      },
    });
    await tx.conversation.update({
      where: { id },
      data: { revision: { increment: 1 } },
    });
  }
  /** Foreign live references are obligations, never authority to delete another
   * custody's messages. The operator sees a typed, retryable policy blocker. */
  async disposalBlocker(tx: Tx, spaceId: string) {
    return (await tx.messageEntry.count({
      where: {
        source: { conversation: { spaceId } },
        conversation: { spaceId: { not: spaceId } },
      },
    }))
      ? 'OUTSIDE_MESSAGE_REFERENCE'
      : null;
  }
  /** Internal owner-module transaction contract, reused by advanced messaging. */
  async proof(s: Operation, userId = s.actor.userId) {
    const proof = await this.authority.proof(
      s.tx,
      s.actor,
      s.conv.scopeId,
      userId,
      s.locked,
    );
    if (
      proof.spaceId !== s.conv.spaceId ||
      proof.kind !== (independent(s.conv.kind) ? 'CONVERSATION' : s.conv.kind)
    )
      throw new NotFoundException();
    return proof;
  }
  async currentMember(s: Operation, proof = s.proof) {
    if (!proof) throw new NotFoundException();
    const member = await s.tx.conversationMember.findUnique({
      where: {
        conversationId_actorId: {
          conversationId: s.conv.id,
          actorId: proof.actorId,
        },
      },
    });
    if (
      !member ||
      member.state !== 'ACTIVE' ||
      !sameAdmission(member, proof) ||
      this.stale(s, member)
    )
      throw new NotFoundException();
    return {
      ...member,
      historyAfter:
        member.deletedThrough > member.historyAfter
          ? member.deletedThrough
          : member.historyAfter,
    };
  }
  private stale(s: Operation, member: { joinedAt: Date }) {
    return !!s.since && member.joinedAt < s.since;
  }
  async administer(s: Operation, proof = s.proof) {
    if (!proof) throw new NotFoundException();
    if (s.conv.kind === 'PRIVATE_GROUP' || s.conv.kind === 'DM') {
      const member = await this.currentMember(s, proof);
      if (s.conv.kind !== 'DM' && member.role !== 'ADMIN')
        throw new ForbiddenException();
      return member;
    }
    if (!managesChannel(s.conv.kind, proof.role))
      throw new ForbiddenException();
    return null;
  }
  private async validMembers(s: Operation) {
    const rows = await s.tx.conversationMember.findMany({
      where: { conversationId: s.conv.id, state: 'ACTIVE' },
      orderBy: { id: 'asc' },
      take: 201,
    });
    if (rows.length > 200) throw new PayloadTooLargeException();
    const result: ConversationMember[] = [];
    for (const row of rows) {
      try {
        const userId = await this.authority.user(
          s.tx,
          s.conv.spaceId,
          row.actorId,
        );
        await this.currentMember(s, await this.proof(s, userId));
        result.push(row);
      } catch (error) {
        if (!hidden(error)) throw error;
      }
    }
    return result;
  }
  /** The block state of this direct conversation's pair (null for non-direct / not yet invited). */
  async dmPair(s: Operation) {
    if (s.conv.kind !== 'DM') return null;
    const invitation = await s.tx.conversationInvitation.findFirst({
      where: { conversationId: s.conv.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!invitation) return null;
    const [a, b] = await Promise.all(
      [s.conv.createdByActorId, invitation.recipientActorId].map((id) =>
        this.authority.user(s.tx, s.conv.spaceId, id),
      ),
    );
    return this.contacts.pair(s.tx, a!, b!, s.locked);
  }
  async dmContact(s: Operation, at?: Date) {
    if (s.conv.kind !== 'DM') return true;
    const invitation = await s.tx.conversationInvitation.findFirst({
      where: { conversationId: s.conv.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!invitation) return true;
    const [a, b] = await Promise.all(
      [s.conv.createdByActorId, invitation.recipientActorId].map((id) =>
        this.authority.user(s.tx, s.conv.spaceId, id),
      ),
    );
    return this.contacts.allowed(s.tx, a!, b!, s.locked, at);
  }
  async writable(s: Operation, retraction = false) {
    if (s.proof?.role === 'VIEWER') return false;
    if (!independent(s.conv.kind)) return true;
    const members = await this.validMembers(s);
    return s.conv.kind === 'DM'
      ? members.length === 2 && (retraction || (await this.dmContact(s)))
      : members.some((m) => m.role === 'ADMIN');
  }
  async view(s: Operation) {
    await this.currentMember(s);
    const row = await s.tx.conversation.findUniqueOrThrow({
      where: { id: s.conv.id },
    });
    return c.ConversationSchema.parse({
      id: row.id,
      kind: row.kind,
      sourceId: independent(row.kind) ? null : row.scopeId,
      title: row.title,
      revision: row.revision,
      writable: await this.writable(s),
      createdAt: row.createdAt.toISOString(),
    });
  }
  private async invitationView(
    tx: Tx,
    conv: Conversation,
    row: ConversationInvitation,
  ) {
    return c.ConversationInvitationSchema.parse({
      notification: {
        invitationId: row.id,
        kind: 'CONVERSATION',
        targetId: conv.id,
        targetDisplayName: conv.title ?? 'Conversation',
        inviterDisplayName: await this.authority.displayName(
          tx,
          conv.spaceId,
          row.inviterActorId,
        ),
        role: 'MEMBER',
        createdAt: row.createdAt.toISOString(),
        readAt: row.notificationReadAt?.toISOString() ?? null,
        revision: row.revision,
        expiresAt: row.expiresAt.toISOString(),
      },
      id: row.id,
      conversationId: row.conversationId,
      kind: conv.kind,
      inviterActorId: row.inviterActorId,
      inviterDisplayName: await this.authority.displayName(
        tx,
        conv.spaceId,
        row.inviterActorId,
      ),
      state: row.state,
      revision: row.revision,
      expiresAt: row.expiresAt.toISOString(),
    });
  }
  async operation<T>(
    actor: RequestActor,
    id: string,
    action: string,
    work: (s: Operation) => Promise<T>,
    additionalUsers: string[] = [],
    pending = false,
    relatedIds: string[] = [],
    background = false,
  ) {
    const hint = await this.db.client.conversation.findUnique({
      where: { id },
    });
    if (!hint) {
      this.kernel.assertEnabled();
      throw new NotFoundException();
    }
    const related = await this.db.client.conversation.findMany({
      where: { id: { in: [...new Set(relatedIds)].filter((v) => v !== id) } },
    });
    if (related.length > 32) throw new PayloadTooLargeException();
    const members = await this.db.client.conversationMember.findMany({
      where: {
        conversationId: { in: [id, ...related.map((v) => v.id)] },
        state: 'ACTIVE',
      },
      select: { actorId: true },
      take: 6601,
    });
    if (members.length > 6600) throw new PayloadTooLargeException();
    const users = await this.authority.hints(members.map((m) => m.actorId));
    const ownerHints =
      related.length || background
        ? (
            await Promise.all(
              [hint, ...related].map((v) =>
                this.kernel.offerUserHints(v.scopeId, actor.userId),
              ),
            )
          ).flat()
        : [];
    const lockedUsers = [
      ...new Set([actor.userId, ...users, ...additionalUsers, ...ownerHints]),
    ].sort();
    return this.collaboration.signed(
      background ? null : actor,
      hint.scopeId,
      [...users, ...additionalUsers],
      action,
      id,
      async (tx, now, locked, begin) => {
        const conv = await tx.conversation.findUnique({ where: { id } });
        if (
          !conv ||
          conv.spaceId !== hint.spaceId ||
          conv.scopeId !== hint.scopeId
        )
          throw new NotFoundException();
        for (const location of related) {
          const current = await tx.conversation.findUnique({
            where: { id: location.id },
            select: { spaceId: true, scopeId: true },
          });
          if (
            current &&
            (current.spaceId !== location.spaceId ||
              current.scopeId !== location.scopeId)
          )
            throw new ConflictException({ code: 'SOURCE_CHANGED_RETRY' });
        }
        const s: Operation = {
          open: true,
          tx,
          actor,
          conv,
          now,
          locked,
          begin,
          proof: null,
        };
        if (!(background && pending) && (!pending || !independent(conv.kind)))
          s.proof = await this.proof(s);
        // ADR 0062: sourced conversations recheck the owning context on every user operation.
        if (!background && action !== SOURCED_ADMIT)
          s.since =
            (await this.sources.grant(tx, conv, actor.userId))?.since ?? null;
        try {
          return await work(s);
        } finally {
          s.open = false;
        }
      },
      false,
      'PROJECT',
      background
        ? (body) =>
            this.kernel.messagingMaintenance(
              lockedUsers,
              [hint.scopeId, ...related.map((v) => v.scopeId)],
              (tx, now, locked) => body(tx, now, locked),
            )
        : related.length
          ? (body, abort) =>
              this.kernel.run(
                actor,
                {
                  userIds: lockedUsers,
                  spaceIds: [
                    ...new Set([
                      hint.spaceId,
                      ...related.map((v) => v.spaceId),
                    ]),
                  ],
                },
                [
                  {
                    spaceId: hint.spaceId,
                    scopeId: hint.scopeId,
                    capability: 'task.read',
                  },
                ],
                async (tx) =>
                  body(
                    tx,
                    (
                      await tx.$queryRaw<
                        { now: Date }[]
                      >`SELECT clock_timestamp() now`
                    )[0]!.now,
                    lockedUsers,
                  ),
                abort,
                related.map((v) => ({
                  spaceId: v.spaceId,
                  scopeId: v.scopeId,
                  capability: 'task.read' as const,
                })),
                true,
              )
          : undefined,
    );
  }
  async effect(
    s: Operation,
    action: string,
    resourceId: string,
    feature?:
      | 'messaging.conversation'
      | 'messaging.participant'
      | 'messaging.message'
      | 'file.shared',
    actorId = s.proof?.actorId,
  ) {
    if (!actorId) throw new NotFoundException();
    if (feature) await this.kernel.featureGrowth(s.tx, s.conv.scopeId, feature);
    const auditId = await s.begin(resourceId);
    if (feature === 'messaging.message') {
      const sender = await this.currentMember(s);
      await s.tx.conversationMember.updateMany({
        where: {
          conversationId: s.conv.id,
          state: 'ACTIVE',
          id: { not: sender.id },
          hiddenAt: { not: null },
        },
        data: { hiddenAt: null },
      });
    }
    await this.kernel.offerEffect(
      s.tx,
      s.actor,
      s.conv.scopeId,
      actorId,
      action,
      resourceId,
      auditId,
      feature ? { actorId, feature, delta: 1 } : undefined,
    );
  }
  private async admit(s: Operation, proof: Proof, role: 'ADMIN' | 'MEMBER') {
    const old = await s.tx.conversationMember.findUnique({
      where: {
        conversationId_actorId: {
          conversationId: s.conv.id,
          actorId: proof.actorId,
        },
      },
    });
    if (
      old &&
      old.state === 'ACTIVE' &&
      sameAdmission(old, proof) &&
      !this.stale(s, old)
    )
      throw new ConflictException({ code: 'ALREADY_PARTICIPATING' });
    if (old)
      await s.tx.conversationAdmission.updateMany({
        where: { memberId: old.id, endedAt: null },
        data: { endedAt: s.now },
      });
    if (
      !old &&
      (await s.tx.conversationMember.count({
        where: { conversationId: s.conv.id },
      })) >= 200
    )
      throw new PayloadTooLargeException();
    // OD-10: admins may open full history to newcomers; join-time history stays the default.
    const setting = await s.tx.conversationSetting.findUnique({
      where: { conversationId: s.conv.id },
    });
    const data = {
      sourceAccessId: proof.accessId,
      sourceGeneration: proof.generation,
      restoreGeneration: proof.restoreGeneration,
      role,
      state: 'ACTIVE',
      historyAfter:
        setting?.newcomerHistory === 'FULL' ? 0n : s.conv.lastSequence,
      joinedAt: s.now,
    };
    const member = old
      ? await s.tx.conversationMember.update({
          where: { id: old.id },
          data: {
            ...data,
            generation: { increment: 1 },
            revision: { increment: 1 },
          },
        })
      : await s.tx.conversationMember.create({
          data: {
            ...data,
            id: randomUUID(),
            spaceId: s.conv.spaceId,
            scopeId: s.conv.scopeId,
            conversationId: s.conv.id,
            actorId: proof.actorId,
          },
        });
    await s.tx.conversationAdmission.create({
      data: {
        conversationId: s.conv.id,
        memberId: member.id,
        generation: member.generation,
        historyAfter: member.historyAfter,
        joinedAt: s.now,
      },
    });
    return member;
  }
  private async issue(
    s: Operation,
    input: { id: string; userId: string },
    key: string,
    supersede = false,
  ) {
    const admin = await this.administer(s);
    const proof = s.proof!;
    if (!s.locked.includes(input.userId))
      throw new ConflictException({ code: 'RECIPIENT_CHANGED_RESTART' });
    const recipient = await this.authority.actor(
      s.tx,
      s.conv.spaceId,
      input.userId,
    );
    if (s.conv.kind === 'DM')
      await this.contacts.require(s.tx, s.actor.userId, input.userId, s.locked);
    if (recipient.id === proof.actorId) throw new BadRequestException();
    const keyDigest = keyHash(key),
      bodyHash = fingerprint(input);
    const old = await s.tx.conversationInvitation.findUnique({
      where: {
        conversationId_inviterActorId_keyHash: {
          conversationId: s.conv.id,
          inviterActorId: proof.actorId,
          keyHash: keyDigest,
        },
      },
    });
    if (old) {
      if (old.fingerprint !== bodyHash)
        throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT' });
      if (old.state === 'PENDING' && old.expiresAt <= s.now)
        throw new ConflictException({ code: 'INVITATION_EXPIRED' });
      return old;
    }
    if (s.conv.kind === 'DM') {
      const original = await s.tx.conversationInvitation.findFirst({
        where: { conversationId: s.conv.id },
        orderBy: { createdAt: 'asc' },
      });
      if (
        recipient.id !== s.conv.createdByActorId &&
        original &&
        original.recipientActorId !== recipient.id
      )
        throw new ForbiddenException({ code: 'DM_PAIR_FIXED' });
    }
    let recipientProof: Proof | null = null;
    if (!independent(s.conv.kind))
      recipientProof = await this.proof(s, input.userId);
    const existing = await s.tx.conversationMember.findUnique({
      where: {
        conversationId_actorId: {
          conversationId: s.conv.id,
          actorId: recipient.id,
        },
      },
    });
    if (existing?.state === 'ACTIVE') {
      const p =
        recipientProof ??
        (await this.proof(s, input.userId).catch((error) => {
          if (!hidden(error)) throw error;
          return null;
        }));
      if (p && sameAdmission(existing, p))
        throw new ConflictException({ code: 'ALREADY_PARTICIPATING' });
    }
    if (
      (await s.tx.conversationInvitation.count({
        where: {
          conversationId: s.conv.id,
          state: 'PENDING',
          expiresAt: { gt: s.now },
        },
      })) >= 200
    )
      throw new PayloadTooLargeException();
    // One ACTIVE pending invitation per recipient and conversation: serialize
    // concurrent issuers, refuse a second live invitation (a retry with the
    // same key was replayed above) and only retire expired leftovers.
    await s.tx
      .$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'conversation-invite:' + s.conv.id + ':' + recipient.id}, 0))::text`;
    if (
      !supersede &&
      (await s.tx.conversationInvitation.findFirst({
        where: {
          conversationId: s.conv.id,
          recipientActorId: recipient.id,
          state: 'PENDING',
          expiresAt: { gt: s.now },
        },
        select: { id: true },
      }))
    )
      throw new ConflictException({ code: 'INVITATION_ALREADY_PENDING' });
    await s.tx.conversationInvitation.updateMany({
      where: {
        conversationId: s.conv.id,
        recipientActorId: recipient.id,
        state: 'PENDING',
      },
      data: {
        state: 'REVOKED',
        invitedEmail: null,
        revision: { increment: 1 },
      },
    });
    const invitation = await s.tx.conversationInvitation.create({
      data: {
        id: input.id,
        spaceId: s.conv.spaceId,
        scopeId: s.conv.scopeId,
        conversationId: s.conv.id,
        recipientActorId: recipient.id,
        inviterActorId: proof.actorId,
        inviterAccessId: proof.accessId,
        inviterGeneration: proof.generation,
        inviterMemberId: admin?.id ?? null,
        inviterMemberGeneration: admin?.generation ?? null,
        recipientAccessId: recipientProof?.accessId ?? null,
        recipientGeneration: recipientProof?.generation ?? null,
        restoreGeneration: proof.restoreGeneration,
        keyHash: keyDigest,
        fingerprint: bodyHash,
        expiresAt: new Date(s.now.getTime() + 7 * 86400000),
      },
    });
    await enqueueInvitationPush(
      s.tx,
      input.userId,
      'MESSAGING_MEETINGS',
      { conversationInvitationId: invitation.id },
      s.now,
    );
    return invitation;
  }
  async create(
    actor: RequestActor,
    input: z.infer<typeof c.ConversationCreateSchema>,
    key: string | undefined,
  ) {
    try {
      return await this.createOnce(actor, input, key);
    } catch (error) {
      if (
        !(error instanceof ConflictException) &&
        persistenceStatus(error) !== 409
      )
        throw error;
      if (
        !(await this.db.client.conversation.findUnique({
          where: { id: input.id },
        }))
      )
        throw error;
      // A competing identical creation may have won the actor/custody fence.
      // Re-enter current authorization; never return an unfenced old receipt.
      return this.createOnce(actor, input, key);
    }
  }
  private async createOnce(
    actor: RequestActor,
    input: z.infer<typeof c.ConversationCreateSchema>,
    key: string | undefined,
  ) {
    const body = c.ConversationCreateSchema.parse(input),
      keyDigest = keyHash(key),
      bodyHash = fingerprint(body);
    if (body.participants.includes(actor.userId))
      throw new BadRequestException();
    const existing = await this.db.client.conversation.findUnique({
      where: { id: body.id },
    });
    if (existing)
      return this.operation(
        actor,
        body.id,
        'messaging.conversation.replay',
        async (s) => {
          if (!independent(s.conv.kind)) await this.administer(s);
          if (
            s.conv.createdByActorId !== s.proof!.actorId ||
            s.conv.creationKeyHash !== keyDigest ||
            s.conv.creationFingerprint !== bodyHash
          )
            throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT' });
          return this.view(s);
        },
      );
    const insert = async (s: Operation) => {
      await this.admit(s, s.proof!, 'ADMIN');
      const users = [...body.participants];
      // BE-04: roster actor ids resolve inside the conversation space; unknown or inactive actors are 404.
      if ('participantActorIds' in body)
        for (const actorId of body.participantActorIds ?? []) {
          const userId = await this.authority.user(
            s.tx,
            s.conv.spaceId,
            actorId,
          );
          if (userId === actor.userId) throw new BadRequestException();
          if (!users.includes(userId)) users.push(userId);
        }
      if (users.length > 49) throw new BadRequestException();
      for (const userId of users)
        await this.issue(
          s,
          { id: randomUUID(), userId },
          body.id + ':' + userId,
        );
    };
    if ('retentionPolicyVersion' in body) {
      await this.kernel.provision(
        actor,
        body.id,
        body.retentionPolicyVersion,
        async (tx, boundary) => {
          const now = (
            await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
          )[0]!.now;
          const conv = await tx.conversation.create({
            data: {
              id: body.id,
              ...{ spaceId: boundary.spaceId, scopeId: boundary.scopeId },
              kind: body.kind,
              title: 'title' in body ? body.title : null,
              createdByActorId: boundary.actorId,
              creationKeyHash: keyDigest,
              creationFingerprint: bodyHash,
            },
          });
          const locked = [actor.userId, ...body.participants];
          const proof = await this.authority.proof(
            tx,
            actor,
            conv.scopeId,
            actor.userId,
            locked,
          );
          const s = {
            tx,
            actor,
            conv,
            now,
            locked,
            begin: async () => randomUUID(),
            proof,
          };
          await insert(s);
          await this.effect(
            s,
            'messaging.conversation.create',
            body.id,
            'messaging.conversation',
          );
        },
        'CONVERSATION',
        body.participants,
      );
      return this.get(actor, body.id);
    }
    const spaceId = await this.kernel.custodySpace(body.sourceId);
    const rosterHints = await this.authority.spaceHints(
      spaceId,
      body.participantActorIds ?? [],
    );
    return this.collaboration.signed(
      actor,
      body.sourceId,
      [...body.participants, ...rosterHints],
      'messaging.conversation.create',
      body.id,
      async (tx, now, locked, begin) => {
        const proof = await this.authority.proof(
          tx,
          actor,
          body.sourceId,
          actor.userId,
          locked,
        );
        if (proof.kind !== body.kind || !managesChannel(body.kind, proof.role))
          throw new ForbiddenException();
        const conv = await tx.conversation.create({
          data: {
            id: body.id,
            spaceId,
            scopeId: body.sourceId,
            kind: body.kind,
            title: body.title,
            createdByActorId: proof.actorId,
            creationKeyHash: keyDigest,
            creationFingerprint: bodyHash,
            projectId: body.kind === 'PROJECT' ? body.sourceId : null,
            teamId: body.kind === 'TEAM' ? body.sourceId : null,
            companyId: body.kind === 'COMPANY' ? body.sourceId : null,
          },
        });
        const s = { tx, actor, conv, now, locked, begin, proof };
        await insert(s);
        await this.effect(
          s,
          'messaging.conversation.create',
          body.id,
          'messaging.conversation',
        );
        return this.view(s);
      },
    );
  }
  get(actor: RequestActor, id: string) {
    return this.operation(actor, id, 'messaging.read', (s) => this.view(s));
  }
  rename(
    actor: RequestActor,
    id: string,
    revision: number,
    input: z.infer<typeof c.ConversationRenameSchema>,
  ) {
    const body = c.ConversationRenameSchema.parse(input);
    return this.operation(
      actor,
      id,
      'messaging.conversation.rename',
      async (s) => {
        await this.currentMember(s);
        if (s.conv.kind === 'DM') throw new ForbiddenException();
        await this.administer(s);
        match(revision, s.conv.revision);
        await s.begin();
        s.conv = await s.tx.conversation.update({
          where: { id },
          data: { title: body.title, revision: { increment: 1 } },
        });
        await this.effect(s, 'messaging.conversation.rename', id);
        return this.view(s);
      },
    );
  }
  accessMe(actor: RequestActor, id: string) {
    return this.operation(actor, id, 'messaging.access.read', async (s) => {
      const member = await this.currentMember(s);
      const capabilities = ['message.read', 'membership.leave'];
      const writable = await this.writable(s);
      if (writable) capabilities.push('message.send');
      if (s.conv.kind !== 'DM') {
        try {
          await this.administer(s);
          capabilities.push('membership.manage', 'conversation.rename');
        } catch (error) {
          if (!hidden(error)) throw error;
        }
      }
      return c.ScopeAccessMeSchema.parse({
        accessId: member.id,
        actorId: member.actorId,
        role: member.role,
        generation: member.generation,
        capabilities,
      });
    });
  }
  /** Explicit consent after restrictive restore replay. This never repairs a
   * departed/revoked source seat or bypasses a new source membership generation. */
  restoreAdmission(
    actor: RequestActor,
    id: string,
    expected: number,
    key: string | undefined,
  ) {
    const digest = keyHash(key),
      bodyHash = fingerprint({ action: 'restore-admission', expected });
    return this.operation(
      actor,
      id,
      'messaging.admission.restore',
      async (s) => {
        s.proof = await this.proof(s);
        const p = s.proof;
        const old = await s.tx.conversationMember.findUnique({
          where: {
            conversationId_actorId: { conversationId: id, actorId: p.actorId },
          },
        });
        if (
          !old ||
          old.state !== 'ACTIVE' ||
          old.sourceAccessId !== p.accessId ||
          old.sourceGeneration !== p.generation
        )
          throw new NotFoundException();
        const receipt = await s.tx.messageMutation.findFirst({
          where: { conversationId: id, memberId: old.id, keyHash: digest },
          orderBy: { generation: 'desc' },
        });
        if (receipt) {
          if (receipt.fingerprint !== bodyHash)
            throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT' });
          return memberView(await this.currentMember(s));
        }
        match(expected, old.revision);
        if (old.restoreGeneration === p.restoreGeneration)
          throw new ConflictException({
            code: 'RESTORE_ADMISSION_NOT_REQUIRED',
          });
        if (!(await this.dmContact(s)))
          throw new ForbiddenException({ code: 'CONTACT_UNAVAILABLE' });
        await s.tx.messageMutation.create({
          data: {
            conversationId: id,
            memberId: old.id,
            generation: old.generation,
            keyHash: digest,
            fingerprint: bodyHash,
            resourceId: old.id,
            action: 'restore-admission',
          },
        });
        await this.admit(s, p, old.role === 'ADMIN' ? 'ADMIN' : 'MEMBER');
        await this.effect(s, 'messaging.admission.restore', old.id);
        return memberView(await this.currentMember(s));
      },
      [],
      true,
    );
  }
  async list(
    actor: RequestActor,
    q: z.infer<typeof c.ConversationListQuerySchema>,
    project?: (id: string) => Promise<z.infer<typeof c.ConversationSchema>>,
  ) {
    const stamp = hash('messaging-list-v1'),
      context =
        q.archived === 'true' ? 'conversations:archived' : 'conversations';
    const after = this.kernel.cursorPosition(
      context,
      stamp,
      actor.userId,
      q.cursor,
    );
    const actors = await this.authority.actors(actor);
    const rows = await this.db.client.conversation.findMany({
      where: {
        Members: {
          some: {
            state: 'ACTIVE',
            actorId: { in: actors },
            hiddenAt: null,
            archived: q.archived === 'true',
          },
        },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: q.limit + 1,
    });
    const items: z.infer<typeof c.ConversationSchema>[] = [];
    for (const row of rows.slice(0, q.limit)) {
      try {
        items.push(await (project ? project(row.id) : this.get(actor, row.id)));
      } catch (error) {
        if (!hidden(error)) throw error;
      }
    }
    return this.kernel.cursorPage(context, stamp, actor.userId, {
      items,
      nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
    });
  }
  members(actor: RequestActor, id: string, q: Page) {
    return this.operation(actor, id, 'messaging.members.read', async (s) => {
      const member = await this.currentMember(s),
        stamp = fingerprint({
          member: member.id,
          generation: member.generation,
          restore: s.proof!.restoreGeneration,
        });
      const context = 'conversation-members:' + id,
        after = this.kernel.cursorPosition(
          context,
          stamp,
          actor.userId,
          q.cursor,
        );
      const rows = await s.tx.conversationMember.findMany({
        where: { conversationId: id, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        take: q.limit + 1,
      });
      return this.kernel.cursorPage(context, stamp, actor.userId, {
        items: await Promise.all(
          rows.slice(0, q.limit).map(async (row) => ({
            ...memberView(row),
            displayName:
              row.state === 'ACTIVE'
                ? await this.authority.displayName(
                    s.tx,
                    s.conv.spaceId,
                    row.actorId,
                  )
                : null,
          })),
        ),
        nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
      });
    });
  }
  async invite(
    actor: RequestActor,
    id: string,
    revision: number,
    input: z.infer<typeof c.ConversationInvitationInputSchema>,
    key: string | undefined,
  ) {
    const body = c.ConversationInvitationInputSchema.parse(input);
    keyHash(key);
    return this.rosterRecipient(id, body.actorId).then((hint) =>
      this.operation(
        actor,
        id,
        'messaging.invitation.create',
        async (s) => {
          await this.administer(s);
          const recipient = await this.recipientUser(s, body);
          const old = await s.tx.conversationInvitation.findUnique({
            where: {
              conversationId_inviterActorId_keyHash: {
                conversationId: id,
                inviterActorId: s.proof!.actorId,
                keyHash: keyHash(key),
              },
            },
          });
          if (!old) match(revision, s.conv.revision);
          const row = await this.issue(
            s,
            { id: body.id, userId: recipient },
            key!,
          );
          if (!old) {
            await s.tx.conversation.update({
              where: { id },
              data: { revision: { increment: 1 } },
            });
            await this.effect(s, 'messaging.invitation.create', row.id);
          }
          return this.invitationView(s.tx, s.conv, row);
        },
        body.userId ? [body.userId] : hint,
      ),
    );
  }
  /** Lock hints only for a roster actor id; authorization is re-derived inside the fenced operation. */
  private async rosterRecipient(conversationId: string, actorId?: string) {
    if (!actorId) return [];
    const conv = await this.db.client.conversation.findUnique({
      where: { id: conversationId },
      select: { spaceId: true },
    });
    return conv ? this.authority.spaceHints(conv.spaceId, [actorId]) : [];
  }
  /** BE-04: a roster actor id is accepted only for sourced channels, inside the conversation space. */
  private async recipientUser(
    s: Operation,
    body: z.infer<typeof c.ConversationInvitationInputSchema>,
  ) {
    if (body.userId) return body.userId;
    if (independent(s.conv.kind)) throw new BadRequestException();
    return this.authority.user(s.tx, s.conv.spaceId, body.actorId!);
  }
  /** Durable recipient materialization and preference-aware post-commit email. */
  async consumeEmailInvitations() {
    const db = this.db.client,
      now = new Date();
    const rows = await db.conversationEmailInvitation.findMany({
      where: {
        encryptedDeliveryProof: { not: null },
        state: { in: ['PENDING', 'CLAIMED'] },
        expiresAt: { gt: now },
        deliveryAttempts: { lt: 5 },
        deliveryNotBefore: { lte: now },
      },
      take: 10,
      orderBy: { deliveryNotBefore: 'asc' },
    });
    for (const hint of rows) {
      const claim = await db.conversationEmailInvitation.updateMany({
        where: {
          id: hint.id,
          encryptedDeliveryProof: hint.encryptedDeliveryProof,
          deliveryAttempts: hint.deliveryAttempts,
          deliveryNotBefore: { lte: now },
        },
        data: {
          deliveryAttempts: { increment: 1 },
          deliveryNotBefore: new Date(now.getTime() + 300000),
        },
      });
      if (!claim.count) continue;
      let state = 'FAILED';
      try {
        const issuer = (await this.authority.hints([hint.inviterActorId]))[0];
        if (!issuer) throw new NotFoundException();
        const requestId = randomUUID();
        const actor = { userId: issuer, requestId, correlationId: requestId };
        const offer = await this.operation(
          actor,
          hint.conversationId,
          'messaging.email.invitation.delivery',
          async (s) => {
            s.proof = await this.proof(s);
            const manager = await this.administer(s);
            const row =
              await s.tx.conversationEmailInvitation.findUniqueOrThrow({
                where: { id: hint.id },
              });
            if (
              !['PENDING', 'CLAIMED'].includes(row.state) ||
              row.expiresAt <= s.now ||
              row.encryptedDeliveryProof !== hint.encryptedDeliveryProof ||
              s.proof!.accessId !== row.inviterAccessId ||
              s.proof!.generation !== row.inviterGeneration ||
              s.proof!.restoreGeneration !== row.restoreGeneration ||
              (manager?.id ?? null) !== row.inviterMemberId ||
              (manager?.generation ?? null) !== row.inviterMemberGeneration
            )
              throw new NotFoundException();
            const pending =
              row.state === 'CLAIMED'
                ? await s.tx.conversationInvitation.findUnique({
                    where: { id: row.id },
                  })
                : null;
            if (
              row.state === 'CLAIMED' &&
              (!pending || pending.state !== 'PENDING')
            )
              throw new NotFoundException();
            return {
              ...row,
              email: row.email ?? pending?.invitedEmail ?? null,
            };
          },
          [],
          true,
          [],
          true,
        );
        if (!offer.email) throw new NotFoundException();
        const proof = await this.emailDelivery.decrypt(
          hint.encryptedDeliveryProof!,
        );
        const recipient = await this.emailDelivery.recipient(offer.email);
        if (
          recipient?.emailVerified &&
          offer.state === 'PENDING' &&
          !offer.inAppClaimed
        )
          await this.claimEmailInvitation(
            { ...actor, userId: recipient.id },
            offer.id,
            proof,
            offer.revision,
            true,
          );
        const notBefore = await this.emailDelivery.notBefore(offer.email);
        if (notBefore.getTime() > Date.now()) {
          await db.conversationEmailInvitation.updateMany({
            where: {
              id: hint.id,
              encryptedDeliveryProof: hint.encryptedDeliveryProof,
              deliveryAttempts: hint.deliveryAttempts + 1,
            },
            data: {
              deliveryNotBefore: notBefore,
              deliveryAttempts: { decrement: 1 },
            },
          });
          continue;
        }
        state = await this.emailDelivery.send(
          offer.id,
          offer.email,
          proof,
          'CONVERSATION',
        );
      } catch {
        /* bounded retry; no account, address or proof disclosure */
      }
      await db.conversationEmailInvitation.updateMany({
        where: {
          id: hint.id,
          encryptedDeliveryProof: hint.encryptedDeliveryProof,
          deliveryAttempts: hint.deliveryAttempts + 1,
        },
        data: {
          emailDeliveryState: state,
          encryptedDeliveryProof:
            state === 'FAILED' && hint.deliveryAttempts < 4
              ? hint.encryptedDeliveryProof
              : null,
          deliveryNotBefore: new Date(
            Date.now() + 60000 * 2 ** hint.deliveryAttempts,
          ),
        },
      });
    }
    return rows.length > 0;
  }
  async inviteEmail(
    actor: RequestActor,
    id: string,
    revision: number,
    input: z.infer<typeof c.CommunicationEmailInviteSchema>,
    key: string | undefined,
  ) {
    const body = c.CommunicationEmailInviteSchema.parse(input),
      digest = keyHash(key),
      email = body.email.toLowerCase(),
      bodyHash = fingerprint({ ...body, email }),
      proof = invitationProof();
    const result = await this.operation(
      actor,
      id,
      'messaging.email.invitation.create',
      async (s) => {
        const manager = await this.administer(s),
          p = s.proof!;
        const old = await s.tx.conversationEmailInvitation.findUnique({
          where: {
            conversationId_inviterActorId_keyHash: {
              conversationId: id,
              inviterActorId: p.actorId,
              keyHash: digest,
            },
          },
        });
        if (old) {
          if (old.fingerprint !== bodyHash) throw new ConflictException();
          return this.emailOffer(old, s.now);
        }
        match(revision, s.conv.revision);
        if (
          await s.tx.conversationInvitation.findUnique({
            where: { id: body.id },
          })
        )
          throw new ConflictException();
        await s.tx
          .$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'conversation-email-invite:' + id + ':' + email}, 0))::text`;
        if (
          await s.tx.conversationEmailInvitation.findFirst({
            where: {
              conversationId: id,
              email,
              state: 'PENDING',
              expiresAt: { gt: s.now },
            },
            select: { id: true },
          })
        )
          throw new ConflictException({ code: 'INVITATION_ALREADY_PENDING' });
        if (
          (await s.tx.conversationEmailInvitation.count({
            where: {
              conversationId: id,
              state: 'PENDING',
              expiresAt: { gt: s.now },
            },
          })) >= 200
        )
          throw new PayloadTooLargeException();
        await this.collaboration.invitationRate(s.tx, s.conv.scopeId);
        const row = await s.tx.conversationEmailInvitation.create({
          data: {
            id: body.id,
            spaceId: s.conv.spaceId,
            scopeId: s.conv.scopeId,
            conversationId: id,
            inviterActorId: p.actorId,
            inviterAccessId: p.accessId,
            inviterGeneration: p.generation,
            inviterMemberId: manager?.id ?? null,
            inviterMemberGeneration: manager?.generation ?? null,
            restoreGeneration: p.restoreGeneration,
            email,
            proofHash: invitationProofHash(proof),
            encryptedDeliveryProof: await this.emailDelivery.encrypt(proof),
            keyHash: digest,
            fingerprint: bodyHash,
            expiresAt: new Date(s.now.getTime() + 604800000),
          },
        });
        await s.tx.conversation.update({
          where: { id },
          data: { revision: { increment: 1 } },
        });
        await this.effect(s, 'messaging.email.invitation.create', row.id);
        return this.emailOffer(row, s.now);
      },
    );
    return result;
  }
  private emailOffer(
    row: { id: string; state: string; revision: number; expiresAt: Date },
    now: Date,
  ) {
    return c.CommunicationEmailOfferSchema.strip().parse({
      ...row,
      state:
        row.state === 'PENDING' && row.expiresAt <= now ? 'EXPIRED' : row.state,
      expiresAt: row.expiresAt.toISOString(),
    });
  }
  emailInvitation(
    actor: RequestActor,
    id: string,
    offerId: string,
    revision?: number,
  ) {
    return this.operation(
      actor,
      id,
      revision === undefined
        ? 'messaging.email.invitation.read'
        : 'messaging.email.invitation.revoke',
      async (s) => {
        await this.administer(s);
        let row = await s.tx.conversationEmailInvitation.findFirst({
          where: { id: offerId, conversationId: id },
        });
        if (!row) throw new NotFoundException();
        if (revision !== undefined) {
          match(revision, row.revision);
          if (row.state !== 'PENDING') throw new ConflictException();
          if (row.inAppClaimed) {
            const pending = await s.tx.conversationInvitation.updateMany({
              where: { id: row.id, state: 'PENDING' },
              data: {
                state: 'REVOKED',
                invitedEmail: null,
                revision: { increment: 1 },
              },
            });
            if (!pending.count) throw new ConflictException();
          }
          row = await s.tx.conversationEmailInvitation.update({
            where: { id: offerId },
            data: {
              state: 'REVOKED',
              email: null,
              proofHash: null,
              revision: { increment: 1 },
            },
          });
          await this.effect(s, 'messaging.email.invitation.revoke', offerId);
        }
        return this.emailOffer(row, s.now);
      },
    );
  }
  async claimEmailInvitation(
    actor: RequestActor,
    offerId: string,
    rawProof: string | undefined,
    revision: number,
    background = false,
  ) {
    const hint = await this.db.client.conversationEmailInvitation.findUnique({
      where: { id: offerId },
    });
    if (!hint) throw new NotFoundException();
    const users = await this.authority.hints([hint.inviterActorId]);
    return this.operation(
      actor,
      hint.conversationId,
      'messaging.email.invitation.claim',
      async (s) => {
        const offer = await s.tx.conversationEmailInvitation.findUnique({
          where: { id: offerId },
        });
        if (
          !offer ||
          offer.state !== 'PENDING' ||
          offer.expiresAt <= s.now ||
          !invitationProofMatches(offer.proofHash, rawProof) ||
          offer.email !==
            (await this.authority.verifiedEmail(s.tx, actor.userId))
        )
          throw new NotFoundException();
        match(revision, offer.revision);
        const issuer = await this.authority.user(
            s.tx,
            s.conv.spaceId,
            offer.inviterActorId,
          ),
          issuerFrame = {
            ...s,
            since:
              (await this.sources.grant(s.tx, s.conv, issuer))?.since ?? null,
          },
          p = await this.proof(issuerFrame, issuer),
          manager = await this.administer(issuerFrame, p);
        if (
          p.accessId !== offer.inviterAccessId ||
          p.generation !== offer.inviterGeneration ||
          p.restoreGeneration !== offer.restoreGeneration ||
          manager?.id !== (offer.inviterMemberId ?? undefined) ||
          manager?.generation !== (offer.inviterMemberGeneration ?? undefined)
        )
          throw new NotFoundException();
        const issuerOperation = {
          ...issuerFrame,
          actor: { ...s.actor, userId: issuer },
          proof: p,
        };
        const invite = offer.inAppClaimed
          ? await s.tx.conversationInvitation.findUniqueOrThrow({
              where: { id: offer.id },
            })
          : await this.issue(
              issuerOperation,
              { id: offer.id, userId: actor.userId },
              'email-invite:' + offer.id,
              true,
            );
        if (
          invite.state !== 'PENDING' ||
          (offer.inAppClaimed &&
            (await this.authority.user(
              s.tx,
              s.conv.spaceId,
              invite.recipientActorId,
            )) !== actor.userId)
        )
          throw new NotFoundException();
        const row = await s.tx.conversationInvitation.update({
          where: { id: invite.id },
          data: {
            expiresAt: offer.expiresAt,
            invitedEmail: offer.email,
            createdAt: new Date(offer.expiresAt.getTime() - 604800000),
          },
        });
        await s.tx.conversationEmailInvitation.update({
          where: { id: offer.id },
          data: {
            ...(background
              ? { inAppClaimed: true }
              : {
                  state: 'CLAIMED',
                  inAppClaimed: false,
                  email: null,
                  proofHash: null,
                  revision: { increment: 1 },
                }),
          },
        });
        await this.effect(
          s,
          'messaging.email.invitation.claim',
          offer.id,
          undefined,
          invite.recipientActorId,
        );
        return this.invitationView(s.tx, s.conv, row);
      },
      users,
      true,
      [],
      background,
    );
  }
  private async recipientOperation<T>(
    actor: RequestActor,
    invitationId: string,
    action: string,
    work: (s: Operation, row: ConversationInvitation) => Promise<T>,
    background = false,
  ) {
    const hint = await this.db.client.conversationInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!hint) throw new NotFoundException();
    const users = await this.authority.hints([
      hint.inviterActorId,
      hint.recipientActorId,
    ]);
    return this.operation(
      actor,
      hint.conversationId,
      action,
      async (s) => {
        const row = await s.tx.conversationInvitation.findUniqueOrThrow({
          where: { id: invitationId },
        });
        if (
          (await this.authority.user(
            s.tx,
            s.conv.spaceId,
            row.recipientActorId,
          )) !== actor.userId
        )
          throw new NotFoundException();
        if (
          row.state === 'PENDING' &&
          row.invitedEmail &&
          row.invitedEmail !==
            (await this.authority.verifiedEmail(s.tx, actor.userId))
        )
          throw new NotFoundException();
        return work(s, row);
      },
      users,
      true,
      [],
      background,
    );
  }
  validateInvitationNotification(id: string, userId: string) {
    return this.recipientOperation(
      { userId, requestId: id, correlationId: id },
      id,
      'messaging.invitation.notification.authorize',
      async (s, row) => {
        if (row.state !== 'PENDING') throw new NotFoundException();
        await this.eligibleInvitation(s, row);
      },
      true,
    );
  }
  private async eligibleInvitation(s: Operation, row: ConversationInvitation) {
    if (!(await this.dmContact(s, row.createdAt)))
      throw new ForbiddenException({ code: 'CONTACT_UNAVAILABLE' });
    if (row.expiresAt <= s.now)
      throw new ConflictException({ code: 'INVITATION_EXPIRED' });
    const issuer = await this.authority.user(
      s.tx,
      s.conv.spaceId,
      row.inviterActorId,
    );
    const issuerFrame = {
      ...s,
      since: (await this.sources.grant(s.tx, s.conv, issuer))?.since ?? null,
    };
    const proof = await this.proof(issuerFrame, issuer);
    if (
      proof.accessId !== row.inviterAccessId ||
      proof.generation !== row.inviterGeneration ||
      proof.restoreGeneration !== row.restoreGeneration
    )
      throw new NotFoundException();
    const admin = await this.administer(issuerFrame, proof);
    if (
      admin &&
      (admin.id !== row.inviterMemberId ||
        admin.generation !== row.inviterMemberGeneration)
    )
      throw new NotFoundException();
    if (
      !independent(s.conv.kind) &&
      (!s.proof ||
        s.proof.accessId !== row.recipientAccessId ||
        s.proof.generation !== row.recipientGeneration)
    )
      throw new NotFoundException();
  }
  markInvitationRead(actor: RequestActor, id: string) {
    return this.recipientOperation(
      actor,
      id,
      'messaging.invitation.notification.read',
      async (s, row) => {
        await this.eligibleInvitation(s, row);
        const changed = await s.tx.conversationInvitation.update({
          where: { id },
          data: { notificationReadAt: row.notificationReadAt ?? s.now },
        });
        await this.effect(
          s,
          'messaging.invitation.notification.read',
          id,
          undefined,
          row.recipientActorId,
        );
        return {
          invitationId: id,
          readAt: changed.notificationReadAt!.toISOString(),
        };
      },
    );
  }
  async unreadInvitationCount(actor: RequestActor) {
    const actors = await this.authority.actors(actor);
    const rows = await this.db.client.conversationInvitation.findMany({
      where: {
        state: 'PENDING',
        recipientActorId: { in: actors },
        expiresAt: { gt: new Date() },
        notificationReadAt: null,
      },
      select: { id: true },
    });
    let count = 0;
    for (const row of rows) {
      try {
        count += await this.recipientOperation(
          actor,
          row.id,
          'messaging.invitation.read',
          async (s, current) => {
            await this.eligibleInvitation(s, current);
            return current.notificationReadAt === null ? 1 : 0;
          },
        );
      } catch (error) {
        if (!hidden(error) && !(error instanceof ConflictException))
          throw error;
      }
    }
    return count;
  }
  async invitations(actor: RequestActor, q: Page, strict = false) {
    const context = 'conversation-invitations',
      stamp = hash('messaging-invitations-v1'),
      after = this.kernel.cursorPosition(
        context,
        stamp,
        actor.userId,
        q.cursor,
      );
    const actors = await this.authority.actors(actor);
    const rows = await this.db.client.conversationInvitation.findMany({
      where: {
        state: 'PENDING',
        recipientActorId: { in: actors },
        expiresAt: { gt: new Date() },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: q.limit + 1,
    });
    const items: z.infer<typeof c.ConversationInvitationSchema>[] = [];
    for (const row of rows.slice(0, q.limit)) {
      try {
        items.push(
          await this.recipientOperation(
            actor,
            row.id,
            'messaging.invitation.read',
            async (s, r) => {
              await this.eligibleInvitation(s, r);
              return this.invitationView(s.tx, s.conv, r);
            },
          ),
        );
      } catch (error) {
        if (strict) throw error;
        if (!hidden(error) && !(error instanceof ConflictException))
          throw error;
      }
    }
    return this.kernel.cursorPage(context, stamp, actor.userId, {
      items,
      nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
    });
  }
  sentInvitations(actor: RequestActor, id: string, q: Page) {
    return this.operation(
      actor,
      id,
      'messaging.invitations.sent',
      async (s) => {
        await this.currentMember(s);
        await this.administer(s);
        const context = 'sent-conversation-invitations:' + id;
        const stamp = fingerprint([
          s.proof!.accessId,
          s.proof!.generation,
          String(s.proof!.authorizationVersion),
        ]);
        const after = this.kernel.cursorPosition(
          context,
          stamp,
          actor.userId,
          q.cursor,
        );
        const rows = await s.tx.conversationInvitation.findMany({
          where: {
            conversationId: id,
            state: 'PENDING',
            expiresAt: { gt: s.now },
            ...(after ? { id: { gt: after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: q.limit + 1,
        });
        return this.kernel.cursorPage(context, stamp, actor.userId, {
          items: await Promise.all(
            rows
              .slice(0, q.limit)
              .map((row) => this.invitationView(s.tx, s.conv, row)),
          ),
          nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
        });
      },
    );
  }
  decide(
    actor: RequestActor,
    invitationId: string,
    revision: number,
    accept: boolean,
  ) {
    return this.recipientOperation(
      actor,
      invitationId,
      'messaging.invitation.decide',
      async (s, row) => {
        if (row.state === 'ACCEPTED' && accept) {
          s.proof = await this.proof(s);
          await this.currentMember(s);
          return this.invitationView(s.tx, s.conv, row);
        }
        if (row.state === 'DECLINED' && !accept)
          return this.invitationView(s.tx, s.conv, row);
        match(revision, row.revision);
        if (row.state !== 'PENDING') throw new ConflictException();
        if (accept) await this.eligibleInvitation(s, row);
        if (accept) {
          if (independent(s.conv.kind))
            await this.authority.independentSeat(
              s.tx,
              s.conv.spaceId,
              actor.userId,
              s.now,
            );
          s.proof = await this.proof(s);
          await this.admit(s, s.proof, 'MEMBER');
        }
        const next = await s.tx.conversationInvitation.update({
          where: { id: row.id },
          data: {
            state: accept ? 'ACCEPTED' : 'DECLINED',
            invitedEmail: null,
            revision: { increment: 1 },
          },
        });
        await s.tx.conversation.update({
          where: { id: s.conv.id },
          data: { revision: { increment: 1 } },
        });
        await this.effect(
          s,
          accept ? 'messaging.member.admit' : 'messaging.invitation.decline',
          row.id,
          accept ? 'messaging.participant' : undefined,
          row.recipientActorId,
        );
        return this.invitationView(s.tx, s.conv, next);
      },
    );
  }
  revokeInvitation(
    actor: RequestActor,
    id: string,
    invitationId: string,
    revision: number,
  ) {
    return this.operation(
      actor,
      id,
      'messaging.invitation.revoke',
      async (s) => {
        await this.administer(s);
        const row = await s.tx.conversationInvitation.findFirst({
          where: { id: invitationId, conversationId: id },
        });
        if (!row) throw new NotFoundException();
        if (row.state === 'REVOKED')
          return this.invitationView(s.tx, s.conv, row);
        match(revision, row.revision);
        if (row.state !== 'PENDING') throw new ConflictException();
        const next = await s.tx.conversationInvitation.update({
          where: { id: row.id },
          data: {
            state: 'REVOKED',
            invitedEmail: null,
            revision: { increment: 1 },
          },
        });
        await s.tx.conversation.update({
          where: { id },
          data: { revision: { increment: 1 } },
        });
        await this.effect(s, 'messaging.invitation.revoke', row.id);
        return this.invitationView(s.tx, s.conv, next);
      },
    );
  }
  changeMember(
    actor: RequestActor,
    id: string,
    memberId: string,
    revision: number,
    role: 'ADMIN' | 'MEMBER' | null,
  ) {
    return this.operation(
      actor,
      id,
      role ? 'messaging.member.role' : 'messaging.member.remove',
      async (s) => {
        await this.administer(s);
        const row = await s.tx.conversationMember.findFirst({
          where: { id: memberId, conversationId: id },
        });
        if (!row) throw new NotFoundException();
        match(revision, row.revision);
        if (role && s.conv.kind !== 'PRIVATE_GROUP')
          throw new ForbiddenException();
        if (!role && s.conv.kind === 'DM') throw new ForbiddenException();
        if (row.state !== 'ACTIVE') throw new ConflictException();
        const next = await s.tx.conversationMember.update({
          where: { id: row.id },
          data: {
            ...(role ? { role } : { state: 'REVOKED' }),
            revision: { increment: 1 },
          },
        });
        if (!role)
          await s.tx.conversationAdmission.updateMany({
            where: { memberId: row.id, endedAt: null },
            data: { endedAt: s.now },
          });
        if (!role && independent(s.conv.kind))
          await this.authority.endIndependentSeat(
            s.tx,
            s.conv.spaceId,
            row.actorId,
            s.now,
          );
        await s.tx.conversation.update({
          where: { id },
          data: { revision: { increment: 1 } },
        });
        await this.effect(
          s,
          role ? 'messaging.member.role' : 'messaging.member.remove',
          row.id,
        );
        return memberView(next);
      },
    );
  }
  leave(actor: RequestActor, id: string, revision: number) {
    return this.operation(actor, id, 'messaging.member.leave', async (s) => {
      const member = await this.currentMember(s);
      match(revision, member.revision);
      const next = await s.tx.conversationMember.update({
        where: { id: member.id },
        data: { state: 'LEFT', revision: { increment: 1 } },
      });
      await s.tx.conversationAdmission.updateMany({
        where: { memberId: member.id, endedAt: null },
        data: { endedAt: s.now },
      });
      if (independent(s.conv.kind))
        await this.authority.endIndependentSeat(
          s.tx,
          s.conv.spaceId,
          member.actorId,
          s.now,
        );
      await s.tx.conversation.update({
        where: { id },
        data: { revision: { increment: 1 } },
      });
      await this.effect(s, 'messaging.member.leave', member.id);
      return memberView(next);
    });
  }
  send(
    actor: RequestActor,
    id: string,
    input: z.infer<typeof c.ConversationMessageInputSchema>,
    key: string | undefined,
  ) {
    const body = c.ConversationMessageInputSchema.parse(input),
      digest = keyHash(key),
      bodyHash = fingerprint(body);
    return this.operation(actor, id, 'messaging.message.send', async (s) => {
      const member = await this.currentMember(s);
      if (!(await this.writable(s)))
        throw new ForbiddenException({ code: 'CONVERSATION_READ_ONLY' });
      const old = await s.tx.conversationMessage.findUnique({
        where: {
          conversationId_memberId_keyHash: {
            conversationId: id,
            memberId: member.id,
            keyHash: digest,
          },
        },
      });
      if (old) {
        if (
          old.fingerprint !== bodyHash ||
          old.memberGeneration !== member.generation ||
          old.sequence <= member.historyAfter
        )
          throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT' });
        const entry = await s.tx.messageEntry.findUnique({
          where: { id: old.id },
        });
        if (
          entry?.deletedAt ||
          (await s.tx.messageHidden.findUnique({
            where: {
              messageId_memberId: { messageId: old.id, memberId: member.id },
            },
          }))
        )
          throw new NotFoundException();
        return messageView(old);
      }
      if (await s.tx.conversationMessage.findUnique({ where: { id: body.id } }))
        throw new ConflictException({ code: 'MESSAGE_ID_CONFLICT' });
      const conv = await s.tx.conversation.update({
        where: { id },
        data: { lastSequence: { increment: 1 } },
      });
      const row = await s.tx.conversationMessage.create({
        data: {
          id: body.id,
          spaceId: conv.spaceId,
          scopeId: conv.scopeId,
          conversationId: id,
          sequence: conv.lastSequence,
          memberId: member.id,
          memberGeneration: member.generation,
          text: body.text,
          keyHash: digest,
          fingerprint: bodyHash,
        },
      });
      await this.effect(
        s,
        'messaging.message.send',
        row.id,
        'messaging.message',
      );
      return messageView(row);
    });
  }
  async withReportableMessage<T>(
    actor: RequestActor,
    id: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    const hint = await this.db.client.conversationMessage.findUnique({
      where: { id },
      select: { conversationId: true },
    });
    if (!hint) throw new NotFoundException();
    return this.operation(
      actor,
      hint.conversationId,
      'messaging.messages.read',
      async (s) => {
        const member = await this.currentMember(s);
        const row = await s.tx.conversationMessage.findFirst({
          where: {
            id,
            conversationId: hint.conversationId,
            sequence: { gt: member.historyAfter },
            MessageEntry_text: {
              none: {
                OR: [
                  { deletedAt: { not: null } },
                  { MessageHidden_message: { some: { memberId: member.id } } },
                ],
              },
            },
          },
          select: { id: true },
        });
        if (!row) throw new NotFoundException();
        return work(s.tx);
      },
    );
  }
  messages(actor: RequestActor, id: string, q: Page) {
    return this.operation(actor, id, 'messaging.messages.read', async (s) => {
      const member = await this.currentMember(s),
        context = 'conversation-messages:' + id;
      const stamp = fingerprint({
        member: member.id,
        generation: member.generation,
        source: member.sourceAccessId,
        sourceGeneration: member.sourceGeneration,
        restore: s.proof!.restoreGeneration,
        policy: s.proof!.policyVersion,
        role: s.proof!.role,
        historyAfter: String(member.historyAfter),
      });
      const position = this.kernel.opaquePosition(
        context,
        stamp,
        actor.userId,
        q.cursor,
      );
      if (position !== undefined && !/^(0|[1-9][0-9]{0,18})$/.test(position))
        throw new BadRequestException();
      const after =
        position === undefined ? member.historyAfter : BigInt(position);
      if (after < member.historyAfter || after > s.conv.lastSequence)
        throw new BadRequestException({ code: 'INVALID_CURSOR' });
      const rows = await s.tx.conversationMessage.findMany({
        where: {
          conversationId: id,
          sequence: { gt: after },
          MessageEntry_text: {
            none: {
              OR: [
                { deletedAt: { not: null } },
                { MessageHidden_message: { some: { memberId: member.id } } },
              ],
            },
          },
        },
        orderBy: { sequence: 'asc' },
        take: q.limit + 1,
      });
      const items = rows.slice(0, q.limit),
        last = items.at(-1)?.sequence ?? after;
      return c.ConversationMessagePageSchema.parse({
        items: items.map(messageView),
        nextCursor: this.kernel.opaqueCursor(
          context,
          stamp,
          actor.userId,
          String(last),
        )!,
        hasMore: rows.length > q.limit,
        highWatermark: String(s.conv.lastSequence),
      });
    });
  }
}
