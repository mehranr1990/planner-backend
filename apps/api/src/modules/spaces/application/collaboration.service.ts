import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AdminCommand } from '../../../platform/admin/admin-command.js';
import * as c from '@mehran/api-contracts';
import type { z } from 'zod';
import type {
  Prisma,
  ContextInvitation,
  OwnerHandover,
  ContextAccess,
} from '../../../generated/prisma/client.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { SharedIdentity } from '../../../platform/auth/shared-identity.js';
import { AuthService } from '../../../platform/auth/auth.service.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { SharedControl } from '../../../platform/storage/shared-control.js';
import type { SharedControlRecord } from '../../../platform/storage/shared-control.js';
import { SharedKernel } from './shared-kernel.service.js';
import {
  validatedRecipientInvitation,
  type RecipientInvitationAuthority,
} from './recipient-invitation-authority.js';
import { SharedAuthority } from '../public/shared-authority.js';
import { CollaborationLimit } from './collaboration-limit.js';
import { InvitationMailService } from './invitation-mail.service.js';
import { enqueueInvitationPush } from '../../notifications/public/enqueue-invitation-push.js';
import type { SharedTraffic } from '../domain/http-rate-policy.js';
import {
  roleAdministration,
  roleInContext,
  permits,
  validateRoleDefaults,
} from '../domain/shared-policy.js';
import type { MemberRole } from '../domain/shared-policy.js';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
type RecipientCheck = (
  tx: Prisma.TransactionClient,
  now: Date,
  locked: string[],
  row: ContextInvitation,
) => Promise<void>;
const week = 7 * 86400000;
function keyHash(key: string | undefined) {
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key))
    throw new BadRequestException();
  return hash(key);
}
function proofHash(proof: string | undefined) {
  if (
    !proof ||
    !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
    Buffer.from(proof, 'base64url').toString('base64url') !== proof
  )
    throw new NotFoundException();
  return hash(proof);
}
const invitationView = (r: ContextInvitation) =>
  c.ContextInvitationSchema.parse({
    id: r.id,
    spaceId: r.spaceId,
    scopeId: r.scopeId,
    kind: 'MEMBERSHIP',
    memberRole: r.memberRole,
    state: r.state,
    revision: r.revision,
    expiresAt: r.expiresAt.toISOString(),
    acceptedAccessId: r.acceptedAccessId,
  });
const handoverView = (r: OwnerHandover) =>
  c.OwnerHandoverSchema.parse({
    id: r.id,
    spaceId: r.spaceId,
    scopeId: r.scopeId,
    fromAccessId: r.fromAccessId,
    toAccessId: r.toAccessId,
    state: r.state,
    revision: r.revision,
    expiresAt: r.expiresAt.toISOString(),
    expectedCustodyRevision: r.expectedCustodyRevision,
    acceptedAt: r.state === 'ACCEPTED' ? r.endedAt!.toISOString() : null,
  });

