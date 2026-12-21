import { teamCompletionPaths } from './team-completion-openapi.js';
import {
  RecoverableItemPageSchema,
  RecoverableItemQuerySchema,
} from './recovery.js';
export function recoveryPaths() {
  return teamCompletionPaths(
    [
      {
        path: '/me/recoverable-items',
        method: 'get',
        query: RecoverableItemQuerySchema,
        output: RecoverableItemPageSchema,
      },
    ],
    {
      prefix: 'recovery',
      tag: 'recovery',
      description:
        'Items the authenticated custodian can still recover; hints only, each recovery re-verifies',
    },
  );
}
