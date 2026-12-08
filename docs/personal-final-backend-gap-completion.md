# Personal final backend gap closure

Work item: owner-authorized C01-C12, internal batches A-G. Baseline 2026-12-07; final local checkpoint 2026-12-08. Status: COMPLETE for authorized local implementation and validation. Full migration replay and final formatting passed. Live acceptance remains separately authorized work.

Baseline: backend HEAD defa7b056c07c369b9182c2e72bb2c9769a2f51f, 1,576 OpenAPI operations, SHA256 6741c06eb594de2c8bae693130de5e5115d8dddcc2ffe5de78c467036759197c. The owner's existing one-line compose.yaml modification is retained. Client HEAD 26a0389ec9065e0a153e093a77009134f65ffd8d remains read-only, with zero tracked changes and 28 pre-existing untracked files.

| Item | Implemented scope                                                                                                                 | Local acceptance                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| C01  | Existing approved Personal retention policy only; owner-fenced catalog/current policy and revision-checked audited confirmation   | Focused and affected integration passed                                                         |
| C02  | Effective Task/file admission, omitted priority, upload-byte limit and implicit locale; bulk/CSV preview pins priority            | Configuration and affected regression passed                                                    |
| C03  | Label color/archive/restore/filter, revisions/audits, retained assignments and Sync metadata compatibility                        | Affected regression passed; Sync serialization regression fixed and rechecked                   |
| C04  | Support category catalog/Admin management, queue eligibility and immutable selection snapshot                                     | Affected regression passed                                                                      |
| C05  | Target-eligible moderation reasons/Admin management and retained historical values                                                | Affected regression passed                                                                      |
| C06  | Authoritative evidence availability/download eligibility, pending denial and ownership without scanner internals                  | Affected regression passed; live ClamAV remains a release check                                 |
| C07  | Typed communication kind, canonical SECURITY mapping and actor/filter-bound recipient continuation                                | Focused and affected regression passed                                                          |
| C08  | Durable voice detach/cleanup, bounded leases/retries, owner recovery and live-reference protection                                | Affected regression passed with synthetic files                                                 |
| C09  | Personal/Project work and Goals, history, approvals/notices/invitations, Calendar/workload and composite identity/cursors         | Focused, affected, multi-path and SQL-budget regressions passed                                 |
| C10  | Independent and converted Company-owned Team native work, confidential disclosure references and original Project identity        | Native work, confidentiality, conversion and multi-path regressions passed                      |
| C11  | Admitted Company/department/unit Goals, notices/membership, financial/resource approvals, own allocations and room bookings       | Full Company completion rerun passed with unchanged timeout; affected finance regression passed |
| C12  | Actual Social Goals, activity/checklist commitments, membership/requests, notices, communication references/mentions and Calendar | Opt-in/private/public/request/block/removal and canonical source regressions passed             |

Scope is the backend and its contracts/tests/documentation. Aggregation owns no copied domain resources and grants no generic mutation authority. Existing source facades, account/Shared/Social/Meeting/Messaging guards, scoped persistence, exact finance rules, calendar recurrence, pg-boss, SMTP and private StoragePort infrastructure are reused. No dependency or provider was added.

The exact implemented source/resource/permission/filter/navigation matrix is in [the source inventory](unified-personal-aggregation-source-inventory.md), [contract](unified-personal-aggregation-contract.md) and [permission matrix](unified-personal-aggregation-permission-matrix.md). Work deduplicates concrete resourceType:id; the cursor orders by UUID plus type and binds actor and every filter. Personal Goal and SocialGoal with an identical UUID survive page size one. Two Team references to one independently admitted Project produce one canonical Goal. Source denial/outage propagates rather than reporting inaccessible counts.

Canonical Project creation retains independent custody. Team and Company associations do not grant membership or ownership. This work does not add unsupported Project custody transfer or new Company-native/Social Task engines. Social has real SocialGoal and assigned checklist resources, but no Social Task engine or canonical Social Meeting kind. Employee-file requests retain existing Company notifications, without fabricated approval rows or sealed file content. Rich activity/message bodies and every mutation remain on canonical source APIs.

Workload separates dated open Tasks, real estimates, unknown estimates, scheduled/unscheduled eligible work and unioned timed reservations. Fully undated Tasks remain in Work rather than being assigned to an invented date window. Social activity and room bookings do not become work capacity. Calendar preserves all-day Events, exclusive end dates and recurrence identity; it does not add all-day Time Blocks.

