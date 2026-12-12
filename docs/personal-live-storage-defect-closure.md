# Personal live storage defect closure

Work item: FL-B01 / FL-I01, 2026-12-12 (Asia/Tehran).
**Status: COMPLETE — current Storage runtime acceptance closed by the owner;
validated error-mapping corrections approved for publication. The historical
scanner UNAVAILABLE underlying cause remains unproven.**
Starting baseline: `5074455fdd29c4bee805b1cd6968dd7e0c3ff8aa`.
Publication parent: owner's existing `60ae0ef9566d509fbd73c023dac6bbfb91d45e90`.
This is not deployed-release attestation. Client repository was read-only.

## Correlated evidence and exact limits

The five requested Client reports and retained `personal-final-live-evidence/runtime.json`
were read. These are Client observations, not server logs:

| Failure                 | UTC request start        | Actual result           | Request ID                           |
| ----------------------- | ------------------------ | ----------------------- | ------------------------------------ |
| FL-B01 Support evidence | 2026-12-09T10:29:01.903Z | 500 INTERNAL_ERROR      | 7f9307e1-5999-4b12-9192-c45089454caa |
| FL-I01 Voice completion | 2026-12-09T10:29:03.419Z | 503 SERVICE_UNAVAILABLE | c1747d5d-178c-4563-939a-63199d532018 |

Support used owning ticket `ec7e67d6-25dc-40ca-8cdc-aa6202d6518b` and harmless
supported synthetic text. Voice used valid encoder-produced 3,244-byte silent WAV;
retained initiated file `f122a925-915f-4d47-baae-f1ddf3d5b198`. Neither historical
fixture nor any existing evidence was modified/retried/deleted in this work.

`docker context show` returned default, but `docker ps` could not connect to
`npipe:////./pipe/docker_engine` (pipe not found). Docker also warned that its
user config file was inaccessible. No authorized server connection was supplied.
No daemon start, alternate context, SSH connection, production request or
infrastructure mutation was attempted by this agent.

A read-only Docker retry outside the filesystem sandbox could read the existing
configured context (`desktop-linux`), but its Docker Desktop Linux engine pipe
was also absent (`dockerDesktopLinuxEngine`). Thus the first failure was not only
a sandbox configuration-read problem. No context configuration was changed and
no service was started. Direct runtime access remains unavailable here.

During investigation the owner supplied correlated production diagnostics:

| Request                              | Sanitized server evidence supplied by owner                        | Result   |
| ------------------------------------ | ------------------------------------------------------------------ | -------- |
| 7f9307e1-5999-4b12-9192-c45089454caa | verdict=UNAVAILABLE; Business file content refused by malware scan | HTTP 500 |
| c1747d5d-178c-4563-939a-63199d532018 | verdict=UNAVAILABLE; Business file content refused by malware scan | HTTP 503 |

The owner reports API, Client Web, Admin Web, proxy, PostgreSQL and ClamAV healthy;
worker running; scanner FailingStreak=0 with repeated Clamd is up checks. Internal
API ready returned 200 with database up. These are owner-provided runtime findings,
not direct observations by this agent, and do not attest the historical signature
age, TCP path or current worker heartbeat. Exact cause beneath UNAVAILABLE remains
unconfirmed.

## FL-B01 findings and correction

**Established live failure path:** scanner UNAVAILABLE -> StorageFailure(UNAVAILABLE)
-> missing Support translation -> generic HTTP 500 in the reviewed source.
Correlated production evidence now confirms the scanner refusal for this request;
the separately reproduced mapping defect explains its incorrect status. Exact
underlying historical scanner reason remains UNKNOWN: failure-time VERSION/signature
age, connection errors and configuration/network/provider diagnostics would be
needed. Current successful probes cannot reconstruct these. Do not assign a
permissions or migration cause.

A separate source defect is established and reproduced locally: EngagementEvidence.stage
rethrows StorageFailure after marking staged rows DELETING. ApiExceptionFilter
does not recognize that class, yielding 500 for UNAVAILABLE, INVALID and LIMIT.
Before correction all three targeted HTTP regressions failed with actual 500
instead of expected 503/400/413. The owner's later correlated scanner warning
establishes that this failure family was actually encountered in production.

