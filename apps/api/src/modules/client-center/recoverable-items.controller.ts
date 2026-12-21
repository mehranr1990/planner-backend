import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import type { z } from 'zod';
import * as c from '@mehran/api-contracts';
import { ZodValidationPipe } from '../../bootstrap/zod-validation.pipe.js';
import { VerifiedSessionGuard } from '../../platform/auth/session.guard.js';
import { CurrentActor } from '../../platform/auth/request-actor.js';
import type { RequestActor } from '../../platform/auth/request-actor.js';
import { CollaborationGuard } from '../spaces/public/index.js';
import { RecoverableItemsService } from './recoverable-items.service.js';
/** BE-01: the caller's own recoverable items; no workspace id, no other user's data. */
@Controller('me/recoverable-items')
@UseGuards(VerifiedSessionGuard, CollaborationGuard)
export class RecoverableItemsController {
  constructor(
    @Inject(RecoverableItemsService)
    private readonly service: RecoverableItemsService,
  ) {}
  @Get()
  list(
    @CurrentActor() actor: RequestActor,
    @Query(new ZodValidationPipe(c.RecoverableItemQuerySchema))
    q: z.infer<typeof c.RecoverableItemQuerySchema>,
  ) {
    return this.service.list(actor, q);
  }
}
