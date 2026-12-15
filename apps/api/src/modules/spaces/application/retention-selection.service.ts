import { SpacesService } from './spaces.service.js';
import { APP_CONFIG } from '../../../bootstrap/configuration.module.js';
import type { AppConfig } from '../../../bootstrap/environment.js';
import { personalRetentionPolicy } from './personal-retention.js';
import { writeAudit } from '../../../platform/audit/audit.service.js';
import {
  Inject,
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import * as c from '@mehran/api-contracts';
import type { z } from 'zod';
import type {
  Prisma,
  SharedRetentionPolicy,
} from '../../../generated/prisma/client.js';
import { DatabaseService } from '../../../platform/database/database.service.js';
import type { RequestActor } from '../../../platform/auth/request-actor.js';
import { SharedKernel } from './shared-kernel.service.js';
import { CollaborationService } from './collaboration.service.js';
import { SharedRetentionSchema } from './shared-retention.js';
import { retentionTransition } from './retention-transition.js';
type Policy = z.infer<typeof SharedRetentionSchema>;
const contexts = c.RetentionContextSchema.options as readonly string[];
/**
 * OD-1/R1/R2 (owner-approved): Space Managers select from the immutable,
 * operator-approved catalog only; after creation retention may only grow.
 * Holds, obligations, holds-based lifecycle evidence and Company custody
 * plans keep their existing guards; nothing is deleted or rewritten here.
 */
@Injectable()
export class RetentionSelectionService {
  constructor(
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SharedKernel) private readonly kernel: SharedKernel,
    @Inject(CollaborationService)
    private readonly collaboration: CollaborationService,
  ) {}
  private parse(row: SharedRetentionPolicy | null) {
    const parsed = row && SharedRetentionSchema.safeParse(row.configuration);
    return parsed?.success && parsed.data.policyVersion === row!.version
      ? { policy: parsed.data, createdAt: row!.createdAt }
      : null;
  }
  private summary(p: { policy: Policy; createdAt: Date }) {
    const rule = (k: keyof Policy['classRules']) => ({
      retainAfterClosureSeconds:
        p.policy.classRules[k].retainAfterClosureSeconds,
      disposalAction: p.policy.classRules[k].disposalAction,
    });
    return c.RetentionPolicySummarySchema.parse({
      version: p.policy.policyVersion,
      applicableContexts: p.policy.applicableContexts,
      marketScope: p.policy.marketScope,
      classRules: {
        workContent: rule('workContent'),
        commentsHistory: rule('commentsHistory'),
        filesDerivatives: rule('filesDerivatives'),
        exports: rule('exports'),
        accessAuditLifecycle: rule('accessAuditLifecycle'),
      },
      createdAt: p.createdAt.toISOString(),
    });
  }
  private async policy(tx: Prisma.TransactionClient, version: string) {
    const p = this.parse(
      await tx.sharedRetentionPolicy.findUnique({ where: { version } }),
    );
    if (!p) throw new NotFoundException();
    return p;
  }
  /**
   * Platform Admin view of the same catalog. The Personal policy is the single
   * owner-approved policy, not any account's data, so it needs no ordinary actor;
   * Team/Company keep the ordinary catalog path and its Shared kernel gate.
   */
  async adminCatalog(query: { context: 'TEAM' | 'COMPANY' | 'PERSONAL' }) {
    if (query.context === 'PERSONAL')
      return c.RetentionPolicyCatalogSchema.parse({
        items: [
          personalRetentionPolicy(this.config.PERSONAL_ERASURE_POLICY_VERSION),
        ],
      });
    return this.catalog(query);
  }
  /** Applicable catalog entries; holds and obligations are never disclosed. */
  async catalog(
    query: z.infer<typeof c.RetentionPolicyCatalogQuerySchema>,
    actor?: RequestActor,
  ) {
    if (query.context === 'PERSONAL') {
      if (!actor) throw new NotFoundException();
      const scope = await this.spaces.authorizePersonal(actor);
      await this.db.client.$transaction((tx) => scope.fence(tx));
      return c.RetentionPolicyCatalogSchema.parse({
        items: [
          personalRetentionPolicy(this.config.PERSONAL_ERASURE_POLICY_VERSION),
        ],
      });
    }
    this.kernel.assertEnabled();
    const q = c.RetentionPolicyCatalogQuerySchema.parse(query);
    const rows = await this.db.client.sharedRetentionPolicy.findMany({
      orderBy: { version: 'asc' },
      take: 1000,
    });
    return c.RetentionPolicyCatalogSchema.parse({
      items: rows
        .map((r) => this.parse(r))
        .filter(
          (p): p is NonNullable<typeof p> =>
            !!p &&
            p.policy.applicableContexts.some(
              (context) => context === q.context,
            ),
        )
        .slice(0, 200)
        .map((p) => this.summary(p)),
    });
  }
  async current(actor: RequestActor, spaceId: string) {
    if (await this.isPersonal(spaceId)) return this.personal(actor, spaceId);
    this.kernel.assertEnabled();
    const domain = await this.db.client.domainScopeCustody.findUnique({
      where: { scopeId: spaceId },
    });
    return this.kernel.run(
      actor,
      { userIds: [], spaceIds: [spaceId] },
      [
        {
          spaceId,
          scopeId: spaceId,
          capability: 'task.read',
          allowArchived: true,
        },
      ],
      async (tx, a) => {
        a.require(tx, spaceId, 'task.read');
        const custody = domain
          ? await tx.domainScopeCustody.findUniqueOrThrow({
              where: { scopeId: spaceId },
            })
          : await tx.sharedCustody.findUniqueOrThrow({ where: { spaceId } });
        if (!contexts.includes(custody.kind)) throw new NotFoundException();
        return c.SpaceRetentionSchema.parse({
          spaceId,
          kind: custody.kind,
          policy: this.summary(
            await this.policy(tx, custody.retentionPolicyVersion),
          ),
          revision: custody.revision,
          canChange:
            !domain &&
            ['ACTIVE', 'ARCHIVED'].includes(custody.state) &&
            a.has(tx, spaceId, 'settings.manage'),
        });
      },
      undefined,
      [
        {
          spaceId,
          scopeId: spaceId,
          capability: 'settings.manage',
          allowArchived: true,
        },
      ],
    );
  }
  async isPersonal(spaceId: string) {
    return (
      (
        await this.db.client.space.findUnique({
          where: { id: spaceId },
          select: { kind: true },
        })
      )?.kind === 'PERSONAL'
    );
  }
  private async personal(
    actor: RequestActor,
    spaceId: string,
    change?: { revision: number; version: string },
  ) {
    const scope = await this.spaces.authorizePersonal(actor);
    if (scope.spaceId !== spaceId) throw new NotFoundException();
    return this.db.client.$transaction(async (tx) => {
      await scope.fence(tx);
      const settings = await tx.userSettings.findUniqueOrThrow({
        where: { userId: actor.userId },
      });
      const policy = personalRetentionPolicy(
        this.config.PERSONAL_ERASURE_POLICY_VERSION,
      );
      if (change) {
        if (settings.revision !== change.revision)
          throw new ConflictException({ code: 'STALE_REVISION' });
        if (change.version !== policy.version)
          throw new ConflictException({
            code: 'PERSONAL_RETENTION_POLICY_UNAVAILABLE',
          });
        await writeAudit(tx, {
          action: 'PERSONAL_RETENTION_CONFIRM',
          outcome: 'SUCCEEDED',
          actorUserId: actor.userId,
          requestId: actor.requestId,
          correlationId: actor.correlationId,
          resourceId: spaceId,
        });
      }
      return c.SpaceRetentionSchema.parse({
        spaceId,
        kind: 'PERSONAL',
        policy,
        revision: settings.revision,
        canChange: false,
      });
    });
  }
  async change(
    actor: RequestActor,
    spaceId: string,
    revision: number,
    input: z.infer<typeof c.SpaceRetentionChangeSchema>,
  ) {
    const body = c.SpaceRetentionChangeSchema.parse(input);
    if (await this.isPersonal(spaceId))
      return this.personal(actor, spaceId, {
        revision,
        version: body.policyVersion,
      });
    this.kernel.assertEnabled();
    if (
      await this.db.client.domainScopeCustody.findUnique({
        where: { scopeId: spaceId },
      })
    )
      throw new ConflictException({ code: 'RETENTION_DOMAIN_SCOPED' });
    return this.collaboration.signed(
      actor,
      spaceId,
      [],
      'retention.change',
      spaceId,
      async (tx, now, locked, begin) => {
        const access = await this.kernel.participantAuthority(
          tx,
          actor,
          actor.userId,
          { spaceId, scopeId: spaceId, capability: 'settings.manage' },
          locked,
        );
        await tx.$queryRaw`SELECT 1 FROM "SharedCustody" WHERE "spaceId"=${spaceId}::uuid FOR UPDATE`;
        const custody = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        if (custody.revision !== revision)
          throw new ConflictException({ code: 'STALE_REVISION' });
        if (!['ACTIVE', 'ARCHIVED'].includes(custody.state))
          throw new ConflictException({ code: 'RETENTION_CUSTODY_CLOSING' });
        if (body.policyVersion === custody.retentionPolicyVersion)
          throw new ConflictException({ code: 'RETENTION_UNCHANGED' });
        if (
          await tx.companyCustodyTransfer.count({
            where: {
              OR: [{ sourceCustodyId: spaceId }, { companyId: spaceId }],
              appliedAt: null,
              expiresAt: { gt: now },
            },
          })
        )
          throw new ConflictException({ code: 'RETENTION_TRANSFER_PENDING' });
        const current = await this.policy(tx, custody.retentionPolicyVersion),
          next = await this.policy(tx, body.policyVersion),
          refusal = retentionTransition(
            current.policy,
            next.policy,
            custody.kind,
          );
        if (refusal) throw new ConflictException({ code: refusal });
        const auditId = await begin();
        const updated = await tx.sharedCustody.update({
          where: { spaceId },
          data: {
            retentionPolicyVersion: next.policy.policyVersion,
            revision: { increment: 1 },
          },
        });
        await this.kernel.offerEffect(
          tx,
          actor,
          spaceId,
          access.actorId,
          'retention.change',
          spaceId,
          auditId,
        );
        // offerEffect may advance custody bookkeeping; serve the committed revision.
        const final = await tx.sharedCustody.findUniqueOrThrow({
          where: { spaceId },
        });
        return c.SpaceRetentionSchema.parse({
          spaceId,
          kind: updated.kind,
          policy: this.summary(next),
          revision: final.revision,
          canChange: true,
        });
      },
    );
  }
}