@Injectable()
export class CollaborationService {
  invitationKind(scopeId: string) {
    return this.contextKind(this.db.client, scopeId);
  }
  invitationRate(tx: Prisma.TransactionClient, scopeId: string) {
    return this.limit.take('invitation.context:' + scopeId, 20, tx);
  }
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(SharedIdentity) private readonly identity: SharedIdentity,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(SharedControl) private readonly control: SharedControl,
    @Inject(CollaborationLimit) private readonly limit: CollaborationLimit,
    @Inject(InvitationMailService)
    private readonly invitationMail: InvitationMailService,
  ) {}
  async request(
    ip: string,
    actor?: RequestActor,
    preview = false,
    traffic?: SharedTraffic,
  ) {
    this.kernel.assertEnabled();
    const state = await this.limit.request(ip, actor?.userId, preview, traffic);
    await this.control.records();
    return state;
  }
  async requireContextKind(
    spaceId: string,
    kind: 'PROJECT' | 'TEAM' | 'SOCIAL_GROUP',
  ) {
    const domain = await this.db.client.domainScopeCustody.findUnique({
      where: { scopeId: spaceId },
    });
    if (domain) {
      if (
        kind === 'PROJECT'
          ? domain.projectId === spaceId
          : domain.teamId === spaceId
      )
        return;
      throw new NotFoundException();
    }
    const row = await this.db.client.sharedCustody.findUnique({
      where: { spaceId },
    });
    if (!row || row.kind !== kind) throw new NotFoundException();
  }
  async signed<T>(
    actor: RequestActor | null,
    spaceId: string,
    users: string[],
    action: string,
    target: string,
    work: (
      tx: Prisma.TransactionClient,
      now: Date,
      locked: string[],
      begin: (resourceId?: string) => Promise<string>,
    ) => Promise<T>,
    lifecycle = false,
    lifecycleKind:
      | 'PROJECT'
      | 'TEAM'
      | 'COMPANY'
      | 'CONVERSATION'
      | 'MEETING'
      | 'SOCIAL_GROUP' = 'PROJECT',
    fence?: (
      body: (
        tx: Prisma.TransactionClient,
        now: Date,
        locked: string[],
      ) => Promise<T>,
      abort: () => Promise<void>,
    ) => Promise<T>,
  ) {
    if (lifecycle && !action.startsWith('lifecycle.'))
      throw new BadRequestException();
    const physicalSpaceId = await this.kernel.custodySpace(spaceId);
    const intents: SharedControlRecord[] = [];
    let committed = false;
    const abort = async () => {
      for (const r of intents)
        await this.control.append({
          ...r,
          outcome: 'ABORTED',
          at: new Date().toISOString(),
        });
      intents.length = 0;
    };
    const body = async (
      tx: Prisma.TransactionClient,
      now: Date,
      locked: string[],
    ) =>
      work(tx, now, locked, async (resourceId = target) => {
        if (!lifecycle) await this.kernel.assertWorkspaceWritable(tx, spaceId);
        if (intents[0]) return intents[0].id;
        const custody = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId: physicalSpaceId },
        });
        const record: SharedControlRecord = {
          id: randomUUID(),
          spaceId: physicalSpaceId,
          version: String(custody.authorizationVersion + 1n),
          action,
          resourceId,
          outcome: 'INTENT',
          at: new Date().toISOString(),
        };
        await this.control.append(record);
        intents.push(record);
        return record.id;
      });
    try {
      const result = fence
        ? await fence(body, abort)
        : actor
          ? lifecycle
            ? await this.kernel.lifecycleParticipant(
                actor,
                spaceId,
                users,
                body,
                abort,
                lifecycleKind,
              )
            : await this.kernel.participate(actor, spaceId, users, body, abort)
          : await this.kernel.offerMaintenance(
              spaceId,
              users,
              (tx, now) => body(tx, now, [...new Set(users)].sort()),
              abort,
            );
      committed = true;
      for (const r of intents)
        await this.control.append({
          ...r,
          outcome: 'COMMITTED',
          at: new Date().toISOString(),
        });
      return result;
    } catch (error) {
      if (
        !committed &&
        error instanceof HttpException &&
        error.getStatus() < 500
      )
        await abort();
      throw error;
    }
  }
  private async contextKind(tx: Prisma.TransactionClient, scopeId: string) {
    const domain = await tx.domainScopeCustody.findUnique({
      where: { scopeId },
    });
    if (domain) return domain.kind;
    return (
      await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId: scopeId } })
    ).kind;
  }
  private async location(tx: Prisma.TransactionClient, scopeId: string) {
    return {
      spaceId: await this.kernel.custodySpaceInTransaction(tx, scopeId),
      scopeId,
    };
  }
  private async userForAccess(tx: Prisma.TransactionClient, id: string) {
    const access = await tx.contextAccess.findUnique({ where: { id } });
    const actor =
      access &&
      (await tx.sharedActor.findUnique({ where: { id: access.actorId } }));
    return actor?.userId ?? null;
  }
  private async actor(
    tx: Prisma.TransactionClient,
    spaceId: string,
    userId: string,
  ) {
    const existing = await tx.sharedActor.findFirst({
      where: { spaceId, userId, state: 'ACTIVE' },
    });
    return (
      existing ??
      tx.sharedActor.create({
        data: { id: randomUUID(), spaceId, userId, state: 'ACTIVE' },
      })
    );
  }
  private async receipt(
    tx: Prisma.TransactionClient,
    now: Date,
    spaceId: string,
    actorId: string,
    operation: string,
    key: string,
    fingerprint: string,
    resultId: string,
  ) {
    const scopeId = spaceId;
    spaceId = await this.kernel.custodySpaceInTransaction(tx, scopeId);
    await tx.sharedMutationReceipt.create({
      data: {
        id: randomUUID(),
        spaceId,
        scopeId,
        actorId,
        operation,
        keyHash: key,
        fingerprint,
        resultId,
        statusCode: 201,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 86400000),
      },
    });
  }
  async memberView(tx: Prisma.TransactionClient, access: ContextAccess) {
    const custody = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId: access.spaceId },
    });
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId: access.scopeId },
    });
    return c.ContextMembershipSchema.parse({
      id: access.id,
      spaceId: access.spaceId,
      scopeId: access.scopeId,
      actorId: access.actorId,
      memberRole: access.memberRole,
      state: access.state,
      generation: access.generation,
      revision: access.revision,
      role:
        access.id ===
        (child?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId)
          ? 'OWNER'
          : access.memberRole,
    });
  }
  /** Call only after authorizing the containing projection. No directory authority. */
  async displayName(
    tx: Prisma.TransactionClient,
    spaceId: string,
    actorId: string,
  ) {
    const local = await tx.sharedActor.findFirst({
      where: { id: actorId, spaceId, state: 'ACTIVE' },
    });
    if (
      !local?.userId ||
      !(await this.kernel.identityPresent(tx, local.userId))
    )
      return null;
    const admission = await tx.contextAccess.findFirst({
      where: {
        spaceId,
        actorId,
        scopeId: spaceId,
        state: 'ACTIVE',
        memberRole: { not: null },
      },
    });
    if (!admission) return null;
    const exit = await tx.sharedExitWork.findUnique({
      where: { userId: local.userId },
    });
    if (exit && exit.closedAt >= admission.joinedAt) return null;
    const personal = await tx.space.findFirst({
      where: {
        kind: 'PERSONAL',
        ownerUserId: local.userId,
        accessClosedAt: null,
      },
    });
    return personal
      ? ((await this.identity.display(tx, local.userId))?.name ?? null)
      : null;
  }
  /** Full-scope readers only. Named-resource grants never grant directory access. */
  async socialGroupHistory(
    tx: Prisma.TransactionClient,
    authority: SharedAuthority,
    id: string,
    after: string | undefined,
    limit: number,
  ) {
    const access = authority.require(tx, id, 'task.read');
    const custody = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId: access.spaceId },
    });
    if (
      custody.kind !== 'SOCIAL_GROUP' ||
      access.spaceId !== id ||
      access.scopeId !== id
    )
      throw new NotFoundException();
    const admission = await tx.contextAccess.findUniqueOrThrow({
      where: { id: access.accessId },
    });
    const rows = await tx.sharedAuditEvent.findMany({
      where: {
        spaceId: id,
        scopeId: id,
        action: { in: c.SocialGroupHistoryActionSchema.options },
        occurredAt: { gte: admission.joinedAt },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: {
        id: true,
        actorId: true,
        action: true,
        resourceId: true,
        occurredAt: true,
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    return Promise.all(
      rows.map(async (r) =>
        c.SocialGroupHistoryEventSchema.parse({
          ...r,
          occurredAt: r.occurredAt.toISOString(),
          actorDisplayName: await this.displayName(tx, id, r.actorId),
        }),
      ),
    );
  }
  async memberDirectory(
    tx: Prisma.TransactionClient,
    authority: SharedAuthority,
    selector: string,
    after: string | undefined,
    limit: number,
  ) {
    authority.require(tx, selector, 'task.read');
    const items = [];
    let position = after;
    for (;;) {
      const rows = await tx.contextAccess.findMany({
        where: {
          spaceId: authority.space(tx, selector),
          scopeId: authority.scope(tx, selector),
          state: 'ACTIVE',
          memberRole: { not: null },
          ...(position ? { id: { gt: position } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 100,
      });
      for (const row of rows) {
        if (
          !(await this.kernel.visibleWorkMember(
            tx,
            authority,
            selector,
            row.id,
            row.generation,
          ))
        )
          continue;
        const userId = await this.kernel.memberUserInTransaction(
          tx,
          selector,
          row.id,
        );
        if (!userId) continue;
        const display = await this.identity.display(tx, userId);
        if (!display) continue;
        items.push(
          c.ProjectMemberDisplaySchema.parse({
            ...(await this.memberView(tx, row)),
            displayName: display.name,
          }),
        );
        if (items.length > limit) return items;
      }
      if (rows.length < 100) return items;
      position = rows.at(-1)!.id;
    }
  }
  async createInvitation(
    actor: RequestActor,
    spaceId: string,
    input: z.infer<typeof c.ContextInvitationCreateSchema>,
    key: string | undefined,
    contactCheck?: (
      tx: Prisma.TransactionClient,
      recipient: string,
      locked: string[],
    ) => Promise<void>,
  ) {
    const keyValue = keyHash(key),
      body = c.ContextInvitationCreateSchema.parse(input);
    const email =
      'email' in body.recipient
        ? this.identity.canonicalEmail(body.recipient.email)
        : null;
    // Child Company scopes keep their mandatory root-admission snapshots.
    // Root email offers never branch on whether an account exists.
    const requiresRootAdmission =
      (await this.kernel.custodySpace(spaceId)) !== spaceId;
    const hinted = email
      ? requiresRootAdmission
        ? await this.identity.verifiedByEmail(this.db.client, email)
        : null
      : await this.identity.current(
          this.db.client,
          'userId' in body.recipient ? body.recipient.userId : '',
        );
    const users = hinted ? [hinted.id] : [];
    const fingerprint = hash(
        JSON.stringify({
          kind: 'MEMBERSHIP',
          memberRole: body.memberRole,
          recipient: email ? { email } : body.recipient,
        }),
      ),
      id = randomUUID();
    const delivery = await this.signed(
      actor,
      spaceId,
      users,
      'invitation.create',
      id,
      async (tx, now, locked, begin) => {
        const custodyKind = await this.contextKind(tx, spaceId);
        if (!roleInContext(body.memberRole, custodyKind))
          throw new BadRequestException();
        const authority = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          {
            spaceId,
            scopeId: spaceId,
            capability: roleAdministration(body.memberRole),
          },
          locked,
        );
        const location = {
          spaceId: authority.spaceId,
          scopeId: authority.scopeId,
        };
        const prior = await tx.contextInvitation.findFirst({
          where: {
            ...location,
            inviterAccessId: authority.accessId,
            inviterGeneration: authority.generation,
            keyHash: keyValue,
          },
        });
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ConflictException();
          return c.ContextInvitationDeliverySchema.parse({
            invitation: invitationView(prior),
            proof: null,
          });
        }
        const recipient = email
          ? requiresRootAdmission
            ? await this.identity.verifiedByEmail(tx, email)
            : null
          : await this.identity.current(
              tx,
              'userId' in body.recipient ? body.recipient.userId : '',
            );
        if (
          (recipient &&
            (!locked.includes(recipient.id) || recipient.id !== hinted?.id)) ||
          (!recipient && hinted)
        )
          throw new ConflictException({ code: 'IDENTITY_CHANGED_RESTART' });
        if (!email && !recipient) throw new NotFoundException();
        if (contactCheck && recipient)
          await contactCheck(tx, recipient.id, locked);
        let recipientRoot: Awaited<
          ReturnType<SharedKernel['companyRootAdmission']>
        > | null = null;
        if (location.spaceId !== location.scopeId) {
          if (!recipient) throw new NotFoundException();
          recipientRoot = await this.kernel.companyRootAdmission(
            tx,
            location.spaceId,
            recipient.id,
          );
        }
        const targetActor =
          recipient &&
          (await tx.sharedActor.findFirst({
            where: { spaceId: location.spaceId, userId: recipient.id },
          }));
        const target =
          targetActor &&
          (await tx.contextAccess.findUnique({
            where: {
              spaceId_scopeId_actorId: {
                ...location,
                actorId: targetActor.id,
              },
            },
          }));
        if (target?.id === authority.accessId)
          throw new ConflictException({
            code: 'SELF_INVITATION_NOT_PERMITTED',
          });
        if (target?.memberRole)
          await this.kernel.participantAuthority(
            tx,
            actor,
            actor.userId,
            {
              spaceId,
              scopeId: spaceId,
              capability: roleAdministration(target.memberRole as MemberRole),
            },
            locked,
          );
        await this.limit.take('invitation.context:' + spaceId, 20, tx);
        const proof = randomBytes(32).toString('base64url'),
          auditId = await begin();
        const result = await tx.contextInvitation.create({
          data: {
            id,
            ...location,
            inviterAccessId: authority.accessId,
            inviterGeneration: authority.generation,
            recipientUserId: email ? null : (recipient?.id ?? null),
            recipientEmail: email,
            recipientAccessId: target?.id ?? null,
            recipientGeneration: target?.generation ?? null,
            recipientRevision: target?.revision ?? null,
            memberRole: body.memberRole,
            proofHash: hash(proof),
            ...(email || recipient?.emailVerified
              ? {
                  encryptedDeliveryProof:
                    await this.invitationMail.encrypt(proof),
                }
              : {}),
            keyHash: keyValue,
            fingerprint,
            createdAt: now,
            expiresAt: new Date(now.getTime() + week),
            ...(recipientRoot
              ? {
                  companyRecipientRootAccessId: recipientRoot.id,
                  companyRecipientRootGeneration: recipientRoot.generation,
                  companyRestoreGeneration: (
                    await tx.accessScope.findUniqueOrThrow({
                      where: { id: location.spaceId },
                    })
                  ).restoreGeneration,
                }
              : {}),
          },
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          spaceId,
          authority.actorId,
          'invitation.create',
          id,
          auditId,
        );
        await this.receipt(
          tx,
          now,
          spaceId,
          authority.actorId,
          'invitation.create',
          hash('generation:' + authority.generation + ':' + keyValue),
          fingerprint,
          id,
        );
        if (recipient?.emailVerified)
          await enqueueInvitationPush(
            tx,
            recipient.id,
            custodyKind === 'TEAM'
              ? 'TEAMS'
              : custodyKind === 'SOCIAL_GROUP'
                ? 'SOCIAL'
                : 'PROJECTS',
            { contextInvitationId: result.id },
            now,
          );
        return c.ContextInvitationDeliverySchema.parse({
          invitation: invitationView(result),
          proof,
        });
      },
    );
    return delivery;
  }
  async invitation(actor: RequestActor, spaceId: string, id: string) {
    return this.kernel.participate(
      actor,
      spaceId,
      [],
      async (tx, _now, locked) => {
        const row = await tx.contextInvitation.findFirst({
          where: { id, ...(await this.location(tx, spaceId)) },
        });
        if (!row) throw new NotFoundException();
        await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          {
            spaceId,
            scopeId: spaceId,
            capability: roleAdministration(row.memberRole as MemberRole),
          },
          locked,
        );
        return invitationView(row);
      },
    );
  }
  async projectSent(
    actor: RequestActor,
    spaceId: string,
    q: z.infer<typeof c.ProjectSentInvitationQuerySchema>,
    kind: 'PROJECT' | 'TEAM' = 'PROJECT',
  ) {
    await this.requireContextKind(spaceId, kind);
    return this.kernel.participate(
      actor,
      spaceId,
      [],
      async (tx, now, locked) => {
        const access = await this.kernel.participantAuthority(
            tx,
            actor,
            actor.userId,
            { spaceId, scopeId: spaceId, capability: 'membership.member' },
            locked,
          ),
          context = kind.toLowerCase() + '-sent:' + spaceId + ':' + q.state,
          stamp = String(access.authorizationVersion),
          after = this.kernel.cursorPosition(
            context,
            stamp,
            actor.userId,
            q.after,
          );
        const rows = await tx.contextInvitation.findMany({
          where: {
            ...(await this.location(tx, spaceId)),
            companyScopeId: null,
            ...(q.state === 'EXPIRED'
              ? {
                  OR: [
                    { state: 'EXPIRED' },
                    { state: 'PENDING', expiresAt: { lte: now } },
                  ],
                }
              : {
                  state: q.state,
                  ...(q.state === 'PENDING' ? { expiresAt: { gt: now } } : {}),
                }),
            ...(after ? { id: { gt: after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: q.limit + 1,
        });
        const items = [];
        for (const row of rows.slice(0, q.limit)) {
          try {
            await this.kernel.participantAuthority(
              tx,
              actor,
              actor.userId,
              {
                spaceId,
                scopeId: spaceId,
                capability: roleAdministration(row.memberRole as MemberRole),
              },
              locked,
            );
          } catch (error) {
            if (
              error instanceof ForbiddenException ||
              error instanceof NotFoundException
            )
              continue;
            throw error;
          }
          const recipient = row.recipientUserId
            ? await this.identity.current(tx, row.recipientUserId)
            : null;
          items.push(
            (kind === 'PROJECT'
              ? c.ProjectSentInvitationSchema
              : c.TeamSentInvitationSchema
            ).parse({
              ...invitationView(row),
              state:
                row.state === 'PENDING' && row.expiresAt <= now
                  ? 'EXPIRED'
                  : row.state,
              recipientEmail: recipient?.email ?? row.recipientEmail,
              createdAt: row.createdAt.toISOString(),
              sentAt: (row.resentAt ?? row.createdAt).toISOString(),
              ...(kind === 'PROJECT' ? { declineNote: row.declineNote } : {}),
            }),
          );
        }
        return this.kernel.cursorPage(context, stamp, actor.userId, {
          items,
          nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
        });
      },
    );
  }
  async resendProjectInvitation(
    actor: RequestActor,
    spaceId: string,
    id: string,
    revision: number,
    raw: string | undefined,
    kind: 'PROJECT' | 'TEAM' = 'PROJECT',
  ) {
    await this.requireContextKind(spaceId, kind);
    const creationKey = keyHash(raw),
      hint = await this.db.client.contextInvitation.findUnique({
        where: { id },
      }),
      issuer = hint
        ? await this.userForAccess(this.db.client, hint.inviterAccessId)
        : null;
    const mail: { email: string | null; proof: string | null } = {
      email: null,
      proof: null,
    };
    const result = await this.signed(
      actor,
      spaceId,
      issuer ? [issuer] : [],
      'invitation.resend',
      id,
      async (tx, now, locked, begin) => {
        const row = await tx.contextInvitation.findFirst({
          where: {
            id,
            ...(await this.location(tx, spaceId)),
            companyScopeId: null,
          },
        });
        if (!row) throw new NotFoundException();
        const request = {
            spaceId,
            scopeId: spaceId,
            capability: roleAdministration(row.memberRole as MemberRole) as
              'membership.admin' | 'membership.manager' | 'membership.member',
          },
          access = await this.kernel.participantAuthority(
            tx,
            actor,
            actor.userId,
            request,
            locked,
          ),
          a = new SharedAuthority(tx, [access], spaceId);
        try {
          await this.kernel.receipt(
            tx,
            a,
            request,
            {
              operation: kind.toLowerCase() + '.invitation.resend',
              key: creationKey,
              fingerprint: hash(JSON.stringify({ id, revision })),
            },
            async () => {
              if (row.state !== 'PENDING' || row.expiresAt <= now)
                throw new ConflictException({
                  code: 'INVITATION_RESEND_UNAVAILABLE',
                });
              if (row.revision !== revision)
                throw new ConflictException({ code: 'STALE_REVISION' });
              if (
                !issuer ||
                issuer !== (await this.userForAccess(tx, row.inviterAccessId))
              )
                throw new NotFoundException();
              await this.kernel.participantAuthority(
                tx,
                actor,
                issuer,
                { ...request, generation: row.inviterGeneration },
                locked,
              );
              await this.limit.take('invitation.context:' + spaceId, 20, tx);
              const audit = await begin();
              mail.proof = randomBytes(32).toString('base64url');
              mail.email =
                row.recipientEmail ??
                (row.recipientUserId
                  ? ((await this.identity.current(tx, row.recipientUserId))
                      ?.email ?? null)
                  : null);
              await tx.contextInvitation.update({
                where: { id },
                data: {
                  proofHash: hash(mail.proof),
                  encryptedDeliveryProof: await this.invitationMail.encrypt(
                    mail.proof,
                  ),
                  deliveryAttempts: 0,
                  deliveryNotBefore: now,
                  emailDeliveryState: 'NONE',
                  resentAt: now,
                  revision: { increment: 1 },
                },
              });
              await this.kernel.offerEffect(
                tx,
                actor,
                spaceId,
                access.actorId,
                'invitation.resend',
                id,
                audit,
              );
              return { id, statusCode: 200 };
            },
          );
          // Recipient retrieves a fresh proof through the existing in-app recipient
          // endpoint; neither a raw proof nor an email delivery claim is returned.
          return invitationView(
            await tx.contextInvitation.findUniqueOrThrow({ where: { id } }),
          );
        } finally {
          a.close();
        }
      },
    );
    await this.invitationMail.deliver(id, mail.email, mail.proof);
    return result;
  }
  async pendingSent(
    actor: RequestActor,
    spaceId: string,
    q: { after?: string | undefined; limit: number },
  ) {
    return this.kernel.participate(
      actor,
      spaceId,
      [],
      async (tx, now, locked) => {
        const access = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          { spaceId, scopeId: spaceId, capability: 'membership.member' },
          locked,
        );
        const context = 'team-pending:' + spaceId,
          stamp = String(access.authorizationVersion);
        const after = this.kernel.cursorPosition(
          context,
          stamp,
          actor.userId,
          q.after,
        );
        const rows = await tx.contextInvitation.findMany({
          where: {
            spaceId,
            scopeId: spaceId,
            companyScopeId: null,
            state: 'PENDING',
            expiresAt: { gt: now },
            ...(after ? { id: { gt: after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: q.limit + 1,
        });
        const items = [];
        for (const row of rows.slice(0, q.limit)) {
          try {
            await this.kernel.participantAuthority(
              tx,
              actor,
              actor.userId,
              {
                spaceId,
                scopeId: spaceId,
                capability: roleAdministration(row.memberRole as MemberRole),
              },
              locked,
            );
            items.push(invitationView(row));
          } catch (error) {
            if (
              !(error instanceof ForbiddenException) &&
              !(error instanceof NotFoundException)
            )
              throw error;
          }
        }
        return this.kernel.cursorPage(context, stamp, actor.userId, {
          items,
          nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null,
        });
      },
    );
  }
  async invitationLocations(actor: RequestActor, ids: string[]) {
    if (ids.length > 100) throw new BadRequestException();
    return this.db.client.$transaction(async (tx) => {
      await this.kernel.personalIdentity(tx, actor);
      const identity = await this.identity.current(tx, actor.userId);
      if (!identity?.emailVerified) throw new NotFoundException();
      return tx.contextInvitation.findMany({
        where: {
          id: { in: ids },
          state: 'PENDING',
          expiresAt: { gt: new Date() },
          OR: [
            { recipientUserId: actor.userId },
            { recipientEmail: this.identity.canonicalEmail(identity.email) },
          ],
        },
        select: {
          id: true,
          spaceId: true,
          scopeId: true,
          companyScopeId: true,
        },
      });
    });
  }
  /** Recipient-only metadata. Acceptance requires a one-time proof (issued in-app via issueRecipientProof). */
  async pendingOffers(
    actor: RequestActor,
    kind: 'TEAM' | 'COMPANY' | 'PROJECT' | 'SOCIAL_GROUP',
    q: { after?: string | undefined; limit: number },
    check?: RecipientCheck,
    display?: (
      tx: Prisma.TransactionClient,
      row: RecipientInvitationAuthority,
    ) => Promise<string>,
  ) {
    this.kernel.assertEnabled();
    const identity = await this.db.client.$transaction(async (tx) => {
      await this.kernel.personalIdentity(tx, actor);
      return this.identity.current(tx, actor.userId);
    });
    if (!identity?.emailVerified) throw new NotFoundException();
    const context = 'my-pending:' + kind,
      stamp = hash(identity.email);
    const after = this.kernel.cursorPosition(
      context,
      stamp,
      actor.userId,
      q.after,
    );
    const candidates = await this.db.client.contextInvitation.findMany({
      where: {
        state: 'PENDING',
        expiresAt: { gt: new Date() },
        OR: [
          { recipientUserId: actor.userId },
          { recipientEmail: this.identity.canonicalEmail(identity.email) },
        ],
        ...(kind === 'COMPANY'
          ? { companyScopeId: { not: null } }
          : { companyScopeId: null }),
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: q.limit + 1,
    });
    const items = [];
    for (const hint of candidates.slice(0, q.limit)) {
      const issuer = await this.userForAccess(
        this.db.client,
        hint.inviterAccessId,
      );
      if (!issuer) continue;
      try {
        const item = await this.kernel.participate(
          actor,
          hint.spaceId,
          [issuer],
          async (tx, now, locked) => {
            const row = await this.recipientOffer(
              tx,
              now,
              locked,
              actor,
              hint.id,
              issuer,
              kind,
              check,
            );
            return (
              kind === 'PROJECT'
                ? c.ProjectPendingInvitationSummarySchema
                : kind === 'SOCIAL_GROUP'
                  ? c.SocialPendingInvitationSummarySchema
                  : c.PendingInvitationSummarySchema
            ).parse({
              id: row.id,
              notification: {
                invitationId: row.id,
                kind,
                targetId: row.companyScopeId ?? row.scopeId,
                targetDisplayName: display
                  ? await display(tx, validatedRecipientInvitation(tx, row))
                  : kind,
                inviterDisplayName: await this.displayName(
                  tx,
                  row.spaceId,
                  (
                    await tx.contextAccess.findUniqueOrThrow({
                      where: { id: row.inviterAccessId },
                    })
                  ).actorId,
                ),
                role: row.memberRole,
                createdAt: row.createdAt.toISOString(),
                readAt: row.notificationReadAt?.toISOString() ?? null,
                revision: row.revision,
                expiresAt: row.expiresAt.toISOString(),
              },
              contextLabel:
                kind === 'TEAM'
                  ? 'Team'
                  : kind === 'PROJECT'
                    ? 'Project'
                    : kind === 'SOCIAL_GROUP'
                      ? 'Social Group'
                      : 'Company',
              revision: row.revision,
              expiresAt: row.expiresAt.toISOString(),
            });
          },
        );
        items.push(item);
      } catch (error) {
        if (
          !(error instanceof NotFoundException) &&
          !(error instanceof ForbiddenException) &&
          !(error instanceof ConflictException)
        )
          throw error;
      }
    }
    return this.kernel.cursorPage(context, stamp, actor.userId, {
      items,
      nextCursor:
        candidates.length > q.limit ? candidates[q.limit - 1]!.id : null,
    });
  }
  async unreadInvitationCount(
    actor: RequestActor,
    kind: 'TEAM' | 'COMPANY' | 'PROJECT' | 'SOCIAL_GROUP',
    check?: RecipientCheck,
  ) {
    this.kernel.assertEnabled();
    const identity = await this.db.client.$transaction(async (tx) => {
      await this.kernel.personalIdentity(tx, actor);
      return this.identity.current(tx, actor.userId);
    });
    if (!identity?.emailVerified) throw new NotFoundException();
    const candidates = await this.db.client.contextInvitation.findMany({
      where: {
        state: 'PENDING',
        notificationReadAt: null,
        expiresAt: { gt: new Date() },
        OR: [
          { recipientUserId: actor.userId },
          { recipientEmail: this.identity.canonicalEmail(identity.email) },
        ],
        companyScopeId: kind === 'COMPANY' ? { not: null } : null,
      },
      select: { id: true, spaceId: true, inviterAccessId: true },
    });
    let count = 0;
    for (const hint of candidates) {
      const issuer = await this.userForAccess(
        this.db.client,
        hint.inviterAccessId,
      );
      if (!issuer) continue;
      try {
        count += await this.kernel.participate(
          actor,
          hint.spaceId,
          [issuer],
          async (tx, now, locked) => {
            const row = await this.recipientOffer(
              tx,
              now,
              locked,
              actor,
              hint.id,
              issuer,
              kind,
              check,
            );
            return row.notificationReadAt === null ? 1 : 0;
          },
        );
      } catch (error) {
        if (
          !(error instanceof NotFoundException) &&
          !(error instanceof ForbiddenException) &&
          !(error instanceof ConflictException)
        )
          throw error;
      }
    }
    return count;
  }
  async validateInvitationNotification(
    id: string,
    userId: string,
    check?: RecipientCheck,
  ) {
    const hint = await this.db.client.contextInvitation.findUnique({
      where: { id },
    });
    const issuer = hint
      ? await this.userForAccess(this.db.client, hint.inviterAccessId)
      : null;
    if (!hint || !issuer) throw new NotFoundException();
    const actor = { userId, requestId: id, correlationId: id };
    const locked = [
      ...new Set([
        userId,
        issuer,
        ...(await this.kernel.offerUserHints(hint.scopeId, userId)),
      ]),
    ];
    return this.kernel.offerMaintenance(
      hint.spaceId,
      locked,
      async (tx, now) => {
        const kind = (await this.contextKind(tx, hint.scopeId)) as
          'PROJECT' | 'TEAM' | 'COMPANY' | 'SOCIAL_GROUP';
        await this.recipientOffer(
          tx,
          now,
          locked,
          actor,
          id,
          issuer,
          kind,
          check,
        );
      },
    );
  }
  async markInvitationRead(
    actor: RequestActor,
    kind: 'PROJECT' | 'TEAM' | 'COMPANY' | 'SOCIAL_GROUP',
    id: string,
    check?: RecipientCheck,
  ) {
    const hint = await this.db.client.contextInvitation.findUnique({
      where: { id },
    });
    const issuer = hint
      ? await this.userForAccess(this.db.client, hint.inviterAccessId)
      : null;
    if (!hint || !issuer) throw new NotFoundException();
    return this.signed(
      actor,
      hint.scopeId,
      [issuer],
      'invitation.notification.read',
      id,
      async (tx, now, locked, begin) => {
        const row = await this.recipientOffer(
          tx,
          now,
          locked,
          actor,
          id,
          issuer,
          kind,
          check,
        );
        if (!row.notificationReadAt) {
          const local = await this.actor(tx, row.spaceId, actor.userId),
            audit = await begin();
          await tx.contextInvitation.update({
            where: { id },
            data: { notificationReadAt: now },
          });
          await this.kernel.offerEffect(
            tx,
            actor,
            row.scopeId,
            local.id,
            'invitation.notification.read',
            id,
            audit,
          );
        }
        return {
          invitationId: id,
          readAt: (row.notificationReadAt ?? now).toISOString(),
        };
      },
    );
  }
  /** Verified intended recipient of a current, unexpired offer whose issuer still holds authority. */
  private async recipientOffer(
    tx: Prisma.TransactionClient,
    now: Date,
    locked: string[],
    actor: RequestActor,
    id: string,
    issuer: string,
    kind: 'TEAM' | 'COMPANY' | 'PROJECT' | 'SOCIAL_GROUP',
    check?: RecipientCheck,
  ) {
    const row = await tx.contextInvitation.findUnique({ where: { id } });
    const current = await this.identity.current(tx, actor.userId);
    const custody = row
      ? await tx.sharedCustody.findUnique({ where: { spaceId: row.spaceId } })
      : null;
    if (
      !row ||
      !custody ||
      (await this.contextKind(tx, row.scopeId)) !== kind ||
      row.state !== 'PENDING' ||
      row.expiresAt <= now ||
      !current?.emailVerified ||
      (row.recipientUserId !== actor.userId &&
        row.recipientEmail !== this.identity.canonicalEmail(current.email))
    )
      throw new NotFoundException();
    if (row.initiatedByAdminId)
      await AdminCommand.requireInitiator(
        tx,
        row.initiatedByAdminId,
        'admin.memberships.add',
      );
    if (kind !== 'COMPANY') {
      const authority = await this.kernel.participantAuthority(
        tx,
        actor,
        issuer,
        {
          spaceId: row.spaceId,
          scopeId: row.scopeId,
          capability: roleAdministration(row.memberRole as MemberRole),
        },
        locked,
      );
      if (
        authority.accessId !== row.inviterAccessId ||
        authority.generation !== row.inviterGeneration
      )
        throw new NotFoundException();
    }
    if (check) await check(tx, now, locked, row);
    return row;
  }
  /**
   * OD-4 in-app delivery: the verified recipient obtains a fresh one-time
   * proof. Rotation (with a revision fence) invalidates every earlier copy,
   * including the inviter's; accept/decline keep their existing checks.
   */
  async issueRecipientProof(
    actor: RequestActor,
    kind: 'TEAM' | 'COMPANY' | 'PROJECT' | 'SOCIAL_GROUP',
    id: string,
    revision: number,
    check?: RecipientCheck,
  ) {
    this.kernel.assertEnabled();
    const hint = await this.db.client.contextInvitation.findUnique({
      where: { id },
    });
    const issuer = hint
      ? await this.userForAccess(this.db.client, hint.inviterAccessId)
      : null;
    if (!hint || !issuer) throw new NotFoundException();
    const proof = randomBytes(32).toString('base64url');
    return this.signed(
      actor,
      hint.scopeId,
      [issuer],
      'invitation.proof.issue',
      id,
      async (tx, now, locked, begin) => {
        const row = await this.recipientOffer(
          tx,
          now,
          locked,
          actor,
          id,
          issuer,
          kind,
          check,
        );
        if (row.revision !== revision) throw new ConflictException();
        const local = await this.actor(tx, row.spaceId, actor.userId);
        const auditId = await begin();
        const updated = await tx.contextInvitation.update({
          where: { id, revision: row.revision },
          data: {
            proofHash: hash(proof),
            encryptedDeliveryProof: null,
            notificationReadAt: row.notificationReadAt ?? now,
            revision: { increment: 1 },
          },
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          row.scopeId,
          local.id,
          'invitation.proof.issue',
          id,
          auditId,
        );
        return c.RecipientInvitationProofSchema.parse({
          invitationId: id,
          proof,
          revision: updated.revision,
          expiresAt: updated.expiresAt.toISOString(),
        });
      },
    );
  }
  async preview(
    proof: string | undefined,
    kind:
      | 'PROJECT'
      | 'TEAM'
      | 'COMPANY'
      | 'CONVERSATION'
      | 'MEETING'
      | 'SOCIAL_GROUP' = 'PROJECT',
  ) {
    this.kernel.assertEnabled();
    const hint = await this.db.client.contextInvitation.findUnique({
      where: { proofHash: proofHash(proof) },
    });
    if (!hint) throw new NotFoundException();
    return this.kernel.offerMaintenance(hint.spaceId, [], async (tx, now) => {
      const row = await tx.contextInvitation.findUnique({
          where: { id: hint.id },
        }),
        custody = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId: hint.spaceId },
        });
      if (
        !row ||
        row.state !== 'PENDING' ||
        row.expiresAt <= now ||
        custody.state !== 'ACTIVE' ||
        (await this.contextKind(tx, row.scopeId)) !== kind
      )
        throw new NotFoundException();
      const issuer = await tx.contextAccess.findUnique({
        where: { id: row.inviterAccessId },
      });
      const issuerActor =
        issuer &&
        (await tx.sharedActor.findUnique({ where: { id: issuer.actorId } }));
      const account =
        issuerActor?.userId &&
        (await tx.space.findFirst({
          where: { kind: 'PERSONAL', ownerUserId: issuerActor.userId },
          select: { accessClosedAt: true },
        }));
      const scope = await tx.accessScope.findUniqueOrThrow({
          where: { id: row.scopeId },
        }),
        policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
          where: {
            spaceId_scopeId_version: {
              spaceId: row.spaceId,
              scopeId: row.scopeId,
              version: scope.currentPolicyVersion,
            },
          },
        });
      const domain = await tx.domainScopeCustody.findUnique({
        where: { scopeId: row.scopeId },
      });
      const primaryId =
        domain?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId;
      const primary = primaryId
        ? await tx.contextAccess.findUnique({
            where: { id: primaryId },
          })
        : null;
      const primaryActor = primary
        ? await tx.sharedActor.findUnique({ where: { id: primary.actorId } })
        : null;
      const primaryAccount = primaryActor?.userId
        ? await tx.space.findFirst({
            where: { kind: 'PERSONAL', ownerUserId: primaryActor.userId },
            select: { accessClosedAt: true },
          })
        : null;
      if (
        scope.state !== 'ACTIVE' ||
        !primaryAccount ||
        primaryAccount.accessClosedAt ||
        !issuer ||
        issuer.state !== 'ACTIVE' ||
        issuer.generation !== row.inviterGeneration ||
        !issuer.memberRole ||
        !account ||
        account.accessClosedAt ||
        !validateRoleDefaults(policy.roleDefaults) ||
        !permits(
          issuer.id === primaryId ? 'OWNER' : (issuer.memberRole as MemberRole),
          roleAdministration(row.memberRole as MemberRole),
          policy.roleDefaults,
        )
      )
        throw new NotFoundException();
      if (domain) {
        if (
          domain.state !== 'ACTIVE' ||
          !issuerActor?.userId ||
          !primaryActor?.userId
        )
          throw new NotFoundException();
        await this.kernel.toolParticipant(
          tx,
          row.scopeId,
          issuer.id,
          issuer.generation,
          issuerActor.userId,
          [],
        );
        await this.kernel.toolParticipant(
          tx,
          row.scopeId,
          primary!.id,
          primary!.generation,
          primaryActor.userId,
          [],
        );
        const companyOwner = await this.userForAccess(
          tx,
          custody.primaryOwnerAccessId!,
        );
        if (!companyOwner) throw new NotFoundException();
        await this.kernel.eligibleMember(
          tx,
          row.spaceId,
          custody.primaryOwnerAccessId!,
          companyOwner,
        );
      }
      return (
        kind === 'SOCIAL_GROUP'
          ? c.SocialGroupInvitationPreviewSchema
          : kind === 'TEAM'
            ? c.TeamInvitationPreviewSchema
            : c.InvitationPreviewSchema
      ).parse({
        contextLabel:
          kind === 'SOCIAL_GROUP'
            ? 'Social Group'
            : kind === 'TEAM'
              ? 'Team'
              : 'Project',
        offerCategory: 'MEMBERSHIP',
        expiresAt: row.expiresAt.toISOString(),
      });
    });
  }
  private async invitationHint(id: string, proof: string | undefined) {
    const row = await this.db.client.contextInvitation.findFirst({
      where: { id, proofHash: proofHash(proof) },
    });
    if (!row) throw new NotFoundException();
    return row;
  }
  async decideInvitation(
    actor: RequestActor,
    id: string,
    proof: string | undefined,
    revision: number,
    accept: boolean,
    kind:
      | 'PROJECT'
      | 'TEAM'
      | 'COMPANY'
      | 'CONVERSATION'
      | 'MEETING'
      | 'SOCIAL_GROUP' = 'PROJECT',
    contactCheck?: (
      tx: Prisma.TransactionClient,
      issuer: string,
      locked: string[],
      createdAt: Date,
    ) => Promise<void>,
    declineNote?: string,
  ) {
    const hint = await this.invitationHint(id, proof),
      issuerUser = await this.userForAccess(
        this.db.client,
        hint.inviterAccessId,
      );
    return this.signed(
      actor,
      hint.scopeId,
      issuerUser ? [issuerUser] : [],
      accept ? 'invitation.accept' : 'invitation.decline',
      id,
      async (tx, now, locked, begin) => {
        const row = await tx.contextInvitation.findUniqueOrThrow({
          where: { id },
        });
        if ((await this.contextKind(tx, row.scopeId)) !== kind)
          throw new NotFoundException();
        if (row.proofHash !== proofHash(proof)) throw new NotFoundException();
        if (accept && contactCheck) {
          if (!issuerUser) throw new NotFoundException();
          await contactCheck(tx, issuerUser, locked, row.createdAt);
        }
        if (row.state === 'ACCEPTED' && accept) {
          const access = await tx.contextAccess.findUnique({
              where: { id: row.acceptedAccessId! },
            }),
            local =
              access &&
              (await tx.sharedActor.findUnique({
                where: { id: access.actorId },
              }));
          if (
            !access ||
            local?.userId !== actor.userId ||
            access.generation !== row.acceptedGeneration
          )
            throw new NotFoundException();
          await this.kernel.participantAuthority(
            tx,
            actor,
            actor.userId,
            {
              spaceId: row.spaceId,
              scopeId: row.scopeId,
              capability: 'custody.accept',
              generation: row.acceptedGeneration!,
            },
            locked,
          );
          return c.ContextInvitationAcceptanceSchema.parse({
            invitation: invitationView(row),
            membership: await this.memberView(tx, access),
          });
        }
        if (row.state !== 'PENDING' || row.expiresAt <= now)
          throw new NotFoundException();
        const identity = await this.identity.current(tx, actor.userId);
        if (
          !identity?.emailVerified ||
          (row.recipientUserId && row.recipientUserId !== actor.userId) ||
          (row.recipientEmail &&
            row.recipientEmail !== this.identity.canonicalEmail(identity.email))
        )
          throw new NotFoundException();
        if (row.revision !== revision) throw new ConflictException();
        const currentIssuer = await this.userForAccess(tx, row.inviterAccessId);
        if (!currentIssuer || currentIssuer !== issuerUser)
          throw new NotFoundException();
        if (row.initiatedByAdminId) {
          await AdminCommand.requireInitiator(
            tx,
            row.initiatedByAdminId,
            'admin.memberships.add',
          );
          const issuer = await tx.contextAccess.findUniqueOrThrow({
            where: { id: row.inviterAccessId },
          });
          const currentCustody = await this.kernel.lifecycleCustody(
            tx,
            row.scopeId,
          );
          if (
            issuer.generation !== row.inviterGeneration ||
            issuer.state !== 'ACTIVE' ||
            currentCustody.primaryOwnerAccessId !== issuer.id
          )
            throw new NotFoundException();
        } else
          await this.kernel.participantAuthority(
            tx,
            actor,
            currentIssuer,
            {
              spaceId: row.spaceId,
              scopeId: row.scopeId,
              capability: roleAdministration(row.memberRole as MemberRole),
              generation: row.inviterGeneration,
            },
            locked,
          );
        const local = await this.actor(tx, row.spaceId, actor.userId);
        let access = await tx.contextAccess.findUnique({
          where: {
            spaceId_scopeId_actorId: {
              spaceId: row.spaceId,
              scopeId: row.scopeId,
              actorId: local.id,
            },
          },
        });
        if (access?.state === 'SUSPENDED' || access?.state === 'ERASED')
          throw new NotFoundException();
        if (
          (accept && (access?.id ?? null) !== row.recipientAccessId) ||
          (accept &&
            access &&
            (access.generation !== row.recipientGeneration ||
              access.revision !== row.recipientRevision))
        )
          throw new ConflictException({ code: 'ADMISSION_CHANGED' });
        if (accept && access?.memberRole && !row.initiatedByAdminId)
          await this.kernel.participantAuthority(
            tx,
            actor,
            currentIssuer,
            {
              spaceId: row.spaceId,
              scopeId: row.scopeId,
              capability: roleAdministration(access.memberRole as MemberRole),
            },
            locked,
          );
        const root =
          accept && row.scopeId !== row.spaceId
            ? await this.kernel.companyRootAdmission(
                tx,
                row.spaceId,
                actor.userId,
              )
            : null;
        if (
          root &&
          (root.id !== row.companyRecipientRootAccessId ||
            root.generation !== row.companyRecipientRootGeneration ||
            (
              await tx.accessScope.findUniqueOrThrow({
                where: { id: row.spaceId },
              })
            ).restoreGeneration !== row.companyRestoreGeneration)
        )
          throw new ConflictException({ code: 'ROOT_ADMISSION_CHANGED' });
        const auditId = await begin(),
          addsMember =
            accept &&
            (!access?.memberRole ||
              !['ACTIVE', 'SUSPENDED'].includes(access.state));
        if (addsMember)
          await this.kernel.featureGrowth(tx, row.scopeId, 'shared.membership');
        if (accept) {
          if (!access) {
            access = await tx.contextAccess.create({
              data: {
                id: randomUUID(),
                spaceId: row.spaceId,
                scopeId: row.scopeId,
                actorId: local.id,
                state: 'ACTIVE',
                memberRole: row.memberRole,
                joinedAt: now,
              },
            });
            await tx.contextAccessInterval.create({
              data: { accessId: access.id, generation: 1, joinedAt: now },
            });
          } else if (['LEFT', 'REVOKED'].includes(access.state)) {
            access = await tx.contextAccess.update({
              where: { id: access.id },
              data: {
                state: 'ACTIVE',
                memberRole: row.memberRole,
                generation: { increment: 1 },
                revision: { increment: 1 },
                joinedAt: now,
                endedAt: null,
              },
            });
            await tx.contextAccessInterval.create({
              data: {
                accessId: access.id,
                generation: access.generation,
                joinedAt: now,
              },
            });
          } else if (access.memberRole !== row.memberRole)
            access = await tx.contextAccess.update({
              where: { id: access.id },
              data: { memberRole: row.memberRole, revision: { increment: 1 } },
            });
        }
        if (accept && root && access) {
          const binding = await tx.companyContextAdmission.findUnique({
            where: {
              accessId_generation: {
                accessId: access.id,
                generation: access.generation,
              },
            },
          });
          if (
            binding &&
            (binding.rootAccessId !== root.id ||
              binding.rootGeneration !== root.generation)
          )
            throw new ConflictException({ code: 'ROOT_ADMISSION_CHANGED' });
          if (!binding)
            await tx.companyContextAdmission.create({
              data: {
                spaceId: row.spaceId,
                scopeId: row.scopeId,
                accessId: access.id,
                generation: access.generation,
                actorId: local.id,
                rootScopeId: row.spaceId,
                rootAccessId: root.id,
                rootGeneration: root.generation,
              },
            });
        }
        const result = await tx.contextInvitation.update({
          where: { id },
          data: {
            state: accept ? 'ACCEPTED' : 'DECLINED',
            ...(!accept && kind === 'PROJECT' && declineNote !== undefined
              ? {
                  declineNote: c.ProjectInvitationDeclineSchema.parse({
                    note: declineNote,
                  }).note!,
                }
              : {}),
            endedAt: now,
            recipientUserId: null,
            recipientEmail: null,
            proofHash: accept ? row.proofHash : null,
            revision: { increment: 1 },
            ...(accept
              ? {
                  acceptedActorId: local.id,
                  acceptedAccessId: access!.id,
                  acceptedGeneration: access!.generation,
                }
              : {}),
          },
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          row.scopeId,
          local.id,
          accept ? 'invitation.accept' : 'invitation.decline',
          id,
          auditId,
          addsMember
            ? { actorId: local.id, feature: 'shared.membership', delta: 1 }
            : undefined,
        );
        await this.receipt(
          tx,
          now,
          row.scopeId,
          local.id,
          accept ? 'invitation.accept' : 'invitation.decline',
          hash(id),
          hash(JSON.stringify({ id, accept, actorId: local.id })),
          id,
        );
        if (!accept) return invitationView(result);
        return c.ContextInvitationAcceptanceSchema.parse({
          invitation: invitationView(result),
          membership: await this.memberView(tx, access!),
        });
      },
    );
  }
  async revokeInvitation(
    actor: RequestActor,
    spaceId: string,
    id: string,
    revision: number,
  ) {
    return this.signed(
      actor,
      spaceId,
      [],
      'invitation.revoke',
      id,
      async (tx, now, locked, begin) => {
        const row = await tx.contextInvitation.findFirst({
          where: { id, ...(await this.location(tx, spaceId)) },
        });
        if (!row) throw new NotFoundException();
        const authority = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          {
            spaceId,
            scopeId: spaceId,
            capability: roleAdministration(row.memberRole as MemberRole),
          },
          locked,
        );
        if (row.state !== 'PENDING' || row.revision !== revision)
          throw new ConflictException();
        const auditId = await begin(),
          result = await tx.contextInvitation.update({
            where: { id },
            data: {
              state: row.expiresAt <= now ? 'EXPIRED' : 'REVOKED',
              endedAt: now,
              recipientUserId: null,
              recipientEmail: null,
              proofHash: null,
              revision: { increment: 1 },
            },
          });
        await this.kernel.offerEffect(
          tx,
          actor,
          spaceId,
          authority.actorId,
          'invitation.revoke',
          id,
          auditId,
        );
        return invitationView(result);
      },
    );
  }
  async changeMembership(
    actor: RequestActor,
    spaceId: string,
    accessId: string,
    revision: number,
    input:
      | z.infer<typeof c.MembershipChangeSchema>
      | z.infer<typeof c.TeamMembershipChangeSchema>,
  ) {
    return this.kernel.changeAccess(
      actor,
      { spaceId, scopeId: spaceId, accessId, revision, ...input },
      (tx, access) => this.memberView(tx, access),
    );
  }
  leave(
    actor: RequestActor,
    spaceId: string,
    revision: number,
    guard?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    return this.kernel.depart(
      actor,
      { spaceId, scopeId: spaceId, revision },
      guard,
    );
  }
  async createHandover(
    actor: RequestActor,
    spaceId: string,
    input: z.infer<typeof c.HandoverCreateSchema>,
    key: string | undefined,
  ) {
    const keyValue = keyHash(key),
      fingerprint = hash(JSON.stringify(input)),
      id = randomUUID(),
      successorUser = await this.userForAccess(
        this.db.client,
        input.successorAccessId,
      );
    const actualSpaceId = await this.kernel.custodySpace(spaceId);
    const expired = (
      await this.db.client.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "OwnerHandover" WHERE "spaceId"=${actualSpaceId}::uuid AND "scopeId"=${spaceId}::uuid AND state='PENDING' AND "expiresAt"<=clock_timestamp() LIMIT 1`
    )[0];
    if (expired) await this.expire('handover', expired.id);
    return this.signed(
      actor,
      spaceId,
      successorUser ? [successorUser] : [],
      'handover.propose',
      id,
      async (tx, now, locked, begin) => {
        const authority = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          { spaceId, scopeId: spaceId, capability: 'custody.handover' },
          locked,
        );
        const location = {
          spaceId: authority.spaceId,
          scopeId: authority.scopeId,
        };
        const prior = await tx.ownerHandover.findFirst({
          where: {
            ...location,
            fromAccessId: authority.accessId,
            fromGeneration: authority.generation,
            keyHash: keyValue,
          },
        });
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ConflictException();
          return handoverView(prior);
        }
        const target = await tx.contextAccess.findFirst({
          where: { id: input.successorAccessId, ...location },
        });
        const currentUser = target && (await this.userForAccess(tx, target.id));
        if (
          !target ||
          !currentUser ||
          target.id === authority.accessId ||
          currentUser !== successorUser
        )
          throw new NotFoundException();
        await this.kernel.participantAuthority(
          tx,
          actor,
          currentUser,
          {
            spaceId,
            scopeId: spaceId,
            capability: 'custody.accept',
            generation: target.generation,
          },
          locked,
        );
        if (
          await tx.ownerHandover.findFirst({
            where: { ...location, state: 'PENDING' },
          })
        )
          throw new ConflictException({ code: 'HANDOVER_ALREADY_PENDING' });
        await this.limit.take('handover.context:' + spaceId, 5, tx);
        const custody = await this.kernel.lifecycleCustody(tx, spaceId),
          auditId = await begin();
        const result = await tx.ownerHandover.create({
          data: {
            id,
            ...location,
            fromAccessId: authority.accessId,
            fromGeneration: authority.generation,
            toAccessId: target.id,
            toGeneration: target.generation,
            expectedCustodyRevision: custody.revision + 1,
            keyHash: keyValue,
            fingerprint,
            createdAt: now,
            expiresAt: new Date(now.getTime() + week),
          },
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          spaceId,
          authority.actorId,
          'handover.propose',
          id,
          auditId,
        );
        await this.receipt(
          tx,
          now,
          spaceId,
          authority.actorId,
          'handover.propose',
          hash('generation:' + authority.generation + ':' + keyValue),
          fingerprint,
          id,
        );

        return handoverView(result);
      },
    );
  }
  async handover(actor: RequestActor, spaceId: string, id: string) {
    return this.kernel.participate(
      actor,
      spaceId,
      [],
      async (tx, _now, locked) => {
        const row = await tx.ownerHandover.findFirst({
          where: { id, ...(await this.location(tx, spaceId)) },
        });
        if (!row) throw new NotFoundException();
        const authority = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          { spaceId, scopeId: spaceId, capability: 'custody.accept' },
          locked,
        );
        if (
          authority.role !== 'OWNER' &&
          authority.accessId !== row.toAccessId &&
          authority.accessId !== row.fromAccessId
        )
          throw new NotFoundException();
        return handoverView(row);
      },
    );
  }
  async handoverPage(
    tx: Prisma.TransactionClient,
    authority: SharedAuthority,
    selector: string,
    after: string | undefined,
    limit: number,
  ) {
    authority.require(tx, selector, 'custody.handover');
    const rows = await tx.ownerHandover.findMany({
      where: {
        spaceId: authority.space(tx, selector),
        scopeId: authority.scope(tx, selector),
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    return rows.map(handoverView);
  }
  async decideHandover(
    actor: RequestActor,
    spaceId: string,
    id: string,
    revision: number,
    decision: 'accept' | 'decline' | 'revoke',
    password?: string,
  ) {
    const hint = await this.db.client.ownerHandover.findFirst({
      where: { id, ...(await this.location(this.db.client, spaceId)) },
    });
    if (!hint) throw new NotFoundException();
    const users = (
      await Promise.all([
        this.userForAccess(this.db.client, hint.fromAccessId),
        this.userForAccess(this.db.client, hint.toAccessId),
      ])
    ).filter((u): u is string => !!u);
    return this.signed(
      actor,
      spaceId,
      users,
      'handover.' + decision,
      id,
      async (tx, now, locked, begin) => {
        const row = await tx.ownerHandover.findUniqueOrThrow({ where: { id } });
        const authority = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          {
            spaceId,
            scopeId: spaceId,
            capability:
              decision === 'revoke' ? 'custody.handover' : 'custody.accept',
          },
          locked,
        );
        if (
          decision === 'revoke'
            ? authority.accessId !== row.fromAccessId
            : authority.accessId !== row.toAccessId
        )
          throw new NotFoundException();
        if (
          row.state === 'ACCEPTED' &&
          decision === 'accept' &&
          row.toGeneration === authority.generation
        )
          return handoverView(row);
        if (
          row.state !== 'PENDING' ||
          row.expiresAt <= now ||
          row.revision !== revision
        )
          throw new ConflictException();
        const fromUser = await this.userForAccess(tx, row.fromAccessId);
        if (!fromUser) throw new NotFoundException();
        if (row.initiatedByAdminId)
          await AdminCommand.requireInitiator(
            tx,
            row.initiatedByAdminId,
            'admin.workspaces.transfer_owner',
          );
        const initiating = row.initiatedByAdminId
          ? await tx.contextAccess.findUniqueOrThrow({
              where: { id: row.fromAccessId },
            })
          : await this.kernel.participantAuthority(
              tx,
              actor,
              fromUser,
              {
                spaceId,
                scopeId: spaceId,
                capability: 'custody.handover',
                generation: row.fromGeneration,
              },
              locked,
            );
        if (
          ('accessId' in initiating ? initiating.accessId : initiating.id) !==
            row.fromAccessId ||
          initiating.generation !== row.fromGeneration
        )
          throw new ConflictException();
        const custody = await this.kernel.lifecycleCustody(tx, spaceId);
        if (decision === 'accept') {
          if (
            authority.generation !== row.toGeneration ||
            custody.revision !== row.expectedCustodyRevision ||
            custody.primaryOwnerAccessId !== row.fromAccessId
          )
            throw new ConflictException({ code: 'CUSTODY_CHANGED' });
          if (!password) throw new BadRequestException();
          await this.auth.verifyPasswordInside(tx, actor.userId, password);
        }
        const acceptedAt = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
        )[0]!.now;
        if (row.expiresAt <= acceptedAt) throw new ConflictException();
        const auditId = await begin();
        if (decision === 'accept')
          await this.kernel.updateLifecycleCustody(tx, spaceId, {
            primaryOwnerAccessId: authority.accessId,
          });
        const result = await tx.ownerHandover.update({
          where: { id },
          data: {
            state:
              decision === 'accept'
                ? 'ACCEPTED'
                : decision === 'decline'
                  ? 'DECLINED'
                  : 'REVOKED',
            endedAt: acceptedAt,
            revision: { increment: 1 },
            ...(decision === 'accept'
              ? {
                  acceptedByActorId: authority.actorId,
                  reauthenticatedAt: acceptedAt,
                }
              : {}),
          },
        });
        const updated = await this.kernel.offerEffect(
          tx,
          actor,
          spaceId,
          authority.actorId,
          'handover.' + decision,
          id,
          auditId,
          decision === 'accept' && custody.spaceId === custody.scopeId
            ? {
                actorId: initiating.actorId,
                feature: 'shared.custody',
                delta: -1,
              }
            : undefined,
        );
        if (decision === 'accept' && custody.spaceId === custody.scopeId) {
          if (custody.kind === 'COMPANY') {
            await this.auth.revokeAllInside(tx, fromUser);
            // Keep only the session that just supplied the recipient's provider proof.
            await this.auth.revokeOtherSessionsInside(
              tx,
              actor.userId,
              actor.sessionId,
            );
          }
          const acquired = randomUUID();
          await tx.sharedAuditEvent.create({
            data: {
              id: acquired,
              spaceId,
              actorId: authority.actorId,
              action: 'custody.acquire',
              resourceId: id,
              requestId: actor.requestId,
            },
          });
          await tx.sharedOutboxEvent.create({
            data: {
              id: randomUUID(),
              spaceId,
              actorId: authority.actorId,
              auditId: acquired,
              action: 'custody.acquire',
              authorizationVersion: updated.authorizationVersion,
            },
          });
          await tx.sharedUsageEntry.create({
            data: {
              id: randomUUID(),
              spaceId,
              subjectActorId: authority.actorId,
              auditId: acquired,
              feature: 'shared.custody',
              delta: 1,
            },
          });
        }
        await this.receipt(
          tx,
          acceptedAt,
          spaceId,
          authority.actorId,
          'handover.' + decision,
          hash(id),
          hash(JSON.stringify({ id, decision, actorId: authority.actorId })),
          id,
        );
        if (decision === 'accept' && row.initiatedByAdminId)
          await AdminCommand.acceptedHandover(tx, {
            initiatorAdminId: row.initiatedByAdminId,
            acceptedByUserId: actor.userId,
            previousOwnerUserId: fromUser,
            spaceId: row.spaceId,
            handoverId: row.id,
            requestId: actor.requestId,
          });
        return handoverView(result);
      },
    );
  }
  async expire(kind: 'invitation' | 'handover', id: string) {
    const hint =
      kind === 'invitation'
        ? await this.db.client.contextInvitation.findUnique({ where: { id } })
        : await this.db.client.ownerHandover.findUnique({ where: { id } });
    if (!hint) return false;
    return this.signed(
      null,
      hint.spaceId,
      [],
      kind + '.expire',
      id,
      async (tx, now, _locked, begin) => {
        const row =
          kind === 'invitation'
            ? await tx.contextInvitation.findUniqueOrThrow({ where: { id } })
            : await tx.ownerHandover.findUniqueOrThrow({ where: { id } });
        if (row.state !== 'PENDING' || row.expiresAt > now) return false;
        const accessId =
            'inviterAccessId' in row ? row.inviterAccessId : row.fromAccessId,
          access = await tx.contextAccess.findUniqueOrThrow({
            where: { id: accessId },
          }),
          auditId = await begin();
        if (kind === 'invitation')
          await tx.contextInvitation.update({
            where: { id },
            data: {
              state: 'EXPIRED',
              endedAt: now,
              recipientUserId: null,
              recipientEmail: null,
              proofHash: null,
              revision: { increment: 1 },
            },
          });
        else
          await tx.ownerHandover.update({
            where: { id },
            data: {
              state: 'EXPIRED',
              endedAt: now,
              revision: { increment: 1 },
            },
          });
        await this.kernel.offerEffect(
          tx,
          { userId: '', requestId: id, correlationId: id },
          row.spaceId,
          access.actorId,
          kind + '.expire',
          id,
          auditId,
        );
        return true;
      },
    );
  }
  async maintain() {
    const invitations = await this.db.client.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "ContextInvitation" WHERE state='PENDING' AND "expiresAt"<=clock_timestamp() ORDER BY "expiresAt",id LIMIT 25`;
    const handovers = await this.db.client.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "OwnerHandover" WHERE state='PENDING' AND "expiresAt"<=clock_timestamp() ORDER BY "expiresAt",id LIMIT 25`;
    for (const r of invitations) await this.expire('invitation', r.id);
    for (const r of handovers) await this.expire('handover', r.id);
    const removed = await this.limit.maintain();
    return invitations.length > 0 || handovers.length > 0 || removed > 0;
  }
}
