# Personal final backend acceptance matrix

Final local evidence for C01-C12, 2026-12-08. Failed intermediate commands are retained below and are not represented as passes. All applicable local checks are complete; live/operator exclusions remain explicit.

| Check / actual command                                                        | Result                                                                                                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pnpm config:check                                                             | PASS                                                                                                                                                           |
| pnpm db:generate                                                              | PASS for the current unchanged Prisma schema; result reused after generation                                                                                   |
| pnpm db:validate                                                              | PASS                                                                                                                                                           |
| pnpm auth:schema:check                                                        | PASS                                                                                                                                                           |
| pnpm build                                                                    | PASS; subsequent affected API rebuilds passed                                                                                                                  |
| node --max-old-space-size=8192 node_modules/typescript/bin/tsc --noEmit       | PASS; repeated for changed source/test inputs                                                                                                                  |
| pnpm lint                                                                     | PASS; affected-file reruns passed                                                                                                                              |
| pnpm architecture                                                             | PASS after removing one type-only dependency cycle; 908 modules, 6,307 dependencies                                                                            |
| pnpm test --maxWorkers=2                                                      | PASS: 250 files, 1,069 tests; original assertion/time limits retained                                                                                          |
| pnpm openapi:check                                                            | PASS: exact reviewed snapshot; 1,589 operations, 14,457 references                                                                                             |
| Broad integration command below                                               | Intermediate: 1,378 passed, 6 failed, 7 skipped across 69 files; all six failures covered by successful affected reruns                                        |
| Final affected integration command below                                      | 17 files passed, one fixture bootstrap failed: 473 passed, 18 skipped (16 blocked by the failed hook, two owner-deferred export cases)                         |
| Company/bootstrap and cross-source followup                                   | PASS: 4 files, 21 tests, 84 outside pattern; all 16 Company completion tests ran successfully with the original 30-second hook limit                           |
| Message timestamp / Company Goal followup                                     | PASS: 2 files, 4 tests, 121 outside pattern                                                                                                                    |
| Project SQL budget                                                            | PASS: one versus 25 real Task histories each emit 60 Prisma SQL query events; no count growth, both below the budget of 80                                     |
| Meeting composition followup                                                  | PASS: 3 tests, 42 outside pattern; Project/Team/Company source identity, duplicate occurrence suppression, nonmember isolation and 60-minute timed reservation |
| node --env-file-if-exists=.env.test.local tooling/scripts/migrations-check.ts | PASS, native exit 0; full empty/predecessor/upgrade/interruption-rollback/resume/repeat/constraint gate                                                        |
| M131-specific M132-M135 upgrade                                               | PASS: 438 predecessor table snapshots and 157 immutable migration checksums; legacy defaults/strings, scoped voice constraints and retry bound                 |
| Social invitation navigation followup                                         | PASS: 1 test, 17 outside pattern; invited users navigate to the authorized preview list, not the content-only endpoint                                         |
| pnpm format:check                                                             | PASS: all matched repository files use Prettier; final documentation updates checked separately                                                                |

The broad integration command was:

```powershell
node --env-file-if-exists=.env.test.local node_modules/vitest/vitest.mjs run --project integration --exclude apps/api/test/integration/personal-lifecycle.spec.ts --exclude apps/api/test/integration/platform-admin-operations.spec.ts --testNamePattern '^(?!.*(?:exports public Support records|includes Support through the composed Personal export)).*$'
```

The final affected run used the same Vitest invocation and negative test-name pattern, restricted to these 18 files:

- apps/api/test/integration/company-completion.spec.ts
- apps/api/test/integration/company-gap.spec.ts
- apps/api/test/integration/company-settlements.spec.ts
- apps/api/test/integration/goals.spec.ts
- apps/api/test/integration/messaging.spec.ts
- apps/api/test/integration/personal-runtime.spec.ts
- apps/api/test/integration/platform-admin-configuration.spec.ts
- apps/api/test/integration/platform-admin-engagement.spec.ts
- apps/api/test/integration/platform-admin-workspaces.spec.ts
- apps/api/test/integration/project-work.spec.ts
- apps/api/test/integration/social-activities.spec.ts
- apps/api/test/integration/social-goals.spec.ts
- apps/api/test/integration/team-interactions.spec.ts
- apps/api/test/integration/team-work.spec.ts
- apps/api/test/integration/writing.spec.ts
- apps/api/test/integration/personal-sync.spec.ts
- apps/api/test/integration/social.spec.ts
- apps/api/test/integration/social-hardening.spec.ts

The successful bootstrap followup was:

```powershell
node --env-file-if-exists=.env.test.local node_modules/vitest/vitest.mjs run --project integration apps/api/test/integration/company-completion.spec.ts apps/api/test/integration/teams.spec.ts apps/api/test/integration/social.spec.ts apps/api/test/integration/social-activities.spec.ts --testNamePattern 'Company Backend completion|links multiple Teams|discoverable previews contain|join request grants no rights|blocking an inviter|independent Activity works'
```

Final two-owner/source fixtures and evidence:

