# Personal backend runtime and contract completion

Batch: PERSONAL-RUNTIME B01/B03–B07. Status: COMPLETE for local implementation and isolated acceptance. B02 Full Account Export is
**OWNER-DEFERRED / UNRESOLVED** and has not been repaired or tested here.

Scope implemented: validated/date-correct Insights patterns and canonical Habit
completion input; persistent Inbox append/link/Event/Reminder/Brain Dump/snooze/
origin/drop workflows; Personal Task energy/context; Goal target text and typed
history; neutral one-off habit rest; authoritative Journal search localDate.

Files/modules changed: Insights, Capture, Calendar/Notifications/Spaces narrow public
transactional facades, Tasks, Goals, Habits, Journal and Notes reference reads;
schemas/OpenAPI, migration review/FK catalog and focused regressions. See
[Client delta](personal-backend-client-delta.md) and
[acceptance matrix](personal-backend-acceptance-matrix.md).

Entities/migrations/constraints: M131, additive nullable metadata and destination
columns, GoalTargetRevision, four scoped FKs, unique current REST entry per day,
expanded existing state/value/history-field checks. Old migrations/records remain
unchanged. Only the isolated local test database was migrated. Capture cleanup
detaches its new targets; Goal target history cascades from its Goal. Existing
records without new metadata/history retain their transfer behavior; private new metadata is not
silently moved into Shared custody. No Project/Team/Company APIs were added.

API/events/jobs: existing create/patch/list/triage/search operations extended;
one new GET `/api/v1/goals/{id}/target-history`. Existing Task/Goal/Habit/Capture
and Calendar/Reminder audit/outbox effects remain transactional. Existing actor/
Space/body receipts and source/target revisions prevent duplicate or stale triage.
Reminder conversion uses the existing durable scheduler. Snooze wake is evaluated
from the persisted deadline on reads; no new job or infrastructure is required.

Security/edge cases: foreign and ineligible targets return 404; stale source or
target revisions return 409; failed destination validation rolls back conversion;
Journal append preserves date/zone/history and validates combined Markdown bounds.
Search still requires explicit private-source opt-in. Rest days retain logs and
measurement identity. PrivacyGate remains enabled and its denials are not caught
as optional Shared activation failures.

## Insights findings

B01: **LOCAL PASS - HISTORICAL ROOT CAUSE UNCONFIRMED - LIVE RECHECK PENDING**,
per the owner's follow-up. The owner correlated all five IDs against the current
Windows Docker Desktop container logs and found no matching entries. Historical
exception types, internal error codes and source locations are unavailable. This
is not an implementation blocker. All five variants must be rechecked during
final authorized live acceptance.

The recorded live failures are not assumed to reproduce. No authorized live
application diagnostics were available in this workspace, so an exact historical
500 root cause cannot be established honestly. The retained IDs are:

| Variant   | Historical 500 request ID            |
| --------- | ------------------------------------ |
| focus     | a4565f5f-5583-463c-ad97-5c9a5e0e4491 |
| time      | 28e486a0-dd5b-4180-b2bd-4413adf61cb4 |
| signals   | 734f3e52-0e64-4ed8-91c9-a08fb823eff2 |
| estimates | 67838b52-f6bc-483e-9c8f-5cd3e08be53b |
| habits    | 857f229e-c4b7-4ba3-9b5c-5e1a86f46065 |

Confirmed local defects corrected: invalid timezone strings reached Intl;
UTC-hour slicing misattributed half-hour-offset wall hours; previous-period
milliseconds changed civil date count across DST; raw Habit entries counted skips/
partial quantities as completion. The new API test additionally reproduced a 403
for Personal `time` because MessagingAuthority.actors invokes the gated Shared
kernel. Only SHARED_ACTIVATION_GATED is treated as absence of optional Shared
input; other denials/errors propagate. A second lock defect was identified in the same time branch: the pattern held
`personal-access:<space>` while `actors` opened a second transaction and tried
to acquire that same advisory lock. The actor facade now reuses the already fenced
transaction, rechecking identity and Shared admission there. A focused regression
asserts transaction reuse and propagation of privacy denials. This is not a claim
that the historical five live 500s were correlated to this path.
The existing response states/thresholds/formulas are retained. Empty/sparse data does not synthesize scores, energy,
correlations or recommendations.

