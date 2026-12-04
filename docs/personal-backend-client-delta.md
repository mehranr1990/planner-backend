# Personal backend Client delta

Local contract additions for B01 and B03–B07, 2026-12-04. These changes are not
deployed. Full Account Export is **OWNER-DEFERRED / UNRESOLVED**. Finance CSV/JSON
export is unchanged.

Canonical request/response schemas are in
[tasks](../packages/api-contracts/src/tasks.ts),
[goals](../packages/api-contracts/src/goals.ts),
[habits](../packages/api-contracts/src/habits.ts),
[writing](../packages/api-contracts/src/writing.ts) and
[OpenAPI](api/openapi.json). All paths below have the `/api/v1` prefix.
Use the generated contract instead of duplicating DTO definitions. Update the
Client's contract version before sending new fields/actions or parsing new states.

Every operation requires the verified current owner's Personal session. Mutations
use the established Origin/CSRF contract. PATCH requires `If-Match: "<revision>"`.
Capture triage also requires Idempotency-Key; replay the same key/body/source
revision to recover its receipt. A changed body under that key conflicts. A new
key cannot convert TRIAGED again. GET/source mutations do not accept a foreign
spaceId/owner; foreign/missing/ineligible target IDs return 404. Stale source or
target revisions return 409. Invalid input, dates, combined text, channels or
snooze deadline return 400. Do not retry a conflict by silently replacing its
revision. Retain the source text and let the user resolve it. Existing API error
envelopes, request IDs, rate limits and admission denials remain in force.

| Operation                              | Added request fields/actions                                 | Added response/data behavior                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| POST `/tasks`, PATCH `/tasks/{id}`     | nullable `energy`, `context`                                 | Persisted fields in Task reads/lists; null on older records                                                                        |
| GET `/tasks`                           | optional energy/context enum filters                         | Filter-bound cursors; changing filters requires a fresh cursor                                                                     |
| GET `/tasks/{id}/history`              | unchanged                                                    | `fields` can include energy/context; creation/edit/clear increment normal Task history                                             |
| POST/PATCH `/goals[/{id}]`             | nullable `targetText`                                        | Separate plain-text target; numeric metrics/progress unchanged                                                                     |
| GET `/goals/{id}/target-history`       | existing limit/cursor query                                  | `{items:[{id,goalId,revision,targetText,recordedAt}],nextCursor}`                                                                  |
| POST `/habits/{id}/entries`            | `action:"REST"`, explicit localDate, habitRevision; no value | Existing HabitEntry with `kind:"REST"`, null value and historical timezone context                                                 |
| PATCH `/habits/{id}/entries/{entryId}` | existing `{habitRevision,void:true}`                         | Appends VOID revision; original history retained                                                                                   |
| POST `/capture`                        | optional `origin`                                            | Persistent immutable provenance; missing/old values are null                                                                       |
| PATCH `/capture/{id}`                  | `snoozedUntil`, `dropped`                                    | Persisted state/deadline; only one of archive/dropped/snoozedUntil per mutation                                                    |
| GET `/capture`, GET `/capture/{id}`    | state filter additionally SNOOZED/DROPPED                    | Existing target fields plus nullable targetEventId/targetReminderId/targetBrainDumpPageId/targetBrainDumpDay, origin, snoozedUntil |
| POST `/capture/{id}/triage`            | actions below                                                | Updated Capture, revision and immutable destination identity                                                                       |
| GET `/search/personal`                 | unchanged                                                    | Journal hits additionally contain authoritative `localDate`                                                                        |
| GET `/insights/patterns`               | unchanged valid requests                                     | Existing ready/collecting/unavailable union; invalid timezone/date gets 400                                                        |

Energy enum: LOW, MEDIUM, HIGH. Map Client low/medium/high explicitly. Context
enum: DEEP_WORK, ADMIN_WORK. Context is not the Client's Personal/Project/Team/
Company scope selector or an Area/category. Omission preserves old create behavior
and leaves existing values unchanged on PATCH; null clears. Task metadata also
uses the existing template/subtask/bulk/sync contracts where those embed Task
create/patch schemas. No new Shared mutation fields are introduced.