OpenAPI: 1,589 operations, 14,457 references, SHA256 c2e7cd8904fe7e2604c7d46b986e9349af20ab20fe29cfbc6863db62c46d1bba. The canonical snapshot and frontend handoff mirror are semantically identical. There are 13 added operations and 76 exact compatibility transitions across 67 existing operations; historical baselines and security contracts are retained. The generated Admin reference contains 218 operations across 22 modules.

Added operations:

- GET /api/v1/capture/{id}/voice-cleanup
- POST /api/v1/capture/{id}/voice-cleanup/{operationId}/retry
- GET /api/v1/me/work/aggregate
- GET /api/v1/me/calendar/aggregate
- GET /api/v1/me/work/workload
- GET /api/v1/support/categories
- GET /api/v1/moderation/reasons
- GET and POST /api/v1/admin/support/categories
- PATCH /api/v1/admin/support/categories/{id}
- GET and POST /api/v1/admin/moderation/reasons
- PATCH /api/v1/admin/moderation/reasons/{id}

Existing retention, Label, Task/configuration, evidence and inbox operations receive the documented additive fields/unions/filters. Optional shared Task estimatedMinutes also enriches nested existing Task DTOs, including Project export Tasks; this does not implement Full Account Export. See [Client delta](personal-final-backend-client-delta.md) and [Admin delta](personal-final-backend-admin-delta.md) for revisions, idempotency, examples, errors and permissions.

| Migration                                                              | Additive data/constraints                                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| prisma/migrations/202612070132_personal_label_metadata/migration.sql   | Nullable Label color/archive timestamp and color constraint                                                        |
| prisma/migrations/202612070133_engagement_catalogs/migration.sql       | SupportCategory, ModerationReason and typed target table; legacy-safe nullable ticket/report references            |
| prisma/migrations/202612070134_account_locale_precedence/migration.sql | localeExplicit; historical settings remain explicit                                                                |
| prisma/migrations/202612070135_durable_voice_cleanup/migration.sql     | Capture voice-detach marker and CaptureVoiceCleanup; same-space FKs, source/file uniqueness and five-attempt bound |

No old migration bytes, including M131, were changed. Four tables are added; the isolated current catalog contains 443 tables including the Prisma ledger. The M131-specific rehearsal preserves 438 historical data sets and 157 migration checksums, checking legacy strings/defaults, scoped references, rollback and deploy/resume/repeat. The full migration gate passed with native exit 0. Detailed evidence is recorded in [the acceptance matrix](personal-final-backend-acceptance-matrix.md). Transaction rollback rehearsal is not a production mid-file interruption drill; the nontransactional migration recovery boundary is documented for operators.

Capture detachment commits a durable intent in the same transaction. The existing worker sweep dispatches it; PostgreSQL remains authoritative. Five automatic attempts precede owner retry. Expired fifth-attempt work reconciles completed metadata without a sixth physical deletion. Current business references protect linked voice files. No actual user files were deleted. Existing audits/outbox and canonical mutation events remain authoritative; aggregation adds no copied-resource event stream.

Validation details, exact commands/counts, intermediate failures and affected reruns are in [the acceptance matrix](personal-final-backend-acceptance-matrix.md). No assertion, timeout or security gate was weakened. One type-only import cycle was removed without suppressing the architecture rule. One Label Sync serialization defect was fixed. Build/lint/OpenAPI and 1,069 unit/contract/architecture/compatibility tests passed; the final affected integration run passed 473 tests, with one 30-second bootstrap timeout subsequently rerun successfully (16 Company tests plus five focused cross-source tests).

Git: all work remains uncommitted; no commit, push or deployment occurred. Frontend/Admin frontend repositories and the owner's compose.yaml were not edited. Production APIs/migrations, actual user deletion, operational backup/restore and volume deletion were not run. No E2E tests were created or run. Release requires separate authorization for reviewed migrations/deployment and the [targeted live plan](personal-final-backend-live-recheck-plan.md). No later phase or implementation batch is started.

B01 - LOCAL PASS, HISTORICAL ROOT CAUSE UNCONFIRMED, LIVE RECHECK PENDING.

B02 - OWNER-DEFERRED / UNRESOLVED. Full Account Export remains outside implementation and verification.

U03 - OWNER-DEFERRED. Personal Task Templates/Saved Filters remain inactive.

Historical power-loss incident - permanent operational resolution remains unverified.

Final working tree: 125 modified tracked task files and 40 new task files, plus the retained owner compose.yaml change. Affected feature modules: account, admin-engagement, calendar, capture, companies, goals, habits, meetings, messaging, notifications, personal-aggregation, projects, social, spaces, tasks, teams. Platform/bootstrap, API contracts, Prisma migrations, test tooling and the nine required handoff documents are included. Historical migration and dependency manifests have no diff; HEAD is unchanged.
