# 0082: Personal runtime and contract completion

Status: Owner-authorized by the explicit B01–B07 implementation request,
2026-12-04. B02 Full Account Export is OWNER-DEFERRED / UNRESOLVED. No deployment,
production migration, infrastructure repair, commit or push is authorized.

This extends ADRs 0011, 0012 and 0014 within Personal custody. Task energy is
LOW/MEDIUM/HIGH; context is DEEP_WORK/ADMIN_WORK. These are independent nullable
fields, separate from category, labels and scope. Client energy values are
lowercase and require explicit mapping. Goal targetText is optional plain text,
separate from numeric GoalMetric.target. Clearing uses null. Existing revisions,
Task change history and transactional audits/events remain authoritative. Goal
target changes retain typed immutable GoalTargetRevision rows and an owner-only
paginated history read. Existing rows remain null; no historical values are invented.

Inbox origin is optional, immutable capture provenance using the existing Client
values quick-add/voice/share/note/brain-dump. Unknown historical provenance stays
null. SNOOZED has a persisted UTC deadline; reads expose due snoozes as INBOX and
the Inbox list includes them without a worker or a revision change. Clients must
reevaluate the deadline when returning from offline/cache use. DROPPED is distinct
from ARCHIVED and TRIAGED. Explicit restoration is allowed for dropped/archived
sources; TRIAGED stays immutable. No destructive conversion Undo exists.

Triage adds explicit append, link-existing, Event, Reminder and Brain Dump
commands. The source revision and receipt cover all target changes in the same
transaction. Existing targets require their current revision. Journal append uses
the existing Journal writer, preserves the attributed date/zone and immutable
revision history, and joins the old and submitted Markdown with two newlines.
It refuses an oversized/invalid combined document. There is no implicit choice
between multiple same-day journal entries: the Client submits an existing ID.
Brain Dump destinations identify the existing stable page and its Gregorian day;
creation appends one plain-text line. Linking adds no content. Page writers share
a lock and the conversion checks the target page revision. New references are
typed same-Space FKs. Calendar/Notifications expose narrow transactional commands;
their existing temporal, ownership, scheduling, channel and outbox rules apply.

One-off habit rest uses an append-only REST entry with null value. It follows
ADR 0011 neutral-rest policy: retained logs still contribute to physical quantity
totals, while the date neither succeeds nor fails and is excluded from the due-day
denominator. It does not increment or break a streak. Effective schedule/attributed
timezone rules remain unchanged. As with current entry operations, future dates
are rejected, inactive/non-due dates cannot receive a rest marker, an active SKIP
must be cleared first, and clearing REST appends a VOID revision. Original logs
are retained. Replay uses existing actor/Space/body receipts. Reminder dispatch
suppresses REST dates. Habit type, canonical unit and purpose stay immutable.

Journal search adds authoritative localDate only to Journal hits. Existing explicit
request opt-in, source filters, safe snippets and ownership remain unchanged.
No additional private search categories or server privacy-lock bypass are introduced.

Insights retain existing thresholds, formulas and response variants. Timezone/date
validation precedes Intl; wall-hour slicing respects fractional offsets; comparison
periods use equal civil-date counts over DST. Habit patterns use canonical completed
due days rather than raw entry existence. Personal time remains usable when Shared
activation is gated; it does not activate or read gated Shared work. Other privacy,
session or admission denials are not suppressed. Historical live 500 causality
requires the correlated application diagnostics and is not inferred from these fixes.

Migration 131 adds nullable columns, one typed history table, four scoped FKs,
one partial rest uniqueness index and expanded existing check constraints. Old
migration bytes and existing records are preserved. Cleanup detaches Capture
destinations before owner disposal; Goal history cascades from its Goal. The
fail-closed FK catalog is reviewed against the isolated database. Personal Goal
target history is a private reference that blocks transfer rather than silently
disclosing it. Shared metadata/transfer semantics for these new fields are outside
this request; existing records without new metadata retain their prior behavior.

Unresolved: conversion compensation/Undo remains unapproved. Historical Insights
request-ID correlation and deployed verification require authorized operator
evidence. The previous power-loss incident has no incident-specific verified
resolution in this change; see the completion report. Full Account Export remains
explicitly outside implementation and acceptance for this batch.