```http
POST /api/v1/tasks
Content-Type: application/json

{"title":"Write proposal","energy":"HIGH","context":"DEEP_WORK"}
```

The Task response includes `energy:"HIGH"`, `context:"DEEP_WORK"` and its revision.
PATCH with `{"energy":null,"context":null}` clears both; GET returns null values.

Goal targetText accepts trimmed nonempty plain text up to 2,000 characters, with
no control characters or unpaired surrogates. Send null to clear; do not send an
empty/whitespace string. It never creates or updates a numerical metric.

```json
{
  "title": "Learning",
  "horizon": "SHORT_TERM",
  "targetText": "Read Persian poetry"
}
```

Example history item after creation (IDs/timestamps illustrative):

```json
{
  "id": "7cd1ff41-d920-4e16-a383-54e6b95126df",
  "goalId": "50bbf67c-f767-463c-bfab-41ea058ea6cb",
  "revision": 1,
  "targetText": "Read Persian poetry",
  "recordedAt": "2026-12-04T08:00:00.000Z"
}
```

History records changed target values, including clearing to null. No invented
history is backfilled for old Goals or creates without targetText. Unchanged
target values need no additional target-history row; ordinary goal revisions may
therefore have gaps in this history. Standard pagination defaults to 25, max 100.

REST follows the saved effective habit schedule and localDate. It is neutral in
streaks and excluded from the due-day rate; it is distinguishable from SKIP and
MISSED. Partial/complete logs remain intact even when the day becomes REST. Future,
inactive or non-due rest markers return 400. Clear an existing SKIP before REST.
Conflicting duplicate rest markers return 409; a same-key replay returns the
original entry. Clear REST using the entry revision, not the habit revision in
If-Match. The separate habitRevision remains in the body. Logging on REST dates
is retained without due-day success. Type/unit/purpose edits remain unsupported.

```json
{ "habitRevision": 1, "localDate": "2026-12-03", "action": "REST" }
```

Capture origin enum: quick-add, voice, share, note, brain-dump. Omit unknown
provenance; do not derive it from type. Origin cannot be edited later. SNOOZED
requires a future UTC instant no more than 366 days ahead. Null unsnoozes.
At/after the stored deadline, GET/list exposes the item as INBOX without changing
its revision; clients should refresh/recheck the deadline when reopening cached
data. The deadline stays available for a wake badge until explicitly cleared.
ARCHIVED is archive/dismissal, DROPPED is an explicit drop, TRIAGED is converted.
Use archive:false/dropped:false to restore the matching state. TRIAGED is immutable.

```json
{ "snoozedUntil": "2026-12-05T05:30:00.000Z" }
```

Triage request variants, in addition to the unchanged CREATE_TASK, CREATE_NOTE,
CREATE_JOURNAL, RECORD_HABIT and ARCHIVE:

| action                                                            | Required payload                                                 | Destination receipt field                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------- |
| APPEND_JOURNAL                                                    | journalId, targetRevision, content (existing versioned Markdown) | targetJournalId (stable logical ID)          |
| LINK_TASK / LINK_NOTE / LINK_JOURNAL / LINK_EVENT / LINK_REMINDER | targetId, targetRevision                                         | matching typed target field                  |
| CREATE_EVENT                                                      | event (ordinary CalendarEventCreate)                             | targetEventId                                |
| CREATE_REMINDER                                                   | reminder (ordinary ReminderCreate)                               | targetReminderId                             |
| CREATE_BRAIN_DUMP                                                 | day (Gregorian YYYY-MM-DD), targetRevision (0 for absent page)   | targetBrainDumpPageId and targetBrainDumpDay |
| LINK_BRAIN_DUMP                                                   | day, targetRevision (existing page revision)                     | same page identity/day; no line added        |

