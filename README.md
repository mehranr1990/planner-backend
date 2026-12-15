# Planexa backend (Mehran Planner API)

NestJS modular-monolith API and background worker for the Planexa planner: Personal, Project,
Team, Company, Social and Shared workspaces plus the Platform Admin (Super Admin) API. This
repository is the contract owner for the Client (`../planner`) and the Super Admin
(`../planner-admin-front`).

**Project state, coverage, open issues and cross-repository instructions:**
[PLANEXA_MASTER_STATE.md](./PLANEXA_MASTER_STATE.md) (the single authoritative document for all
three repositories). Coding-agent rules: [AGENTS.md](./AGENTS.md).

## Architecture summary

- NestJS 12 + TypeScript strict, REST + OpenAPI 3.1, Zod contracts in `packages/api-contracts`.
- PostgreSQL 18 through Prisma 7 (161 reviewed migrations in `prisma/migrations`; never edited,
  never applied on startup).
- Better Auth database sessions (separate Admin realm with MFA); pg-boss durable jobs in a
  separate worker; StoragePort over private volumes with ClamAV scanning; SMTP and Web Push
  adapters; Pino logs; dependency-cruiser module boundaries.
- Modules live in `apps/api/src/modules`; platform services in `apps/api/src/platform`.
  Binding rules: [PROJECT_INSTRUCTIONS.md](./PROJECT_INSTRUCTIONS.md),
  [PHASE_0_1_IMPLEMENTATION.md](./PHASE_0_1_IMPLEMENTATION.md),
  [PLATFORM_ADMIN_MASTER_SPEC.md](./PLATFORM_ADMIN_MASTER_SPEC.md) and approved
  [ADRs](./docs/adr/).

## Setup (local, Windows)

Node **24.22.1** (NVM), pnpm **10.20.0**, locally provisioned PostgreSQL. No Docker is needed for
development ([ADR 0007](./docs/adr/0007-local-development-and-test-runner.md)). Full guide:
[local development runbook](./docs/runbooks/local-development.md).

```powershell
corepack enable
corepack prepare pnpm@10.20.0 --activate
pnpm install --frozen-lockfile
pnpm db:generate
pnpm build
pnpm config:check
pnpm db:migrate:deploy
pnpm jobs:migrate        # once: reviewed pg-boss schema
pnpm start               # API; health at /health/live and /health/ready
pnpm worker              # separate durable worker
```

Copy `.env.example` to the ignored `.env` and `.env.test.example` to `.env.test.local`. No
credentials, databases or roles are created automatically.

## Environment variables (names only)

Defined and validated in `apps/api/src/bootstrap/environment.ts`; missing or invalid values fail
before listen.

