import { captureAnalytics } from '../../../platform/outbox/analytics-capture.js';
import { assertCommercialFeature } from '../../admin-commerce/public/entitlements.js';
import {
  Inject,
  Injectable,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { AdminCommand } from '../../../platform/admin/admin-command.js';
import { effectiveSuspension } from '../../../platform/admin/management-policy.js';
import { z } from 'zod';
import type {
  Prisma,
  SharedExitWork,
  ContextAccess,
} from '../../../generated/prisma/client.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import { APP_CONFIG } from '../../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../../bootstrap/environment.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { SharedIdentity } from '../../../platform/auth/shared-identity.js';
import { PrivacyGate } from '../../../platform/authorization/privacy-gate.js';
import { SharedControl } from '../../../platform/storage/shared-control.js';
import type { SharedControlRecord } from '../../../platform/storage/shared-control.js';
import { SharedAuthority } from '../public/shared-authority.js';
import { CompanyErasure } from '../public/company-erasure.js';
import { CompanyDomainParent } from '../public/company-domain-parent.js';
import type { SharedCleanupScope } from '../../../platform/lifecycle/shared-cleanup.js';
import { assertSharedCleanupCatalog } from '../../../platform/lifecycle/shared-cleanup-catalog.js';
import { SharedFeaturePolicy } from '../public/shared-features.js';
import type { SharedFeatureKey } from '../public/shared-features.js';
import type { SharedAccess } from '../public/shared-authority.js';
import { SharedRetentionSchema } from './shared-retention.js';
import {
  captureSharedReplay,
  applySharedReplay,
} from './shared-replay-state.js';
import type { SharedRestoreScope } from '../../../platform/lifecycle/shared-replay.js';
import {
  defaultPolicy,
  teamDefaultPolicy,
  companyDefaultPolicy,
  roleInContext,
  permits,
  validateRoleDefaults,
  roleAdministration,
} from '../domain/shared-policy.js';
import type {
  SharedCapability,
  MemberRole,
  RoleDefaults,
} from '../domain/shared-policy.js';

export type SharedRequest = {
  spaceId: string;
  scopeId: string;
  capability: SharedCapability;
  generation?: number;
  authorizationVersion?: bigint;
  resource?: { kind: 'PROJECT' | 'TASK' | 'GOAL'; id: string };
  allowArchived?: boolean;
  guestDeparture?: boolean;
};
type LockSet = { userIds: string[]; spaceIds: string[] };
type AccessChange = {
  spaceId: string;
  scopeId: string;
  accessId: string;
  revision: number;
  state: 'ACTIVE' | 'SUSPENDED' | 'LEFT' | 'REVOKED';
  memberRole: MemberRole;
};
const uuid = z.uuid();
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/**
 * Unified recovery window (owner decision 2026-11-20, ADR 0069): every shared
 * kind recovers for exactly 7 days. Applied only when a lifecycle job is
 * created, so jobs already in progress keep their stored recoveryDeadline.
 */
export const RECOVERY_WINDOW_MS = 604800000;
function retryable(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    code?: string;
    meta?: {
      code?: string;
      driverAdapterError?: { cause?: { originalCode?: string } };
    };
  };
  return (
    e.code === 'P2034' ||
    ['40P01', '40001'].includes(
      e.meta?.code ?? e.meta?.driverAdapterError?.cause?.originalCode ?? '',
    )
  );
}
export function knownRollback(error: unknown) {
  return (
    error instanceof ForbiddenException ||
    error instanceof NotFoundException ||
    error instanceof ConflictException ||
    error instanceof BadRequestException ||
    retryable(error)
  );
}
@Injectable()
export class SharedKernel {
  async adminDeletionStatus(id: string) {
    const row = await this.db.client.sharedLifecycleJob.findUnique({
      where: { id },
      select: { state: true, attempts: true, recoveryDeadline: true },
    });
    return row
      ? {
          state: row.state,
          attempts: row.attempts,
          recoveryDeadline: row.recoveryDeadline.toISOString(),
          failureCode: null,
        }
      : null;
  }
  async adminDeletionPreview(tx: Prisma.TransactionClient, selector: string) {
    const c = await this.lifecycleCustody(tx, selector);
    if (!['TEAM', 'COMPANY'].includes(c.kind)) throw new NotFoundException();
    const members = await tx.contextAccess.findMany({
      where: {
        spaceId: c.spaceId,
        ...(selector !== c.spaceId ? { scopeId: selector } : {}),
        state: { in: ['ACTIVE', 'SUSPENDED'] },
      },
      select: {
        id: true,
        actorId: true,
        generation: true,
        state: true,
        memberRole: true,
        SharedActor: { select: { userId: true } },
      },
      orderBy: { id: 'asc' },
      take: 1001,
    });
    const children =
      c.kind === 'COMPANY'
        ? await tx.domainScopeCustody.count({ where: { spaceId: c.spaceId } })
        : 0;
    let writable = true;
    try {
      await this.assertWorkspaceWritable(tx, selector);
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      )
        writable = false;
      else throw error;
    }
    const fingerprint = hash(
      JSON.stringify({
        id: selector,
        kind: c.kind,
        revision: c.revision,
        state: c.state,
        authorizationVersion: String(c.authorizationVersion),
        retention: c.retentionPolicyVersion,
        members,
        children,
        writable,
      }),
    );
    return {
      id: selector,
      kind: c.kind,
      revision: c.revision,
      fingerprint,
      eligible:
        writable &&
        ['ACTIVE', 'ARCHIVED'].includes(c.state) &&
        members.length <= 1000 &&
        children === 0,
      members: members.length,
      children,
    };
  }
  async adminCloseInside(
    tx: Prisma.TransactionClient,
    command: AdminCommand,
    selector: string,
    input: { fingerprint: string; recoveryDays: number },
    attributionId: string,
    auditId: string,
    lockedUsers: string[],
  ) {
    command.require('admin.privacy.workspaces.delete');
    await command.verify(tx);
    const preview = await this.adminDeletionPreview(tx, selector);
    if (!preview.eligible || preview.fingerprint !== input.fingerprint)
      throw new ConflictException({ code: 'DELETION_IMPACT_CHANGED' });
    if (![7, 30].includes(input.recoveryDays)) throw new BadRequestException();
    const c = await this.lifecycleCustody(tx, selector),
      now = (
        await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
      )[0]!.now;
    const seats = await tx.contextAccess.findMany({
      where: {
        spaceId: c.spaceId,
        ...(selector !== c.spaceId ? { scopeId: selector } : {}),
        state: { in: ['ACTIVE', 'SUSPENDED'] },
      },
      include: { SharedActor: { select: { userId: true } } },
      orderBy: { id: 'asc' },
    });
    for (const seat of seats) {
      if (
        seat.SharedActor.userId &&
        !lockedUsers.includes(seat.SharedActor.userId)
      )
        throw new ConflictException({ code: 'LOCK_SET_CHANGED' });
      await tx.contextAccess.update({
        where: { id: seat.id },
        data: {
          state: seat.id === c.primaryOwnerAccessId ? 'LEFT' : 'REVOKED',
          endedAt: now,
          revision: { increment: 1 },
        },
      });
      await tx.contextAccessInterval.updateMany({
        where: {
          accessId: seat.id,
          generation: seat.generation,
          endedAt: null,
        },
        data: { endedAt: now },
      });
    }
    await tx.accessScope.updateMany({
      where: {
        spaceId: c.spaceId,
        ...(selector !== c.spaceId ? { id: selector } : {}),
      },
      data: { restoreGeneration: { increment: 1 } },
    });
    const deadline = new Date(+now + input.recoveryDays * 86400000),
      job = await tx.sharedLifecycleJob.create({
        data: {
          id: randomUUID(),
          custodyId: selector,
          spaceId: c.spaceId,
          scopeId: selector !== c.spaceId ? selector : null,
          generation: c.closureGeneration + 1,
          state: 'CLOSING_GRACE',
          effectiveDepartureAt: now,
          recoveryDeadline: deadline,
          retentionPolicyVersion: c.retentionPolicyVersion,
          nextAt: deadline,
          progress: { initiatedByAdminId: command.adminId },
        },
      });
    await this.updateLifecycleCustody(tx, selector, {
      state: 'CLOSING_GRACE',
      closureGeneration: c.closureGeneration + 1,
    });
    await this.invalidateOffers(tx, selector, now);
    await this.invalidateDelegatedGrants(tx, c.spaceId);
    await this.adminEffect(
      tx,
      command,
      selector,
      attributionId,
      auditId,
      'workspace.delete',
      selector,
    );
    const full = seats.filter((s) => s.memberRole !== null);
    if (full.length) {
      const departures = full.map((seat) => ({ seat, audit: randomUUID() }));
      await tx.sharedAuditEvent.createMany({
        data: departures.map(({ seat, audit }) => ({
          id: audit,
          spaceId: c.spaceId,
          scopeId: seat.scopeId,
          actorId: attributionId,
          action: 'membership.change',
          resourceId: seat.id,
          requestId: command.requestId,
        })),
      });
      await tx.sharedUsageEntry.createMany({
        data: departures.map(({ seat: s, audit }) => ({
          id: randomUUID(),
          spaceId: c.spaceId,
          scopeId: s.scopeId,
          subjectActorId: s.actorId,
          auditId: audit,
          feature: 'shared.membership',
          delta: -1,
        })),
      });
    }
    return { jobId: job.id, recoveryDeadline: deadline.toISOString() };
  }
  /** Personal account fence precedes this metadata-only ownership dependency read. */
  async accountDeletionDependencies(
    tx: Prisma.TransactionClient,
    userId: string,
  ) {
    const rows = await tx.$queryRaw<{ id: string; kind: string }[]>`
      SELECT c."spaceId" id,c.kind FROM "SharedCustody" c
      JOIN "ContextAccess" a ON a.id=c."primaryOwnerAccessId"
      JOIN "SharedActor" u ON u.id=a."actorId"
      WHERE c.kind IN ('TEAM','COMPANY') AND c.state IN ('ACTIVE','ARCHIVED','OWNER_EXIT_FROZEN') AND u."userId"=${userId}::uuid
      UNION ALL
      SELECT d."scopeId" id,d.kind FROM "DomainScopeCustody" d
      JOIN "ContextAccess" a ON a.id=d."primaryOwnerAccessId"
      JOIN "SharedActor" u ON u.id=a."actorId"
      WHERE d.kind='TEAM' AND d.state IN ('ACTIVE','ARCHIVED','OWNER_EXIT_FROZEN') AND u."userId"=${userId}::uuid
      LIMIT 101`;
    return {
      items: rows
        .sort((a, b) => (a.kind + a.id).localeCompare(b.kind + b.id))
        .slice(0, 100),
      truncated: rows.length > 100,
    };
  }
  /** Existing account/identity/custody lock order for the narrow consented Team workflow. */
  async teamCustodyFence<T>(
    actor: RequestActor,
    spaces: string[],
    users: string[],
    work: (tx: Prisma.TransactionClient, locked: string[]) => Promise<T>,
    onRetry?: () => Promise<void>,
    retiringTeamId?: string,
  ) {
    this.enabled();
    const locked = [...new Set([actor.userId, ...users])].sort();
    return this.transaction(
      locked,
      [...new Set(spaces)].sort(),
      actor,
      async (tx) => {
        await this.verifyRestoreFloor(tx);
        for (const user of locked) await this.verifiedRecipient(tx, user);
        for (const id of spaces) {
          const custody = await tx.sharedCustody.findUnique({
            where: { spaceId: id },
          });
          if (!custody && id === retiringTeamId) continue;
          if (!custody) throw new NotFoundException();
          await this.assertWorkspaceWritable(tx, id);
          if (custody.state !== 'ACTIVE')
            throw new ConflictException({
              code: 'TEAM_CUSTODY_CONTEXT_UNAVAILABLE',
            });
          await this.offerControl(tx, id, custody.authorizationVersion);
        }
        return work(tx, locked);
      },
      onRetry,
      retiringTeamId ? [retiringTeamId] : [],
    );
  }
  async adminAttribution(
    tx: Prisma.TransactionClient,
    spaceId: string,
    adminId: string,
  ) {
    const prior = await tx.sharedActor.findFirst({
      where: { spaceId, adminUserId: adminId },
    });
    return (
      prior ??
      tx.sharedActor.create({
        data: {
          id: randomUUID(),
          spaceId,
          userId: null,
          adminUserId: adminId,
          state: 'ADMIN',
        },
      })
    );
  }
  /** Locks and signs administrative metadata mutations without issuing ordinary resource authority. */
  async administer<T extends Prisma.InputJsonValue>(
    command: AdminCommand,
    selector: string,
    users: string[],
    work: (
      tx: Prisma.TransactionClient,
      attributionId: string,
      auditId: string,
      lockedUsers: string[],
    ) => Promise<T>,
    effect: { action: string; resourceId: string },
  ) {
    this.enabled();
    const spaceId = await this.custodySpace(selector);
    const hints = await this.db.client.contextAccess.findMany({
      where: {
        OR: [
          ...(effect.action === 'workspace.delete'
            ? [
                {
                  spaceId,
                  ...(selector !== spaceId ? { scopeId: selector } : {}),
                  state: { in: ['ACTIVE', 'SUSPENDED'] },
                },
              ]
            : []),
          { SharedCustody: { some: { spaceId } } },
          { DomainScopeCustody_owner: { some: { scopeId: selector } } },
        ],
      },
      select: { SharedActor: { select: { userId: true } } },
    });
    const locked = [
      ...new Set([
        ...users,
        ...hints.flatMap((h) =>
          h.SharedActor.userId ? [h.SharedActor.userId] : [],
        ),
      ]),
    ].sort();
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
    try {
      const result = await this.transaction(
        locked,
        [spaceId],
        null,
        (tx) =>
          command.execute(tx, async () => {
            const custody = await this.lifecycleCustody(tx, selector);
            if (custody.spaceId !== spaceId)
              throw new ConflictException({ code: 'CUSTODY_CHANGED_RESTART' });
            if (
              !['TEAM', 'COMPANY'].includes(custody.kind) ||
              !['ACTIVE', 'ARCHIVED'].includes(custody.state)
            )
              throw new ConflictException({ code: 'WORKSPACE_UNAVAILABLE' });
            const root = await tx.sharedCustody.findUniqueOrThrow({
              where: { spaceId },
            });
            await this.offerControl(tx, spaceId, root.authorizationVersion);
            const r: SharedControlRecord = {
              id: randomUUID(),
              spaceId,
              version: String(root.authorizationVersion + 1n),
              action: effect.action,
              resourceId: effect.resourceId,
              outcome: 'INTENT',
              at: new Date().toISOString(),
            };
            await this.control.append(r);
            intents.push(r);
            const attribution = await this.adminAttribution(
              tx,
              spaceId,
              command.adminId,
            );
            return work(tx, attribution.id, r.id, locked);
          }),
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
      if (!committed && knownRollback(error)) await abort();
      throw error;
    }
  }
  async adminEffect(
    tx: Prisma.TransactionClient,
    command: AdminCommand,
    selector: string,
    attributionId: string,
    auditId: string,
    action: string,
    resourceId: string,
    usage?: { actorId: string; feature: string; delta: number },
  ) {
    const custody = await this.lifecycleCustody(tx, selector);
    return this.effects(
      tx,
      { requestId: command.requestId },
      {
        spaceId: custody.spaceId,
        scopeId: selector,
        actorId: attributionId,
        accessId: custody.primaryOwnerAccessId!,
        generation: 1,
        role: null,
        capability: 'task.read',
        authorizationVersion: custody.authorizationVersion,
      },
      action,
      resourceId,
      auditId,
      usage,
    );
  }
  // A control view lives only inside one already-fenced DB transaction. Every new transaction reloads it.
  private readonly controlViews = new WeakMap<
    object,
    Promise<Awaited<ReturnType<SharedControl['currentEvidence']>>>
  >();
  private controlView(tx: Prisma.TransactionClient) {
    if (tx === this.db.client) return this.control.currentEvidence();
    let view = this.controlViews.get(tx);
    if (!view) {
      view = this.control.currentEvidence();
      this.controlViews.set(tx, view);
    }
    return view;
  }
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SharedIdentity) private readonly identity: SharedIdentity,
    @Inject(SharedControl) private readonly control: SharedControl,
    @Inject(PrivacyGate) private readonly privacy: PrivacyGate,
    @Inject(SharedFeaturePolicy) private readonly features: SharedFeaturePolicy,
    @Inject(CompanyErasure) private readonly companyErasure: CompanyErasure,
    @Inject(CompanyDomainParent)
    private readonly companyParent: CompanyDomainParent = new CompanyDomainParent(),
  ) {}
  private enabled() {
    this.privacy.assert();
    if (
      (!this.config.SHARED_SECURITY_ACCEPTANCE_REFERENCE &&
        !this.config.SHARED_LOCAL_DEVELOPMENT_TEST_MODE) ||
      !this.config.SHARED_CONTROL_ACTIVE_KEY_ID
    )
      throw new ForbiddenException({ code: 'SHARED_ACTIVATION_GATED' });
  }
  assertEnabled() {
    this.enabled();
  }
  async assertTeamParentAvailable(
    tx: Prisma.TransactionClient,
    companyId: string,
    parentScopeId: string,
    allowArchived = false,
    requireWritable = false,
  ) {
    const ids = await this.companyParent.ancestors(
      tx,
      companyId,
      parentScopeId,
    );
    const rows = await tx.accessScope.findMany({
      where: { spaceId: companyId, id: { in: ids } },
    });
    if (
      rows.length !== ids.length ||
      rows.some(
        (r) =>
          r.state !== 'ACTIVE' && !(allowArchived && r.state === 'ARCHIVED'),
      )
    )
      throw new NotFoundException();
    if (requireWritable && rows.some((r) => effectiveSuspension(r)))
      throw new ForbiddenException({ code: 'WORKSPACE_READ_ONLY' });
    return rows;
  }
  async assertWorkspaceWritable(
    tx: Prisma.TransactionClient,
    selector: string,
    commercial = true,
  ) {
    if (commercial)
      await assertCommercialFeature(tx, selector, 'workspace.write');
    const spaceId = await this.custodySpaceInTransaction(tx, selector);
    const state = await tx.space.findUnique({
      where: { id: spaceId },
      select: { suspendedAt: true, suspensionExpiresAt: true },
    });
    if (state && effectiveSuspension(state))
      throw new ForbiddenException({ code: 'WORKSPACE_READ_ONLY' });
    const child = await tx.accessScope.findUnique({
      where: { id: selector },
      select: { suspendedAt: true, suspensionExpiresAt: true },
    });
    if (child && effectiveSuspension(child))
      throw new ForbiddenException({ code: 'WORKSPACE_READ_ONLY' });
    const domain = await tx.domainScopeCustody.findUnique({
      where: { scopeId: selector },
    });
    if (domain?.kind === 'TEAM') {
      await this.assertTeamParentAvailable(
        tx,
        spaceId,
        domain.parentScopeId,
        false,
        true,
      );
    }
  }
  async contextState(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
    projectId: string,
  ) {
    const proof = a.require(
      tx,
      spaceId,
      'task.read',
      { kind: 'PROJECT', id: projectId },
      projectId,
    );
    const root = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId: proof.spaceId },
    });
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId: proof.scopeId },
    });
    return root.state !== 'ACTIVE' ? root.state : (child?.state ?? root.state);
  }
  async contextAssociation(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
    scopeId: string,
  ) {
    const proof = a.require(
      tx,
      spaceId,
      'task.read',
      { kind: 'PROJECT', id: scopeId },
      scopeId,
    );
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId },
    });
    if (!child) return { kind: 'INDEPENDENT' as const };
    if (child.spaceId !== proof.spaceId) throw new NotFoundException();
    return {
      kind: 'COMPANY' as const,
      companyId: child.spaceId,
      parentScopeId: child.parentScopeId,
    };
  }
  /** Locator hints grant no authority; the transaction rechecks the scope identity. */
  async custodySpace(selector: string) {
    const child = await this.db.client.domainScopeCustody.findUnique({
      where: { scopeId: selector },
      select: { spaceId: true },
    });
    return child?.spaceId ?? selector;
  }
  async custodySpaceInTransaction(
    tx: Prisma.TransactionClient,
    selector: string,
  ) {
    return (
      (
        await tx.domainScopeCustody.findUnique({
          where: { scopeId: selector },
          select: { spaceId: true },
        })
      )?.spaceId ?? selector
    );
  }
  /** Internal lifecycle identity; source scope and physical Company custody stay separate. */
  async lifecycleCustody(tx: Prisma.TransactionClient, selector: string) {
    const domain = await tx.domainScopeCustody.findUnique({
      where: { scopeId: selector },
    });
    if (domain)
      return {
        ...domain,
        kind: domain.kind,
        custodyId: selector,
      };
    const root = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId: selector },
    });
    return { ...root, scopeId: selector, custodyId: selector };
  }
  async updateLifecycleCustody(
    tx: Prisma.TransactionClient,
    selector: string,
    data: {
      state?: string;
      primaryOwnerAccessId?: string;
      closureGeneration?: number;
    },
  ) {
    const current = await this.lifecycleCustody(tx, selector);
    if (current.scopeId !== current.spaceId) {
      await tx.domainScopeCustody.update({
        where: { scopeId: selector },
        data: { ...data, revision: { increment: 1 } },
      });
    } else
      await tx.sharedCustody.update({
        where: { spaceId: current.spaceId },
        data,
      });
  }
  /** Historical audience aliases never issue authority or admit a new participant. */
  async historicalMember(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopeId: string,
    member: { accessId: string; generation: number },
  ) {
    const proof = a.require(tx, scopeId, 'task.read');
    scopeId = proof.scopeId;
    const alias = await tx.domainScopeAdmissionAlias.findUnique({
      where: {
        scopeId_historicalAccessId_historicalGeneration: {
          scopeId,
          historicalAccessId: member.accessId,
          historicalGeneration: member.generation,
        },
      },
    });
    if (!alias) return member;
    if (
      alias.spaceId !== proof.spaceId ||
      (
        await tx.companyCustodyTransfer.findUnique({
          where: { id: alias.transferId },
          select: { state: true },
        })
      )?.state !== 'APPLIED'
    )
      throw new NotFoundException();
    return {
      accessId: alias.destinationAccessId,
      generation: alias.destinationGeneration,
    };
  }
  async historicalAudience(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopeId: string,
  ) {
    const proof = a.require(tx, scopeId, 'task.read');
    scopeId = proof.scopeId;
    const aliases = await tx.domainScopeAdmissionAlias.findMany({
      where: {
        spaceId: proof.spaceId,
        scopeId,
        destinationAccessId: proof.accessId,
        destinationGeneration: proof.generation,
        transfer: { state: 'APPLIED' },
      },
      select: { historicalAccessId: true, historicalGeneration: true },
    });
    return [
      { accessId: proof.accessId, generation: proof.generation },
      ...aliases.map((r) => ({
        accessId: r.historicalAccessId,
        generation: r.historicalGeneration,
      })),
    ];
  }
  async audienceMatches(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopeId: string,
    member: { accessId: string; generation: number },
  ) {
    return (await this.historicalAudience(tx, a, scopeId)).some(
      (m) =>
        m.accessId === member.accessId && m.generation === member.generation,
    );
  }
  /** Attribution only, after the caller proves current authority in this exact scope. */
  async historicalActors(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopeId: string,
    resource?: SharedRequest['resource'],
  ) {
    const proof = a.require(tx, scopeId, 'task.read', resource);
    const aliases = await tx.domainScopeActorAlias.findMany({
      where: {
        spaceId: proof.spaceId,
        scopeId: proof.scopeId,
        canonicalActorId: proof.actorId,
        transfer: { state: 'APPLIED' },
      },
      select: { historicalActorId: true },
    });
    return [proof.actorId, ...aliases.map((r) => r.historicalActorId)];
  }
  private async requestCoordinates(
    tx: Prisma.TransactionClient,
    request: SharedRequest,
  ): Promise<SharedRequest> {
    if (request.spaceId !== request.scopeId) return request;
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId: request.scopeId },
      select: { spaceId: true },
    });
    return child ? { ...request, spaceId: child.spaceId } : request;
  }
  async recipientUserHint(userId: string) {
    return (await this.identity.current(this.db.client, userId))?.id ?? null;
  }
  async projectStatus(actor: RequestActor, spaceId: string) {
    this.enabled();
    if (!actor.sessionId) throw new ForbiddenException();
    const selector = spaceId;
    spaceId = await this.custodySpace(selector);
    const users = await this.requiredUsers(actor, [spaceId], [], [selector]);
    return this.transaction(users, [spaceId], actor, async (tx) => {
      if (!(await this.accountActive(tx, actor.userId)))
        throw new NotFoundException();
      const custody = await this.lifecycleCustody(tx, selector),
        local = await tx.sharedActor.findFirst({
          where: { spaceId, userId: actor.userId, state: 'ACTIVE' },
        });
      const access =
        local &&
        (await tx.contextAccess.findUnique({
          where: {
            spaceId_scopeId_actorId: {
              spaceId,
              scopeId: selector,
              actorId: local.id,
            },
          },
        }));
      if (
        !access?.memberRole ||
        !(
          access.id === custody.primaryOwnerAccessId ||
          ['ACTIVE', 'SUSPENDED'].includes(access.state)
        )
      )
        throw new NotFoundException();
      const root = await tx.sharedCustody.findUniqueOrThrow({
        where: { spaceId },
      });
      if (selector !== spaceId)
        await this.companyRootAdmission(tx, spaceId, actor.userId);
      await this.offerControl(tx, spaceId, root.authorizationVersion);
      const job = await tx.sharedLifecycleJob.findUnique({
        where: {
          custodyId_generation: {
            custodyId: selector,
            generation: custody.closureGeneration,
          },
        },
      });
      return {
        spaceId,
        state: custody.state,
        authorizationVersion: String(custody.authorizationVersion),
        closureGeneration: custody.closureGeneration,
        recoveryDeadline: job?.recoveryDeadline?.toISOString() ?? null,
        jobState: job?.state ?? null,
      };
    });
  }
  async exportBounds(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    const access = a.require(tx, spaceId, 'export.visible');
    const scope = await tx.accessScope.findUniqueOrThrow({
      where: { id: access.scopeId },
    });
    const policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
      where: {
        spaceId_scopeId_version: {
          spaceId: access.spaceId,
          scopeId: access.scopeId,
          version: scope.currentPolicyVersion,
        },
      },
    });
    return {
      maxRecords: Math.min(10000, policy.exportMaxRecords),
      maxBytes: Math.min(10485760, policy.exportMaxBytes),
      authorizationVersion: String(access.authorizationVersion),
    };
  }
  async featureGrowth(
    tx: Prisma.TransactionClient,
    spaceId: string,
    feature: SharedFeatureKey,
    ownerUserId?: string,
  ) {
    const selector = spaceId;
    if (!ownerUserId)
      spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const decision = await this.features.decide(
      {
        feature,
        currentUsage: await this.usageCount(tx, spaceId, feature, ownerUserId),
        usageOwner: ownerUserId
          ? { kind: 'PERSONAL_ACCOUNT', userId: ownerUserId }
          : {
              kind: 'SHARED_CUSTODY',
              spaceId,
              ...(selector !== spaceId ? { scopeId: selector } : {}),
            },
        growth: 1,
      },
      tx,
    );
    if (!decision.allowed)
      throw new ForbiddenException({ code: 'SHARED_FEATURE_UNAVAILABLE' });
  }
  async featureBatchGrowth(
    tx: Prisma.TransactionClient,
    spaceId: string,
    feature: SharedFeatureKey,
    count: number,
  ) {
    const selector = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    if (!Number.isSafeInteger(count) || count < 1 || count > 200)
      throw new BadRequestException();
    const current = await this.usageCount(tx, spaceId, feature);
    for (let i = 0; i < count; i++)
      if (
        !(
          await this.features.decide(
            {
              feature,
              currentUsage: current + i,
              ...(selector !== spaceId ? { batchOffset: i } : {}),
              usageOwner: {
                kind: 'SHARED_CUSTODY',
                spaceId,
                ...(selector !== spaceId ? { scopeId: selector } : {}),
              },
              growth: 1,
            },
            tx,
          )
        ).allowed
      )
        throw new ForbiddenException({ code: 'SHARED_FEATURE_UNAVAILABLE' });
  }
  async offerBatchEffect(
    tx: Prisma.TransactionClient,
    actor: RequestActor,
    spaceId: string,
    actorId: string,
    action: string,
    resourceId: string,
    auditId: string,
    usage: { feature: SharedFeatureKey; delta: number }[],
  ) {
    if (
      usage.some(
        (item) => !Number.isSafeInteger(item.delta) || item.delta < 1,
      ) ||
      usage.reduce((n, item) => n + item.delta, 0) > 200
    )
      throw new BadRequestException();
    // Preserve the existing one-unit, one-audit ledger contract. The entire batch
    // is one atomic transaction covered by the caller's signed minimum-version intent.
    let first = true;
    for (const item of usage)
      for (let i = 0; i < item.delta; i++) {
        await this.offerEffect(
          tx,
          actor,
          spaceId,
          actorId,
          action,
          resourceId,
          first ? auditId : randomUUID(),
          { actorId, feature: item.feature, delta: 1 },
        );
        first = false;
      }
    if (first)
      await this.offerEffect(
        tx,
        actor,
        spaceId,
        actorId,
        action,
        resourceId,
        auditId,
      );
  }
  private async usageCount(
    tx: Prisma.TransactionClient,
    spaceId: string,
    feature: SharedFeatureKey,
    ownerUserId?: string,
  ) {
    if (feature === 'social.group')
      return (
        await tx.$queryRaw<
          { count: number }[]
        >`SELECT count(*)::int count FROM "SharedCustody" c JOIN "ContextAccess" a ON a.id=c."primaryOwnerAccessId" JOIN "SharedActor" s ON s.id=a."actorId" WHERE c.kind='SOCIAL_GROUP' AND s."userId"=${ownerUserId ?? null}::uuid AND c.state IN ('ACTIVE','ARCHIVED') AND a.state='ACTIVE' AND s.state='ACTIVE'`
      )[0]!.count;
    if (feature === 'company.context-membership')
      return (
        await tx.$queryRaw<
          { count: number }[]
        >`SELECT count(*)::int count FROM "CompanyContextAdmission" b JOIN "ContextAccess" a ON a.id=b."accessId" AND a.generation=b.generation JOIN "ContextAccess" r ON r.id=b."rootAccessId" AND r.generation=b."rootGeneration" JOIN "SharedActor" u ON u.id=a."actorId" JOIN "Space" p ON p."ownerUserId"=u."userId" AND p.kind='PERSONAL' WHERE b."spaceId"=${spaceId}::uuid AND a.state IN ('ACTIVE','SUSPENDED') AND r.state='ACTIVE' AND r."memberRole" IS NOT NULL AND u.state='ACTIVE' AND p."accessClosedAt" IS NULL AND NOT EXISTS(SELECT 1 FROM "SharedExitWork" e WHERE e."userId"=u."userId" AND e."closedAt">=r."joinedAt")`
      )[0]!.count;
    if (feature === 'shared.custody')
      return (
        await tx.$queryRaw<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM "SharedCustody" c JOIN "ContextAccess" a ON a.id=c."primaryOwnerAccessId" JOIN "SharedActor" s ON s.id=a."actorId" WHERE s."userId"=${ownerUserId ?? null}::uuid AND c.kind IN ('PROJECT','TEAM','COMPANY','SOCIAL_GROUP') AND c.state IN ('ACTIVE','ARCHIVED') AND a.state='ACTIVE' AND s.state='ACTIVE'`
      )[0]!.count;
    if (feature === 'shared.membership') {
      let count = 0;
      for (const a of await tx.contextAccess.findMany({
        where: {
          spaceId,
          scopeId: spaceId,
          state: { in: ['ACTIVE', 'SUSPENDED'] },
          memberRole: { not: null },
        },
      })) {
        const local = await tx.sharedActor.findUniqueOrThrow({
          where: { id: a.actorId },
        });
        if (
          local.userId &&
          (await this.accountActive(tx, local.userId)) &&
          !(await this.endedByClosure(tx, local.userId, a.joinedAt))
        )
          count++;
      }
      return count;
    }
    return (
      (
        await tx.sharedUsageEntry.aggregate({
          where: { spaceId, feature },
          _sum: { delta: true },
        })
      )._sum.delta ?? 0
    );
  }
  async offerUserHints(spaceId: string, userId: string) {
    const scopeId = spaceId;
    spaceId = await this.custodySpace(scopeId);
    return this.requiredUsers(
      { userId, requestId: randomUUID(), correlationId: randomUUID() },
      [spaceId],
      [],
      [scopeId],
    );
  }
  async verifiedRecipient(tx: Prisma.TransactionClient, userId: string) {
    const identity = await this.identity.current(tx, userId);
    if (!identity?.emailVerified || !(await this.accountActive(tx, userId)))
      throw new NotFoundException();
    return identity;
  }
  /** An existing explicit Company-root admission is required; this never admits. */
  async companyRootAdmission(
    tx: Prisma.TransactionClient,
    spaceId: string,
    userId: string,
  ) {
    await this.verifiedRecipient(tx, userId);
    const root = await tx.contextAccess.findFirst({
      where: {
        spaceId,
        scopeId: spaceId,
        state: 'ACTIVE',
        memberRole: { not: null },
        SharedActor: { userId, state: 'ACTIVE' },
      },
    });
    if (!root || (await this.endedByClosure(tx, userId, root.joinedAt)))
      throw new NotFoundException();
    return root;
  }
  async currentMemberships(
    tx: Prisma.TransactionClient,
    authority: SharedAuthority,
    spaceId: string,
  ) {
    authority.require(tx, spaceId, 'task.read');
    const rows = await tx.contextAccess.findMany({
      where: {
        spaceId: authority.space(tx, spaceId),
        scopeId: authority.scope(tx, spaceId),
        state: { in: ['ACTIVE', 'SUSPENDED'] },
        memberRole: { not: null },
      },
      orderBy: { id: 'asc' },
    });
    const result = [];
    for (const row of rows) {
      const actor = await tx.sharedActor.findUniqueOrThrow({
        where: { id: row.actorId },
      });
      if (
        actor.state === 'ACTIVE' &&
        actor.userId &&
        (await this.accountActive(tx, actor.userId)) &&
        !(await this.endedByClosure(tx, actor.userId, row.joinedAt))
      )
        result.push(row);
    }
    return result;
  }
  async readableContextHints(
    actor: RequestActor,
    kind: 'PROJECT' | 'TEAM' | 'COMPANY' | 'SOCIAL_GROUP' = 'PROJECT',
    bound?: {
      limit: number;
      contextId?: string | undefined;
      workspaceId?: string | undefined;
    },
  ) {
    this.enabled();
    if (!actor.sessionId) throw new ForbiddenException();
    await this.control.records();
    return this.transaction([actor.userId], [], actor, async (tx) => {
      if (!(await this.accountActive(tx, actor.userId)))
        throw new ForbiddenException();
      const userId = actor.userId;
      const rows = await tx.$queryRaw<
        {
          id: string;
          spaceId: string;
          version: string;
          generation: number;
          actorId: string;
          accessId: string;
          role: string;
        }[]
      >`SELECT s.id,s."spaceId",c."authorizationVersion"::text AS version,a.generation,a."actorId",a.id AS "accessId",CASE WHEN a.id=COALESCE(d."primaryOwnerAccessId",c."primaryOwnerAccessId") THEN 'OWNER' ELSE a."memberRole" END AS role FROM "AccessScope" s
      JOIN "SharedCustody" c ON c."spaceId"=s."spaceId"
      LEFT JOIN "DomainScopeCustody" d ON d."spaceId"=s."spaceId" AND d."scopeId"=s.id
      JOIN "ContextAccess" a ON a."spaceId"=s."spaceId" AND a."scopeId"=s.id
      JOIN "SharedActor" u ON u.id=a."actorId"
      JOIN "ContextCapabilityPolicy" p ON p."spaceId"=s."spaceId" AND p."scopeId"=s.id AND p.version=s."currentPolicyVersion"
      JOIN "ContextAccess" owner ON owner.id=COALESCE(d."primaryOwnerAccessId",c."primaryOwnerAccessId")
      JOIN "SharedActor" custodian ON custodian.id=owner."actorId"
      JOIN "Space" account ON account."ownerUserId"=custodian."userId" AND account.kind='PERSONAL'
      JOIN "Space" ownaccount ON ownaccount."ownerUserId"=u."userId" AND ownaccount.kind='PERSONAL'
      WHERE ((c.kind=${kind} AND s.kind='ROOT') OR (c.kind='COMPANY' AND d.state IN ('ACTIVE','ARCHIVED') AND ((${kind}='PROJECT' AND d."projectId" IS NOT NULL) OR (${kind}='TEAM' AND d."teamId" IS NOT NULL)))) AND u."userId"=${userId}::uuid AND u.state='ACTIVE' AND a.state='ACTIVE' AND a."memberRole" IS NOT NULL
      AND c.state IN ('ACTIVE','ARCHIVED') AND s.state IN ('ACTIVE','ARCHIVED') AND account."accessClosedAt" IS NULL AND ownaccount."accessClosedAt" IS NULL
      AND (c.kind<>'COMPANY' OR s.id=c."spaceId" OR EXISTS(SELECT 1 FROM "CompanyContextAdmission" binding JOIN "ContextAccess" root ON root.id=binding."rootAccessId" AND root.generation=binding."rootGeneration" WHERE binding."accessId"=a.id AND binding.generation=a.generation AND root."spaceId"=c."spaceId" AND root."scopeId"=c."spaceId" AND root."actorId"=a."actorId" AND root.state='ACTIVE' AND root."memberRole" IS NOT NULL))
      AND (p."roleDefaults" -> (CASE WHEN a.id=COALESCE(d."primaryOwnerAccessId",c."primaryOwnerAccessId") THEN 'OWNER' ELSE a."memberRole" END)) ? 'task.read' AND (${bound?.contextId ?? null}::uuid IS NULL OR s.id=${bound?.contextId ?? null}::uuid) AND (${bound?.workspaceId ?? null}::uuid IS NULL OR s."spaceId"=${bound?.workspaceId ?? null}::uuid) ORDER BY s.id LIMIT ${bound?.limit ?? 2147483647}`;
      return {
        ids: rows.map((r) => r.id),
        members: rows,
        stamp: hash(JSON.stringify(rows)),
      };
    });
  }
  async aggregationLineage(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    scopes: { spaceId: string; scopeId: string }[],
  ) {
    for (const s of scopes)
      a.require(tx, s.spaceId, 'task.read', undefined, s.scopeId);
    if (!scopes.length)
      return new Map<
        string,
        { parentContextId: string; companyId: string; teamId: string | null }
      >();
    const rows = await tx.domainScopeCustody.findMany({
      where: { OR: scopes },
      take: 101,
    });
    const parents = await tx.domainScopeCustody.findMany({
      where: { scopeId: { in: rows.map((r) => r.parentScopeId) } },
      select: { scopeId: true, teamId: true },
      take: 101,
    });
    const teams = new Map(parents.map((r) => [r.scopeId, r.teamId]));
    return new Map(
      rows.map((r) => [
        r.scopeId,
        {
          parentContextId: r.parentScopeId,
          companyId: r.spaceId,
          teamId: r.teamId ?? teams.get(r.parentScopeId) ?? null,
        },
      ]),
    );
  }
  cursorPosition(
    context: string,
    stamp: string,
    userId: string,
    token?: string,
  ) {
    if (token === undefined) return undefined;
    let value: {
      context: string;
      stamp: string;
      userId: string;
      after: string;
    };
    try {
      value = z
        .strictObject({
          context: z.string().max(100),
          stamp: z.string().regex(/^[a-f0-9]{64}$/),
          userId: z.uuid(),
          after: z.uuid(),
        })
        .parse(this.control.verifyCursor(token));
    } catch {
      throw new BadRequestException({ code: 'INVALID_CURSOR' });
    }
    if (value.context !== context || value.userId !== userId)
      throw new BadRequestException({ code: 'INVALID_CURSOR' });
    if (value.stamp !== stamp)
      throw new ConflictException({ code: 'CURSOR_AUTHORITY_CHANGED' });
    return value.after;
  }
  cursorPage<T>(
    context: string,
    stamp: string,
    userId: string,
    page: { items: T[]; nextCursor: string | null },
  ) {
    return {
      ...page,
      nextCursor: page.nextCursor
        ? this.control.signCursor({
            context,
            stamp,
            userId,
            after: page.nextCursor,
          })
        : null,
    };
  }
  opaquePosition(
    context: string,
    stamp: string,
    userId: string,
    token?: string,
  ) {
    if (token === undefined) return undefined;
    let value: {
      kind: 'OPAQUE';
      context: string;
      stamp: string;
      userId: string;
      position: string;
    };
    try {
      value = z
        .strictObject({
          kind: z.literal('OPAQUE'),
          context: z.string().max(200),
          stamp: z.string().regex(/^[a-f0-9]{64}$/),
          userId: z.uuid(),
          position: z.string().max(6000),
        })
        .parse(this.control.verifyCursor(token));
    } catch {
      throw new BadRequestException({ code: 'INVALID_CURSOR' });
    }
    if (value.context !== context || value.userId !== userId)
      throw new BadRequestException({ code: 'INVALID_CURSOR' });
    if (value.stamp !== stamp)
      throw new ConflictException({ code: 'CURSOR_AUTHORITY_CHANGED' });
    return value.position;
  }
  opaqueCursor(
    context: string,
    stamp: string,
    userId: string,
    position: string | null,
  ) {
    return position === null
      ? null
      : this.control.signCursor({
          kind: 'OPAQUE',
          context,
          stamp,
          userId,
          position,
        });
  }
  scopeCursor(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    r: SharedRequest,
    kind: string,
  ) {
    const access = a.require(
      tx,
      r.spaceId,
      r.capability,
      r.resource,
      r.scopeId,
    );
    return {
      context: r.scopeId + ':' + kind,
      stamp: hash(
        JSON.stringify({
          actor: access.actorId,
          generation: access.generation,
          version: String(access.authorizationVersion),
          role: access.role,
          capability: r.capability,
        }),
      ),
    };
  }
  async creatorIs(
    tx: Prisma.TransactionClient,
    actorId: string,
    userId: string,
  ) {
    return (
      (await tx.sharedActor.findUnique({ where: { id: actorId } }))?.userId ===
      userId
    );
  }
  async memberUserHint(spaceId: string, accessId: string) {
    return this.memberUserInTransaction(this.db.client, spaceId, accessId);
  }
  async memberUserInTransaction(
    tx: Prisma.TransactionClient,
    spaceId: string,
    accessId: string,
  ) {
    const scopeId = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const access = await tx.contextAccess.findFirst({
      where: { id: accessId, spaceId, scopeId },
    });
    if (!access) return null;
    const user = (
      await tx.sharedActor.findUnique({ where: { id: access.actorId } })
    )?.userId;
    if (user) return user;
    const alias = await tx.domainScopeAdmissionAlias.findUnique({
      where: {
        scopeId_historicalAccessId_historicalGeneration: {
          scopeId,
          historicalAccessId: access.id,
          historicalGeneration: access.generation,
        },
      },
    });
    if (!alias || alias.spaceId !== spaceId) return null;
    const destination = await tx.contextAccess.findUnique({
      where: { id: alias.destinationAccessId },
    });
    if (
      !destination ||
      destination.generation !== alias.destinationGeneration ||
      destination.spaceId !== spaceId ||
      destination.scopeId !== scopeId
    )
      return null;
    return (
      (await tx.sharedActor.findUnique({ where: { id: destination.actorId } }))
        ?.userId ?? null
    );
  }
  /** Read-only current membership visibility; never issues mutation authority. */
  async visibleWorkMember(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
    id: string,
    generation: number,
  ) {
    a.require(tx, spaceId, 'task.read');
    const mapped = await this.historicalMember(tx, a, spaceId, {
      accessId: id,
      generation,
    });
    id = mapped.accessId;
    generation = mapped.generation;
    const user = await this.memberUserInTransaction(tx, spaceId, id);
    try {
      await this.toolParticipant(tx, spaceId, id, generation, user, [
        'task.read',
      ]);
      return true;
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof ConflictException
      )
        return false;
      throw error;
    }
  }
  async resourceLockHints(actor: RequestActor, requests: SharedRequest[]) {
    return this.grantIssuerHints(actor.userId, requests);
  }
  async toolParticipant(
    tx: Prisma.TransactionClient,
    spaceId: string,
    accessId: string,
    generation: number,
    lockedUser: string | null,
    capabilities: SharedRequest['capability'][],
  ) {
    const scopeId = spaceId;
    await this.eligibleMember(tx, spaceId, accessId, lockedUser);
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const access = await tx.contextAccess.findUniqueOrThrow({
      where: { id: accessId },
    });
    if (access.generation !== generation) throw new ConflictException();
    const custody = await tx.sharedCustody.findUniqueOrThrow({
        where: { spaceId },
      }),
      scope = await tx.accessScope.findUniqueOrThrow({
        where: { id: scopeId },
      });
    const policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
      where: {
        spaceId_scopeId_version: {
          spaceId,
          scopeId,
          version: scope.currentPolicyVersion,
        },
      },
    });
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId },
    });
    const role =
      access.id ===
      (child?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId)
        ? 'OWNER'
        : (access.memberRole as MemberRole);
    if (
      capabilities.some(
        (cap) => !permits(role, cap, policy.roleDefaults as RoleDefaults),
      )
    )
      throw new ForbiddenException();
    return {
      accessId: access.id,
      generation: access.generation,
      actorId: access.actorId,
    };
  }
  async eligibleMember(
    tx: Prisma.TransactionClient,
    spaceId: string,
    accessId: string,
    lockedUser: string | null,
  ) {
    const scopeId = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const a = await tx.contextAccess.findFirst({
      where: {
        id: accessId,
        spaceId,
        scopeId,
        state: 'ACTIVE',
        memberRole: { not: null },
      },
    });
    const actor =
      a && (await tx.sharedActor.findUnique({ where: { id: a.actorId } }));
    if (
      !a ||
      !actor?.userId ||
      actor.userId !== lockedUser ||
      actor.state !== 'ACTIVE' ||
      !(await this.accountActive(tx, actor.userId)) ||
      (await this.endedByClosure(tx, actor.userId, a.joinedAt)) ||
      !(await this.identity.current(tx, actor.userId))?.emailVerified
    )
      throw new NotFoundException();
    if (scopeId !== spaceId) {
      const root = await tx.contextAccess.findUnique({
        where: {
          spaceId_scopeId_actorId: {
            spaceId,
            scopeId: spaceId,
            actorId: a.actorId,
          },
        },
      });
      const binding = await tx.companyContextAdmission.findUnique({
        where: {
          accessId_generation: { accessId: a.id, generation: a.generation },
        },
      });
      if (
        !root ||
        root.state !== 'ACTIVE' ||
        !root.memberRole ||
        !binding ||
        binding.rootAccessId !== root.id ||
        binding.rootGeneration !== root.generation ||
        (await this.endedByClosure(tx, actor.userId, root.joinedAt))
      )
        throw new NotFoundException();
    }
    return { id: a.id, generation: a.generation };
  }
  async assignmentRecipient(
    tx: Prisma.TransactionClient,
    spaceId: string,
    accessId: string,
    generation: number,
    lockedUser: string | null,
  ) {
    await this.eligibleMember(tx, spaceId, accessId, lockedUser);
    const scopeId = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const access = await tx.contextAccess.findUniqueOrThrow({
      where: { id: accessId },
    });
    if (access.generation !== generation) throw new ConflictException();
    const custody = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId },
    });
    const scope = await tx.accessScope.findUniqueOrThrow({
      where: { id: scopeId },
    });
    const policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
      where: {
        spaceId_scopeId_version: {
          spaceId,
          scopeId,
          version: scope.currentPolicyVersion,
        },
      },
    });
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId },
    });
    const role =
      access.id ===
      (child?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId)
        ? 'OWNER'
        : (access.memberRole as MemberRole);
    const defaults = policy.roleDefaults as RoleDefaults;
    if (
      !permits(role, 'task.read', defaults) ||
      !permits(role, 'assignment.accept', defaults) ||
      !permits(role, 'assignment.decline', defaults)
    )
      throw new ForbiddenException();
    return {
      accessId: access.id,
      generation: access.generation,
      actorId: access.actorId,
    };
  }
  async localActor(
    tx: Prisma.TransactionClient,
    spaceId: string,
    accessId: string,
  ) {
    const scopeId = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    return (
      (
        await tx.contextAccess.findFirst({
          where: { id: accessId, spaceId, scopeId },
        })
      )?.actorId ?? null
    );
  }
  private async assignmentDefaults(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    const access = a.require(tx, spaceId, 'task.read');
    const scope = await tx.accessScope.findUniqueOrThrow({
      where: { id: access.scopeId },
    });
    const policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
      where: {
        spaceId_scopeId_version: {
          spaceId: access.spaceId,
          scopeId: access.scopeId,
          version: scope.currentPolicyVersion,
        },
      },
    });
    return {
      access,
      version: scope.currentPolicyVersion,
      defaults: policy.roleDefaults as RoleDefaults,
    };
  }
  async assignmentManager(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    const p = await this.assignmentDefaults(tx, a, spaceId);
    return permits(p.access.role, 'assignment.assign', p.defaults);
  }
  async assignmentPolicy(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    const p = await this.assignmentDefaults(tx, a, spaceId);
    return {
      mode: 'EXPLICIT_CONSENT' as const,
      automaticAcceptance: false as const,
      policyVersion: p.version,
    };
  }
  async workHints(
    actor: RequestActor,
    includeGoals = false,
    bound?: {
      limit: number;
      contextId?: string | undefined;
      workspaceId?: string | undefined;
    },
  ) {
    const full = await this.readableContextHints(actor, 'PROJECT', bound);
    let resources = includeGoals
      ? await this.transaction(
          [actor.userId],
          [],
          actor,
          (tx) => tx.$queryRaw<
            {
              spaceId: string;
              scopeId: string;
              id: string;
              grantId: string;
              generation: number;
              version: string;
              expiresAt: Date;
            }[]
          >`
      SELECT g."spaceId",g."scopeId",t."goalId" AS id,g.id AS "grantId",a.generation,c."authorizationVersion"::text AS version,g."expiresAt"
      FROM "GoalGrant" t JOIN "ResourceGrant" g ON g.id=t."grantId"
      JOIN "ContextAccess" a ON a.id=g."granteeAccessId" JOIN "SharedActor" u ON u.id=a."actorId"
      JOIN "SharedCustody" c ON c."spaceId"=g."spaceId" JOIN "AccessScope" s ON s.id=g."scopeId"
      WHERE u."userId"=${actor.userId}::uuid AND u.state='ACTIVE' AND a.state='ACTIVE' AND a.generation=g."granteeGeneration"
      AND g."revokedAt" IS NULL AND g."expiresAt">clock_timestamp() AND c.state IN ('ACTIVE','ARCHIVED') AND s.state IN ('ACTIVE','ARCHIVED')
      AND (${bound?.contextId ?? null}::uuid IS NULL OR g."scopeId"=${bound?.contextId ?? null}::uuid) AND (${bound?.workspaceId ?? null}::uuid IS NULL OR g."spaceId"=${bound?.workspaceId ?? null}::uuid) ORDER BY g.id LIMIT ${bound ? 2001 : 2147483647}`,
        )
      : [];
    const candidates = resources;
    resources = [];
    for (const r of candidates) {
      if (full.ids.includes(r.scopeId)) continue;
      const request: SharedRequest = {
        spaceId: r.spaceId,
        scopeId: r.scopeId,
        capability: 'task.read',
        resource: { kind: 'GOAL', id: r.id },
        allowArchived: true,
      };
      try {
        await this.run(
          actor,
          { userIds: [], spaceIds: [r.spaceId] },
          [request],
          async () => undefined,
        );
        resources.push(r);
      } catch (error) {
        if (bound) throw error;
        if (
          !(error instanceof NotFoundException) &&
          !(error instanceof ForbiddenException)
        )
          throw error;
      }
    }
    const requests: SharedRequest[] = full.members.map((m) => ({
      spaceId: m.spaceId,
      scopeId: m.id,
      capability: 'task.read',
      allowArchived: true,
    }));
    for (const r of resources)
      if (!full.ids.includes(r.scopeId))
        requests.push({
          spaceId: r.spaceId,
          scopeId: r.scopeId,
          capability: 'task.read',
          resource: { kind: 'GOAL', id: r.id },
          allowArchived: true,
        });
    return {
      ...full,
      resources,
      requests,
      spaceIds: [...new Set(requests.map((r) => r.spaceId))],
      stamp: hash(JSON.stringify({ full: full.stamp, resources })),
    };
  }
  async personalWork<T>(
    actor: RequestActor,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    this.enabled();
    if (!actor.sessionId) throw new ForbiddenException();
    return this.transaction([actor.userId], [], actor, async (tx) => {
      if (!(await this.accountActive(tx, actor.userId)))
        throw new NotFoundException();
      return work(tx);
    });
  }
  /** Current identity check for an already scoped personal transaction, including replay. */
  async identityPresent(tx: Prisma.TransactionClient, userId: string) {
    return !!(await this.identity.current(tx, userId));
  }
  async personalIdentity(tx: Prisma.TransactionClient, actor: RequestActor) {
    if (!actor.sessionId) throw new ForbiddenException();
    await this.accounts(tx, [actor.userId]);
    await this.identity.lock(tx, [actor.userId]);
    await this.identity.require(tx, actor);
    if (!(await this.accountActive(tx, actor.userId)))
      throw new NotFoundException();
  }
  private async offerControl(
    tx: Prisma.TransactionClient,
    spaceId: string,
    version: bigint,
  ) {
    await this.verifyRestoreFloor(tx);
    const view = await this.controlView(tx);
    const records = view.records.filter((r) => r.spaceId === spaceId);
    const terminal = new Set(
      records.filter((r) => r.outcome !== 'INTENT').map((r) => r.id),
    );
    for (const record of records.filter(
      (r) => r.outcome === 'INTENT' && !terminal.has(r.id),
    )) {
      const committed = await tx.sharedOutboxEvent.findUnique({
        where: { auditId: record.id },
        include: { SharedAuditEvent: true },
      });
      const lifecycle = await tx.sharedLifecycleEffect.findUnique({
        where: { id: record.id },
      });
      if (
        (committed?.spaceId === spaceId &&
          committed.authorizationVersion === BigInt(record.version) &&
          committed.action === record.action &&
          committed.SharedAuditEvent.action === record.action &&
          committed.SharedAuditEvent.resourceId === record.resourceId) ||
        ((lifecycle?.custodyId === spaceId || lifecycle?.spaceId === spaceId) &&
          lifecycle.authorizationVersion === BigInt(record.version) &&
          lifecycle.action === record.action &&
          lifecycle.jobId === record.resourceId)
      ) {
        const outcome = {
          ...record,
          outcome: 'COMMITTED' as const,
          at: new Date().toISOString(),
        };
        await this.control.append(outcome);
        view.records.push(outcome);
      }
    }
    // Missing atomic evidence never authorizes automatic abort of an unresolved intent.
    try {
      await this.control.assertCurrent(spaceId, version, view.records);
    } catch (error) {
      if (error instanceof ForbiddenException) throw new NotFoundException();
      throw error;
    }
  }
  private async requiredUsers(
    actor: RequestActor,
    spaceIds: string[],
    additional: string[],
    scopeIds: string[] = spaceIds,
  ) {
    const custodians = await this.db.client.sharedCustody.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { primaryOwnerAccessId: true },
    });
    const children = await this.db.client.domainScopeCustody.findMany({
      where: { scopeId: { in: scopeIds } },
      select: { primaryOwnerAccessId: true },
    });
    const accesses = await this.db.client.contextAccess.findMany({
      where: {
        id: {
          in: [
            ...children.flatMap((c) =>
              c.primaryOwnerAccessId ? [c.primaryOwnerAccessId] : [],
            ),
            ...custodians.flatMap((c) =>
              c.primaryOwnerAccessId ? [c.primaryOwnerAccessId] : [],
            ),
          ],
        },
      },
      select: { actorId: true },
    });
    const owners = await this.db.client.sharedActor.findMany({
      where: { id: { in: accesses.map((a) => a.actorId) } },
      select: { userId: true },
    });
    return [
      ...new Set([
        actor.userId,
        ...additional,
        ...owners.flatMap((a) => (a.userId ? [a.userId] : [])),
      ]),
    ].sort();
  }
  private async matchingGrants(
    tx: Prisma.TransactionClient,
    userId: string,
    request: SharedRequest,
  ) {
    const target = request.resource;
    if (!target) return [];
    return tx.$queryRaw<
      {
        id: string;
        capabilities: string[];
        issuerAccessId: string;
        issuerGeneration: number;
        granteeGeneration: number;
        expiresAt: Date;
        revokedAt: Date | null;
      }[]
    >`
      SELECT g.id,g.capabilities,g."issuerAccessId",g."issuerGeneration",g."granteeGeneration",g."expiresAt",g."revokedAt"
      FROM "ResourceGrant" g JOIN "ContextAccess" a ON a.id=g."granteeAccessId"
      JOIN "SharedActor" s ON s.id=a."actorId"
      WHERE g."spaceId"=${request.spaceId}::uuid AND g."scopeId"=${request.scopeId}::uuid AND s."userId"=${userId}::uuid
      AND g."revokedAt" IS NULL AND g."expiresAt">clock_timestamp() AND a.generation=g."granteeGeneration" AND a.state='ACTIVE'
      AND (( ${target.kind}='PROJECT' AND EXISTS(SELECT 1 FROM "ProjectGrant" t WHERE t."grantId"=g.id AND t."projectId"=${target.id}::uuid))
        OR (${target.kind}='TASK' AND EXISTS(SELECT 1 FROM "TaskGrant" t WHERE t."grantId"=g.id AND t."taskId"=${target.id}::uuid))
        OR (${target.kind}='GOAL' AND EXISTS(SELECT 1 FROM "GoalGrant" t WHERE t."grantId"=g.id AND t."goalId"=${target.id}::uuid)))`;
  }
  private async grantIssuerHints(userId: string, requests: SharedRequest[]) {
    const users: string[] = [];
    for (const request of requests.filter((r) => r.resource))
      for (const grant of await this.matchingGrants(
        this.db.client,
        userId,
        request,
      )) {
        const issuer = await this.db.client.contextAccess.findUnique({
          where: { id: grant.issuerAccessId },
        });
        const actor =
          issuer &&
          (await this.db.client.sharedActor.findUnique({
            where: { id: issuer.actorId },
          }));
        if (actor?.userId) users.push(actor.userId);
      }
    return users;
  }
  private async grantPermits(
    tx: Prisma.TransactionClient,
    userId: string,
    access: ContextAccess,
    request: SharedRequest,
    policy: RoleDefaults,
    locked: string[],
  ) {
    const needed =
      request.capability === 'comment.create'
        ? 'comment'
        : request.capability === 'file.read'
          ? 'file.read'
          : request.capability === 'task.read'
            ? 'read'
            : request.capability === 'task.update' ||
                request.capability === 'goal.manage'
              ? 'update'
              : request.capability === 'task.complete'
                ? 'complete'
                : null;
    if (!needed) return false;
    const now = (
      await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
    )[0]!.now;
    const custody = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId: request.spaceId },
    });
    const child = await tx.domainScopeCustody.findUnique({
      where: { scopeId: request.scopeId },
    });
    for (const grant of await this.matchingGrants(tx, userId, request)) {
      if (
        grant.revokedAt ||
        grant.expiresAt <= now ||
        grant.granteeGeneration !== access.generation ||
        !grant.capabilities.includes(needed)
      )
        continue;
      const issuer = await tx.contextAccess.findUnique({
        where: { id: grant.issuerAccessId },
      });
      const local =
        issuer &&
        (await tx.sharedActor.findUnique({ where: { id: issuer.actorId } }));
      if (
        !issuer ||
        issuer.state !== 'ACTIVE' ||
        !issuer.memberRole ||
        issuer.generation !== grant.issuerGeneration ||
        !local?.userId ||
        local.state !== 'ACTIVE'
      )
        continue;
      if (!locked.includes(local.userId))
        throw new ConflictException({ code: 'GRANT_ISSUER_CHANGED_RESTART' });
      if (
        !(await this.accountActive(tx, local.userId)) ||
        (await this.endedByClosure(tx, local.userId, issuer.joinedAt)) ||
        !(await this.identity.current(tx, local.userId))?.emailVerified
      )
        continue;
      try {
        await this.toolParticipant(
          tx,
          request.scopeId,
          issuer.id,
          issuer.generation,
          local.userId,
          [],
        );
      } catch (error) {
        if (
          error instanceof NotFoundException ||
          error instanceof ForbiddenException ||
          error instanceof ConflictException
        )
          continue;
        throw error;
      }
      const role =
        issuer.id ===
        (child?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId)
          ? 'OWNER'
          : (issuer.memberRole as MemberRole);
      if (!permits(role, 'membership.member', policy)) continue;
      if (
        grant.capabilities.every((cap) => {
          if (request.resource!.kind === 'PROJECT')
            return (
              ['read', 'comment', 'file.read'].includes(cap) &&
              permits(
                role,
                cap === 'read'
                  ? 'task.read'
                  : cap === 'comment'
                    ? 'comment.create'
                    : 'file.read',
                policy,
              )
            );
          const action =
            cap === 'comment'
              ? 'comment.create'
              : cap === 'file.read'
                ? 'file.read'
                : cap === 'read'
                  ? 'task.read'
                  : request.resource!.kind === 'GOAL' && cap === 'update'
                    ? 'goal.manage'
                    : cap === 'update'
                      ? 'task.update'
                      : cap === 'complete'
                        ? 'task.complete'
                        : null;
          return action !== null && permits(role, action, policy);
        })
      )
        return true;
    }
    return false;
  }
  /** Verified recipient transaction; this factory grants NO resource or membership authority. */
  async participate<T>(
    actor: RequestActor,
    spaceId: string,
    additionalUsers: string[],
    work: (
      tx: Prisma.TransactionClient,
      now: Date,
      lockedUsers: string[],
    ) => Promise<T>,
    onRetry?: () => Promise<void>,
    allowArchived = false,
  ) {
    this.enabled();
    uuid.parse(spaceId);
    const selector = spaceId;
    spaceId = await this.custodySpace(selector);
    if (!actor.sessionId) throw new ForbiddenException();
    const users = await this.requiredUsers(actor, [spaceId], additionalUsers, [
      selector,
    ]);
    for (const id of [...users, actor.sessionId]) uuid.parse(id);
    return this.transaction(
      users,
      [spaceId],
      actor,
      async (tx) => {
        if (!(await this.accountActive(tx, actor.userId)))
          throw new ForbiddenException({ code: 'ACCOUNT_CLOSED' });
        const custody = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        const scope = await tx.accessScope.findUnique({
          where: { id: spaceId },
        });
        const communication = ['CONVERSATION', 'MEETING'].includes(
          custody.kind,
        );
        if (
          !(
            custody.state === 'ACTIVE' ||
            (allowArchived && custody.state === 'ARCHIVED') ||
            (communication && custody.state === 'OWNER_EXIT_FROZEN')
          ) ||
          !(
            scope?.state === 'ACTIVE' ||
            (allowArchived && scope?.state === 'ARCHIVED')
          )
        )
          throw new NotFoundException();
        const primary =
          custody.primaryOwnerAccessId &&
          (await tx.contextAccess.findUnique({
            where: { id: custody.primaryOwnerAccessId },
          }));
        const owner = primary
          ? await tx.sharedActor.findUnique({ where: { id: primary.actorId } })
          : null;
        if (
          !communication &&
          (!owner?.userId ||
            !primary ||
            !(await this.accountActive(tx, owner.userId, true)) ||
            (await this.endedByClosure(tx, owner.userId, primary.joinedAt)))
        )
          throw new NotFoundException();
        if (owner?.userId && !users.includes(owner.userId))
          throw new ConflictException({ code: 'CUSTODIAN_CHANGED_RESTART' });
        const retention = await tx.sharedRetentionPolicy.findUnique({
          where: { version: custody.retentionPolicyVersion },
        });
        if (
          !retention ||
          !SharedRetentionSchema.safeParse(retention.configuration).success
        )
          throw new NotFoundException();
        await this.offerControl(tx, spaceId, custody.authorizationVersion);
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
        )[0]!.now;
        return work(tx, now, users);
      },
      onRetry,
    );
  }
  async participantAuthority(
    tx: Prisma.TransactionClient,
    actor: RequestActor,
    userId: string,
    request: SharedRequest,
    lockedUsers: string[],
  ) {
    const identity = await this.identity.current(tx, userId);
    if (
      !lockedUsers.includes(userId) ||
      !identity?.emailVerified ||
      !(await this.accountActive(tx, userId))
    )
      throw new NotFoundException();
    return this.authorize(tx, { ...actor, userId }, request, lockedUsers);
  }
  async custodian(tx: Prisma.TransactionClient, spaceId: string) {
    const c = await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId } });
    const seat = c.primaryOwnerAccessId
      ? await tx.contextAccess.findUnique({
          where: { id: c.primaryOwnerAccessId },
        })
      : null;
    const local = seat
      ? await tx.sharedActor.findUnique({ where: { id: seat.actorId } })
      : null;
    if (!seat || !local?.userId) throw new NotFoundException();
    return {
      userId: local.userId,
      accessId: seat.id,
      generation: seat.generation,
    };
  }
  async relationshipEpoch(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    return (
      (await this.restoreGeneration(tx, a, spaceId)) +
      (await tx.ownerHandover.count({ where: { spaceId, state: 'ACCEPTED' } }))
    );
  }
  async restoreGeneration(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    spaceId: string,
  ) {
    a.require(tx, spaceId, 'task.read');
    return (await tx.accessScope.findUniqueOrThrow({ where: { id: spaceId } }))
      .restoreGeneration;
  }
  /** Opaque access audit only: no resource bodies, content-derived values or authority change. */
  async recordAccess(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    actor: RequestActor,
    spaceId: string,
    resourceId: string,
    action: string,
  ) {
    const access = a.require(tx, spaceId, 'task.read');
    return tx.sharedAuditEvent.create({
      data: {
        id: randomUUID(),
        spaceId: access.spaceId,
        actorId: access.actorId,
        resourceId,
        action,
        requestId: actor.requestId,
        scopeId: access.scopeId,
      },
    });
  }
  /** Spaces-owned offer effect, after the caller's transaction-local proof/delegation checks. */
  async offerEffect(
    tx: Prisma.TransactionClient,
    actor: RequestActor,
    spaceId: string,
    actorId: string,
    action: string,
    resourceId: string,
    auditId: string,
    usage?: { actorId: string; feature: string; delta: number },
    details?: Prisma.InputJsonValue,
  ) {
    const scopeId = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, spaceId);
    const custody = await tx.sharedCustody.findUniqueOrThrow({
      where: { spaceId },
    });
    return this.effects(
      tx,
      actor,
      {
        spaceId,
        scopeId,
        actorId,
        accessId: '',
        generation: 0,
        role: 'MEMBER',
        authorizationVersion: custody.authorizationVersion,
        capability: 'membership.leave',
      },
      action,
      resourceId,
      auditId,
      usage,
      details,
    );
  }
  /** Short bounded maintenance effects share custody fencing; callers implement only restrictive transitions. */
  async offerMaintenance<T>(
    spaceId: string,
    userIds: string[],
    work: (tx: Prisma.TransactionClient, now: Date) => Promise<T>,
    onRetry?: () => Promise<void>,
  ) {
    this.enabled();
    spaceId = await this.custodySpace(spaceId);
    return this.transaction(
      [...new Set(userIds)].sort(),
      [spaceId],
      null,
      async (tx) => {
        const custody = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        await this.offerControl(tx, spaceId, custody.authorizationVersion);
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
        )[0]!.now;
        return work(tx, now);
      },
      onRetry,
    );
  }
  async lifecycleParticipant<T>(
    actor: RequestActor,
    spaceId: string,
    additionalUsers: string[],
    work: (
      tx: Prisma.TransactionClient,
      now: Date,
      locked: string[],
    ) => Promise<T>,
    onRetry?: () => Promise<void>,
    kind:
      | 'PROJECT'
      | 'TEAM'
      | 'COMPANY'
      | 'CONVERSATION'
      | 'MEETING'
      | 'SOCIAL_GROUP' = 'PROJECT',
    readOnly = false,
  ) {
    this.enabled();
    if (!actor.sessionId) throw new ForbiddenException();
    const selector = spaceId;
    spaceId = await this.custodySpace(selector);
    const users = await this.requiredUsers(actor, [spaceId], additionalUsers, [
      selector,
    ]);
    return this.transaction(
      users,
      [spaceId],
      actor,
      async (tx) => {
        if (!(await this.accountActive(tx, actor.userId)))
          throw new NotFoundException();
        const custody = await this.lifecycleCustody(tx, selector),
          seat = custody.primaryOwnerAccessId
            ? await tx.contextAccess.findUnique({
                where: { id: custody.primaryOwnerAccessId },
              })
            : null;
        const local = seat
          ? await tx.sharedActor.findUnique({ where: { id: seat.actorId } })
          : null;
        if (
          custody.kind !== kind ||
          !local ||
          local.state !== 'ACTIVE' ||
          local.userId !== actor.userId
        )
          throw new NotFoundException();
        const parent = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        if (selector !== spaceId) {
          if (
            parent.kind !== 'COMPANY' ||
            !['ACTIVE', ...(readOnly ? ['ARCHIVED'] : [])].includes(
              parent.state,
            )
          )
            throw new NotFoundException();
          await this.companyRootAdmission(tx, spaceId, actor.userId);
        }
        await this.offerControl(tx, spaceId, parent.authorizationVersion);
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
        )[0]!.now;
        return work(tx, now, users);
      },
      onRetry,
    );
  }
  async auditFileRead(
    tx: Prisma.TransactionClient,
    a: SharedAuthority,
    actor: RequestActor,
    spaceId: string,
    parent: NonNullable<SharedRequest['resource']>,
    fileId: string,
  ) {
    const proof = a.require(tx, spaceId, 'file.read', parent);
    await tx.sharedAuditEvent.create({
      data: {
        id: randomUUID(),
        spaceId: proof.spaceId,
        scopeId: proof.scopeId,
        actorId: proof.actorId,
        action: 'file.download',
        resourceId: fileId,
        requestId: actor.requestId,
      },
    });
  }
  async lifecycleMembers(tx: Prisma.TransactionClient, spaceId: string) {
    return (await this.lifecycleMemberRows(tx, spaceId)).length;
  }
  /** Invoked by the independent domain owner after ending its effective member.
   * Technical custody seats cannot outlive that domain admission. */
  async endCommunicationSeat(
    tx: Prisma.TransactionClient,
    spaceId: string,
    actorId: string,
    now: Date,
  ) {
    const c = await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId } });
    if (!['CONVERSATION', 'MEETING'].includes(c.kind))
      throw new NotFoundException();
    const seat = await tx.contextAccess.findUnique({
      where: {
        spaceId_scopeId_actorId: { spaceId, scopeId: spaceId, actorId },
      },
    });
    if (seat && ['ACTIVE', 'SUSPENDED'].includes(seat.state)) {
      await tx.contextAccess.update({
        where: { id: seat.id },
        data: { state: 'LEFT', endedAt: now, revision: { increment: 1 } },
      });
      await tx.contextAccessInterval.updateMany({
        where: {
          accessId: seat.id,
          generation: seat.generation,
          endedAt: null,
        },
        data: { endedAt: now },
      });
    }
    const remaining = await this.lifecycleMembers(tx, spaceId);
    const frozen =
      remaining > 0 &&
      seat?.id === c.primaryOwnerAccessId &&
      c.state === 'ACTIVE';
    if (
      (remaining !== 0 && !frozen) ||
      !['ACTIVE', 'ARCHIVED', 'OWNER_EXIT_FROZEN'].includes(c.state)
    )
      return;
    if (!frozen) {
      const effective = (
        await tx.$queryRaw<
          { at: Date | null }[]
        >`SELECT max(greatest(coalesce(a."endedAt",a."joinedAt"),CASE WHEN e."closedAt">=a."joinedAt" THEN e."closedAt" ELSE a."joinedAt" END)) at FROM "ContextAccess" a JOIN "SharedActor" u ON u.id=a."actorId" LEFT JOIN "SharedExitWork" e ON e."userId"=u."userId" WHERE a."spaceId"=${spaceId}::uuid AND a."scopeId"=${spaceId}::uuid AND a."memberRole" IS NOT NULL`
      )[0]?.at;
      if (effective && effective > now) now = effective;
    }
    const generation = c.closureGeneration + 1,
      deadline = new Date(now.getTime() + RECOVERY_WINDOW_MS);
    await tx.sharedLifecycleJob.updateMany({
      where: { custodyId: spaceId, state: 'OWNER_EXIT_FROZEN' },
      data: {
        state: 'CANCELED',
        recoveryHash: null,
        leaseUntil: null,
        revision: { increment: 1 },
        progress: { stage: 'SUPERSEDED_BY_LAST_DEPARTURE' },
      },
    });
    const state = frozen ? 'OWNER_EXIT_FROZEN' : 'CLOSING_GRACE';
    await tx.sharedLifecycleJob.create({
      data: {
        id: randomUUID(),
        custodyId: spaceId,
        spaceId,
        generation,
        state,
        effectiveDepartureAt: now,
        recoveryDeadline: deadline,
        retentionPolicyVersion: c.retentionPolicyVersion,
        nextAt: frozen ? now : deadline,
      },
    });
    await tx.sharedCustody.update({
      where: { spaceId },
      data: { state, closureGeneration: generation },
    });
    if (!frozen)
      await tx.accessScope.updateMany({
        where: { spaceId },
        data: { restoreGeneration: { increment: 1 } },
      });
    await this.invalidateOffers(tx, spaceId, now);
  }
  private async lifecycleMemberRows(
    tx: Prisma.TransactionClient,
    selector: string,
  ) {
    const spaceId = await this.custodySpaceInTransaction(tx, selector);
    const rows = await tx.contextAccess.findMany({
      where: {
        spaceId,
        scopeId: selector,
        memberRole: { not: null },
        state: { in: ['ACTIVE', 'SUSPENDED'] },
      },
    });
    const members = [];
    for (const row of rows) {
      const actor = await tx.sharedActor.findUniqueOrThrow({
        where: { id: row.actorId },
      });
      if (
        !actor.userId ||
        actor.state !== 'ACTIVE' ||
        !(await this.accountActive(tx, actor.userId)) ||
        (await this.endedByClosure(tx, actor.userId, row.joinedAt))
      )
        continue;
      if (selector !== spaceId) {
        const root = await tx.contextAccess.findUnique({
          where: {
            spaceId_scopeId_actorId: {
              spaceId,
              scopeId: spaceId,
              actorId: row.actorId,
            },
          },
        });
        const binding = await tx.companyContextAdmission.findUnique({
          where: {
            accessId_generation: {
              accessId: row.id,
              generation: row.generation,
            },
          },
        });
        if (
          !root ||
          root.state !== 'ACTIVE' ||
          !root.memberRole ||
          binding?.rootAccessId !== root.id ||
          binding.rootGeneration !== root.generation ||
          (await this.endedByClosure(tx, actor.userId, root.joinedAt))
        )
          continue;
      }
      members.push(row);
    }
    return members;
  }
  async lifecycleEffect(
    tx: Prisma.TransactionClient,
    spaceId: string,
    jobId: string,
    id: string,
    action: string,
    operatorReference: string,
  ) {
    const selector = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, selector);
    const job = await tx.sharedLifecycleJob.findUniqueOrThrow({
      where: { id: jobId },
    });
    if (job.custodyId !== selector || job.spaceId !== spaceId)
      throw new ConflictException();
    const custody = await tx.sharedCustody.update({
      where: { spaceId },
      data: {
        authorizationVersion: { increment: 1 },
        revision: { increment: 1 },
      },
    });
    await tx.accessScope.updateMany({
      where: { spaceId, ...(selector !== spaceId ? { id: selector } : {}) },
      data: { authorizationVersion: { increment: 1 } },
    });
    if (selector !== spaceId)
      await tx.domainScopeCustody.update({
        where: { scopeId: selector },
        data: {
          authorizationVersion: { increment: 1 },
          revision: { increment: 1 },
        },
      });
    await tx.sharedLifecycleEffect.create({
      data: {
        id,
        jobId,
        custodyId: selector,
        generation: job.generation,
        action,
        spaceId,
        originCustodyId: selector !== spaceId ? selector : null,
        authorizationVersion: custody.authorizationVersion,
        operatorReference,
      },
    });
  }
  async withPurge<T>(
    tx: Prisma.TransactionClient,
    spaceId: string,
    jobId: string,
    leaseId: string,
    lockedUsers: string[],
    work: (scope: SharedCleanupScope) => Promise<T>,
  ) {
    await assertSharedCleanupCatalog(tx);
    const domain = await tx.domainScopeCustody.findUnique({
      where: { scopeId: spaceId },
    });
    if (domain) {
      const job = await tx.sharedLifecycleJob.findUniqueOrThrow({
        where: { id: jobId },
      });
      const [allowed] = await tx.$queryRaw<
        { ok: boolean }[]
      >`SELECT p1_team_disposal_allowed(${domain.spaceId}::uuid,${domain.scopeId}::uuid) ok`;
      if (
        domain.kind !== 'TEAM' ||
        job.spaceId !== domain.spaceId ||
        job.scopeId !== domain.scopeId ||
        job.custodyId !== domain.scopeId ||
        job.state !== 'PURGING' ||
        (job.progress as Record<string, unknown>).leaseId !== leaseId ||
        !allowed?.ok
      )
        throw new ConflictException({ code: 'PURGE_LEASE_CHANGED' });
      let open = true;
      const scope: SharedCleanupScope = {
        spaceId: domain.spaceId,
        scopeId: domain.scopeId,
        jobId,
        lockedUsers,
        verify: (client) => {
          if (!open || client !== tx) throw new ForbiddenException();
        },
      };
      try {
        return await work(scope);
      } finally {
        open = false;
      }
    }
    // Transfer evidence adds joint dependencies. Until their scoped retention
    // reconciliation is complete, no root-wide file or row pass may start.
    if (
      await tx.companyCustodyTransfer.count({
        where: { OR: [{ sourceCustodyId: spaceId }, { companyId: spaceId }] },
      })
    )
      throw new ConflictException({
        code: 'CUSTODY_TRANSFER_DISPOSAL_RECONCILIATION_REQUIRED',
      });
    const job = await tx.sharedLifecycleJob.findUniqueOrThrow({
        where: { id: jobId },
      }),
      progress = job.progress as Record<string, unknown>;
    if (
      job.spaceId !== spaceId ||
      job.state !== 'PURGING' ||
      progress.leaseId !== leaseId ||
      !(
        await tx.$queryRaw<
          { ok: boolean }[]
        >`SELECT shared_purge_allowed(${spaceId}::uuid) ok`
      )[0]!.ok
    )
      throw new ConflictException({ code: 'PURGE_LEASE_CHANGED' });
    let open = true;
    const scope: SharedCleanupScope = {
      spaceId,
      jobId,
      lockedUsers,
      verify: (client) => {
        if (!open || client !== tx) throw new ForbiddenException();
      },
    };
    try {
      return await work(scope);
    } finally {
      open = false;
    }
  }
  private async accounts(tx: Prisma.TransactionClient, ids: string[]) {
    const rows = await tx.space.findMany({
      where: { kind: 'PERSONAL', ownerUserId: { in: ids } },
      select: { id: true, ownerUserId: true },
    });
    if (rows.length !== ids.length) throw new ForbiddenException();
    // Use exactly the existing Personal keys; lexical key order is global, not caller order.
    for (const row of rows.sort((a, b) => a.id.localeCompare(b.id)))
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'personal-access:' + row.id},0))::text`;
  }
  private async lockCustodies(
    tx: Prisma.TransactionClient,
    ids: string[],
    optional: string[] = [],
  ) {
    for (const id of ids) {
      const found = await tx.$queryRaw<
        { spaceId: string }[]
      >`SELECT "spaceId" FROM "SharedCustody" WHERE "spaceId"=${id}::uuid FOR UPDATE`;
      if (found.length !== 1 && !optional.includes(id))
        throw new NotFoundException();
    }
  }
  private async accountActive(
    tx: Prisma.TransactionClient,
    userId: string,
    ownerOnly = false,
  ) {
    const account = await tx.userSettings.findUnique({
      where: { userId },
      select: { suspendedAt: true, suspensionExpiresAt: true },
    });
    if (!ownerOnly && account && effectiveSuspension(account)) return false;
    const row = await tx.space.findFirst({
      where: { kind: 'PERSONAL', ownerUserId: userId },
      select: { accessClosedAt: true },
    });
    return !!row && !row.accessClosedAt;
  }
  private async authorize(
    tx: Prisma.TransactionClient,
    actor: RequestActor,
    request: SharedRequest,
    lockedUsers: string[],
  ): Promise<SharedAccess> {
    request = await this.requestCoordinates(tx, request);
    if (
      ![
        'task.read',
        'file.read',
        'export.visible',
        'membership.leave',
      ].includes(request.capability)
    )
      await this.assertWorkspaceWritable(tx, request.scopeId, false);
    const custody = await tx.sharedCustody.findUnique({
      where: { spaceId: request.spaceId },
    });
    const departure = request.capability === 'membership.leave';
    // Independent domain roles remain authoritative after the technical primary
    // custodian leaves. No role/ownership promotion occurs: current seat policy
    // and the Messaging/Meeting owner still check each capability and action.
    const communicationRead = ['CONVERSATION', 'MEETING'].includes(
      custody?.kind ?? '',
    );
    const archived =
      request.allowArchived === true &&
      ['task.read', 'custody.archive', 'custody.dissolve'].includes(
        request.capability,
      );
    if (
      !custody ||
      (custody.state !== 'ACTIVE' &&
        !(
          (departure &&
            ['ARCHIVED', 'OWNER_EXIT_FROZEN'].includes(custody.state)) ||
          (archived && custody.state === 'ARCHIVED') ||
          (communicationRead && custody.state === 'OWNER_EXIT_FROZEN')
        ))
    )
      throw new NotFoundException();
    const scope = await tx.accessScope.findUnique({
      where: { spaceId_id: { spaceId: request.spaceId, id: request.scopeId } },
    });
    if (
      !scope ||
      (scope.state !== 'ACTIVE' &&
        !((departure || archived) && scope.state === 'ARCHIVED'))
    )
      throw new NotFoundException();
    const domain = await tx.domainScopeCustody.findUnique({
      where: { scopeId: scope.id },
    });
    if (['PROJECT', 'TEAM'].includes(scope.kind) && !domain)
      throw new NotFoundException();
    if (
      domain &&
      (domain.spaceId !== request.spaceId ||
        (domain.state !== 'ACTIVE' &&
          !((departure || archived) && domain.state === 'ARCHIVED')))
    )
      throw new NotFoundException();
    const contextKind = domain?.kind ?? custody.kind;
    if (domain?.kind === 'TEAM' && !departure)
      await this.assertTeamParentAvailable(
        tx,
        domain.spaceId,
        domain.parentScopeId,
        archived,
      );
    const sharedActor = await tx.sharedActor.findFirst({
      where: {
        spaceId: request.spaceId,
        userId: actor.userId,
        state: 'ACTIVE',
      },
    });
    const access =
      sharedActor &&
      (await tx.contextAccess.findUnique({
        where: {
          spaceId_scopeId_actorId: {
            spaceId: request.spaceId,
            scopeId: request.scopeId,
            actorId: sharedActor.id,
          },
        },
      }));
    if (
      !access ||
      !(
        access.state === 'ACTIVE' ||
        (access.state === 'SUSPENDED' &&
          request.capability === 'membership.leave')
      ) ||
      (!access.memberRole &&
        !request.resource &&
        !(departure && request.guestDeparture)) ||
      !sharedActor ||
      (await this.endedByClosure(tx, actor.userId, access.joinedAt))
    )
      throw new NotFoundException();
    if (custody.kind === 'COMPANY' && request.scopeId !== request.spaceId) {
      const root = await tx.contextAccess.findUnique({
        where: {
          spaceId_scopeId_actorId: {
            spaceId: request.spaceId,
            scopeId: request.spaceId,
            actorId: access.actorId,
          },
        },
      });
      const binding = await tx.companyContextAdmission.findUnique({
        where: {
          accessId_generation: {
            accessId: access.id,
            generation: access.generation,
          },
        },
      });
      const rootScope = await tx.accessScope.findUniqueOrThrow({
        where: { id: request.spaceId },
      });
      if (
        !root ||
        root.state !== 'ACTIVE' ||
        !root.memberRole ||
        !(
          rootScope.state === 'ACTIVE' ||
          (archived && rootScope.state === 'ARCHIVED')
        ) ||
        !binding ||
        binding.rootAccessId !== root.id ||
        binding.rootGeneration !== root.generation ||
        (await this.endedByClosure(tx, actor.userId, root.joinedAt))
      )
        throw new NotFoundException();
    }
    // Only admitted actors may learn why their boundary is frozen.
    const primary = await tx.contextAccess.findUnique({
      where: {
        id: domain?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId!,
      },
      select: {
        id: true,
        actorId: true,
        joinedAt: true,
        generation: true,
        state: true,
      },
    });
    const primaryActor =
      primary &&
      (await tx.sharedActor.findUnique({ where: { id: primary.actorId } }));
    if (domain && !departure) {
      const companyPrimary = await tx.contextAccess.findUnique({
        where: { id: custody.primaryOwnerAccessId! },
      });
      const companyActor =
        companyPrimary &&
        (await tx.sharedActor.findUnique({
          where: { id: companyPrimary.actorId },
        }));
      const ownerRoot =
        primaryActor &&
        (await tx.contextAccess.findUnique({
          where: {
            spaceId_scopeId_actorId: {
              spaceId: request.spaceId,
              scopeId: request.spaceId,
              actorId: primaryActor.id,
            },
          },
        }));
      const ownerBinding =
        primary &&
        (await tx.companyContextAdmission.findUnique({
          where: {
            accessId_generation: {
              accessId: primary.id,
              generation: primary.generation,
            },
          },
        }));
      if (
        !companyPrimary ||
        !companyActor?.userId ||
        !lockedUsers.includes(companyActor.userId) ||
        !(await this.accountActive(tx, companyActor.userId, true)) ||
        (await this.endedByClosure(
          tx,
          companyActor.userId,
          companyPrimary.joinedAt,
        )) ||
        !ownerRoot ||
        ownerRoot.state !== 'ACTIVE' ||
        !ownerRoot.memberRole ||
        primary?.state !== 'ACTIVE' ||
        !ownerBinding ||
        ownerBinding.rootAccessId !== ownerRoot.id ||
        ownerBinding.rootGeneration !== ownerRoot.generation ||
        !primaryActor?.userId ||
        (await this.endedByClosure(tx, primaryActor.userId, ownerRoot.joinedAt))
      )
        throw new ForbiddenException({ code: 'OWNER_EXIT_FROZEN' });
    }
    if (
      !departure &&
      !communicationRead &&
      (!primary ||
        !primaryActor?.userId ||
        !(await this.accountActive(tx, primaryActor.userId, true)) ||
        (await this.endedByClosure(tx, primaryActor.userId, primary.joinedAt)))
    )
      throw new ForbiddenException({ code: 'OWNER_EXIT_FROZEN' });
    if (
      !departure &&
      primaryActor?.userId &&
      !lockedUsers.includes(primaryActor.userId)
    )
      throw new ConflictException({ code: 'CUSTODIAN_CHANGED_RESTART' });
    if (
      (request.generation !== undefined &&
        request.generation !== access.generation) ||
      (request.authorizationVersion !== undefined &&
        request.authorizationVersion !== custody.authorizationVersion)
    )
      throw new ConflictException({ code: 'SHARED_AUTHORITY_CHANGED' });
    const policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
      where: {
        spaceId_scopeId_version: {
          spaceId: request.spaceId,
          scopeId: request.scopeId,
          version: scope.currentPolicyVersion,
        },
      },
    });
    if (
      !validateRoleDefaults(policy.roleDefaults) ||
      !roleInContext(access.memberRole, contextKind) ||
      (contextKind === 'TEAM') !== Object.hasOwn(policy.roleDefaults, 'LEAD') ||
      (contextKind === 'COMPANY') !==
        Object.hasOwn(policy.roleDefaults, 'ORG_ADMIN')
    )
      throw new ForbiddenException();
    const role =
      access.id ===
      (domain?.primaryOwnerAccessId ?? custody.primaryOwnerAccessId)
        ? 'OWNER'
        : (access.memberRole as MemberRole);
    if (
      request.resource &&
      role === 'VIEWER' &&
      !['task.read', 'file.read'].includes(request.capability)
    )
      throw new ForbiddenException();
    let limited = false;
    if (
      !permits(role, request.capability, policy.roleDefaults) &&
      !(departure && request.guestDeparture && role === null)
    ) {
      if (
        !request.resource ||
        !(await this.grantPermits(
          tx,
          actor.userId,
          access,
          request,
          policy.roleDefaults,
          lockedUsers,
        ))
      )
        throw new ForbiddenException();
      limited = true;
    }
    const retention = await tx.sharedRetentionPolicy.findUnique({
      where: { version: custody.retentionPolicyVersion },
    });
    if (
      !retention ||
      !SharedRetentionSchema.safeParse(retention.configuration).success
    )
      throw new ForbiddenException({ code: 'SHARED_RETENTION_UNAVAILABLE' });
    await this.verifyRestoreFloor(tx);
    await this.control.assertCurrent(
      request.spaceId,
      custody.authorizationVersion,
      (await this.controlView(tx)).records,
    );
    if (
      ![
        'task.read',
        'file.read',
        'export.visible',
        'membership.leave',
        'custody.dissolve',
      ].includes(request.capability)
    ) {
      await assertCommercialFeature(tx, request.scopeId, 'workspace.write');
      if (request.capability.startsWith('task.'))
        await assertCommercialFeature(tx, request.scopeId, 'task.shared');
      if (request.capability === 'goal.manage')
        await assertCommercialFeature(tx, request.scopeId, 'goal.shared');
    }
    const action = configurationAction.getStore() ?? {
      module: 'spaces' as const,
      operation: request.capability.endsWith('.read')
        ? ('read' as const)
        : request.capability === 'export.visible'
          ? ('export' as const)
          : ('write' as const),
    };
    await assertRuntimeConfiguration(
      tx,
      { userId: actor.userId, workspaceId: request.scopeId, clientVersion: 1 },
      action,
    );
    return {
      spaceId: request.spaceId,
      scopeId: request.scopeId,
      actorId: sharedActor.id,
      userId: actor.userId,
      accessId: access.id,
      generation: access.generation,
      role,
      authorizationVersion: custody.authorizationVersion,
      capability: request.capability,
      ...(limited ? { resource: request.resource } : {}),
    };
  }
  /** Predeclare all account/custody locks. Callbacks do DB work only and must use owner facades. */
  async run<T>(
    actor: RequestActor,
    locks: LockSet,
    requests: SharedRequest[],
    work: (
      tx: Prisma.TransactionClient,
      authority: SharedAuthority,
    ) => Promise<T>,
    onRetry?: () => Promise<void>,
    optionalRequests: SharedRequest[] = [],
    omitUnavailableSources = false,
  ) {
    this.enabled();
    if (!actor.sessionId) throw new ForbiddenException();
    const children = await this.db.client.domainScopeCustody.findMany({
      where: {
        scopeId: {
          in: [
            ...locks.spaceIds,
            ...requests.map((r) => r.scopeId),
            ...optionalRequests.map((r) => r.scopeId),
          ],
        },
      },
    });
    const locations = new Map(children.map((c) => [c.scopeId, c.spaceId]));
    const normalize = (r: SharedRequest) =>
      r.spaceId === r.scopeId && locations.has(r.scopeId)
        ? { ...r, spaceId: locations.get(r.scopeId)! }
        : r;
    requests = requests.map(normalize);
    optionalRequests = optionalRequests.map(normalize);
    const spaces = [
      ...new Set(locks.spaceIds.map((id) => locations.get(id) ?? id)),
    ].sort();
    // Owner IDs here are hints only. Recheck them after custody locking and reject changes.
    // Prelocking the owner account closes the owner-exit read/commit window without late locks.
    const custodians = await this.db.client.sharedCustody.findMany({
      where: { spaceId: { in: spaces } },
      select: { primaryOwnerAccessId: true },
    });
    const seats = await this.db.client.contextAccess.findMany({
      where: {
        id: {
          in: [
            ...children.flatMap((c) =>
              c.primaryOwnerAccessId ? [c.primaryOwnerAccessId] : [],
            ),
            ...custodians.flatMap((c) =>
              c.primaryOwnerAccessId ? [c.primaryOwnerAccessId] : [],
            ),
          ],
        },
      },
      select: { actorId: true },
    });
    const owners = await this.db.client.sharedActor.findMany({
      where: { id: { in: seats.map((s) => s.actorId) } },
      select: { userId: true },
    });
    const users = [
      ...new Set([
        actor.userId,
        ...locks.userIds,
        ...owners.flatMap((o) => (o.userId ? [o.userId] : [])),
        ...(await this.grantIssuerHints(actor.userId, [
          ...requests,
          ...optionalRequests,
        ])),
      ]),
    ].sort();
    for (const id of [...users, ...spaces, actor.sessionId]) uuid.parse(id);
    if (
      !requests.length ||
      [...requests, ...optionalRequests].some(
        (r) => !spaces.includes(r.spaceId),
      )
    )
      throw new BadRequestException();
    for (const r of [...requests, ...optionalRequests]) uuid.parse(r.scopeId);
    return this.transaction(
      users,
      spaces,
      actor,
      async (tx) => {
        if (!(await this.accountActive(tx, actor.userId)))
          throw new ForbiddenException({ code: 'ACCOUNT_CLOSED' });
        const access: SharedAccess[] = [];
        for (const request of requests)
          access.push(await this.authorize(tx, actor, request, users));
        for (const request of optionalRequests) {
          try {
            access.push(await this.authorize(tx, actor, request, users));
          } catch (error) {
            if (
              !(error instanceof ForbiddenException) &&
              !(omitUnavailableSources && error instanceof NotFoundException)
            )
              throw error;
          }
        }
        const authority = new SharedAuthority(
          tx,
          access,
          new Set(access.map((a) => a.scopeId)).size === 1
            ? access[0]?.scopeId
            : undefined,
        );
        try {
          return await work(tx, authority);
        } finally {
          authority.close();
        }
      },
      onRetry,
    );
  }
  /** Trusted Messaging maintenance: same account/identity/custody lock order as
   * requests, without inventing a provider session for a background recipient.
   * The owner must recheck each subject/source through participantAuthority. */
  async messagingMaintenance<T>(
    users: string[],
    scopes: string[],
    work: (
      tx: Prisma.TransactionClient,
      now: Date,
      locked: string[],
    ) => Promise<T>,
  ) {
    this.enabled();
    if (!users.length || !scopes.length) throw new BadRequestException();
    const selectors = [...new Set(scopes)].sort();
    const spaces = [
      ...new Set(
        await Promise.all(selectors.map((id) => this.custodySpace(id))),
      ),
    ].sort();
    const hints = (
      await Promise.all(
        selectors.map((id) => this.offerUserHints(id, users[0]!)),
      )
    ).flat();
    const locked = [...new Set([...users, ...hints])].sort();
    for (const id of [...locked, ...selectors]) uuid.parse(id);
    return this.transaction(locked, spaces, null, async (tx) => {
      for (const spaceId of spaces) {
        const c = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        await this.offerControl(tx, spaceId, c.authorizationVersion);
      }
      return work(
        tx,
        (await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`)[0]!
          .now,
        locked,
      );
    });
  }
  /** Private contact commands use the same account/session lock order, without
   * requiring conversation admission or granting any conversation authority. */
  async socialApplicant(
    tx: Prisma.TransactionClient,
    spaceId: string,
    userId: string,
    locked: string[],
  ) {
    if (!locked.includes(userId)) throw new ConflictException();
    await this.verifiedRecipient(tx, userId);
    const custody = await tx.sharedCustody.findUnique({ where: { spaceId } });
    if (custody?.kind !== 'SOCIAL_GROUP' || custody.state !== 'ACTIVE')
      throw new NotFoundException();
    return (
      (await tx.sharedActor.findFirst({
        where: { spaceId, userId, state: 'ACTIVE' },
      })) ??
      tx.sharedActor.create({
        data: { id: randomUUID(), spaceId, userId, state: 'ACTIVE' },
      })
    );
  }
  /** Social's approved join request supplies applicant consent; Spaces alone owns admission. */
  async admitSocialMember(
    tx: Prisma.TransactionClient,
    spaceId: string,
    userId: string,
    now: Date,
    locked: string[],
    base: { baseGeneration: number | null; baseRevision: number | null },
  ) {
    const local = await this.socialApplicant(tx, spaceId, userId, locked);
    const prior = await tx.contextAccess.findUnique({
      where: {
        spaceId_scopeId_actorId: {
          spaceId,
          scopeId: spaceId,
          actorId: local.id,
        },
      },
    });
    if (
      (prior?.generation ?? null) !== base.baseGeneration ||
      (prior?.revision ?? null) !== base.baseRevision
    )
      throw new ConflictException({ code: 'ADMISSION_CHANGED' });
    if (prior && !['LEFT', 'REVOKED'].includes(prior.state))
      throw new ConflictException({ code: 'ADMISSION_UNAVAILABLE' });
    await this.featureGrowth(tx, spaceId, 'shared.membership');
    const access = prior
      ? await tx.contextAccess.update({
          where: { id: prior.id },
          data: {
            state: 'ACTIVE',
            memberRole: 'MEMBER',
            generation: { increment: 1 },
            revision: { increment: 1 },
            joinedAt: now,
            endedAt: null,
          },
        })
      : await tx.contextAccess.create({
          data: {
            id: randomUUID(),
            spaceId,
            scopeId: spaceId,
            actorId: local.id,
            state: 'ACTIVE',
            memberRole: 'MEMBER',
            joinedAt: now,
          },
        });
    await tx.contextAccessInterval.create({
      data: {
        accessId: access.id,
        generation: access.generation,
        joinedAt: now,
      },
    });
    return access;
  }
  async contactOperation<T>(
    actor: RequestActor,
    users: string[],
    work: (
      tx: Prisma.TransactionClient,
      now: Date,
      locked: string[],
    ) => Promise<T>,
    onRetry?: () => Promise<void>,
  ) {
    this.enabled();
    const locked = [...new Set([actor.userId, ...users])].sort();
    for (const id of locked) uuid.parse(id);
    return this.transaction(
      locked,
      [],
      actor,
      async (tx) => {
        await this.verifyRestoreFloor(tx);
        await this.verifiedRecipient(tx, actor.userId);
        return work(
          tx,
          (
            await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
          )[0]!.now,
          locked,
        );
      },
      onRetry,
    );
  }
  private async transaction<T>(
    users: string[],
    spaces: string[],
    actor: RequestActor | null,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    onRetry?: () => Promise<void>,
    optionalSpaces: string[] = [],
  ) {
    const deadline = performance.now() + 30000;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0)
        throw new ConflictException({ code: 'SHARED_TRANSACTION_BUDGET' });
      try {
        return await this.db.client.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT set_config('TimeZone','UTC',true),set_config('lock_timeout','5s',true),set_config('statement_timeout',${String(remaining) + 'ms'},true)`;
            await this.accounts(tx, users);
            await this.identity.lock(tx, users);
            if (actor) await this.identity.require(tx, actor);
            await this.lockCustodies(tx, spaces, optionalSpaces);
            const baseline = await tx.sharedCustody.findMany({
              where: { spaceId: { in: spaces } },
              select: { spaceId: true, authorizationVersion: true },
            });
            const result = await work(tx);
            for (const b of baseline) {
              const effects = await tx.sharedOutboxEvent.findMany({
                where: {
                  spaceId: b.spaceId,
                  authorizationVersion: { gt: b.authorizationVersion },
                  originCustodyId: null,
                },
                include: { SharedAuditEvent: true },
              });
              const system = await tx.sharedLifecycleEffect.findMany({
                where: {
                  OR: [
                    { custodyId: b.spaceId },
                    { spaceId: b.spaceId },
                    { SharedLifecycleJob: { spaceId: b.spaceId } },
                  ],
                  authorizationVersion: { gt: b.authorizationVersion },
                },
              });
              for (const e of effects)
                await this.control.appendReplay(
                  await captureSharedReplay(tx, {
                    id: e.auditId,
                    spaceId: b.spaceId,
                    version: String(e.authorizationVersion),
                    action: e.action,
                    resourceId: e.SharedAuditEvent.resourceId,
                    actorId: e.actorId,
                    scopeId: e.scopeId ?? b.spaceId,
                  }),
                );
              for (const e of system)
                await this.control.appendReplay(
                  await captureSharedReplay(tx, {
                    id: e.id,
                    spaceId: b.spaceId,
                    version: String(e.authorizationVersion),
                    action: e.action,
                    resourceId: e.jobId,
                    actorId: null,
                    scopeId: e.originCustodyId ?? b.spaceId,
                  }),
                );
            }
            return result;
          },
          {
            isolationLevel: 'ReadCommitted',
            timeout: remaining,
            maxWait: Math.min(5000, remaining),
          },
        );
      } catch (error) {
        if (!retryable(error) || attempt === 2) throw error;
        await onRetry?.();
      }
    }
    throw new ConflictException();
  }
  private async invalidateDelegatedGrants(
    tx: Prisma.TransactionClient,
    spaceId: string,
  ) {
    // Lost delegation is permanent for these grants, even if the issuer is later promoted again.
    await tx.$executeRaw`WITH delegation AS (
      SELECT g.id,a.state,a.generation,a."memberRole",actor.state AS "actorState",actor."userId",p."roleDefaults",
        CASE WHEN a.id=COALESCE(d."primaryOwnerAccessId",c."primaryOwnerAccessId") THEN 'OWNER' ELSE a."memberRole" END AS role,
        (g."scopeId"=g."spaceId" OR EXISTS(
          SELECT 1 FROM "CompanyContextAdmission" b JOIN "ContextAccess" root ON root.id=b."rootAccessId" AND root.generation=b."rootGeneration"
          WHERE b."accessId"=a.id AND b.generation=a.generation AND root."spaceId"=g."spaceId" AND root."scopeId"=g."spaceId"
          AND root."actorId"=a."actorId" AND root.state='ACTIVE' AND root."memberRole" IS NOT NULL
        )) AS "rootCurrent"
      FROM "ResourceGrant" g JOIN "ContextAccess" a ON a.id=g."issuerAccessId" JOIN "SharedActor" actor ON actor.id=a."actorId"
      JOIN "SharedCustody" c ON c."spaceId"=g."spaceId" JOIN "AccessScope" s ON s."spaceId"=g."spaceId" AND s.id=g."scopeId"
      JOIN "ContextCapabilityPolicy" p ON p."spaceId"=s."spaceId" AND p."scopeId"=s.id AND p.version=s."currentPolicyVersion"
      LEFT JOIN "DomainScopeCustody" d ON d."spaceId"=s."spaceId" AND d."scopeId"=s.id
      WHERE g."spaceId"=${spaceId}::uuid AND g."revokedAt" IS NULL
    )
    UPDATE "ResourceGrant" g SET "revokedAt"=clock_timestamp(),revision=g.revision+1 FROM delegation x WHERE g.id=x.id AND (
      x.state<>'ACTIVE' OR x."actorState"<>'ACTIVE' OR x."userId" IS NULL OR x.generation<>g."issuerGeneration" OR x."memberRole" IS NULL
      OR NOT x."rootCurrent" OR x.role NOT IN ('OWNER','ADMIN','MANAGER','LEAD') OR EXISTS(SELECT 1 FROM unnest(g.capabilities) cap WHERE
        (cap='read' AND NOT ((x."roleDefaults"->x.role) ? 'task.read')) OR
        (cap='file.read' AND NOT ((x."roleDefaults"->x.role) ? 'file.read')) OR
        (cap='update' AND EXISTS(SELECT 1 FROM "TaskGrant" t WHERE t."grantId"=g.id) AND NOT ((x."roleDefaults"->x.role) ? 'task.update')) OR
        (cap='complete' AND NOT ((x."roleDefaults"->x.role) ? 'task.complete'))))`;
  }
  private async effects(
    tx: Prisma.TransactionClient,
    actor: Pick<RequestActor, 'requestId'> & Partial<RequestActor>,
    access: SharedAccess,
    action: string,
    resourceId: string,
    id: string = randomUUID(),
    usage?: { actorId: string; feature: string; delta: number },
    details?: Prisma.InputJsonValue,
  ) {
    if (
      [
        'membership.change',
        'membership.leave',
        'company.membership.change',
        'company.context.leave',
        'policy.publish',
        'handover.accept',
        'actor.erase',
        'account.exit',
      ].includes(action)
    )
      await this.invalidateDelegatedGrants(tx, access.spaceId);
    const custody = await tx.sharedCustody.update({
      where: { spaceId: access.spaceId },
      data: {
        authorizationVersion: { increment: 1 },
        revision: { increment: 1 },
      },
    });
    await tx.accessScope.update({
      where: { id: access.scopeId },
      data: { authorizationVersion: { increment: 1 } },
    });
    if (access.scopeId !== access.spaceId)
      await tx.domainScopeCustody.updateMany({
        where: { spaceId: access.spaceId, scopeId: access.scopeId },
        data: {
          authorizationVersion: { increment: 1 },
          revision: { increment: 1 },
        },
      });
    await tx.sharedAuditEvent.create({
      data: {
        id,
        spaceId: access.spaceId,
        scopeId: access.scopeId,
        actorId: access.actorId,
        action,
        resourceId,
        requestId: actor.requestId,
        ...(details ? { details } : {}),
      },
    });
    await tx.sharedOutboxEvent.create({
      data: {
        id: randomUUID(),
        spaceId: access.spaceId,
        scopeId: access.scopeId,
        actorId: access.actorId,
        auditId: id,
        action,
        authorizationVersion: custody.authorizationVersion,
      },
    });
    if (
      [
        'task.create',
        'team.task.create',
        'project.task.create',
        'company.task.create',
        'task.complete',
        'team.task.complete',
        'project.task.complete',
        'company.task.complete',
      ].includes(action) &&
      actor.userId &&
      actor.sessionId
    )
      await captureAnalytics(tx, {
        id,
        type: action.endsWith('.complete') ? 'task.completed' : 'task.created',
        version: 1,
        userId: actor.userId,
        spaceId: access.spaceId,
        scopeId: access.scopeId,
      });
    if (usage)
      await tx.sharedUsageEntry.create({
        data: {
          id: randomUUID(),
          spaceId: access.spaceId,
          scopeId: access.scopeId,
          subjectActorId: usage.actorId,
          auditId: id,
          feature: usage.feature,
          delta: usage.delta,
        },
      });
    return custody;
  }
  async restrictive<T>(
    actor: RequestActor,
    request: SharedRequest,
    action: string,
    target: string,
    work: (
      tx: Prisma.TransactionClient,
      a: SharedAccess,
      id: string,
    ) => Promise<T>,
  ) {
    const intents: SharedControlRecord[] = [];
    let committed = false;
    try {
      const result = await this.run(
        actor,
        { userIds: [], spaceIds: [request.spaceId] },
        [request],
        async (tx, authority) => {
          const access = authority.require(
            tx,
            request.spaceId,
            request.capability,
            request.resource,
            request.scopeId,
          );
          const record: SharedControlRecord = {
            id: randomUUID(),
            spaceId: access.spaceId,
            version: String(access.authorizationVersion + 1n),
            action,
            resourceId: target,
            outcome: 'INTENT',
            at: new Date().toISOString(),
          };
          await this.control.append(record);
          intents.push(record);
          return work(tx, access, record.id);
        },
        async () => {
          for (const record of intents)
            await this.control.append({
              ...record,
              outcome: 'ABORTED',
              at: new Date().toISOString(),
            });
          intents.length = 0;
        },
      );
      committed = true;
      for (const record of intents)
        await this.control.append({
          ...record,
          outcome: 'COMMITTED',
          at: new Date().toISOString(),
        });
      return result;
    } catch (error) {
      if (!committed && knownRollback(error))
        for (const record of intents)
          await this.control.append({
            ...record,
            outcome: 'ABORTED',
            at: new Date().toISOString(),
          });
      throw error;
    }
  }
  async departGuest(actor: RequestActor, spaceId: string, revision: number) {
    return this.restrictive(
      actor,
      {
        spaceId,
        scopeId: spaceId,
        capability: 'membership.leave',
        guestDeparture: true,
      },
      'collaborator.leave',
      spaceId,
      async (tx, a, id) => {
        const access = await tx.contextAccess.findUniqueOrThrow({
          where: { id: a.accessId },
        });
        if (access.memberRole !== null)
          throw new ConflictException({
            code: 'FULL_MEMBER_DEPARTURE_REQUIRED',
          });
        if (access.revision !== revision) throw new ConflictException();
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
        )[0]!.now;
        await tx.contextAccess.update({
          where: { id: access.id },
          data: { state: 'LEFT', endedAt: now, revision: { increment: 1 } },
        });
        await tx.contextAccessInterval.update({
          where: {
            accessId_generation: {
              accessId: access.id,
              generation: access.generation,
            },
          },
          data: { endedAt: now },
        });
        await tx.resourceGrant.updateMany({
          where: {
            spaceId: a.spaceId,
            scopeId: a.scopeId,
            granteeAccessId: access.id,
            granteeGeneration: access.generation,
            revokedAt: null,
          },
          data: { revokedAt: now, revision: { increment: 1 } },
        });
        await tx.resourceGrantOffer.updateMany({
          where: {
            spaceId: a.spaceId,
            scopeId: a.scopeId,
            recipientActorId: access.actorId,
            state: 'PENDING',
          },
          data: {
            state: 'REVOKED',
            proofHash: null,
            endedAt: now,
            revision: { increment: 1 },
          },
        });
        await this.effects(tx, actor, a, 'collaborator.leave', spaceId, id);
        return { id: access.id, revision: access.revision + 1 };
      },
    );
  }
  projectLifecycle<T>(
    actor: RequestActor,
    spaceId: string,
    action: 'archive' | 'restore' | 'delete',
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.contextLifecycle(actor, spaceId, action, write, 'PROJECT');
  }
  teamLifecycle<T>(
    actor: RequestActor,
    spaceId: string,
    action: 'archive' | 'restore' | 'delete',
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.contextLifecycle(actor, spaceId, action, write, 'TEAM');
  }
  companyLifecycle<T>(
    actor: RequestActor,
    spaceId: string,
    action: 'archive' | 'restore' | 'delete',
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.contextLifecycle(actor, spaceId, action, write, 'COMPANY');
  }
  /** P6-06: Social Group deletion only; archive/restore are not Social actions. */
  socialGroupDelete<T>(
    actor: RequestActor,
    spaceId: string,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.contextLifecycle(
      actor,
      spaceId,
      'delete',
      write,
      'SOCIAL_GROUP',
    );
  }
  private async contextLifecycle<T>(
    actor: RequestActor,
    spaceId: string,
    action: 'archive' | 'restore' | 'delete',
    write: (tx: Prisma.TransactionClient) => Promise<T>,
    kind: 'PROJECT' | 'TEAM' | 'COMPANY' | 'SOCIAL_GROUP',
  ) {
    return this.restrictive(
      actor,
      {
        spaceId,
        scopeId: spaceId,
        capability:
          action === 'delete' ? 'custody.dissolve' : 'custody.archive',
        allowArchived: true,
      },
      kind.toLowerCase().replace('_', '.') + '.' + action,
      spaceId,
      async (tx, a, auditId) => {
        const custody = await this.lifecycleCustody(tx, spaceId);
        if (custody.kind !== kind) throw new NotFoundException();
        if (
          (action === 'archive' && custody.state !== 'ACTIVE') ||
          (action === 'restore' && custody.state !== 'ARCHIVED')
        )
          throw new ConflictException();
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() now`
        )[0]!.now;
        if (action === 'delete' && kind === 'SOCIAL_GROUP') {
          // P6-06: the Owner's deletion revokes every other seat immediately.
          // Recovery restores only the Owner seat; nobody regains access implicitly.
          const seats = await tx.contextAccess.findMany({
            where: {
              spaceId,
              scopeId: spaceId,
              state: { in: ['ACTIVE', 'SUSPENDED'] },
              id: { not: a.accessId },
            },
            orderBy: { id: 'asc' },
          });
          for (const seat of seats) {
            await tx.contextAccess.update({
              where: { id: seat.id },
              data: {
                state: 'REVOKED',
                endedAt: now,
                revision: { increment: 1 },
              },
            });
            await tx.contextAccessInterval.updateMany({
              where: {
                accessId: seat.id,
                generation: seat.generation,
                endedAt: null,
              },
              data: { endedAt: now },
            });
            await this.effects(
              tx,
              actor,
              a,
              'membership.change',
              seat.id,
              undefined,
              seat.memberRole
                ? {
                    actorId: seat.actorId,
                    feature: 'shared.membership',
                    delta: -1,
                  }
                : undefined,
            );
          }
        } else if (action === 'delete') {
          // A deletion request is the sole full custodian's explicit last departure.
          if (
            (await this.lifecycleMemberRows(tx, spaceId)).some(
              (member) => member.id !== a.accessId,
            )
          )
            throw new ConflictException({
              code: 'CUSTODIAN_SUCCESSION_REQUIRED',
            });
        }
        await tx.accessScope.updateMany({
          where: {
            spaceId: custody.spaceId,
            ...(custody.spaceId !== custody.scopeId
              ? { id: custody.scopeId }
              : {}),
          },
          data: { restoreGeneration: { increment: 1 } },
        });
        const result = await write(tx);
        if (action === 'delete') {
          const generation = custody.closureGeneration + 1,
            deadline = new Date(now.getTime() + RECOVERY_WINDOW_MS);
          await tx.contextAccess.update({
            where: { id: a.accessId },
            data: { state: 'LEFT', endedAt: now, revision: { increment: 1 } },
          });
          await tx.contextAccessInterval.update({
            where: {
              accessId_generation: {
                accessId: a.accessId,
                generation: a.generation,
              },
            },
            data: { endedAt: now },
          });
          await tx.sharedLifecycleJob.create({
            data: {
              id: randomUUID(),
              spaceId: custody.spaceId,
              scopeId:
                custody.spaceId !== custody.scopeId ? custody.scopeId : null,
              custodyId: spaceId,
              generation,
              state: 'CLOSING_GRACE',
              effectiveDepartureAt: now,
              recoveryDeadline: deadline,
              retentionPolicyVersion: custody.retentionPolicyVersion,
              nextAt: deadline,
            },
          });
          await this.updateLifecycleCustody(tx, spaceId, {
            state: 'CLOSING_GRACE',
            closureGeneration: generation,
          });
          await this.invalidateOffers(tx, spaceId, now);
        } else {
          await this.updateLifecycleCustody(tx, spaceId, {
            state: action === 'archive' ? 'ARCHIVED' : 'ACTIVE',
          });
          await tx.accessScope.updateMany({
            where: { id: spaceId },
            data: { state: action === 'archive' ? 'ARCHIVED' : 'ACTIVE' },
          });
          if (action === 'archive')
            await this.invalidateOffers(tx, spaceId, now);
        }
        await this.effects(
          tx,
          actor,
          a,
          kind.toLowerCase().replace('_', '.') + '.' + action,
          spaceId,
          auditId,
          action === 'delete'
            ? { actorId: a.actorId, feature: 'shared.membership', delta: -1 }
            : undefined,
        );
        return result;
      },
    );
  }
  async readPolicy(actor: RequestActor, spaceId: string) {
    return this.run(
      actor,
      { userIds: [], spaceIds: [spaceId] },
      [{ spaceId, scopeId: spaceId, capability: 'settings.manage' }],
      async (tx, a) => {
        const scope = await tx.accessScope.findUniqueOrThrow({
            where: { id: spaceId },
          }),
          policy = await tx.contextCapabilityPolicy.findUniqueOrThrow({
            where: {
              spaceId_scopeId_version: {
                spaceId: a.space(tx, spaceId),
                scopeId: spaceId,
                version: scope.currentPolicyVersion,
              },
            },
          });
        return {
          version: policy.version,
          roleDefaults: policy.roleDefaults,
          exportMaxRecords: policy.exportMaxRecords,
          exportMaxBytes: policy.exportMaxBytes,
        };
      },
    );
  }
  async publishPolicy(
    actor: RequestActor,
    input: {
      spaceId: string;
      scopeId: string;
      expectedVersion: number;
      roleDefaults: RoleDefaults;
      exportMaxRecords: number;
      exportMaxBytes: number;
    },
  ) {
    if (
      !validateRoleDefaults(input.roleDefaults) ||
      !Number.isInteger(input.exportMaxRecords) ||
      input.exportMaxRecords < 1 ||
      input.exportMaxRecords > 10000 ||
      !Number.isInteger(input.exportMaxBytes) ||
      input.exportMaxBytes < 1 ||
      input.exportMaxBytes > 10485760
    )
      throw new BadRequestException();
    return this.restrictive(
      actor,
      { ...input, capability: 'policy.publish' },
      'policy.publish',
      input.scopeId,
      async (tx, a, id) => {
        const scope = await tx.accessScope.findUniqueOrThrow({
          where: { id: input.scopeId },
        });
        if (scope.currentPolicyVersion !== input.expectedVersion)
          throw new ConflictException();
        const version = scope.currentPolicyVersion + 1;
        await tx.contextCapabilityPolicy.create({
          data: {
            spaceId: input.spaceId,
            scopeId: input.scopeId,
            version,
            roleDefaults: input.roleDefaults,
            exportMaxRecords: input.exportMaxRecords,
            exportMaxBytes: input.exportMaxBytes,
            publishedByActorId: a.actorId,
            auditId: id,
          },
        });
        await tx.accessScope.update({
          where: { id: input.scopeId },
          data: { currentPolicyVersion: version },
        });
        await this.effects(tx, actor, a, 'policy.publish', input.scopeId, id);
        return { version };
      },
    );
  }
  async changeAccess(
    actor: RequestActor,
    input: AccessChange,
  ): Promise<{ id: string; revision: number }>;
  async changeAccess<T>(
    actor: RequestActor,
    input: AccessChange,
    present: (
      tx: Prisma.TransactionClient,
      access: ContextAccess,
    ) => Promise<T>,
  ): Promise<T>;
  async changeAccess<T>(
    actor: RequestActor,
    input: AccessChange,
    present?: (
      tx: Prisma.TransactionClient,
      access: ContextAccess,
    ) => Promise<T>,
  ) {
    uuid.parse(input.accessId);
    if (
      !['ADMIN', 'MANAGER', 'LEAD', 'MEMBER', 'VIEWER'].includes(
        input.memberRole,
      ) ||
      !['ACTIVE', 'SUSPENDED', 'LEFT', 'REVOKED'].includes(input.state)
    )
      throw new BadRequestException();
    // Authorization for the OLD and NEW roles is checked under the same custody lock.
    return this.restrictive(
      actor,
      { ...input, capability: roleAdministration(input.memberRole) },
      'membership.change',
      input.accessId,
      async (tx, a, id) => {
        const target = await tx.contextAccess.findFirst({
          where: {
            id: input.accessId,
            spaceId: a.spaceId,
            scopeId: input.scopeId,
          },
        });
        if (!target) throw new NotFoundException();
        if (target.revision !== input.revision) throw new ConflictException();
        if (
          !target.memberRole ||
          !['ACTIVE', 'SUSPENDED'].includes(target.state)
        )
          throw new ConflictException({
            code: 'EXPLICIT_READMISSION_REQUIRED',
          });
        if (
          !permits(
            a.role,
            roleAdministration(target.memberRole as MemberRole),
            defaultPolicy,
          ) ||
          target.id === a.accessId
        )
          throw new ForbiddenException();
        const custody = await this.lifecycleCustody(tx, input.scopeId);
        if (!roleInContext(input.memberRole, custody.kind))
          throw new BadRequestException();
        if (target.id === custody.primaryOwnerAccessId)
          throw new ConflictException({
            code: 'CUSTODIAN_SUCCESSION_REQUIRED',
          });
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
        )[0]!.now;
        const ending = ['LEFT', 'REVOKED'].includes(input.state);
        const changed = await tx.contextAccess.update({
          where: { id: target.id },
          data: {
            state: input.state,
            memberRole: input.memberRole,
            endedAt: ending ? now : null,
            revision: { increment: 1 },
          },
        });
        if (ending)
          await tx.contextAccessInterval.update({
            where: {
              accessId_generation: {
                accessId: target.id,
                generation: target.generation,
              },
            },
            data: { endedAt: now },
          });
        await this.effects(
          tx,
          actor,
          a,
          'membership.change',
          target.id,
          id,
          ending
            ? {
                actorId: target.actorId,
                feature: 'shared.membership',
                delta: -1,
              }
            : undefined,
        );
        return present
          ? present(tx, changed)
          : { id: target.id, revision: target.revision + 1 };
      },
    );
  }
  /** No usable target exists in P2-01; DB independently enforces the same denial. */
  issueGrant(): never {
    throw new ConflictException({ code: 'TYPED_GRANT_TARGET_NOT_IMPLEMENTED' });
  }
  async depart(
    actor: RequestActor,
    input: { spaceId: string; scopeId: string; revision: number },
    /** Runs under the custody lock before the seat ends (P6-06 confirmations). */
    guard?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    return this.restrictive(
      actor,
      { ...input, capability: 'membership.leave' },
      'membership.leave',
      input.scopeId,
      async (tx, a, id) => {
        const access = await tx.contextAccess.findUniqueOrThrow({
          where: { id: a.accessId },
        });
        if (access.revision !== input.revision) throw new ConflictException();
        await guard?.(tx);
        const remaining = (
          await this.lifecycleMemberRows(tx, input.scopeId)
        ).filter((member) => member.id !== a.accessId).length;
        if (a.role === 'OWNER' && remaining > 0)
          throw new ConflictException({
            code: 'CUSTODIAN_SUCCESSION_REQUIRED',
          });
        const now = (
          await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
        )[0]!.now;
        await tx.contextAccess.update({
          where: { id: access.id },
          data: { state: 'LEFT', endedAt: now, revision: { increment: 1 } },
        });
        await tx.contextAccessInterval.update({
          where: {
            accessId_generation: {
              accessId: access.id,
              generation: access.generation,
            },
          },
          data: { endedAt: now },
        });
        if (remaining === 0) {
          const custody = await this.lifecycleCustody(tx, input.scopeId),
            generation = custody.closureGeneration + 1,
            deadline = new Date(now.getTime() + RECOVERY_WINDOW_MS);
          await tx.sharedLifecycleJob.create({
            data: {
              id: randomUUID(),
              custodyId: input.scopeId,
              spaceId: a.spaceId,
              scopeId: a.scopeId !== a.spaceId ? a.scopeId : null,
              generation,
              state: 'CLOSING_GRACE',
              effectiveDepartureAt: now,
              recoveryDeadline: deadline,
              retentionPolicyVersion: custody.retentionPolicyVersion,
              nextAt: deadline,
            },
          });
          await this.updateLifecycleCustody(tx, input.scopeId, {
            state: 'CLOSING_GRACE',
            closureGeneration: generation,
          });
          if (custody.state === 'OWNER_EXIT_FROZEN')
            await tx.sharedLifecycleJob.updateMany({
              where: {
                custodyId: input.scopeId,
                generation: custody.closureGeneration,
                state: 'OWNER_EXIT_FROZEN',
              },
              data: {
                state: 'CANCELED',
                recoveryHash: null,
                leaseUntil: null,
                revision: { increment: 1 },
              },
            });
          await this.invalidateOffers(tx, input.scopeId, now);
        }
        await this.effects(tx, actor, a, 'membership.leave', access.id, id, {
          actorId: a.actorId,
          feature: 'shared.membership',
          delta: -1,
        });
        return { id: access.id, revision: access.revision + 1 };
      },
    );
  }
  /** Internal creation port for P2-03. No HTTP route and no automatic policy provisioning. */
  async provision(
    actor: RequestActor,
    spaceId: string,
    retentionVersion: string,
    write?: (
      tx: Prisma.TransactionClient,
      boundary: {
        spaceId: string;
        scopeId: string;
        actorId: string;
        accessId: string;
      },
    ) => Promise<void>,
    kind:
      | 'PROJECT'
      | 'TEAM'
      | 'COMPANY'
      | 'CONVERSATION'
      | 'MEETING'
      | 'SOCIAL_GROUP' = 'PROJECT',
    additionalUsers: string[] = [],
    additionalRequests: SharedRequest[] = [],
    administrative?: AdminCommand,
  ) {
    this.enabled();
    uuid.parse(spaceId);
    await this.control.records();
    const lockedUsers = [...new Set([actor.userId, ...additionalUsers])].sort();
    const extraSpaces = await Promise.all(
      additionalRequests.map((r) => this.custodySpace(r.scopeId ?? r.spaceId)),
    );
    return this.transaction(
      lockedUsers,
      [...new Set(extraSpaces)].sort(),
      administrative ? null : actor,
      async (tx) => {
        const provisionWork = async () => {
          for (const request of additionalRequests)
            await this.participantAuthority(
              tx,
              actor,
              actor.userId,
              request,
              lockedUsers,
            );
          if (!(await this.accountActive(tx, actor.userId)))
            throw new ForbiddenException();
          if (administrative) await this.verifiedRecipient(tx, actor.userId);
          const retention = await tx.sharedRetentionPolicy.findUnique({
            where: { version: retentionVersion },
          });
          const parsed =
            retention &&
            SharedRetentionSchema.safeParse(retention.configuration);
          if (
            !retention ||
            !parsed ||
            !parsed.success ||
            parsed.data.policyVersion !== retention.version ||
            parsed.data.approvalReference !== retention.approvalReference ||
            !parsed.data.applicableContexts.includes(kind)
          )
            throw new ForbiddenException({
              code: 'SHARED_RETENTION_UNAVAILABLE',
            });
          if (await tx.space.findUnique({ where: { id: spaceId } }))
            throw new ConflictException();
          if (
            await tx.sharedLifecycleJob.findFirst({
              where: { custodyId: spaceId },
            })
          )
            throw new ConflictException({ code: 'CUSTODY_ID_RETIRED' });
          await this.verifyRestoreFloor(tx);
          await this.control.assertCurrent(
            spaceId,
            0n,
            (await this.controlView(tx)).records,
          );
          if (
            !['CONVERSATION', 'MEETING'].includes(kind) &&
            Object.values(parsed.data.classRules).some(
              (rule) => rule.disposalAction !== 'PURGE',
            )
          )
            throw new ForbiddenException({
              code: 'SHARED_RETENTION_DISPOSITION_UNAVAILABLE',
            });
          await this.featureGrowth(tx, spaceId, 'shared.custody', actor.userId);
          if (kind === 'SOCIAL_GROUP')
            await this.featureGrowth(tx, spaceId, 'social.group', actor.userId);
          const actorId = randomUUID(),
            accessId = randomUUID(),
            auditId = randomUUID();
          const now = (
            await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
          )[0]!.now;
          await tx.space.create({
            data: { id: spaceId, kind: 'SHARED', ownerUserId: null },
          });
          await tx.sharedCustody.create({
            data: {
              spaceId,
              kind,
              state: 'ACTIVE',
              primaryOwnerAccessId: accessId,
              retentionPolicyVersion: retentionVersion,
            },
          });
          await tx.accessScope.create({
            data: { id: spaceId, spaceId, kind: 'ROOT' },
          });
          await tx.sharedActor.create({
            data: {
              id: actorId,
              spaceId,
              userId: actor.userId,
              state: 'ACTIVE',
            },
          });
          const attributionId = administrative
            ? (await this.adminAttribution(tx, spaceId, administrative.adminId))
                .id
            : actorId;
          await tx.contextAccess.create({
            data: {
              id: accessId,
              spaceId,
              scopeId: spaceId,
              actorId,
              state: 'ACTIVE',
              memberRole: kind === 'COMPANY' ? 'ORG_ADMIN' : 'ADMIN',
              joinedAt: now,
            },
          });
          await tx.contextAccessInterval.create({
            data: { accessId, generation: 1, joinedAt: now },
          });
          await tx.contextCapabilityPolicy.create({
            data: {
              spaceId,
              scopeId: spaceId,
              version: 1,
              roleDefaults:
                kind === 'SOCIAL_GROUP'
                  ? {
                      OWNER: ['task.read'],
                      ADMIN: ['task.read'],
                      MANAGER: [],
                      MEMBER: ['task.read'],
                      VIEWER: [],
                    }
                  : kind === 'COMPANY'
                    ? companyDefaultPolicy
                    : kind === 'TEAM'
                      ? teamDefaultPolicy
                      : kind === 'CONVERSATION'
                        ? {
                            OWNER: ['task.read'],
                            ADMIN: ['task.read'],
                            MANAGER: ['task.read'],
                            MEMBER: ['task.read'],
                            VIEWER: ['task.read'],
                          }
                        : defaultPolicy,
              exportMaxRecords: 10000,
              exportMaxBytes: 10485760,
              publishedByActorId: attributionId,
              auditId,
            },
          });
          await tx.sharedAuditEvent.create({
            data: {
              id: auditId,
              spaceId,
              actorId: attributionId,
              action: 'custody.create',
              resourceId: spaceId,
              requestId: actor.requestId,
            },
          });
          await tx.sharedOutboxEvent.create({
            data: {
              id: randomUUID(),
              spaceId,
              actorId: attributionId,
              auditId,
              action: 'custody.create',
              authorizationVersion: 1n,
            },
          });
          await tx.sharedUsageEntry.create({
            data: {
              id: randomUUID(),
              spaceId,
              subjectActorId: actorId,
              auditId,
              feature: 'shared.custody',
              delta: 1,
            },
          });
          const admissionAuditId = randomUUID();
          await tx.sharedAuditEvent.create({
            data: {
              id: admissionAuditId,
              spaceId,
              actorId: attributionId,
              action: 'membership.admit',
              resourceId: accessId,
              requestId: actor.requestId,
            },
          });
          await tx.sharedOutboxEvent.create({
            data: {
              id: randomUUID(),
              spaceId,
              actorId: attributionId,
              auditId: admissionAuditId,
              action: 'membership.admit',
              authorizationVersion: 1n,
            },
          });
          await tx.sharedUsageEntry.create({
            data: {
              id: randomUUID(),
              spaceId,
              subjectActorId: actorId,
              auditId: admissionAuditId,
              feature: 'shared.membership',
              delta: 1,
            },
          });
          const boundary = {
            spaceId,
            scopeId: spaceId,
            actorId: attributionId,
            accessId,
          };
          await write?.(tx, boundary);
          return boundary;
        };
        return administrative
          ? administrative.execute(tx, provisionWork)
          : provisionWork();
      },
    );
  }
  /** Called atomically by Spaces under the existing exclusive Personal closure fence. */
  async enqueueExit(
    tx: Prisma.TransactionClient,
    userId: string,
    closedAt: Date,
  ) {
    if (!(await tx.sharedActor.findFirst({ where: { userId } }))) return;
    await tx.sharedExitWork.upsert({
      where: { userId },
      create: { userId, closedAt },
      update: {
        closedAt,
        afterActorId: null,
        completedAt: null,
        attempts: 0,
        failureCode: null,
        nextAt: new Date(),
        revision: { increment: 1 },
      },
    });
  }
  private async invalidateOffers(
    tx: Prisma.TransactionClient,
    spaceId: string,
    now: Date,
  ) {
    const selector = spaceId;
    spaceId = await this.custodySpaceInTransaction(tx, selector);
    const context = {
      spaceId,
      ...(selector !== spaceId ? { scopeId: selector } : {}),
    };
    await tx.resourceGrantOffer.updateMany({
      where: { ...context, state: 'PENDING' },
      data: {
        state: 'REVOKED',
        endedAt: now,
        proofHash: null,
        revision: { increment: 1 },
      },
    });
    await tx.contextInvitation.updateMany({
      where: { ...context, state: 'PENDING' },
      data: {
        state: 'REVOKED',
        endedAt: now,
        proofHash: null,
        recipientUserId: null,
        recipientEmail: null,
        revision: { increment: 1 },
      },
    });
    await tx.ownerHandover.updateMany({
      where: { ...context, state: 'PENDING' },
      data: { state: 'REVOKED', endedAt: now, revision: { increment: 1 } },
    });
  }
  private async endedByClosure(
    tx: Prisma.TransactionClient,
    userId: string,
    joinedAt: Date,
  ) {
    const exit = await tx.sharedExitWork.findUnique({ where: { userId } });
    return !!exit && exit.closedAt >= joinedAt;
  }
  private async exitActor(
    userId: string,
    actorId: string,
    spaceId: string,
    closedAt: Date,
    erase: boolean,
  ) {
    const intents: SharedControlRecord[] = [];
    try {
      await this.transaction(
        [userId],
        [spaceId],
        null,
        async (tx) => {
          const actor = await tx.sharedActor.findFirst({
            where: { id: actorId, userId, spaceId },
          });
          if (!actor) return;
          if (erase && (await this.accountActive(tx, userId)))
            throw new ForbiddenException({
              code: 'ACCOUNT_ERASURE_NOT_AUTHORIZED',
            });
          if (
            !erase &&
            !(await tx.contextAccess.findFirst({
              where: {
                spaceId,
                actorId,
                state: { in: ['ACTIVE', 'SUSPENDED'] },
                joinedAt: { lte: closedAt },
              },
            }))
          )
            return;
          const custody = await tx.sharedCustody.findUniqueOrThrow({
            where: { spaceId },
          });
          const record: SharedControlRecord = {
            id: randomUUID(),
            spaceId,
            version: String(custody.authorizationVersion + 1n),
            action: erase ? 'actor.erase' : 'account.exit',
            resourceId: actorId,
            outcome: 'INTENT',
            at: new Date().toISOString(),
          };
          await this.control.append(record);
          intents.push(record);
          const accesses = await tx.contextAccess.findMany({
            where: {
              spaceId,
              actorId,
              state: { in: ['ACTIVE', 'SUSPENDED'] },
              ...(erase ? {} : { joinedAt: { lte: closedAt } }),
            },
          });
          for (const access of accesses) {
            const endedAt = new Date(
              Math.max(closedAt.getTime(), access.joinedAt.getTime()),
            );
            await tx.contextAccess.update({
              where: { id: access.id },
              data: {
                state: erase ? 'ERASED' : 'LEFT',
                endedAt,
                revision: { increment: 1 },
              },
            });
            await tx.contextAccessInterval.update({
              where: {
                accessId_generation: {
                  accessId: access.id,
                  generation: access.generation,
                },
              },
              data: { endedAt },
            });
          }
          const members = await tx.contextAccess.findMany({
            where: {
              spaceId,
              scopeId: spaceId,
              memberRole: { not: null },
              state: { in: ['ACTIVE', 'SUSPENDED'] },
            },
          });
          let remaining = 0;
          for (const member of members) {
            const sa = await tx.sharedActor.findUniqueOrThrow({
              where: { id: member.actorId },
            });
            if (
              sa.userId &&
              (await this.accountActive(tx, sa.userId)) &&
              !(await this.endedByClosure(tx, sa.userId, member.joinedAt))
            )
              remaining++;
          }
          const primary = custody.primaryOwnerAccessId
            ? await tx.contextAccess.findUnique({
                where: { id: custody.primaryOwnerAccessId },
              })
            : null;
          const primaryActor =
            primary &&
            (await tx.sharedActor.findUnique({
              where: { id: primary.actorId },
            }));
          const primaryGone =
            !primary ||
            primary.state !== 'ACTIVE' ||
            !primaryActor?.userId ||
            !(await this.accountActive(tx, primaryActor.userId, true)) ||
            (await this.endedByClosure(
              tx,
              primaryActor.userId,
              primary.joinedAt,
            ));
          const state = [
            'CLEANUP_PENDING',
            'WAITING_OBLIGATIONS',
            'BLOCKED_POLICY',
            'PURGING',
            'FAILED',
            'DELETED',
          ].includes(custody.state)
            ? custody.state
            : remaining === 0
              ? 'CLOSING_GRACE'
              : primaryGone
                ? 'OWNER_EXIT_FROZEN'
                : custody.state;
          if (
            state !== custody.state &&
            ['CLOSING_GRACE', 'OWNER_EXIT_FROZEN'].includes(state)
          ) {
            if (['CONVERSATION', 'MEETING'].includes(custody.kind))
              await tx.sharedLifecycleJob.updateMany({
                where: { custodyId: spaceId, state: 'OWNER_EXIT_FROZEN' },
                data: {
                  state: 'CANCELED',
                  recoveryHash: null,
                  leaseUntil: null,
                  revision: { increment: 1 },
                  progress: { stage: 'SUPERSEDED_BY_LAST_DEPARTURE' },
                },
              });
            const all = await tx.contextAccess.findMany({
              where: { spaceId, scopeId: spaceId, memberRole: { not: null } },
            });
            let effective = closedAt;
            for (const entry of all) {
              if (entry.endedAt && entry.endedAt > effective)
                effective = entry.endedAt;
              const sa = await tx.sharedActor.findUniqueOrThrow({
                where: { id: entry.actorId },
              });
              const exit =
                sa.userId &&
                (await tx.sharedExitWork.findUnique({
                  where: { userId: sa.userId },
                }));
              if (
                exit &&
                exit.closedAt >= entry.joinedAt &&
                exit.closedAt > effective
              )
                effective = exit.closedAt;
            }
            const generation = custody.closureGeneration + 1,
              deadline = new Date(effective.getTime() + RECOVERY_WINDOW_MS);
            await tx.sharedLifecycleJob.create({
              data: {
                id: randomUUID(),
                custodyId: spaceId,
                spaceId,
                generation,
                state,
                effectiveDepartureAt: effective,
                recoveryDeadline: deadline,
                retentionPolicyVersion: custody.retentionPolicyVersion,
                nextAt: state === 'CLOSING_GRACE' ? deadline : effective,
              },
            });
            await tx.sharedCustody.update({
              where: { spaceId },
              data: { state, closureGeneration: generation },
            });
            await this.invalidateOffers(tx, spaceId, effective);
          }
          if (erase) {
            if (custody.kind === 'COMPANY')
              await this.companyErasure.erase(tx, spaceId, actorId);
            await tx.contextAccess.updateMany({
              where: { actorId, spaceId, state: { in: ['LEFT', 'REVOKED'] } },
              data: { state: 'ERASED', revision: { increment: 1 } },
            });
            await tx.sharedActor.update({
              where: { id: actorId },
              data: { userId: null, state: 'ERASED', erasedAt: new Date() },
            });
          }
          await this.effects(
            tx,
            { userId, requestId: record.id, correlationId: record.id },
            {
              spaceId,
              scopeId: spaceId,
              actorId,
              accessId: '',
              generation: 0,
              role: 'OWNER',
              authorizationVersion: custody.authorizationVersion,
              capability: 'membership.member',
            },
            record.action,
            actorId,
            record.id,
          );
        },
        async () => {
          for (const record of intents)
            await this.control.append({
              ...record,
              outcome: 'ABORTED',
              at: new Date().toISOString(),
            });
          intents.length = 0;
        },
      );
      for (const record of intents)
        await this.control.append({
          ...record,
          outcome: 'COMMITTED',
          at: new Date().toISOString(),
        });
    } catch (error) {
      if (knownRollback(error))
        for (const record of intents)
          await this.control.append({
            ...record,
            outcome: 'ABORTED',
            at: new Date().toISOString(),
          });
      throw error;
    }
  }
  /** Durable, keyset-bounded fanout. Claim locks never wait for custody locks. */
  async consumeExit() {
    const work = (
      await this.db.client.$queryRaw<
        SharedExitWork[]
      >`SELECT * FROM "SharedExitWork" WHERE "completedAt" IS NULL AND attempts<5 AND "nextAt"<=clock_timestamp() ORDER BY "nextAt","userId" LIMIT 1`
    )[0];
    if (!work) return false;
    try {
      const actors = await this.db.client.sharedActor.findMany({
        where: {
          userId: work.userId,
          ...(work.afterActorId ? { id: { gt: work.afterActorId } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 25,
      });
      for (const actor of actors) {
        await this.exitActor(
          work.userId,
          actor.id,
          actor.spaceId,
          work.closedAt,
          false,
        );
        const result = await this.db.client.sharedExitWork.updateMany({
          where: { userId: work.userId, revision: work.revision },
          data: { afterActorId: actor.id },
        });
        if (result.count !== 1) return true;
      }
      if (actors.length < 25)
        await this.db.client.sharedExitWork.updateMany({
          where: { userId: work.userId, revision: work.revision },
          data: { completedAt: new Date(), failureCode: null, attempts: 0 },
        });
    } catch {
      await this.db.client.sharedExitWork.updateMany({
        where: {
          userId: work.userId,
          revision: work.revision,
          attempts: work.attempts,
        },
        data: {
          attempts: { increment: 1 },
          revision: { increment: 1 },
          failureCode: 'SHARED_EXIT_REQUIRES_REVIEW',
          nextAt: new Date(
            Date.now() + Math.min(3600000, 1000 * 2 ** work.attempts),
          ),
        },
      });
    }
    return true;
  }
  /** Bounded erasure pass BEFORE Personal owner locks; shared obligations never gate this pass. */
  async prepareIdentityErasure(userId: string, closedAt: Date) {
    const identity = await this.identity.current(this.db.client, userId);
    const invitations = await this.db.client.contextInvitation.findMany({
      where: {
        state: 'PENDING',
        OR: [
          { recipientUserId: userId },
          ...(identity
            ? [{ recipientEmail: this.identity.canonicalEmail(identity.email) }]
            : []),
        ],
      },
      orderBy: { id: 'asc' },
      take: 25,
    });
    for (const invitation of invitations) {
      const records: SharedControlRecord[] = [];
      const abort = async () => {
        for (const r of records)
          await this.control.append({
            ...r,
            outcome: 'ABORTED',
            at: new Date().toISOString(),
          });
        records.length = 0;
      };
      try {
        await this.transaction(
          [userId],
          [invitation.spaceId],
          null,
          async (tx) => {
            if (await this.accountActive(tx, userId))
              throw new ForbiddenException();
            const currentIdentity = await this.identity.current(tx, userId),
              row = await tx.contextInvitation.findUniqueOrThrow({
                where: { id: invitation.id },
              });
            if (
              row.state !== 'PENDING' ||
              (row.recipientUserId !== userId &&
                row.recipientEmail !==
                  (currentIdentity
                    ? this.identity.canonicalEmail(currentIdentity.email)
                    : null))
            )
              return;
            const custody = await tx.sharedCustody.findUniqueOrThrow({
              where: { spaceId: row.spaceId },
            });
            const record: SharedControlRecord = {
              id: randomUUID(),
              spaceId: row.spaceId,
              version: String(custody.authorizationVersion + 1n),
              action: 'invitation.recipient.erase',
              resourceId: row.id,
              outcome: 'INTENT',
              at: new Date().toISOString(),
            };
            await this.control.append(record);
            records.push(record);
            const actor =
              (await tx.sharedActor.findFirst({
                where: { spaceId: row.spaceId, userId },
              })) ??
              (await tx.sharedActor.create({
                data: {
                  id: randomUUID(),
                  spaceId: row.spaceId,
                  userId,
                  state: 'ACTIVE',
                },
              }));
            await tx.contextInvitation.update({
              where: { id: row.id },
              data: {
                state: 'REVOKED',
                endedAt: (
                  await tx.$queryRaw<
                    { now: Date }[]
                  >`SELECT clock_timestamp() AS now`
                )[0]!.now,
                recipientUserId: null,
                recipientEmail: null,
                proofHash: null,
                revision: { increment: 1 },
              },
            });
            await this.offerEffect(
              tx,
              { userId, requestId: record.id, correlationId: record.id },
              row.spaceId,
              actor.id,
              record.action,
              row.id,
              record.id,
            );
          },
          abort,
        );
        for (const r of records)
          await this.control.append({
            ...r,
            outcome: 'COMMITTED',
            at: new Date().toISOString(),
          });
      } catch (error) {
        if (knownRollback(error)) await abort();
        throw error;
      }
    }
    const actors = await this.db.client.sharedActor.findMany({
      where: { userId },
      orderBy: { id: 'asc' },
      take: 25,
    });
    for (const actor of actors)
      await this.exitActor(userId, actor.id, actor.spaceId, closedAt, true);
    return actors.length === 0 && invitations.length === 0;
  }
  /** Explicit reconciliation under the same custody fence, including lost-connection outcomes. */
  async reconcileControl(spaceId: string) {
    uuid.parse(spaceId);
    const records = (await this.control.records()).filter(
      (r) => r.spaceId === spaceId,
    );
    const terminal = new Set(
      records.filter((r) => r.outcome !== 'INTENT').map((r) => r.id),
    );
    const live = await this.db.client.sharedCustody.findUnique({
      where: { spaceId },
    });
    return this.transaction([], live ? [spaceId] : [], null, async (tx) => {
      if (!live) {
        const retired = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "SharedLifecycleJob" WHERE "custodyId"=${spaceId}::uuid AND state='DELETED' AND "spaceId" IS NULL ORDER BY id FOR UPDATE`;
        if (
          !retired.length ||
          (await tx.sharedCustody.findUnique({ where: { spaceId } }))
        )
          throw new NotFoundException();
      }
      for (const record of records.filter(
        (r) => r.outcome === 'INTENT' && !terminal.has(r.id),
      )) {
        const effect = await tx.sharedOutboxEvent.findUnique({
          where: { auditId: record.id },
          include: { SharedAuditEvent: true },
        });
        const lifecycle = await tx.sharedLifecycleEffect.findUnique({
          where: { id: record.id },
        });
        if (
          effect &&
          (effect.spaceId !== spaceId ||
            effect.authorizationVersion !== BigInt(record.version) ||
            effect.action !== record.action ||
            effect.SharedAuditEvent.resourceId !== record.resourceId)
        )
          throw new ConflictException();
        if (
          lifecycle &&
          ((lifecycle.custodyId !== spaceId && lifecycle.spaceId !== spaceId) ||
            lifecycle.authorizationVersion !== BigInt(record.version) ||
            lifecycle.action !== record.action ||
            lifecycle.jobId !== record.resourceId)
        )
          throw new ConflictException();
        if (
          !effect &&
          !lifecycle &&
          (await this.control.replayEvidence()).some((e) => e.id === record.id)
        )
          throw new ConflictException({ code: 'UNCERTAIN_RESTORE_OUTCOME' });
        if (!live && !effect && !lifecycle)
          throw new ConflictException({ code: 'LIFECYCLE_EFFECT_REQUIRED' });
        await this.control.append({
          ...record,
          outcome: effect || lifecycle ? 'COMMITTED' : 'ABORTED',
          at: new Date().toISOString(),
        });
      }
    });
  }
  async verifyRestoreFloor(
    tx: Prisma.TransactionClient = this.db.client,
    allowNewInstallation = false,
  ) {
    if (!this.config.SHARED_CONTROL_ACTIVE_KEY_ID) return;
    const rows = await tx.$queryRaw<
      { seconds: number }[]
    >`SELECT EXTRACT(EPOCH FROM "before")::float8 AS seconds FROM "SharedEvidenceFloor" WHERE id=1`;
    if (
      allowNewInstallation &&
      rows[0]?.seconds === 0 &&
      !(await tx.sharedCustody.count()) &&
      !(await tx.sharedLifecycleJob.count())
    )
      return;
    const floor = (await this.controlView(tx)).floor;
    if (!rows[0] || Math.round(rows[0].seconds * 1000) !== Date.parse(floor))
      throw new ForbiddenException({
        code: 'SHARED_BACKUP_CUTOFF_REPLAY_REQUIRED',
      });
  }
  async restoreRestrictions(
    spaceId: string,
    fileEffect: (
      tx: Prisma.TransactionClient,
      scope: SharedRestoreScope,
      fileId: string | null,
    ) => Promise<void>,
  ) {
    this.enabled();
    uuid.parse(spaceId);
    const records = (await this.control.records()).filter(
        (r) => r.spaceId === spaceId,
      ),
      evidence = await this.control.replayEvidence();
    const terminal = new Map(
      records
        .filter((r) => r.outcome !== 'INTENT')
        .map((r) => [r.id, r.outcome]),
    );
    if (records.some((r) => r.outcome === 'INTENT' && !terminal.has(r.id)))
      throw new ConflictException({ code: 'UNRESOLVED_RESTORE_INTENT' });
    const committed = [
      ...new Map(
        records.filter((r) => r.outcome === 'COMMITTED').map((r) => [r.id, r]),
      ).values(),
    ].sort((a, b) => (BigInt(a.version) < BigInt(b.version) ? -1 : 1));
    const actorHints = await this.db.client.sharedActor.findMany({
      where: { spaceId, userId: { not: null } },
      select: { userId: true },
    });
    const users = [
      ...new Set(actorHints.flatMap((a) => (a.userId ? [a.userId] : []))),
    ].sort();
    return this.transaction(users, [spaceId], null, async (tx) => {
      await this.verifyRestoreFloor(tx);
      let c = await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId } }),
        count = 0;
      for (const record of committed
        .filter((r) => BigInt(r.version) > c.authorizationVersion)
        .slice(0, 25)) {
        const candidates = evidence.filter((e) => e.id === record.id);
        if (
          !candidates.length ||
          candidates.some(
            (e) => JSON.stringify(e) !== JSON.stringify(candidates[0]),
          )
        )
          throw new ConflictException({
            code: 'MISSING_OR_CONFLICTING_REPLAY_EVIDENCE',
          });
        const r = candidates[0]!;
        if (
          r.spaceId !== spaceId ||
          r.version !== record.version ||
          r.action !== record.action ||
          r.resourceId !== record.resourceId
        )
          throw new ConflictException();
        if (r.action === 'file.delete' && r.resourceId) {
          let open = true;
          const scope: SharedRestoreScope = {
            spaceId,
            verify: (client) => {
              if (!open || client !== tx) throw new ForbiddenException();
            },
          };
          try {
            await fileEffect(tx, scope, r.resourceId);
          } finally {
            open = false;
          }
        }
        await applySharedReplay(tx, r);
        c = await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId } });
        count++;
      }
      const complete = !committed.some(
        (r) => BigInt(r.version) > c.authorizationVersion,
      );
      if (complete)
        await this.control.assertCurrent(spaceId, c.authorizationVersion);
      let open = true;
      const scope: SharedRestoreScope = {
        spaceId,
        verify: (client) => {
          if (!open || client !== tx) throw new ForbiddenException();
        },
      };
      try {
        await fileEffect(tx, scope, null);
      } finally {
        open = false;
      }
      return { processed: count, complete };
    });
  }
  async restoredFileEffect(
    spaceId: string,
    work: (
      tx: Prisma.TransactionClient,
      scope: SharedRestoreScope,
    ) => Promise<void>,
  ) {
    this.enabled();
    return this.transaction([], [spaceId], null, async (tx) => {
      await this.verifyRestoreFloor(tx);
      const c = await tx.sharedCustody.findUniqueOrThrow({
        where: { spaceId },
      });
      await this.control.assertCurrent(spaceId, c.authorizationVersion);
      let open = true;
      const scope: SharedRestoreScope = {
        spaceId,
        verify: (client) => {
          if (!open || client !== tx) throw new ForbiddenException();
        },
      };
      try {
        await work(tx, scope);
      } finally {
        open = false;
      }
    });
  }
  /** Owner facades use this AFTER current authority; payload bodies never enter the receipt. */
  async receipt(
    tx: Prisma.TransactionClient,
    authority: SharedAuthority,
    request: SharedRequest,
    input: { operation: string; key: string; fingerprint: string },
    work: () => Promise<{ id: string; statusCode: number }>,
  ) {
    const access = authority.require(
      tx,
      request.spaceId,
      request.capability,
      request.resource,
      request.scopeId,
    );
    z.string()
      .regex(/^[a-z][a-z0-9.]{0,79}$/)
      .parse(input.operation);
    z.string().min(1).max(200).parse(input.key);
    z.string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(input.fingerprint);
    const now = (
        await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
      )[0]!.now,
      keyHash = hash(input.key);
    const unique = {
      spaceId: access.spaceId,
      scopeId: access.scopeId,
      actorId: access.actorId,
      operation: input.operation,
      keyHash,
    };
    const old = await tx.sharedMutationReceipt.findUnique({
      where: { spaceId_scopeId_actorId_operation_keyHash: unique },
    });
    if (old && old.expiresAt > now) {
      if (old.fingerprint !== input.fingerprint) throw new ConflictException();
      return { id: old.resultId, statusCode: old.statusCode };
    }
    if (old) await tx.sharedMutationReceipt.delete({ where: { id: old.id } });
    const result = await work();
    uuid.parse(result.id);
    await tx.sharedMutationReceipt.create({
      data: {
        id: randomUUID(),
        ...unique,
        fingerprint: input.fingerprint,
        resultId: result.id,
        statusCode: result.statusCode,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 86400000),
      },
    });
    return result;
  }
}
import { assertRuntimeConfiguration } from '../../../platform/configuration/runtime.js';
import { configurationAction } from '../../../platform/configuration/action-context.js';