The narrow correction maps only that typed failure after existing cleanup:
UNAVAILABLE to 503, INVALID to 400, LIMIT to 413. Unexpected/persistence/configuration
errors retain their existing handling; no cause is hidden as success. Existing
scoped ownership before staging, canonical validation, synchronous CLEAN-only
publication, metadata/attachment transaction and durable cleanup stay authoritative.
The shared stage helper also serves existing Moderation/inbound evidence paths;
no Admin feature development or contract expansion was performed.

Source review also established the same missing translation on Evidence download.
Its new local regression reproduced 500 when the real storage adapter refused a
read during scanner unavailability. The correction translates typed read failures
to 503 before response headers/bytes, retaining ownership checks, original attached
metadata and stored bytes. It neither deletes evidence nor treats an unscanned read
as successful. The regression verifies foreign denial before scanning, unchanged
attached metadata during refusal and successful byte download after recovery.

## FL-I01 findings

**Established live failure path:** scanner UNAVAILABLE -> StorageFailure(UNAVAILABLE)
-> correctly mapped HTTP 503. No Voice source correction justified. The correlated
scanner warning identifies the failed layer; before that evidence the status alone
could also have denoted admission/configuration/persistence failures. The underlying
scanner reason is still UNKNOWN. Initiation writes metadata only.
Completion claims in PostgreSQL before streaming; the upload is scanned synchronously
and READY plus StoredFileScan/audit commit together. It does not await a worker.
On failure authoritative state is checked before removing that new attempt; DB
uncertainty retains recovery evidence rather than deleting READY bytes.

Missing historical evidence: failure-time signature VERSION/age and per-process
connectivity, file audit/claim/lease metadata and exact served build/configuration.
No Capture/detach receipt existed for the original failed fixture in the retained
Client evidence; that empty cleanup list proved neither failure nor worker health.
The new fixture's actual successful cleanup is independently recorded below.

## Shared infrastructure and security findings

| Area             | Verified source behavior                                                                                                                                          | Deployed state                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Adapter          | Both use BusinessFileStorage via STORAGE_PORT, extending LocalFileStorage                                                                                         | Actual deployed scanner adapter queries CLEAN for API/worker; complete build identity remains unattested                |
| Private volume   | UUID-only .part; bounded validation/hash; fsync; scan; no-overwrite publication; Linux directory sync                                                             | Reviewed path reached scan after staging/sync; current mounts/capacity and final publication UNVERIFIED                 |
| Capacity         | Business adapter checks free bytes against stored STORAGE operational policy before write/publication                                                             | Effective policy/pressure UNVERIFIED                                                                                    |
| Scanner          | clamav config selects real ClamAvScanner with private TCP INSTREAM; disabled blocks bytes                                                                         | Confirmed currently by owner: clamav:3310, DNS/PING/VERSION, usable signatures and actual adapter CLEAN from API/worker |
| Scanner failures | Pre-connect error or unusable/old VERSION -> UNAVAILABLE; timer -> TIMEOUT; other transport/protocol fault -> ERROR; all three become StorageFailure(UNAVAILABLE) | Both correlated verdicts confirmed UNAVAILABLE                                                                          |
| Support scan     | P4Evidence PENDING during staging; non-PENDING engine required to attach; download rehashes/rescans                                                               | Existing AVAILABLE DTO is not daemon proof                                                                              |
| Voice scan       | READY transaction persists hash-bound StoredFileScan; unchanged verified downloads may work during scanner outage                                                 | Failed fixture's actual metadata UNVERIFIED                                                                             |
| PrivacyGate      | Preserved; ready checks gate and DB only; health snapshot storage check is capacity                                                                               | Internal ready 200/database up per owner; scanner readiness is separate                                                 |
| Worker           | Separate process, PostgreSQL/pg-boss; operational heartbeat; durable cleanup and reference checks                                                                 | Owner confirms normal new-file cleanup COMPLETED on attempt 1; API and worker independently confirm physical absence    |
| Cleanup          | Failed Support stages marked DELETING for sweep; Voice completion uses claims/reject/cleanup markers; detached Capture uses durable cleanup                       | No sweeps/retries/repairs executed                                                                                      |
| Migrations       | Local history ends M135; no migration added or modified                                                                                                           | Ledger/checksums UNATTESTED                                                                                             |