| Group               | Variables                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime             | `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, `DB_HEALTH_TIMEOUT_MS`, `DATABASE_URL`, `TRUSTED_PROXY_ADDRESSES`                                                                                                                                                                                                                                                             |
| Auth and origins    | `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `CORS_ORIGINS`, `INVITATION_ACCEPT_URL`, `ADMIN_BULK_MAX`                                                                                                                                                                                                                                                                     |
| Mail                | `MAIL_MODE`, `MAIL_SINK_DIR`, `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `NOTIFICATION_EMAIL_ENABLED`, `NOTIFICATION_SINK_DIR`                                                                                                                                                                                                               |
| Push                | `PUSH_MODE`, `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_VAPID_SUBJECT`                                                                                                                                                                                                                                                                                   |
| Files and scanning  | `STORAGE_ROOT`, `FILE_MAX_BYTES`, `FILE_UPLOAD_TIMEOUT_MS`, `FILE_UPLOAD_TTL_SECONDS`, `FILE_LINK_TTL_SECONDS`, `MALWARE_SCANNER`, `CLAMAV_HOST`, `CLAMAV_PORT`, `MALWARE_SCAN_TIMEOUT_MS`, `MALWARE_SCAN_MAX_BYTES`, `MALWARE_SIGNATURE_MAX_AGE_HOURS`                                                                                                                |
| Jobs                | `JOBS_SCHEMA`, `JOBS_POLL_SECONDS`                                                                                                                                                                                                                                                                                                                                     |
| Privacy and control | `ERASURE_CONTROL_ROOT`, `SHARED_CONTROL_ROOT`, `OPERATIONS_CONTROL_ROOT`, `PERSONAL_EVIDENCE_KEYS`, `PERSONAL_EVIDENCE_ACTIVE_KEY_ID`, `PERSONAL_EVIDENCE_LEGACY_KEY`, `PERSONAL_ERASURE_POLICY_VERSION`, `SHARED_CONTROL_KEYS`, `SHARED_CONTROL_ACTIVE_KEY_ID`, `SHARED_SECURITY_ACCEPTANCE_REFERENCE`, `SHARED_LOCAL_DEVELOPMENT_TEST_MODE` (local development only) |
| Operator tooling    | `BACKUP_ENCRYPTION_KEY_FILE`, `BACKUP_LOCAL_SEALED_ROOT`, `BACKUP_OFFHOST_ROOT`, `BACKUP_OFFHOST_APPROVAL`, `PLATFORM_BACKUP_OPERATOR_LEASE_ID`, `RESTORE_TARGET_REGISTRY_FILE`                                                                                                                                                                                        |
| Docker Compose      | see `.env.compose.example` (`POSTGRES_*`, `DOCKER_DATABASE_URL`, `PROXY_*`, `NPM_ADMIN_PORT`, `FRONTEND_CONTEXT`, plus the variables above)                                                                                                                                                                                                                            |

## Commands

| Purpose                                              | Command                                                                                            |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Development server                                   | `pnpm dev`                                                                                         |
| Build                                                | `pnpm build`                                                                                       |
| Unit / contract / architecture / compatibility tests | `pnpm test` (or `pnpm test:unit`, `pnpm compatibility`)                                            |
| Integration tests (isolated `_test` database only)   | `pnpm test:integration`                                                                            |
| Typecheck, lint, format, boundaries                  | `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm architecture`                            |
| OpenAPI drift / regeneration                         | `pnpm openapi:check` / `pnpm openapi:generate` (only when inputs change)                           |
| Migrations                                           | `pnpm db:migrate:deploy`, `pnpm db:migrations:check`                                               |
| Complete gate (once per batch)                       | `pnpm quality`                                                                                     |
| Operator tooling                                     | `pnpm ops:admin`, `pnpm personal-data:admin`, `pnpm malware:rescan`, `pnpm retention:catalog:seed` |
| Cross-repository operation inventory                 | `node tooling/scripts/planexa-inventory.mjs` (writes `docs/planexa-operation-inventory.json`)      |

## Deployment

Docker Compose (postgres, api, worker, web, proxy, clamav, migrate, ops) through
`deploy/planner-compose.ps1` / `deploy/planner-compose.sh`:
[Docker deployment guide](./docs/deployment/docker-deployment.md),
[Docker release checks](./docs/runbooks/docker-release.md),
[backup and restore](./docs/runbooks/backup-restore.md). Migrations are a controlled one-off step
(`$P run --rm migrate`). Status and owner checklist: master state §35.

## Reference index

| Topic                                            | Document                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API conventions and contract                     | [docs/api/conventions.md](./docs/api/conventions.md), [docs/api/openapi.json](./docs/api/openapi.json) (mirror: `docs/frontend-handoff/openapi.json`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Frontend/Admin API references                    | [docs/frontend-handoff/](./docs/frontend-handoff/)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Architecture                                     | [docs/architecture/](./docs/architecture/), [docs/adr/](./docs/adr/), [docs/g0-implementation-prerequisites.md](./docs/g0-implementation-prerequisites.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Runbooks                                         | [authentication](./docs/runbooks/authentication.md), [tasks](./docs/runbooks/tasks.md), [recurrence/tools](./docs/runbooks/task-recurrence-tools.md), [planning](./docs/runbooks/planning.md), [calendar](./docs/runbooks/calendar.md), [habits](./docs/runbooks/habits.md), [goals](./docs/runbooks/goals.md), [focus](./docs/runbooks/focus.md), [private writing](./docs/runbooks/private-writing.md), [finance](./docs/runbooks/finance.md), [notifications](./docs/runbooks/notifications.md), [insights/rewards](./docs/runbooks/insights-and-rewards.md), [private files](./docs/runbooks/private-files.md), [personal data lifecycle](./docs/runbooks/personal-data-lifecycle.md), [database/API events](./docs/runbooks/database-api-events.md), [shared rate limits](./docs/runbooks/shared-api-rate-limits.md), [support inbound email](./docs/runbooks/support-inbound-email.md), [Platform Admin operations](./docs/runbooks/platform-admin-operations.md) |
| Batch contracts, migration reviews, traceability | `docs/p*-contract.md`, `docs/p*-migration-review.md`, `docs/p*-traceability.md`, `docs/p*-change-manifest.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Compatibility baselines                          | `tooling/compatibility/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
