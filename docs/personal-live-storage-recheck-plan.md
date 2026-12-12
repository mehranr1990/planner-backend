# Personal live storage recheck plan

Prepared 2026-12-12 (Asia/Tehran). **Current Storage acceptance CLOSED by the owner.**
The owner supplied final successful read-only production verification from both
API and worker: new synthetic Voice file `2f88a34f-41db-4fc2-99fa-d6a587a17c19`
is DELETED, size/hash/scan verified, purgedAt set, blob absent/ENOENT, Capture
references=0; receipt `4c3b2eb9-cc2c-4fa0-975e-09e9b02d1f9a` is COMPLETED on
attempt 1 with no failure. New Support evidence `ee79a5b4-bcf3-4563-a490-8bd5c9c7a4ee`
is ATTACHED, 50 bytes, hash-matching and actually ClamAV-scanned. Both processes
reported `new-file-physical-cleanup-acceptance: pass=true`. Full timestamps and
evidence limits are in the [closure report](personal-live-storage-defect-closure.md).
The historical failed Voice fixture remains preserved. Historical scanner
UNAVAILABLE causality remains unproven. Production checks were owner-executed;
this agent does not claim direct execution or additional HTTP/browser transcripts.

The procedure below is retained for separately authorized future rechecks; it does
not request another full acceptance run before this approved publication.
Owner has authorized the targeted Client-session recheck and actual cleanup of
its newly created synthetic Voice fixture. Deployment, production migration,
restart, fault injection, configuration changes and deletion of historical or
actual user files remain unauthorized. Review the completed owner-supplied
[read-only runtime diagnostics](personal-live-storage-runtime-diagnostics.md).
Commit/push to origin/main is now explicitly owner-approved. The owner will
rebuild and deploy manually; no agent deployment is authorized.

Owner-provided correlated production logs now confirm UNAVAILABLE scanner verdicts
for both requests. Current scanner container health and ready API are reported
healthy. Subsequent owner-supplied probes confirmed DNS/PING/VERSION, usable
25.9-hour signatures within the 48-hour policy and real adapter CLEAN from both
API and worker on mehran-planner_scanner. Historical underlying cause remains
unconfirmed. Support's downstream 500 mapping is corrected locally; Voice's 503
was correctly mapped. No bypass or infrastructure repair is implied.

## Preconditions and preservation

1. Attest the API and worker's actual image IDs/build provenance and the ledger
   through M135. Confirm the scanner provider is ClamAvScanner with fresh reachable
   clamd, API PrivacyGate/DB readiness, advancing worker heartbeat and queue setup.
   A healthy API or legacy AVAILABLE evidence alone is insufficient.
2. Record current metadata for ticket `ec7e67d6-25dc-40ca-8cdc-aa6202d6518b`, its
   evidence `fe2a47fd-fa27-4a91-9f5b-ecc8f8500e34`, moderation evidence
   `b81bd7a4-5036-4984-9e0a-8aafcdb0e2a9` and failed Voice file
   `f122a925-915f-4d47-baae-f1ddf3d5b198`. Keep these fixtures intact. Do not retry
   completion/deletion of the retained failed Voice fixture, force its cleanup,
   consume its pending work, rewrite scan metadata or backfill a clean verdict.
3. Use a fresh, isolated synthetic fixture for each new upload, the retained
   ordinary owning identity and a second ordinary identity for scoped denial.
   Use normal session/Origin protection. Keep secrets in the existing protected
   operator session, never shell arguments, reports, screenshots or Git.
   Pace serial requests at least 750 ms apart and respect Retry-After.

## Support evidence

1. Prefer a new synthetic Support ticket so historical ticket content is untouched.
   Submit one supported harmless UTF-8 text file through the actual Client adapter:
   `POST /api/v1/support/tickets/{newTicketId}/evidence`, with a new Idempotency-Key,
   filename/mediaType/base64 matching canonical P4Attachment. Capture only UTC time,
   request ID, method/route, status, schema result and opaque fixture IDs.
2. Expect HTTP 200 and a schema-valid evidence DTO. The implemented scan is
   synchronous: transient STAGED/PENDING metadata is internal, and successful
   attachment should be AVAILABLE/downloadEligible=true. Do not require observing
   an asynchronous pending state over HTTP or manufacture one in production.
3. Read back the ticket and evidence. Under restricted read-only diagnostics verify
   ATTACHED, a non-PENDING real engine, actual size/digest matching bytes, and no
   false success receipt on a failed upload. P4Evidence records its engine directly;
   it does not use StoredFileScan. Its downloads rehash and rescan every time.
4. Download through the owning API endpoint with evidenceId and compare the
   synthetic bytes locally. Require no-store, attachment/octet-stream, nosniff/CSP,
   no storage paths/keys/engine in public DTOs. Second owner upload/download must
   be denied (404) without a new staged object. Existing pending/unavailable
   evidence must remain ineligible; verify with isolated local fixtures rather
   than editing production state.