**Shared scanner-unavailability verdict: CONFIRMED** by the owner's correlated
production logs, with different downstream HTTP mappings. **Underlying common
network/signature/configuration cause: NOT ESTABLISHED.** Historical power-loss
relationship: **NOT ESTABLISHED**. Existing claim,
fsync, crash-reconciliation and PrivacyGate safeguards are source behavior, not
incident-specific recovery evidence. No new incident/host evidence was available.

ClamAvScanner has two UNAVAILABLE sources: socket error before connect (VERSION
or INSTREAM), and unusable VERSION freshness (parse failure or signature age over
policy). DisabledMalwareScanner returns the same verdict, but current disabled
admission would block with 403 before scan. Timeout and post-connect failures have
distinct scanner verdicts and therefore do not explain this specific logged
UNAVAILABLE under the reviewed adapter. Full branch/protocol/configuration analysis
and probes are in the runtime diagnostics. Source tests already cover offline,
malformed/stale signatures, freshness cache, protocol errors, limits and timeout.
No additional scanner implementation defect is established.

The owner's subsequent production probes confirm current availability for both
API and worker: clamav at clamav:3310, timeout 30000 ms, max bytes 67108864,
shared mehran-planner_scanner network, DNS PASS, PING PONG, VERSION
`ClamAV 1.4.3/28208/Fri Dec 11 06:28:04 2026`, parsed signatures 25.9 hours old
within the 48-hour policy, real adapter CLEAN. API/ClamAV healthy; worker running
with one recorded restart. These results establish the table's current
scanner-connectivity state, not the historical unknown underlying cause.
No working scanner configuration or storage infrastructure was changed.

## Final owner-approved production acceptance

On 2026-12-12 the owner explicitly approved current Storage runtime acceptance
and publication. Both API and worker independently returned identical successful
read-only verification, including `new-file-physical-cleanup-acceptance: pass=true`.
These are owner-supplied production observations, not requests executed by this agent.

| Evidence                      | Owner-verified result                                               |
| ----------------------------- | ------------------------------------------------------------------- |
| New synthetic Voice file      | `2f88a34f-41db-4fc2-99fa-d6a587a17c19`                              |
| Final state / actual size     | DELETED / 3244 bytes                                                |
| Content integrity             | Hash matches=true; hash-bound malware scan=true                     |
| Actual scanner                | ClamAV 1.4.3/28208                                                  |
| deletedAt                     | `2026-12-12T08:36:22.969Z`                                          |
| purgedAt                      | `2026-12-12T08:36:22.984Z`                                          |
| Physical blob                 | exists=false; filesystem ENOENT from both API and worker            |
| Remaining Capture references  | 0                                                                   |
| Cleanup receipt               | `4c3b2eb9-cc2c-4fa0-975e-09e9b02d1f9a`                              |
| Receipt result                | COMPLETED; attempts=1; failureCode=null                             |
| completedAt                   | `2026-12-12T08:36:22.997Z`                                          |
| New Support Evidence          | `ee79a5b4-bcf3-4563-a490-8bd5c9c7a4ee`                              |
| Support integrity / lifecycle | ATTACHED; 50 bytes; hash matches=true; actual ClamAV scan confirmed |
| Historical failed Voice       | Owner confirms preserved: `f122a925-915f-4d47-baae-f1ddf3d5b198`    |

Current scanner availability, successful new scanned storage and normal durable
Voice cleanup are accepted by the owner. Physical cleanup is established by
purgedAt, the matching COMPLETED receipt and independent filesystem ENOENT, not
inferred from a download 404. The supplied final evidence does not include new HTTP
request IDs, status transcripts or browser traces; none are invented here. This
closes the current Storage acceptance without claiming wider Personal/browser
acceptance or an exact deployed source/image identity.

The December 9 request IDs and UNAVAILABLE warnings above remain preserved.
Today's successful verification does not establish their historical network,
signature/configuration or power-loss cause. This uncertainty is a recorded
limitation, not a blocker to the owner's approved publication.