Local pre-fix API run: 116/117 passed across Personal runtime, writing, habits,
goals and tasks; only `time` failed with the reproduced Shared-activation 403.
The first attempted baseline overlapped schema editing during module loading and
is not valid before/after evidence for historical runtime failures.

## Verification

Targeted command:
`pnpm.cmd test:integration apps/api/test/integration/personal-runtime.spec.ts apps/api/test/integration/writing.spec.ts apps/api/test/integration/habits.spec.ts apps/api/test/integration/goals.spec.ts apps/api/test/integration/tasks.spec.ts`
— 116 passed / 1 failed before the Shared-activation fix. The affected file was
rerun after correction; final results are appended below.

`pnpm.cmd exec vitest run --project unit apps/api/src/modules/insights/application/insight-patterns.service.spec.ts apps/api/src/modules/habits/domain/habits.spec.ts`
— 31 passed before adding the focused Shared-activation/privacy-denial regression.

`pnpm.cmd db:generate` — passed after schema validation corrections.
`pnpm.cmd openapi:generate` — passed. Exact 60 additive signature transitions are
recorded without replacing historical baselines; no export/finance signature changed.

Final gates observed so far:

| Command                                                 | Result                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| pnpm.cmd config:check                                   | PASS                                                                                                          |
| pnpm.cmd auth:schema:check                              | PASS                                                                                                          |
| pnpm.cmd db:validate                                    | PASS                                                                                                          |
| pnpm.cmd build                                          | PASS; API build rerun after final transaction fix also PASS                                                   |
| pnpm.cmd typecheck                                      | Initial new-test typing error corrected; affected full rerun PASS                                             |
| pnpm.cmd format:check                                   | PASS; later changed files formatted individually                                                              |
| pnpm.cmd lint                                           | Three new import-type errors corrected; targeted lint on both affected files PASS                             |
| pnpm.cmd architecture                                   | PASS: 886 modules, 6,122 dependencies, no violations                                                          |
| pnpm.cmd test                                           | 1,054/1,058 initially passed; four affected files rerun: all 12 tests PASS                                    |
| pnpm.cmd openapi:check                                  | PASS; 1,576 operations, 14,351 references                                                                     |
| Isolated integration (export-containing files excluded) | 1,371 passed / 6 failed / 1 skipped initially; all 18 affected tests PASS in a fresh process                  |
| pnpm.cmd db:migrations:check                            | PASS: review/status, empty schema, upgrade preservation, interruption/resume/repeat; existing DBs never reset |

Affected compatibility/unit rerun:
`pnpm.cmd exec vitest run --project unit --project compatibility apps/api/src/platform/database/foundation.spec.ts tooling/compatibility/personal-runtime.spec.ts tooling/compatibility/project-gap.spec.ts tooling/compatibility/five-features.spec.ts --maxWorkers 2`.
The migration inventory now includes M131, the existing frontend OpenAPI mirror
matches canonical output, and the Personal change assertion includes saved-filter
Task responses. The pre-existing five-feature compatibility test exceeded its
15-second budget in the full concurrent run; its unchanged assertions passed on
the affected rerun with bounded concurrency. No test timeout or assertion was weakened.

Corrected type check: `pnpm.cmd typecheck` - PASS.
Current compiled API: `pnpm.cmd --filter @mehran/api build` - PASS.
Affected lint: `pnpm.cmd exec eslint apps/api/src/modules/capture/application/capture.port.ts apps/api/src/modules/journal/public/personal-journal.ts --max-warnings 0` - PASS.

