# Personal final backend Admin delta

New global catalogs use existing Admin authentication, current permissions, reasons, revisions and Idempotency-Key conventions. Ordinary accounts gain no Admin access.

| Catalog            | Operations under /api/v1/admin                               | Existing permission                             |
| ------------------ | ------------------------------------------------------------ | ----------------------------------------------- |
| Support categories | GET/POST /support/categories; PATCH /support/categories/{id} | admin.support.read / admin.support.configure    |
| Moderation reasons | GET/POST /moderation/reasons; PATCH /moderation/reasons/{id} | admin.moderation.read / admin.moderation.manage |

Support create: {key:'technical',queueId,name:'Technical issue',description:null,translations:[],enabled:true,position:10,reason:'Approved entry'}. Moderation create replaces queueId with targetKinds, such as ['ACCOUNT','TASK']. Keys and Support queue association are immutable; backend generates IDs.

PATCH replaces the mutable configuration: send name, description/translations, enabled, position, archived, revision and reason; moderation also sends targetKinds. Reuse an idempotency key only for the exact request. Archive/disable hides a choice from new submissions; archived:false restores it. Historical records retain the selected human-readable snapshot and nullable structured ID. Removing a moderation target still referenced by history is rejected. Legacy free-text records remain unchanged; no heuristic backfill occurs.

Existing configuration publication now drives actual task/file admission and implicit locale. modules.tasks.enabled=false prevents new Task work, including indirect creation; reads and cleanup remain available. modules.files.enabled=false blocks new upload/attachment admission while preserving READY JSON completion retries, metadata and cleanup. uploads.maxBytes is enforced at admission. tasks.defaultPriority applies when omitted; explicit priority wins and bulk/CSV previews pin resolved priority. platform.locale accepts supported en/fa without overwriting explicit or historical settings. Keep the existing review/approval/rollback workflow.

Personal retention exposes only the existing approved policy (Admin read: `GET /api/v1/admin/workspaces/retention-policies?context=PERSONAL`, `admin.workspaces.create`, read-only; `context` is required and Personal is never a creatable Workspace type); no additional resource-age periods or legal/country gates are introduced. Evidence retains existing access/audit controls with safe availability metadata. SECURITY retains its canonical identity while ordinary display kind maps to SYSTEM.

Reviewed M132–M135 must precede any authorized live release. Do not advertise catalog/aggregation acceptance until the acceptance matrix is complete. No Admin frontend or live configuration was changed.