Origin/main already contained the owner's separate startup-inventory correction
60ae0ef. Local main was fast-forwarded to it and only this work item's two backed-up
source/test edits were reapplied cleanly. The upstream correction recognizes P4Evidence
staged/published objects during startup and retains unknown-file quarantine; it is
preserved, not overwritten or claimed as new work here. Its simulated interruption
coverage is local only and does not prove a historical power-loss cause. Combined
startup/storage/privacy/Voice regression validation is recorded below.

API readiness's database/PrivacyGate-only response matches its existing contract.
Changing that endpoint or adding a mandatory scanner dependency is unnecessary for
this correction. Separate scanner diagnostics are needed because healthy clamd
and ready API do not prove DNS/TCP connectivity or acceptable signature freshness.

## Verification

Targeted reproduction: `pnpm.cmd test:integration apps/api/test/integration/platform-admin-engagement.spec.ts -t 'maps evidence storage'`
— **3 failed as expected before correction**, each actual 500. The runner was
invoked successfully through pnpm.cmd; plain pnpm.ps1 was blocked by the host
PowerShell execution policy. No execution policy was changed.

After correction: `pnpm.cmd test:integration apps/api/test/integration/platform-admin-engagement.spec.ts -t 'maps evidence storage|stores scanned private evidence'`
— **4 passed**, 28 deselected, 36.55 s. Three new cases cover foreign-owner denial
before storage, safe 503/400/413, PENDING/DELETING durable metadata, no attachment
and no successful receipt. Existing success regression covers real local file
writes with the scanner test double, AVAILABLE/download, pending-scan denial and
referenced-evidence preservation. This is isolated PostgreSQL/HTTP integration,
not automated E2E and not live ClamAV proof.

Final quality gates (publication checkpoint):