APPEND_JOURNAL selects the owned current nondeleted entry explicitly, joins its
content with two newlines and appends the submitted content as a normal immutable
Journal revision. Both old and appended content remain in history. Submit the
authoritative current target revision; do not create another Journal entry first.
Combined Markdown uses the existing 50,000-character/100,000-byte restrictions.

```json
{
  "action": "APPEND_JOURNAL",
  "journalId": "50bbf67c-f767-463c-bfab-41ea058ea6cb",
  "targetRevision": 2,
  "content": {
    "format": "MARKDOWN",
    "version": 1,
    "content": "Captured reflection"
  }
}
```

Example relevant response fields (other existing Capture fields also remain):

```json
{
  "state": "TRIAGED",
  "revision": 2,
  "targetJournalId": "50bbf67c-f767-463c-bfab-41ea058ea6cb",
  "targetEventId": null,
  "targetReminderId": null,
  "targetBrainDumpPageId": null,
  "targetBrainDumpDay": null,
  "snoozedUntil": null,
  "origin": "quick-add"
}
```

Link-existing operations create no target/content. Notes must be ACTIVE, Journal
entries nondeleted, Events ACTIVE/nondeleted, Reminders ACTIVE and Tasks owned/
nondeleted. Brain Dump creation appends the capture's plain text as one line,
max 2,000 characters, within the existing 1,000-line page limit; 409 PAGE_FULL
leaves the source unchanged. An absent page has revision 0; an existing page must
match its returned revision. Destination identity is the page, not a removable
line. Event/Reminder payloads use the ordinary schemas and defaults, including
calendar recurrence/DST policies, reminder channels, timezone and Task selection
rules. Defaults for Reminders remain ACCOUNT timezone, IN_APP, urgent:false.

```json
{
  "action": "CREATE_EVENT",
  "event": {
    "title": "Visit",
    "schedule": {
      "kind": "ALL_DAY",
      "timezone": "Asia/Tehran",
      "startDate": "2026-12-05",
      "endDate": "2026-12-06"
    }
  }
}
```

```json
{
  "action": "CREATE_REMINDER",
  "reminder": {
    "title": "Follow up",
    "rule": {
      "version": 1,
      "kind": "ABSOLUTE",
      "at": "2026-12-05T05:30:00.000Z"
    }
  }
}
```

No compensation/Undo is approved: do not delete targets to restore a converted
capture. Refresh the owned destination using its persisted typed ID after reload.
For Journal search, route using `localDate` (or its stable entry ID with the
Journal API). Never derive it from createdAt. Preserve explicit includeJournal/
includeMood opt-in and existing Client privacy locks; this release does not
authorize enabling those Client categories by default.

Insights dates remain Gregorian ISO even with Persian/Jalali display. Convert only
at the presentation boundary. Pattern `to` is inclusive, unlike some other range
APIs. Existing thresholds remain focus=5 entries, signals=7 mood days, habits=10
mood days, estimates=5 measured tasks (3 per category), time=recorded time present.
Missing energy/mood/group means remain null. Do not map collecting/unavailable
to a fabricated ready chart or zero score. Existing unavailable reason enum remains
TASK_CATEGORIES_NOT_RECORDED. Shared activation remains optional and gated;
Personal time never enables it. Live historical request IDs remain uncorrelated.

Migration 131 must be reviewed/applied by an authorized operator before deploying
this code. It was applied only locally to an isolated test database. Old rows are
preserved with nullable additions; earlier migration bytes are unchanged. Existing
request bodies, idempotency fingerprints and published baselines remain supported;
exact authorized contract additions are recorded in the compatibility ledger.

The new metadata remains Personal-only. Existing transfer previews return
PERSONAL_METADATA_TRANSFER_UNAPPROVED for a Task with energy/context instead of
failing later at the database boundary. Clearing both permits the existing
empty-metadata path. Goal target history remains a private reference and blocks
transfer; clearing current targetText does not erase its history. Transfer or
compensation semantics for these new private values require a separate approved
decision; they are not added by this release.