| Required behavior                                                         | Evidence                                                                                                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Personal owner isolation; no Company role override                        | Personal runtime/API guards and broad authorization regressions                                                        |
| Project member/nonmember, identical titles, revocation and source outage  | Project Work C09 fixture; canonical Task IDs preserved; outage rejects rather than returns an empty success            |
| Independent Team native Goal/Task/history/Calendar                        | Team Work fixtures                                                                                                     |
| Company-owned Team and organizational root/child boundaries               | Existing consented Team conversion plus new aggregate physical/logical identity and unrelated Company-owner exclusion  |
| Company-native data, resource/financial approvals, private allocations    | Full Company completion, Company gap and settlement regressions                                                        |
| Multiple Team paths to one Project                                        | One Goal through two Team references plus Project admission; one canonical result, no inherited membership             |
| Private Social opt-in; public discovery without enrollment                | Social Goals and Social request/discovery fixtures                                                                     |
| Current participant removal, blocked invitation and private message state | Social activity/removal and blocked offer fixtures; Messaging source/privacy regressions                               |
| Invitations and exact pending approvers                                   | Canonical recipient previews; Team disclosure, resource request and financial step/delegation fixtures                 |
| No confidential body or inaccessible source count                         | Disclosure, evidence, inbox and message-reference isolation fixtures                                                   |
| Composite pagination, filter/actor binding and UUID collision             | Personal/Project paging and same-UUID Personal Goal/SocialGoal at limit one                                            |
| Timezones, DST, all-day Events and recurrence identity                    | Unified contract DST cases, Personal recurrence paging and source Meeting fixtures                                     |
| Scheduled/unscheduled, estimated/unestimated and overlap handling         | Personal workload fixture: real 30-minute estimate, unknown estimate and unioned 120-minute overlapping reservations   |
| No fake Social Tasks or work capacity                                     | Closed source/type registry and actual Social Goal/activity/checklist families; Social activity excluded from workload |
| Bounded queries and current authorization                                 | SQL-budget fixture, owner projection limits, per-source current fences and source-outage regression                    |

Canonical Project creation currently retains independent custody. TeamProjectReference/ProjectCompanyAssociation never imply membership or ownership. This work does not invent an unsupported Project custody-transfer producer. Company-owned Team conversion is an actual supported and tested source. Social has no canonical Social Task engine or Social Meeting kind; those combinations are not fabricated. Rich source bodies and generic cross-context mutations are outside the projection contract.

Intermediate failures and corrections:

- Three broad-run failures used previously built contracts after new workspaceId/resourceType inputs were edited. Fresh builds and affected reruns passed.
- Label Sync serialization omitted the new metadata; it now returns color/archive fields and the original Sync regression passed.
- The original messaging and polling timeout cases passed unchanged in targeted rechecks. A later Company fixture exceeded its original 30-second bootstrap limit during concurrent CPU-heavy gates; the full 16-test file passed when rerun without that contention. No timeout or assertion was increased, skipped or weakened.
- Dependency-cruiser found a type-only Company reimbursement/read-model cycle. A narrow transaction-local callback removed the cycle; the full architecture check passed.
- The added timed-Meeting fixture initially supplied output UTC fields to an input contract requiring localStart/localEnd. The fixture was corrected to the existing API contract; all three source tests passed. No backend scheduling rule changed.
- The first broad unit/contract pass had five failures (expected migration/OpenAPI ledgers, generated Admin reference and an existing hashing timeout under concurrency). Required assertions and exact compatibility chains were updated for approved changes; the complete 1,069-test run subsequently passed with two workers and unchanged time limits.
- An earlier PowerShell redirection returned a shell failure on a native PostgreSQL deprecation warning despite migration PASS lines. The final migration gate captured the actual child-process result: native exit 0. No warning suppression, schema reset, checksum rewrite or production operation was used.

Migrations are additive M132-M135; all historical SQL bytes remain unchanged. The current isolated catalog has 443 tables including the Prisma ledger. Test rollback/resume evidence does not claim an operational production mid-file recovery drill. If a nontransactional production migration fails, stop release, retain the failed schema/ledger/logs, inspect the exact completed statements and require reviewed forward recovery before any metadata resolution or renewed deployment. No automatic startup migration, history deletion or checksum replacement is approved here.

NOT RUN: live ClamAV, Docker release/start, production API mutations/migrations/deployment, actual user file cleanup, operational backup/restore and volume deletion. These are owner-excluded/live release actions. No automated E2E tests were created or run. Existing synthetic restore/control regressions are not an operational backup restoration. Offline Sync activation and all-day Time Block creation were not added.

B02 Full Account Export remains OWNER-DEFERRED / UNRESOLVED and outside verification. The broad run excludes personal-lifecycle.spec.ts, platform-admin-operations.spec.ts and the two named Admin engagement export cases. These exclusions are recorded gaps, not passing evidence. U03 remains OWNER-DEFERRED. B01 remains LOCAL PASS, HISTORICAL ROOT CAUSE UNCONFIRMED, LIVE RECHECK PENDING; the historical power-loss resolution remains unverified.

Final Git diff --check: PASS. No old migration or dependency-manifest changes. Backend/Client HEAD values remain unchanged; no commit, push or deployment occurred.
