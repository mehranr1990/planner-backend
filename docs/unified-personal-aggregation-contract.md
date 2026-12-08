# Unified Personal aggregation contract

All paths use /api/v1, session-cookie authentication and no-store responses. Canonical schemas are in packages/api-contracts/src/unified-personal.ts and generated OpenAPI.

| GET operation          | Purpose                                                     |
| ---------------------- | ----------------------------------------------------------- |
| /me/work/aggregate     | One typed resource family across current authorized sources |
| /me/calendar/aggregate | Canonical occurrences and dated Task/Social projections     |
| /me/work/workload      | Windowed Task counts/estimates and unioned reservations     |

Work requires resourceKind: TASK, GOAL, COMMITMENT, ASSIGNMENT, ACTIVITY, INVITATION, APPROVAL, NOTIFICATION, COMMUNICATION or MEMBERSHIP. Calendar is separate. Source kinds are PERSONAL, PROJECT, TEAM, COMPANY, SOCIAL, MEETING, CONVERSATION and PLATFORM. Consult the source inventory for implemented combinations.

Optional Work filters: sourceKind, contextId, workspaceId, concrete resourceType, lifecycle status, relevance (ASSIGNED/RELEVANT), actionRequired (true/false strings), paired from/to, timezone and dateKind (PLANNED/DUE/SCHEDULED_DATE). Ranges are half-open local dates, at most 93 days. limit is 1–100, default 25. Task relevance preserves accepted-assignment semantics; Goals preserve visibility/opt-in semantics without invented assignments.

Items retain canonical id/resourceKind/resourceType; source kind/contextId/physical spaceId, authorized displayName and nullable lineage; source revision/state; all three Task date facts; available date/time, estimate and progress; existing source GET navigation; and read=true/mutation=REVALIDATE_AT_SOURCE. Unknown metadata is null. A null name grants no extra lookup. Company basis points convert to percent. Social Challenges show caller participation percent; collective Social Goals show canonical aggregate percent. Personal manual, metric and weighted progress use the canonical formulas and batched source reads. Task and Habit corrections are reflected on subsequent reads.

Work sorts by canonical UUID followed by concrete resourceType, deduplicating resourceType:id. Distinct resource tables may contain the same UUID: Personal Goal and SocialGoal remain separate items. The signed nextCursor carries this composite position and binds actor and all normalized filters. Changed filters, limit or effective timezone require restarting. Invalid/reused cursors return 400; every continuation reauthorizes sources. This is a current-state keyset cursor, not a durable snapshot.

Calendar requires from/to; kind can be EVENT, TIME_BLOCK, TASK, MEETING, SOCIAL_ACTIVITY, SOCIAL_ITEM or ROOM_BOOKING. It also supports timezone, sourceKind, contextId, workspaceId, status, Task dateKind and cursor/limit. Timed values are UTC; all-day values keep exclusive-end date intervals. occurrence preserves the canonical payload. One Task projection per window chooses an eligible actual date fact and returns dateKind. Room bookings expose only the caller's current allocation; private titles remain private. Calendar orders by local start date, start instant and canonical identity.

Workload rejects cursor, kind, status and dateKind. It distinguishes scheduled, estimated, unestimated and unscheduled eligible Tasks; estimates never become reserved duration. reservedMinutes unions intersecting intervals. Estimates and reservations must not be added as independent consumption.

401/403/404 preserve authentication, activation, privacy and source denial. Unavailability fails the query, with no confirmed-empty claim. Broad queries fail with bounded 413/legacy owner 400 responses. No inaccessible counts or generic mutations are exposed. Existing Project-shaped Work and private scheduling APIs remain supported.

The optional workspaceId filter selects the physical source Space across actual source kinds. To select authorized Company descendants, use workspaceId={companySpaceId} without forcing sourceKind=COMPANY; each item retains PROJECT/TEAM/COMPANY origin. contextId selects the logical source context. Both filters bind the cursor and never grant membership.

COMMUNICATION supports CONVERSATION and MESSAGE_ENTRY references. Message references are explicit mentions of the current member/generation, including supported media/forward messages. communicationReference contains conversationId, nullable messageId and nullable decimal-string sequence. Deleted/hidden messages are excluded; unavailable forwarded content retains its canonical UNAVAILABLE state. No text, captions, attachment URLs or forwarded source bodies enter the projection. NOTIFICATION includes MESSAGE_NOTICE, with its independent canonical read state. Read-state mutations remain on the existing source API.

APPROVAL distinguishes TASK_WORKFLOW_APPROVAL, TEAM_DISCLOSURE, COMPANY_FINANCIAL_APPROVAL, COMPANY_RESOURCE_REQUEST and SOCIAL_JOIN_REQUEST. No generic approval is created. Confidential Team disclosures contain identifiers/status/action metadata only. Employee-file requests retain their existing Company notification representation; they do not become fabricated approval records or reveal sealed employee files.
