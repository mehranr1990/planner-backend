// P10 (owner decision 2026-12-23): DEPRECATION METADATA AND MIGRATION NOTES ONLY.
// No route is removed, disabled or changed; behaviour, schemas, auth and
// compatibility signatures are untouched (signatures ignore description and
// deprecated). Every retained operation keeps working: no removal date.
type Ref = { method: 'get' | 'post'; path: string };
type Entry = {
  method: 'get' | 'post';
  path: string;
  deprecated: boolean;
  replacement: Ref[];
  notes: string[];
};
const base = '/api/v1';
const fin = `${base}/companies/{id}/contexts/{scopeId}/finance`;
const conv = `${base}/conversations/{id}`;
const proj = `${base}/projects/{projectId}`;
const entries: Entry[] = [
  {
    method: 'post',
    path: `${fin}/budgets/{target}/adjustments`,
    deprecated: true,
    replacement: [
      { method: 'post', path: `${fin}/budgets/{budgetId}/change-requests` },
      { method: 'get', path: `${fin}/budget-change-requests/{requestId}` },
      {
        method: 'post',
        path: `${fin}/budget-change-requests/{requestId}/decision`,
      },
      {
        method: 'post',
        path: `${fin}/budget-change-requests/{requestId}/withdraw`,
      },
    ],
    notes: [
      'Migration: this route ALWAYS answers 409 BUDGET_CHANGE_APPROVAL_REQUIRED (after the 404/412 checks); it has no success path. Create a budget change request with POST .../finance/budgets/{budgetId}/change-requests (requires Idempotency-Key), then read, decide or withdraw it through the budget-change-requests operations. Budget archive is unchanged (PATCH .../finance/budgets/{target}/archive).',
      'Known consumers: no Backend smoke script or CI job calls this route; Client source has no caller (generated types only).',
    ],
  },
  {
    method: 'post',
    path: `${fin}/approvals/{target}/decision`,
    deprecated: true,
    replacement: [
      {
        method: 'post',
        path: `${fin}/approvals/{approvalId}/decision-receipts`,
      },
    ],
    notes: [
      'Migration: same service logic, input and output schemas, If-Match revision check and permission as the replacement. Difference: the replacement REQUIRES an Idempotency-Key header (this route does not). This is the Company financial approval decision; the legacy expense family (expenses/{target}/decision, submit, reviewer) is a separate set of operations and is not deprecated.',
      'Known consumers: no Backend smoke script or CI job calls this route; Client source decides through decision-receipts (generated types only reference this route).',
    ],
  },
  {
    method: 'get',
    path: `${conv}/timeline`,
    deprecated: true,
    replacement: [
      { method: 'get', path: `${conv}/media-timeline` },
      { method: 'get', path: `${conv}/recovery` },
    ],
    notes: [
      'Migration: this route returns only TEXT and FORWARD entries with a {content:{text}} projection and an "advanced-changes:" cursor. media-timeline returns every kind (including MEDIA) with text, attachments and state, skips HIDDEN entries, and uses a different page shape and cursor (hasMore, changeCursor). Use recovery for resync. Membership gate and history-after-join rules are the same. The response schema stays in components because pins, threads, mentions and message-search share it.',
      'Known consumers: Backend smoke tooling/scripts/p5-02-smoke.ts calls this route (not in the CI workflow); Backend service tests in messaging.spec.ts exercise the shared service method; the Client uses its generated response type only (ApiItem in api-messaging-repository.ts), not the HTTP call.',
    ],
  },
  {
    method: 'get',
    path: `${conv}/message-changes`,
    deprecated: true,
    replacement: [{ method: 'get', path: `${conv}/media-changes` }],
    notes: [
      'Migration: media-changes is a superset. This route filters to TEXT and FORWARD (cursor context "advanced-changes:"); media-changes returns every kind with the rich view (cursor context "rich-changes:"). Obtain the first cursor from the changeCursor of media-timeline or recovery; cursors are not interchangeable between the two feeds.',
      'Known consumers: Backend smoke tooling/scripts/p5-02-smoke.ts calls this route with a cursor (not in the CI workflow); Backend service tests in messaging.spec.ts; no Client caller (generated types only).',
    ],
  },
  {
    method: 'post',
    path: `${proj}/workflows`,
    deprecated: true,
    replacement: [
      { method: 'post', path: `${proj}/workflow-drafts` },
      { method: 'post', path: `${proj}/workflow-drafts/{draftId}/publish` },
    ],
    notes: [
      'Migration: same publish permission and the same WORKFLOW_PUBLICATION_CONFLICT error. This route publishes in one call with a caller-chosen workflow id (version 1, Idempotency-Key required) and returns the workflow version view. The replacement is POST workflow-drafts (workflowId null, baseRevision 0), optionally PATCH and GET publish-preview, then POST workflow-drafts/{draftId}/publish (If-Match draft revision, Idempotency-Key); the first publish makes the workflow id equal to the draft id and the response is the draft view (state PUBLISHED, publishedVersion), so re-read the workflow afterwards.',
      'Known consumers: Backend tooling/testing/task-tools-compiled-smoke.ts POSTs /workflows as fixture setup (run by tooling/scripts/p2-04-smoke.ts); project-tools.spec.ts asserts only a CSRF 403 on it; template project creation uses the service, not this route; the Client does not call it (generated types only).',
    ],
  },
  {
    method: 'post',
    path: `${proj}/workflows/{workflowId}/versions`,
    deprecated: true,
    replacement: [
      { method: 'post', path: `${proj}/workflow-drafts` },
      {
        method: 'get',
        path: `${proj}/workflow-drafts/{draftId}/publish-preview`,
      },
      { method: 'post', path: `${proj}/workflow-drafts/{draftId}/publish` },
    ],
    notes: [
      'Migration: create a draft with workflowId and baseRevision (a stale base answers 409 at create), optionally PATCH it, read publish-preview, then publish (If-Match draft revision, Idempotency-Key). Stale-base detection persists at publish time (409 WORKFLOW_PUBLICATION_CONFLICT) and competing drafts conflict. This route takes If-Match workflow.revision and returns the workflow version view; the draft publish returns the draft view. Permissions are identical.',
      'Known consumers: no Backend smoke script or HTTP test calls this route; new workflow versions are exercised through draft publish in project-execution.spec.ts; the Client does not call it (generated types only).',
    ],
  },
  {
    method: 'get',
    path: `${base}/teams/{id}/invitations`,
    deprecated: true,
    replacement: [
      { method: 'get', path: `${base}/teams/{id}/sent-invitations` },
    ],
    notes: [
      'Migration: call GET /api/v1/teams/{id}/sent-invitations?state=PENDING (same pending, unexpired rows, same authority and cursor paging with limit up to 100). The replacement also accepts state ACCEPTED, DECLINED, REVOKED and EXPIRED and returns a superset of fields (recipientEmail, createdAt, sentAt). Only this GET is deprecated: POST /api/v1/teams/{id}/invitations on the same path is unchanged and in use.',
      'Known consumers: no Backend smoke script, CI job or Client call uses this GET (the Client reads sent-invitations); Backend service test messaging.spec.ts covers the shared pendingSent method.',
    ],
  },
  {
    method: 'get',
    path: `${conv}/messages`,
    deprecated: true,
    replacement: [{ method: 'get', path: `${conv}/media-timeline` }],
    notes: [
      'Migration: this route reads the TEXT-only message table and silently OMITS deleted or hidden messages; media-timeline returns TEXT, FORWARD and MEDIA entries and keeps TOMBSTONES (state VISIBLE, DELETED, HIDDEN or UNAVAILABLE). Page shape and cursor differ (ConversationMessagePage with highWatermark here; hasMore and changeCursor there). Membership and history-after-join rules are the same. A limit above 100 answers 400.',
      'Known consumers: Backend smoke tooling/scripts/p5-01-smoke.ts and p5-02-smoke.ts call this route (not in the CI workflow); Backend messaging.spec.ts asserts limit=101 returns 400 and calls the service about 50 times; the Client does not call it (history uses media-timeline).',
    ],
  },
  {
    method: 'post',
    path: `${conv}/messages`,
    deprecated: false,
    replacement: [{ method: 'post', path: `${conv}/advanced-actions` }],
    notes: [
      'Preferred path: POST /api/v1/conversations/{id}/advanced-actions with {action:"compose"} (adds replyToId and mentions; result is {resourceId, revision}, without the message sequence). This legacy send is NOT deprecated: it remains supported with its ConversationMessage response (201, including sequence), and still requires Idempotency-Key.',
      'Known consumers: Backend smoke tooling/scripts/p5-01-smoke.ts and p5-06-smoke.ts; Backend messaging.spec.ts (cross-origin 403 and 201 cases). The Client sends through advanced-actions.',
    ],
  },
  {
    method: 'get',
    path: `${conv}/message-search`,
    deprecated: false,
    replacement: [{ method: 'get', path: `${conv}/media-search` }],
    notes: [
      'Preferred conversation search: GET /api/v1/conversations/{id}/media-search. GET /api/v1/messaging/search?conversationId= is NOT an equivalent replacement: a non-member receives an empty 200, the query needs at least 2 characters, limit is capped at 50, and only the newest 1000 candidate messages are searched. This legacy route is NOT deprecated and remains supported.',
    ],
  },
];

const label = (r: Ref) => `${r.method.toUpperCase()} ${r.path}`;

export function applyP10Deprecations(
  paths: Record<string, Record<string, unknown>>,
): void {
  for (const e of entries) {
    const op = paths[e.path]?.[e.method] as Record<string, unknown> | undefined;
    if (!op)
      throw new Error(`P10 metadata target missing: ${e.method} ${e.path}`);
    for (const r of e.replacement)
      if (!paths[r.path]?.[r.method])
        throw new Error(`P10 replacement missing: ${label(r)}`);
    const text = [
      ...(e.deprecated
        ? [`DEPRECATED. Replacement: ${e.replacement.map(label).join('; ')}.`]
        : []),
      ...e.notes,
      ...(e.deprecated
        ? ['No removal date; this operation is retained and keeps working.']
        : []),
    ].join('\n\n');
    op.description = [op.description, text].filter(Boolean).join('\n\n');
    if (e.deprecated) {
      op.deprecated = true;
      op['x-planexa-replacement'] = e.replacement.map(label);
    }
  }
}
