# CLAUDE.md — planner-backend

Read, in order:

1. [AGENTS.md](./AGENTS.md) — authoritative coding-agent rules (binding documents, scope control,
   testing discipline, Git/deployment restrictions, documentation rule in section 17).
2. [README.md](./README.md) — setup, commands, environment variable names, deployment references.
3. [PLANEXA_MASTER_STATE.md](./PLANEXA_MASTER_STATE.md) — current state of all three repositories,
   coverage, open issues and new-session instructions.
4. Only the canonical technical reference for the assigned task (ADR, contract, runbook, migration
   review, OpenAPI).

No commit, push, deployment, production access or destructive database action without explicit
owner approval. Never edit applied migrations or the owner's `compose.yaml` change.