5. Replay a successful request with its same key/body while prerequisites are
   healthy: retain the same public evidence ID and one attachment. Changed body
   with the same key must conflict. Record any diagnostic-only transport separately
   from Client-adapter acceptance. Do not sweep replay staging in production.
6. If it fails, stop dependent steps, preserve the new fixture and correlate its
   new request ID. Storage UNAVAILABLE must return safe 503 after the local fix;
   INVALID/INFECTED 400; LIMIT 413. Test dependency outages only locally, never by
   disrupting production. A correctly reported 503 closes error classification,
   not the successful-upload acceptance criterion.

## Voice completion and durable cleanup

1. Create a **new** synthetic Voice upload using the production encoder's valid
   3,244-byte silent mono PCM16 WAV. Initiate through
   `POST /api/v1/files/voice/uploads`, with audio/wav metadata, exact expected size,
   optional correct SHA-256 and a fresh idempotency key.
2. Complete once with the exact bytes, application/octet-stream and correct length
   via `POST /api/v1/files/voice/{newId}/complete`. Expect 200 READY, actualSize=3244,
   matching hash and authenticated short-lived download. Read-only metadata must
   show no live claim and a hash-bound StoredFileScan from actual ClamAV. Initiation
   alone proves no disk write, scanner success or worker activity.
3. Download as owner and compare bytes; foreign owner and wrong file-family route
   must be denied. Replay completion with JSON `{}` only for this successful READY
   fixture; it must return the same file. Do not retry the historical failed fixture.
4. If completion returns 503, retain the new fixture and inspect its state/audit,
   scanner verdict, root/mount/capacity and configuration. Do not blindly retry
   binary completion: a normal refusal may already have made the file REJECTED.
   Do not add a cleanup retry to make the failure disappear.
5. After success, the owner-authorized synthetic lifecycle check can
   link a new Capture, verify foreign denial, then detach
   using current revision/idempotency and observe its durable receipt through
   `GET /api/v1/capture/{id}/voice-cleanup`. Detach dispatches eventual physical
   deletion. This authorization applies only to the new dedicated synthetic Voice
   file, not the historical incomplete fixture or actual user files.
6. Observe natural PENDING/RUNNING to
   COMPLETED and purgedAt through the ordinary running worker. No worker restart,
   artificial lease/state change, forced failure or manual consume/retry. If the
   receipt naturally fails, retain it and report failureCode/attempts; obtaining
   retry authorization is separate. Local integration tests cover bounded retries,
   crashed final attempts and references without production fault injection.

## Exact Client-session handoff

Use the existing owning session with normal cookie/Origin protections and the
production adapters/encoder; no new login credentials in a report and no E2E runner.
This backend session has no connected browser or Client-session control tool;
request results from that session rather than claiming its requests were run here.

1. Retain all original fixtures. Create one new synthetic Support ticket and upload
   one harmless supported text attachment through its production adapter. Expect
   200, AVAILABLE/downloadEligible=true; read back and download exact bytes. Keep
   the new attachment/ticket. Report request IDs and sanitized schemas/statuses.
2. Encode 1600 silent mono samples at 8000 Hz with `encodeVoiceWav`: 3244 bytes.
   Initiate audio/wav with exact size/hash, complete as application/octet-stream,
   and download/compare bytes as owner. Expect initiation 201 and completion 200
   READY. Use a new upload/key; do not retry f122a925-915f-4d47-baae-f1ddf3d5b198.
3. Create `POST /api/v1/capture` with fresh Idempotency-Key and
   `{ "type": "VOICE_MEMO", "text": "", "voiceFileId": "<new file ID>" }`.
   Record its ID/revision. Do not give the new file any other reference.
4. `PATCH /api/v1/capture/{newCaptureId}` with `If-Match: "<current revision>"`
   and `{ "voiceFileId": null }`. Expect 200 and retained Capture. Then serially
   read `GET /api/v1/capture/{newCaptureId}/voice-cleanup` every 5 seconds for up
   to 3 minutes, respecting Retry-After. Accept an already COMPLETED first result;
   observing every transient state is not required. No manual retry or consume.
5. Require the exact new receipt/file association, COMPLETED, attempts and a real
   completedAt. The former synthetic download must now be inaccessible. Owner's
   restricted read-only metadata should confirm DELETED/purgedAt and absent new
   blob, never infer physical removal from 404 alone. No explicit file DELETE,
   service restart or DB state edit is needed.
6. If it fails or times out, preserve the receipt/fixtures and return failureCode,
   attempts, request IDs and last observation. Do not force retry, sweep or repair.
   Verify foreign reads are denied with the second ordinary session where available.
   Mark manual UI and diagnostic adapter transport separately; transport alone does
   not attest a deployed Voice UI workflow.

## Closure criteria

Publish sanitized new request/response evidence, metadata consistency, ownership
denials and image/migration/scanner/worker attestations. Distinguish current
successful behavior from exact historical cause. Mark historical cause UNKNOWN
if its logs are irretrievable; do not retrospectively assign today's finding to
December 9. Both defects remain open until their own actual success criteria pass.
No claimed common cause or power-loss link without correlated incident evidence.
Project/Admin development and notification-test production activation stay excluded.
