import { describe, expect, it, vi } from 'vitest';
import { cleanupFixtureIdentities } from '../../../test/support/fixture-cleanup.js';
import type { Response } from 'express';
import { ApiExceptionFilter } from '../../bootstrap/api-exception.filter.js';
import type { ContextRequest } from '../../bootstrap/request-context.js';
import { randomUUID } from 'node:crypto';
import { AuthorizedSpace } from '../authorization/authorized-space.js';
import { scopedWhere } from './scoped-where.js';
import {
  cursorPage,
  cursorPosition,
  cursorQuery,
  afterCursor,
} from './cursor-pagination.js';
import {
  expectedRevision,
  requireOneRevision,
  revisionTag,
} from '../../bootstrap/concurrency.js';
import { EventSchema } from '../outbox/outbox.js';
import { Prisma } from '../../generated/prisma/client.js';
import { persistenceStatus } from './persistence-error.js';
import {
  assertAdditiveMigration,
  reviewMigrations,
} from '../../../../../tooling/testing/migration-safety.js';

const actor = Object.freeze({
  userId: randomUUID(),
  requestId: randomUUID(),
  correlationId: randomUUID(),
});
const scope = AuthorizedSpace.personal(actor, {
  id: randomUUID(),
  kind: 'PERSONAL',
  ownerUserId: actor.userId,
});
describe('scoped persistence and API conventions', () => {
  it('refuses fixture teardown outside the exact isolated database or with unrecordable identities', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost/application_dev');
    vi.stubEnv('TEST_DATABASE_URL', 'postgresql://localhost/fixture_test');
    try {
      await expect(
        cleanupFixtureIdentities('postgresql://localhost/application_dev', {
          ids: [randomUUID()],
        }),
      ).rejects.toThrow('guarded isolated');
      await expect(
        cleanupFixtureIdentities('postgresql://localhost/fixture_test', {
          ids: ['not-a-uuid'],
        }),
      ).rejects.toThrow('Invalid exact');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('forbids administrative fixture deletion in a production process', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await expect(
        cleanupFixtureIdentities('postgresql://localhost/fixture_test', {
          ids: [randomUUID()],
        }),
      ).rejects.toThrow('cannot run in production');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('denies foreign/missing personal scopes and prevents query override', () => {
    expect(() => AuthorizedSpace.personal(actor, null)).toThrow();
    expect(() =>
      AuthorizedSpace.personal(actor, {
        id: randomUUID(),
        kind: 'PERSONAL',
        ownerUserId: randomUUID(),
      }),
    ).toThrow();
    expect(() =>
      scope.assertActor({ ...actor, userId: randomUUID() }),
    ).toThrow();
    const query = { spaceId: randomUUID(), OR: [{ id: randomUUID() }] };
    expect(scopedWhere(scope, query)).toEqual({
      AND: [query, { spaceId: scope.spaceId }],
    });
    expect(Object.isFrozen(scope)).toBe(true);
  });
  it('bounds strict cursor queries and rejects malformed positions and cross-scope/filter reuse', () => {
    expect(cursorQuery({})).toEqual({ limit: 25, cursor: undefined });
    for (const value of [
      '0',
      '-1',
      '101',
      '1.2',
      '01',
      '999999999999',
      ['2'],
      null,
    ])
      expect(() => cursorQuery({ limit: value })).toThrow();
    expect(() => cursorQuery({ ownerId: actor.userId })).toThrow();
    const rows = [
      { id: randomUUID(), createdAt: new Date() },
      { id: randomUUID(), createdAt: new Date() },
    ];
    const page = cursorPage(scope, 'all', 1, rows);
    expect(page.items).toEqual(rows.slice(0, 1));
    expect(cursorPosition(scope, 'all', page.nextCursor!)).toEqual(rows[0]);
    expect(afterCursor(rows[0])).toHaveProperty('OR');
    expect(cursorPage(scope, 'all', 2, rows).nextCursor).toBeNull();
    expect(() => cursorPosition(scope, 'other', page.nextCursor!)).toThrow();
    const other = AuthorizedSpace.personal(actor, {
      id: randomUUID(),
      kind: 'PERSONAL',
      ownerUserId: actor.userId,
    });
    expect(() => cursorPosition(other, 'all', page.nextCursor!)).toThrow();
    for (const cursor of [
      '!',
      'a'.repeat(1025),
      Buffer.from('{"private":"secret"}').toString('base64url'),
    ])
      expect(() => cursorPosition(scope, 'all', cursor)).toThrow('Bad Request');
  });
  it('uses strong integer revisions with safe conflicts', () => {
    expect(expectedRevision(undefined)).toBeUndefined();
    expect(expectedRevision('"7"')).toBe(7);
    expect(revisionTag(7)).toBe('"7"');
    for (const header of ['W/"2"', '*', '"1", "2"', '"0"', '"2147483647"', '2'])
      expect(() => expectedRevision(header)).toThrow();
    expect(() => requireOneRevision(0)).toThrow('Conflict');
    expect(() => requireOneRevision(1)).not.toThrow();
  });
  it('maps only real ORM errors and never their private message/metadata', () => {
    for (const [code, status] of [
      ['P2002', 409],
      ['P2003', 400],
      ['P2025', 404],
      ['P2034', 409],
      ['P2024', 503],
      ['P2028', 503],
      ['P1001', 503],
    ] as const) {
      expect(
        persistenceStatus(
          new Prisma.PrismaClientKnownRequestError('private password SQL', {
            code,
            clientVersion: 'test',
            meta: { target: 'private email' },
          }),
        ),
      ).toBe(status);
    }
    expect(persistenceStatus({ code: 'P2002' })).toBeUndefined();
    expect(persistenceStatus(new Error('P2002'))).toBeUndefined();
    // SH-B1: pg-pool's exact acquisition-timeout error is an overload (503); look-alikes are not.
    expect(
      persistenceStatus(new Error('timeout exceeded when trying to connect')),
    ).toBe(503);
    expect(
      persistenceStatus(
        new TypeError('timeout exceeded when trying to connect'),
      ),
    ).toBeUndefined();
    expect(persistenceStatus(new Error('timeout exceeded'))).toBeUndefined();
  });
  it('rejects undeclared/sensitive event payload and schema versions', () => {
    const event = {
      type: 'account.timezone_changed',
      version: 1,
      aggregateId: actor.userId,
      payload: {},
    };
    expect(EventSchema.parse(event)).toEqual(event);
    expect(() =>
      EventSchema.parse({
        ...event,
        payload: { timezone: 'Asia/Tehran', token: 'secret' },
      }),
    ).toThrow();
    expect(() => EventSchema.parse({ ...event, version: 2 })).toThrow();
  });
  it('returns a safe standard envelope for an ORM constraint failure', () => {
    const json = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      json,
    } as unknown as Response;
    const exception = new Prisma.PrismaClientKnownRequestError(
      'private-email SQL password',
      {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: 'private-email' },
      },
    );
    new ApiExceptionFilter().reply(
      exception,
      { id: actor.requestId } as ContextRequest,
      response,
    );
    expect(response.status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'CONFLICT',
        message: 'Resource conflict',
        requestId: actor.requestId,
      },
    });
    expect(JSON.stringify(json.mock.calls)).not.toMatch(/private|password|SQL/);
  });
  it('blocks destructive or procedural migration forms without rejecting FK actions', () => {
    expect(reviewMigrations()).toEqual([
      '202610270001_p0_02_identity_ownership',
      '202610270002_p0_03_data_api_events',
      '202610270003_p0_04_private_files',
      '202610280001_p1_01_tasks',
      '202610280002_p1_02_task_recurrence_tools',
      '202610280003_p1_03_personal_planning',
      '202610280004_p1_04_calendar',
      '202610280005_p1_04_calendar_integrity',
      '202610280006_p1_05_habits',
      '202610280007_p1_05_habit_config_integrity',
      '202610280008_p1_06_goals',
      '202610280009_p1_07_focus',
      '202610280010_p1_07_productivity_audit',
      '202610280011_p1_08_private_writing',
      '202610280012_p1_08_private_voice',
      '202610280013_p1_09_finance',
      '202610280014_p1_09_capture_finance',
      '202610290001_p1_10_notifications',
      '202610290002_p1_10_notification_guards',
      '202610290003_p1_10_notification_query_indexes',
      '202610290004_p1_11_analytics_rewards',
      '202610290005_p1_11_habit_event_provenance',
      '20261029001200_personal_data_lifecycle_and_sync',
      '20261029001300_sync_retention_and_export_attempt_keys',
      '202611040001_shared_space_kind',
      '202611040002_shared_space_kernel',
      '202611040003_shared_exit_retry',
      '202611040004_shared_invitations_and_handover',
      '202611040005_project_core',
      '202611040006_project_usage_features',
      '202611040007_project_structure_order',
      '202611040008_project_personal_compatibility',
      '202611040009_task_assignment',
      '202611040010_task_fields_and_dependencies',
      '202611040011_task_workflows',
      '202611040012_task_tool_publication_updates',
      '202611040013_project_execution',
      '202611040014_shared_task_work_log',
      '202611050015_project_collaboration',
      '202611050016_shared_files',
      '202611050017_content_grants',
      '202611050018_personal_project_transfer',
      '202611050019_shared_lifecycle_effects',
      '202611050020_local_security_closeout',
      '202611050021_independent_teams',
      '202611050022_team_reference_usage',
      '202611050023_team_work_planning',
      '202611050024_team_calendar_cascade_order',
      '202611060025_team_capacity',
      '202611060026_team_confidentiality_and_meetings',
      '202611060027_team_lifecycle',
      '202611060028_company_foundation',
      '202611060029_company_invitation_snapshots',
      '202611070030_company_staff_and_resources',
      '202611070031_company_finance',
      '202611070032_company_reimbursements_and_approvals',
      '202611070033_company_knowledge_and_reports',
      '202611070034_company_lifecycle',
      '202611070035_company_associations',
      '202611070036_company_scope_custody',
      '202611080037_domain_scope_keys',
      '202611080038_scoped_lifecycle_jobs',
      '202611080039_company_domain_representation',
      '202611080040_messaging_foundation',
      '202611080041_advanced_messaging',
      '202611080042_messaging_media_receipts_notifications',
      '202611090043_meetings_decisions_announcements',
      '202611090044_communication_privacy_lifecycle',
      '202611110045_social_foundation',
      '202611120046_project_display_metadata',
      '202611120047_project_planning_metadata',
      '202611130048_meeting_minutes_attribution',
      '202611130048_team_completion',
      '202611130049_company_completion',
      '202611130050_backend_completion',
      '202611130051_team_file_library',
      '202611130052_gap_closure',
      '202611130053_company_goal_source',
      '202611140054_final_closure',
      '202611150055_personal_unread_count',
      '202611150056_routine_execution',
      '202611150057_focus_recovery',
      '202611150058_working_hours',
      '202611150059_routine_reminders',
      '202611150060_project_order_phase_dates',
      '202611150061_project_activity_details',
      '202611150062_project_assignment_notices',
      '202611150063_workflow_drafts',
      '202611150064_project_invitation_details',
      '202611150065_project_register_details',
      '202611150066_project_register_comments',
      '202611150067_initial_project_templates',
      '202611150068_project_file_library',
      '202611160069_project_key_uniqueness',
      '202611160070_project_key_identity_erasure',
      '202611160071_team_gap_configuration',
      '202611160072_typed_team_association_requests',
      '202611160073_company_gap_closure',
      '202611170074_company_history_guards',
      '202611170075_messages_meetings_gap',
      '202611170076_announcement_pin_metadata',
      '202611170077_social_activities_expenses',
      '202611180078_social_gap_closure',
      '202611180079_social_lending_lost_found',
      '202611180080_social_lending_gap_closure',
      '202611180081_social_goals_challenges',
      '202611180082_social_goal_notices',
      '202611180083_social_group_conversation',
      '202611190084_company_team_project_recovery_window',
      '202611190085_malware_scan_verdicts',
      '202611200086_task_restore_deadline',
      '202611200087_retention_policy_seven_day_recovery',
      '20261123000000_platform_admin_p0',
      '202611230088_project_manual_status',
      '202611230089_conversation_member_visibility',
      '202611230090_invitation_email_delivery',
      '202611230091_module_notification_channels',
      '202611230092_project_member_weekday_capacity',
      '202611230093_communication_email_invitations',
      '202611230094_admin_session_mfa_proof',
      '202611230095_platform_admin_p1',
      '202611230096_platform_admin_p1_completion',
      '202611230097_admin_invitation_delivery',
      '202611240098_independent_team_company_custody',
      '202611240099_team_company_custody_protocol',
      '202611240100_team_scoped_disposal',
      '202611240101_platform_admin_p2_security',
      '202611240102_platform_admin_p2_audit',
      '202611240103_platform_admin_security_alerts',
      '202611240104_admin_approval_fencing',
      '202611240105_admin_audit_retention',
      '202611240106_admin_privacy_deletion_requests',
      '202611240107_admin_privacy_review_fencing',
      '202611240108_admin_audit_backfill',
      '202611240109_admin_backup_retention',
      '202611240110_admin_audit_change_summary',
      '202611240111_admin_audit_expiry_bounds',
      '202611250112_platform_admin_p3_operations',
      '202611250113_client_backend_completion',
      '202611250114_client_invitation_materialization',
      '202611250115_client_invitation_push_consent',
      '202611260116_platform_admin_p4',
      '202611260117_p4_delivery_preferences',
      '202611260118_p4_audience_scope',
      '202611260119_platform_admin_p5',
      '202611260120_p5_term_clock_history',
      '202611260121_p5_term_closure',
      '202611260122_platform_admin_p6',
      '202611260123_p6_maintenance_release_schedule',
      '202611260124_platform_admin_p7',
      '202611260125_p7_privacy_refresh_order',
      '202611260126_p7_erasure_fence',
      '202611260127_p7_existing_context_activity',
      '202611260128_p7_financial_reports',
      '202611270129_registration_email_diagnostics',
      '202611270130_email_subject_erasure',
      '202612040131_personal_runtime_completion',
      '202612070132_personal_label_metadata',
      '202612070133_engagement_catalogs',
      '202612070134_account_locale_precedence',
      '202612070135_durable_voice_cleanup',
      '202612210136_social_ledger_currency',
      '202612210137_file_delete_undo',
      '202612210138_social_read_indexes',
      '202612240139_focus_client_operation_id',
      '202612240140_message_progress_shared_receipts',
    ]);
    for (const sql of [
      '',
      '-- comment',
      'DROP TABLE "User";',
      'ALTER TABLE "User" DROP CONSTRAINT x;',
      'TRUNCATE "User";',
      'UPDATE "User" SET name=\'x\';',
      'ALTER TABLE "User" ALTER COLUMN id TYPE TEXT;',
      'DO $$ BEGIN END $$;',
      'BEGIN; DELETE FROM "User"; COMMIT;',
      'BEGIN; CREATE TABLE "safe" (id uuid);',
      'CREATE TABLE "safe" (id uuid); COMMIT;',
      'BEGIN; COMMIT;',
    ])
      expect(() => assertAdditiveMigration(sql)).toThrow();
    expect(() =>
      assertAdditiveMigration(
        '/* review */ CREATE TABLE "x" (id uuid REFERENCES "User" (id) ON DELETE CASCADE ON UPDATE CASCADE);',
      ),
    ).not.toThrow();
    expect(() =>
      assertAdditiveMigration('BEGIN; CREATE TABLE "safe" (id uuid); COMMIT;'),
    ).not.toThrow();
  });
});