Integration exclusions are exactly
`apps/api/test/integration/personal-lifecycle.spec.ts` and
`apps/api/test/integration/platform-admin-operations.spec.ts`, the two integration
files referencing Full Account Export. Their mixed export/lifecycle/operator tests
are NOT RUN in this batch under the explicit owner deferral; no passing result is
claimed for them. The scoped command otherwise runs the existing integration
project unchanged. No automated E2E or Docker command was run.

NOT RUN: live/deployed verification; production migrations; deployment; Docker/
host power-loss tests; Full Account Export tests by explicit owner deferral.
Full Account Export implementation and its contract remain unchanged.

## Power-loss incident and remaining decisions

Existing private upload protection is already implemented: committed upload claim
before byte publication, staged byte fsync, atomic no-overwrite publication,
directory sync on supported hosts, preservation after ambiguous commit and scoped
reconciliation. Existing tests include ambiguous-commit/leftover recovery and
signed staging/publication hard-link validation. No duplicate storage mechanism
was added. Startup inventory still rejects unknown physical files and PrivacyGate
remains fail closed. These safeguards do not prove that the earlier incident's
specific orphan was permanently resolved or that a mismatched DB/volume restore
is crash consistent. That operational status remains UNVERIFIED; unknown files
must not be trusted, control evidence changed or admission bypassed.

Outstanding: final authorized live recheck of all five Insights variants; incident-specific power-loss resolution evidence; an explicit
safe compensation model if conversion Undo is desired. Future rest dates and moving
the new private metadata/history into Shared custody are not added implicitly.
No external legal/country gate or product policy change is introduced.

Git: uncommitted local implementation. Existing owner change to compose.yaml is
preserved. No commit, push or deployment performed. Next eligible action: owner review, Client integration and authorized live acceptance. Further implementation batches,
Full Account Export, production migration and deployment are NOT STARTED and are
not authorized by this completion report.

A final boundary review added an explicit Task transfer preview blocker for the
new Personal-only metadata, preserving the database scope constraint without a
late SQL failure or silent metadata loss. The focused new regression passed:
`pnpm.cmd exec vitest run --project unit apps/api/src/modules/tasks/infrastructure/personal-transfer.spec.ts` - 1/1 PASS. This does not add Shared metadata support.

## Final acceptance

B01 is **LOCAL PASS — HISTORICAL ROOT CAUSE UNCONFIRMED — LIVE RECHECK PENDING**.
The current isolated API tests independently return HTTP 200 for focus, time,
signals, estimates and habits over the exact handoff range in Asia/Tehran for
two Personal owners. Empty-account states are collecting with have=0 and needs
5/1/7/5/10 respectively. Sparse/populated service cases and the populated Habit
owner API regression cover recorded values, nulls, missing measurements, historical
schedules and VOID corrections. No live repair claim is made.

B03, B04, B05, B06 and B07 are **COMPLETE LOCALLY**. The latest fresh-process
Personal file passes all 13 tests, including the final expired-snooze visibility
check in both Inbox and search. All six initial integration failures were covered
by the affected rerun; all 18 selected tests passed. The other 63 tests in those
three files were filtered only on that targeted rerun, after their original broad
run. No assertions, security checks, limits or test timeouts were weakened.

The retention fixture failure was exact: separate Date.now calls could produce
an interval one millisecond different from its existing 30-day legacy fixture
window, violating SharedLifecycleJob_recovery_window. The fixture now captures
one clock value; production retention behavior and historical constraints are
unchanged. Four communication lifecycle/polling cases timed out under the broad
run's 15-second limits; all four passed with those same limits on the quiet rerun.
The expired-snooze search predicate was corrected while the broad run was active;
the fresh run validates the final logical Inbox predicate in both read paths.

Final affected integration command:
`pnpm.cmd test:integration apps/api/test/integration/personal-runtime.spec.ts apps/api/test/integration/project-collaboration.spec.ts apps/api/test/integration/communication-lifecycle.spec.ts --testNamePattern "keeps held content intact|purges finalized meetings|measures a bounded|Personal runtime and contract"`