| Exact command                                                                                                                                                                                                                  | Observed result                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd config:check`                                                                                                                                                                                                        | PASS                                                                                                                             |
| `pnpm.cmd auth:schema:check`                                                                                                                                                                                                   | PASS                                                                                                                             |
| `pnpm.cmd db:validate`                                                                                                                                                                                                         | PASS                                                                                                                             |
| `pnpm.cmd build`                                                                                                                                                                                                               | PASS again on combined 60ae0ef + this correction                                                                                 |
| `pnpm.cmd typecheck`                                                                                                                                                                                                           | PASS again on combined tree                                                                                                      |
| `pnpm.cmd lint`                                                                                                                                                                                                                | PASS again on combined tree                                                                                                      |
| `pnpm.cmd architecture`                                                                                                                                                                                                        | PASS again on combined tree                                                                                                      |
| `pnpm.cmd test`                                                                                                                                                                                                                | PASS on combined tree: 251 files / 1070 tests                                                                                    |
| `pnpm.cmd openapi:check`                                                                                                                                                                                                       | PASS; contract inputs unchanged                                                                                                  |
| `pnpm.cmd format:check`                                                                                                                                                                                                        | PASS on final source/document tree                                                                                               |
| `pnpm.cmd test:integration`                                                                                                                                                                                                    | 1424 passed, 2 failed, 1 live-ClamAV test skipped; all affected failures resolved below                                          |
| `pnpm.cmd test:integration apps/api/test/integration/platform-admin-engagement.spec.ts apps/api/test/integration/files.spec.ts apps/api/test/integration/writing.spec.ts apps/api/test/integration/personal-lifecycle.spec.ts` | PASS on combined tree: 4 files / 89 tests, 71.44 s                                                                               |
| `pnpm.cmd test:integration apps/api/test/integration/communication-lifecycle.spec.ts -t 'measures a bounded multi-device HTTP polling burst'`                                                                                  | PASS: original assertions/timeout unchanged, 1 selected test                                                                     |
| `pnpm.cmd db:migrations:check`                                                                                                                                                                                                 | PASS, including M132-M135 populated upgrade, constraints, rollback/resume/repeat and historical checksums; isolated test DB only |

The full integration run found the download-mapping regression before its
correction and one polling test timed out. The complete affected Evidence suite
then passed; after preserving upstream 60ae0ef, all four affected storage/Voice/
privacy suites passed. The polling case passed its isolated rerun. The full suite
is not represented as a zero-exit run. The live-ClamAV spec requires its explicit
environment flag and was not activated; actual current adapter CLEAN probes are
separate owner-supplied runtime evidence. pg emitted deprecation warnings during
integration; no unrelated dependency or query refactoring was introduced.

Diagnostic syntax validation passed for eight PowerShell blocks and four embedded
JavaScript programs. The read-only database probe completed successfully against
the guarded local test DB, including ledger, queue version, audit, policy and
fixture SELECTs; no deployed DB result is inferred from that validation.
No Prisma/OpenAPI input changed; generated artifacts will be reused, not regenerated.
Live Docker/scanner/worker, release/ledger attestation and actual deployed rechecks
were not run directly by this agent because deployment access is unavailable.
The owner's supplied status/log observations and final acceptance above are
retained separately. Current Storage runtime acceptance is complete per the owner;
full deployed image provenance and migration-ledger attestation remain distinct.

Download reproduction: `pnpm.cmd test:integration apps/api/test/integration/platform-admin-engagement.spec.ts -t 'unscannable evidence downloads'`
— one expected failure before correction (actual 500 rather than 503).
Final affected module: `pnpm.cmd test:integration apps/api/test/integration/platform-admin-engagement.spec.ts`
— **33 passed**, 31.24 s, after correction and test-identity isolation. A preceding
module run exposed two existing cases receiving 403 because new regressions shared
their rate budget. Dedicated ordinary fixture users fix that interference; no
production limit, timing rule or test coverage was weakened.

## Operator actions and release requirements

The owner completed the bounded scanner and new-file physical-cleanup diagnostics.
Preserve their evidence and the [runtime diagnostics](personal-live-storage-runtime-diagnostics.md)
as an operator reference. Exact API/worker image identities with build provenance
and the full deployed ledger/checksum comparison through M135 are release
attestations, not inferred from successful endpoints. Historical
logs may be insufficient because raw filesystem causes are intentionally discarded;
report that limit explicitly. Current health cannot reconstruct a missing incident.

Any configuration/infrastructure correction requires a separately approved action;
none is prescribed as fact before diagnostics. This source fix adds no migration.
The owner explicitly approved normal commit/push to origin/main after accepting
the final production evidence. Deployment remains owner-controlled. The
[recheck plan](personal-live-storage-recheck-plan.md) is retained for any separately
authorized post-deployment check with fresh synthetic fixtures.
The owner subsequently authorized normal detach/worker cleanup for this recheck's
new synthetic Voice file only. Actual user-data deletion and retry of the historical
incomplete Voice remain unauthorized. The available Client credential configuration
targets localhost, and no connected browser/live Client control is available here.
Its production-origin guard stopped the local diagnostic before any request;
localhost credentials were not sent to production. The owner subsequently supplied
the final successful acceptance and independent physical-cleanup evidence recorded above.

Publish only the validated source, regression tests and these three sanitized
documents. Keep compose.yaml outside the commit. This correction adds no migration,
schema or queue change; preserve all historical migration bytes. The owner will
manually rebuild API and worker from the published commit, retain working scanner
configuration/private volumes, record image/build provenance and verify readiness.
No agent deployment, infrastructure mutation or production migration is authorized.

## Work item completion fields

- Scope implemented: source diagnosis, narrow Evidence upload/download failure mapping,
  targeted regression and three requested reports; current Storage runtime acceptance
  closed by the owner. Wider Personal acceptance is outside this closure.
- Files/modules changed: EngagementEvidence stage and its existing integration
  suite; these three documents. No new dependency or architecture change.
- Entities/migrations/constraints: unchanged. API DTOs/routes unchanged; corrected
  failure semantics only. Domain events/jobs and audit/privacy controls unchanged.
- Security/edge cases: foreign ownership, error redaction, scan-before-attach/read,
  cleanup markers, failed receipts and existing referenced evidence protected.
- Deviations: none. Historical scanner UNAVAILABLE underlying cause remains unproven.
- Outstanding limitations: exact served build/deployed migration-ledger attestation
  and historical scanner causality. No new product ADR or migration is required.
- Git/publication: five approved source/test/document files only, on parent 60ae0ef;
  owner compose.yaml remains excluded and byte-preserved. The publication response
  records the actual final commit SHA, push confirmation and Git status.
- Next step: owner manually rebuilds/deploys the published commit. No further agent
  batch, Project/Admin work, production migration or deployment is authorized.
