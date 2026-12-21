import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import * as c from '@mehran/api-contracts';
import { DatabaseService } from '../../platform/database/database.service.js';
import type { RequestActor } from '../../platform/auth/request-actor.js';
import { SharedLifecycleService } from '../spaces/public/index.js';
import { projectRecoveryTitles } from '../projects/public/index.js';
import { teamRecoveryTitles } from '../teams/public/index.js';
import { companyRecoveryTitles } from '../companies/public/index.js';
import {
  socialGroupRecoveryTitles,
  socialDeletedActivities,
} from '../social/public/index.js';
import { conversationRecoveryTitles } from '../messaging/public/index.js';
import { meetingRecoveryTitles } from '../meetings/public/index.js';
type Item = z.infer<typeof c.RecoverableItemSchema>;
type Kind = Item['kind'];
const SOURCES = 500;
/** ISO instants sort lexicographically, so this key gives a stable deadline order and cursor. */
const key = (i: Item) => `${i.recoveryDeadline}|${i.kind}|${i.id}`;
const encode = (i: Item) => Buffer.from(key(i)).toString('base64url');
/**
 * BE-01: composes the durable custodian-scoped recoverable directory. The lifecycle owner
 * (spaces) lists only jobs whose recorded custodian is the caller; each owning module
 * supplies titles. Ordinary directories are untouched, and recovery still re-verifies.
 */
@Injectable()
export class RecoverableItemsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(SharedLifecycleService)
    private readonly lifecycle: SharedLifecycleService,
  ) {}
  async list(
    actor: RequestActor,
    q: z.infer<typeof c.RecoverableItemQuerySchema>,
  ): Promise<z.infer<typeof c.RecoverableItemPageSchema>> {
    const now = new Date();
    const jobs = await this.lifecycle.recoverableFor(
      actor.userId,
      now,
      SOURCES,
    );
    const client = this.db.client;
    const ids = (kind: string) =>
      jobs.filter((j) => j.kind === kind).map((j) => j.custodyId);
    const titles = new Map<string, string | null>();
    for (const [kind, load] of [
      ['PROJECT', projectRecoveryTitles],
      ['TEAM', teamRecoveryTitles],
      ['COMPANY', companyRecoveryTitles],
      ['SOCIAL_GROUP', socialGroupRecoveryTitles],
      ['CONVERSATION', conversationRecoveryTitles],
      ['MEETING', meetingRecoveryTitles],
    ] as const) {
      const wanted = ids(kind);
      if (wanted.length)
        for (const [id, title] of await load(client, wanted))
          titles.set(`${kind}:${id}`, title);
    }
    const items: Item[] = jobs.map((j) => ({
      kind: j.kind as Kind,
      id: j.custodyId,
      title: titles.get(`${j.kind}:${j.custodyId}`) ?? null,
      state: j.state as Item['state'],
      recoveryDeadline: j.recoveryDeadline.toISOString(),
      generation: j.generation,
      revision: j.revision,
    }));
    for (const a of await socialDeletedActivities(
      client,
      actor.userId,
      now,
      SOURCES,
    ))
      items.push({
        kind: 'SOCIAL_ACTIVITY',
        id: a.id,
        title: a.title,
        state: 'DELETED',
        recoveryDeadline: a.recoverUntil!.toISOString(),
        generation: null,
        revision: a.revision,
      });
    items.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    const after = q.after ? Buffer.from(q.after, 'base64url').toString() : null;
    const start = after === null ? 0 : items.findIndex((i) => key(i) > after);
    const rest = start < 0 ? [] : items.slice(start);
    const page = rest.slice(0, q.limit);
    return c.RecoverableItemPageSchema.parse({
      items: page,
      nextCursor: rest.length > q.limit ? encode(page[page.length - 1]!) : null,
    });
  }
}