- PASS: 18 selected tests, three files, 69.97 seconds.

Broad isolated integration command:
`pnpm.cmd exec node --env-file-if-exists=.env.test.local node_modules/vitest/vitest.mjs run --project integration --exclude apps/api/test/integration/personal-lifecycle.spec.ts --exclude apps/api/test/integration/platform-admin-operations.spec.ts`

- Initial result: 1,371 passed, six failed, one skipped, 69 files, 2,839.22 seconds.
- The one existing environment skip is live ClamAV: CLAMAV_SMOKE_HOST is not
  configured. In-process malware safety regressions ran; real ClamAV is not claimed.
- B02-containing files remain owner-excluded. Finance regression coverage ran.

`pnpm.cmd db:migrations:check` passed in 310 seconds. M131 is preserved in the
exact migration inventory and reviewed checksum guard. The isolated current
schema has four additional scoped FK edges (1,335 total) and 439 tables including
the migration ledger. Prior migration bytes and records remain intact. Migration
application to any deployment remains unauthorized.

The unit/contract/architecture/compatibility run initially passed 1,054/1,058
checks; the four affected files then passed all 12 tests. The additional Personal
metadata transfer guard passed its own regression. Current API build and root
type check passed after the final application changes. Source/test lint fixes were
validated on their affected files. Full formatting passed; final changed report,
mirror and test files use Prettier.

Live acceptance must independently recheck all five variants using the retained
QA identities and Gregorian range 2026-11-04 through 2026-12-01, timezone
Asia/Tehran. Record status, request ID and contract validity without private
content. This is LIVE RECHECK PENDING, not a blocking historical-log investigation.
No deployment, production migration, backup/restore, private-volume repair,
control-evidence change, commit or push was performed. Full Account Export remains
OWNER-DEFERRED / UNRESOLVED.

Final affected source/test lint:
`pnpm.cmd exec eslint apps/api/src/modules/capture/infrastructure/capture.repository.ts apps/api/test/integration/personal-runtime.spec.ts apps/api/test/integration/project-collaboration.spec.ts --max-warnings 0` - PASS.
The Task transfer guard and its test also passed targeted ESLint. Final
`git diff --check` passed. No staged files or commits were created.

## Modified files and Git state

Deviations from binding specs: none within the owner-authorized local B01/B03-B07
scope. B02 and live/deployment operations remain explicitly excluded. No current
product decision blocks the completed local work. Conversion compensation and
moving the new private metadata/history into Shared custody remain unapproved.
Next eligible implementation batch: none authorized (NOT STARTED); B02 remains
OWNER-DEFERRED / UNRESOLVED. Owner review, Client integration and the authorized
live acceptance plan are the next delivery steps.

69 batch files are modified or new and uncommitted. The pre-existing owner change in compose.yaml is separate and preserved. Staged files: 0.

- [apps/api/src/app.module.ts](../apps/api/src/app.module.ts)
- [apps/api/src/modules/calendar/application/calendar.service.ts](../apps/api/src/modules/calendar/application/calendar.service.ts)
- [apps/api/src/modules/calendar/calendar.module.ts](../apps/api/src/modules/calendar/calendar.module.ts)
- [apps/api/src/modules/calendar/infrastructure/calendar.repository.ts](../apps/api/src/modules/calendar/infrastructure/calendar.repository.ts)
- [apps/api/src/modules/calendar/infrastructure/capture-calendar.repository.ts](../apps/api/src/modules/calendar/infrastructure/capture-calendar.repository.ts)
- [apps/api/src/modules/calendar/public/capture-calendar.ts](../apps/api/src/modules/calendar/public/capture-calendar.ts)
- [apps/api/src/modules/calendar/public/index.ts](../apps/api/src/modules/calendar/public/index.ts)
- [apps/api/src/modules/capture/application/brain-dump.service.ts](../apps/api/src/modules/capture/application/brain-dump.service.ts)
- [apps/api/src/modules/capture/application/capture.port.ts](../apps/api/src/modules/capture/application/capture.port.ts)
- [apps/api/src/modules/capture/application/capture.service.ts](../apps/api/src/modules/capture/application/capture.service.ts)
- [apps/api/src/modules/capture/capture.module.ts](../apps/api/src/modules/capture/capture.module.ts)
- [apps/api/src/modules/capture/infrastructure/capture.repository.ts](../apps/api/src/modules/capture/infrastructure/capture.repository.ts)
- [apps/api/src/modules/capture/infrastructure/personal-data.repository.ts](../apps/api/src/modules/capture/infrastructure/personal-data.repository.ts)
- [apps/api/src/modules/goals/application/goals.port.ts](../apps/api/src/modules/goals/application/goals.port.ts)
- [apps/api/src/modules/goals/application/goals.service.ts](../apps/api/src/modules/goals/application/goals.service.ts)
- [apps/api/src/modules/goals/http/goals.controller.ts](../apps/api/src/modules/goals/http/goals.controller.ts)
- [apps/api/src/modules/goals/infrastructure/goals.repository.ts](../apps/api/src/modules/goals/infrastructure/goals.repository.ts)
- [apps/api/src/modules/goals/infrastructure/personal-transfer.repository.ts](../apps/api/src/modules/goals/infrastructure/personal-transfer.repository.ts)
- [apps/api/src/modules/habits/application/habits.service.ts](../apps/api/src/modules/habits/application/habits.service.ts)
- [apps/api/src/modules/habits/domain/habits.spec.ts](../apps/api/src/modules/habits/domain/habits.spec.ts)
- [apps/api/src/modules/habits/domain/habits.ts](../apps/api/src/modules/habits/domain/habits.ts)
- [apps/api/src/modules/habits/infrastructure/analytics.repository.ts](../apps/api/src/modules/habits/infrastructure/analytics.repository.ts)
- [apps/api/src/modules/habits/public/reminder-state.ts](../apps/api/src/modules/habits/public/reminder-state.ts)
- [apps/api/src/modules/insights/application/insight-patterns.service.spec.ts](../apps/api/src/modules/insights/application/insight-patterns.service.spec.ts)
- [apps/api/src/modules/insights/application/insight-patterns.service.ts](../apps/api/src/modules/insights/application/insight-patterns.service.ts)
- [apps/api/src/modules/journal/infrastructure/journal.repository.ts](../apps/api/src/modules/journal/infrastructure/journal.repository.ts)
- [apps/api/src/modules/journal/public/personal-journal.ts](../apps/api/src/modules/journal/public/personal-journal.ts)
- [apps/api/src/modules/notes/infrastructure/notes.repository.ts](../apps/api/src/modules/notes/infrastructure/notes.repository.ts)
- [apps/api/src/modules/notes/public/personal-notes.ts](../apps/api/src/modules/notes/public/personal-notes.ts)
- [apps/api/src/modules/notifications/infrastructure/capture-reminders.repository.ts](../apps/api/src/modules/notifications/infrastructure/capture-reminders.repository.ts)
- [apps/api/src/modules/notifications/infrastructure/notifications.repository.ts](../apps/api/src/modules/notifications/infrastructure/notifications.repository.ts)
- [apps/api/src/modules/notifications/notifications.module.ts](../apps/api/src/modules/notifications/notifications.module.ts)
- [apps/api/src/modules/notifications/public/capture-reminders.ts](../apps/api/src/modules/notifications/public/capture-reminders.ts)
- [apps/api/src/modules/notifications/public/index.ts](../apps/api/src/modules/notifications/public/index.ts)
- [apps/api/src/modules/spaces/public/messaging-authority.spec.ts](../apps/api/src/modules/spaces/public/messaging-authority.spec.ts)
- [apps/api/src/modules/spaces/public/messaging-authority.ts](../apps/api/src/modules/spaces/public/messaging-authority.ts)
- [apps/api/src/modules/tasks/application/recurrence.service.ts](../apps/api/src/modules/tasks/application/recurrence.service.ts)
- [apps/api/src/modules/tasks/application/tasks.service.ts](../apps/api/src/modules/tasks/application/tasks.service.ts)
- [apps/api/src/modules/tasks/domain/tasks.ts](../apps/api/src/modules/tasks/domain/tasks.ts)
- [apps/api/src/modules/tasks/infrastructure/personal-transfer.repository.ts](../apps/api/src/modules/tasks/infrastructure/personal-transfer.repository.ts)
- [apps/api/src/modules/tasks/infrastructure/personal-transfer.spec.ts](../apps/api/src/modules/tasks/infrastructure/personal-transfer.spec.ts)
- [apps/api/src/modules/tasks/infrastructure/tasks.repository.ts](../apps/api/src/modules/tasks/infrastructure/tasks.repository.ts)
- [apps/api/src/platform/database/foundation.spec.ts](../apps/api/src/platform/database/foundation.spec.ts)
- [apps/api/src/platform/lifecycle/shared-cleanup-catalog.ts](../apps/api/src/platform/lifecycle/shared-cleanup-catalog.ts)
- [apps/api/test/integration/personal-runtime.spec.ts](../apps/api/test/integration/personal-runtime.spec.ts)
- [apps/api/test/integration/project-collaboration.spec.ts](../apps/api/test/integration/project-collaboration.spec.ts)
- [docs/adr/0082-personal-runtime-contract-completion.md](../docs/adr/0082-personal-runtime-contract-completion.md)
- [docs/api/openapi.json](../docs/api/openapi.json)
- [docs/frontend-handoff/PERSONAL_GAP_CLOSURE.md](../docs/frontend-handoff/PERSONAL_GAP_CLOSURE.md)
- [docs/frontend-handoff/openapi.json](../docs/frontend-handoff/openapi.json)
- [docs/personal-backend-acceptance-matrix.md](../docs/personal-backend-acceptance-matrix.md)
- [docs/personal-backend-client-delta.md](../docs/personal-backend-client-delta.md)
- [docs/personal-backend-completion.md](../docs/personal-backend-completion.md)
- [packages/api-contracts/src/gap-closure.ts](../packages/api-contracts/src/gap-closure.ts)
- [packages/api-contracts/src/goals-openapi.ts](../packages/api-contracts/src/goals-openapi.ts)
- [packages/api-contracts/src/goals.ts](../packages/api-contracts/src/goals.ts)
- [packages/api-contracts/src/habits.ts](../packages/api-contracts/src/habits.ts)
- [packages/api-contracts/src/tasks.ts](../packages/api-contracts/src/tasks.ts)
- [packages/api-contracts/src/writing.ts](../packages/api-contracts/src/writing.ts)
- [prisma/migrations/202612040131_personal_runtime_completion/migration.sql](../prisma/migrations/202612040131_personal_runtime_completion/migration.sql)
- [prisma/schema.prisma](../prisma/schema.prisma)
- [tooling/architecture-tests/personal-runtime-migration.spec.ts](../tooling/architecture-tests/personal-runtime-migration.spec.ts)
- [tooling/compatibility/openapi-compatibility.ts](../tooling/compatibility/openapi-compatibility.ts)
- [tooling/compatibility/openapi.spec.ts](../tooling/compatibility/openapi.spec.ts)
- [tooling/compatibility/personal-runtime-api-extensions.json](../tooling/compatibility/personal-runtime-api-extensions.json)
- [tooling/compatibility/personal-runtime.spec.ts](../tooling/compatibility/personal-runtime.spec.ts)
- [tooling/scripts/migrations-check.ts](../tooling/scripts/migrations-check.ts)
- [tooling/testing/migration-safety.ts](../tooling/testing/migration-safety.ts)
- [tooling/testing/reviewed-personal-runtime-migration.ts](../tooling/testing/reviewed-personal-runtime-migration.ts)
