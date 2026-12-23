import { unifiedPersonalPaths } from './unified-personal-openapi.js';
import { analyticsPaths } from './admin-analytics-openapi.js';
import { commercePaths } from './admin-commerce-openapi.js';
import { engagementPaths } from './admin-engagement-openapi.js';
import { adminPaths, adminEngagementPaths } from './admin-openapi.js';
import { teamCustodyPaths } from './team-custody.js';
import { messagesMeetingsGapPaths } from './messages-meetings-gap-openapi.js';
import { companyGapPaths } from './company-gap-closure-openapi.js';
import { teamGapPaths } from './team-gap-closure-openapi.js';
import { meetingPaths } from './meetings-openapi.js';
import { socialPaths } from './social-openapi.js';
import { socialActivityPaths } from './social-activities-openapi.js';
import { socialLendingPaths } from './social-lending-openapi.js';
import { socialGoalPaths } from './social-goals-openapi.js';
import { socialLifecyclePaths } from './social-lifecycle-openapi.js';
import { recoveryPaths } from './recovery-openapi.js';
import { communicationLifecyclePaths } from './communication-lifecycle-openapi.js';
import { companyAssociationPaths } from './company-associations-openapi.js';
import { companyLifecyclePaths } from './company-lifecycle-openapi.js';
import { companyKnowledgePaths } from './company-knowledge-openapi.js';
import { companyStaffPaths } from './company-staff-openapi.js';
import { companyPaths } from './companies-openapi.js';
import { teamAnalyticsPaths } from './team-analytics-openapi.js';
import { teamWorkPaths } from './team-work-openapi.js';
import { teamPaths } from './teams-openapi.js';
import { financePaths } from './finance-openapi.js';
import { lifecyclePaths } from './lifecycle-openapi.js';
import { collaborationPaths } from './collaboration-openapi.js';
import { projectPaths } from './projects-openapi.js';
import { workPaths } from './work-openapi.js';
import { projectToolPaths } from './project-tools-openapi.js';
import { projectExecutionPaths } from './project-execution-openapi.js';
import { projectCollaborationPaths } from './project-collaboration-openapi.js';
import { insightPaths } from './insights-openapi.js';
import { notificationPaths } from './notifications-openapi.js';
import { writingPaths } from './writing-openapi.js';
import { focusPaths } from './focus-openapi.js';
import { goalPaths } from './goals-openapi.js';
import { taskPaths } from './tasks-openapi.js';
import { taskToolPaths } from './task-tools-openapi.js';
import { planningPaths } from './planning-openapi.js';
import { calendarPaths } from './calendar-openapi.js';
import { habitPaths } from './habits-openapi.js';
import { projectGapPaths } from './project-gap-closure-openapi.js';
import { applyP10Deprecations } from './openapi-deprecations.js';
import { z } from 'zod';
import { filePaths } from './files-openapi.js';
import {
  ApiErrorSchema,
  LiveHealthSchema,
  ReadyHealthSchema,
  healthRoutes,
  authRoutes,
  authResponseSchemas,
  PasswordResetCallbackQuerySchema,
  ProfileSchema,
  ProfilePatchSchema,
  SettingsSchema,
  SettingsPatchSchema,
  PersonalSpacesSchema,
  IfMatchSchema,
  CursorQuerySchema,
} from './index.js';

// Zod is authoritative for runtime and OpenAPI boundary schemas.
export function createOpenApiDocument() {
  const json = (schema: z.ZodType) =>
    z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' });
  const response = (name: string, description: string) => ({
    description,
    headers: {
      'X-Request-Id': {
        description: 'Server request UUID',
        schema: { type: 'string', format: 'uuid' },
      },
    },
    content: {
      'application/json': { schema: { $ref: `#/components/schemas/${name}` } },
    },
  });
  const operation = (id: string, schema: string) => ({
    operationId: id,
    tags: ['health'],
    security: [],
    responses: {
      '200': response(schema, 'Healthy'),
      '400': response('ApiError', 'Invalid query or malformed request'),
      ...(id === 'healthReady'
        ? { '503': response('ApiError', 'Database unavailable') }
        : {}),
    },
  });
  const extraPaths: Record<string, Record<string, unknown>> = {};
  const protectedOperation = (
    id: string,
    schema: z.ZodType,
    input?: z.ZodType,
  ) => ({
    operationId: id,
    security: [{ sessionCookie: [] }],
    tags: ['account'],
    ...(input
      ? {
          parameters: [
            {
              in: 'header',
              name: 'Origin',
              required: true,
              schema: { type: 'string', format: 'uri' },
            },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: json(input) } },
          },
        }
      : {}),
    responses: {
      '200': {
        description: 'Success',
        content: { 'application/json': { schema: json(schema) } },
      },
      '400': response('ApiError', 'Invalid request'),
      '401': response('ApiError', 'Authentication required'),
      '403': response('ApiError', 'Verification or trusted origin required'),
    },
  });
  extraPaths['/api/v1/me'] = {
    get: protectedOperation('getMe', ProfileSchema),
    patch: protectedOperation('updateMe', ProfileSchema, ProfilePatchSchema),
  };
  extraPaths['/api/v1/me/settings'] = {
    get: protectedOperation('getMySettings', SettingsSchema),
    patch: protectedOperation(
      'updateMySettings',
      SettingsSchema,
      SettingsPatchSchema,
    ),
  };
  const settings = extraPaths['/api/v1/me/settings'] as Record<
    string,
    Record<string, unknown>
  >;
  for (const method of ['get', 'patch']) {
    const op = settings[method]!;
    const responses = op.responses as Record<string, Record<string, unknown>>;
    responses['200']!.headers = {
      ETag: {
        description: 'Quoted positive settings revision',
        schema: IfMatchSchema.toJSONSchema(),
      },
    };
  }
  (settings.patch!.parameters as unknown[]).push({
    in: 'header',
    name: 'If-Match',
    required: false,
    description:
      'Optional for compatibility; supply the last ETag to reject stale writes with 409.',
    schema: json(IfMatchSchema),
  });
  (settings.patch!.responses as Record<string, unknown>)['409'] = response(
    'ApiError',
    'Stale or concurrent settings revision',
  );
  extraPaths['/api/v1/me/spaces'] = {
    get: protectedOperation('listMyPersonalSpaces', PersonalSpacesSchema),
  };
  for (const [key, input] of Object.entries(authRoutes)) {
    const [method, path] = key.split(' ') as [string, string];
    const name = '/api/v1/auth' + path;
    extraPaths[name] ??= {};
    const authRequired = [
      '/sign-out',
      '/list-sessions',
      '/revoke-session',
      '/revoke-sessions',
      '/revoke-other-sessions',
      '/change-email',
      '/change-password',
    ].includes(path);
    extraPaths[name][method.toLowerCase()] = {
      operationId: `auth${path.replace(/[^a-z]/gi, '_')}`,
      tags: ['auth'],
      ...(path === '/sign-up/email'
        ? {
            description:
              'Creates the account and Personal settings atomically. New accounts default to Asia/Tehran; existing settings and saved schedules are unchanged. Change an IANA timezone through PATCH /api/v1/me/settings.',
          }
        : {}),
      security: authRequired ? [{ sessionCookie: [] }] : [],
      ...(method === 'POST'
        ? {
            parameters: [
              {
                in: 'header',
                name: 'Origin',
                required: true,
                schema: { type: 'string', format: 'uri' },
              },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: json(input) } },
            },
          }
        : {
            parameters: Object.entries(input.shape).map(([name, field]) => ({
              in: 'query',
              name,
              required: !field.isOptional(),
              schema: json(field),
            })),
          }),
      responses: {
        '200': {
          description: 'Success',
          content: {
            'application/json': { schema: json(authResponseSchemas[key]!) },
          },
        },
        '302': { description: 'Trusted callback redirect' },
        '400': response('ApiError', 'Invalid input or token'),
        '401': response('ApiError', 'Invalid credentials or session'),
        '403': {
          ...response(
            'ApiError',
            'Verification, fresh session, account admission or trusted origin required',
          ),
          ...(path === '/sign-in/email'
            ? {
                headers: {
                  'X-Account-Suspension-Reason': {
                    description:
                      'URI-encoded public suspension explanation, supplied only after valid credentials. Confidential Admin notes are excluded.',
                    schema: { type: 'string', maxLength: 4500 },
                  },
                },
              }
            : {}),
        },
        '429': response('ApiError', 'Rate limited'),
      },
    };
  }
  extraPaths['/api/v1/auth/reset-password/{token}'] = {
    get: {
      operationId: 'authPasswordResetCallback',
      tags: ['auth'],
      security: [],
      parameters: [
        {
          in: 'path',
          name: 'token',
          required: true,
          schema: { type: 'string' },
        },
        {
          in: 'query',
          name: 'callbackURL',
          required: true,
          schema: json(PasswordResetCallbackQuerySchema.shape.callbackURL),
        },
      ],
      responses: {
        '302': {
          description:
            'Trusted recovery UI redirect containing the provider token',
        },
        '400': response('ApiError', 'Invalid request'),
      },
    },
  };
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'Mehran Planner API',
      version: '0.0.1',
      description:
        'HTTP 409 preserves error.code CONFLICT and the generic message. Optional error.details uses the existing array of {path, code}; path "" identifies a resource conflict. Reviewed Project reasons: PROJECT_KEY_CONFLICT (key collision), TASK_HAS_ACTIVE_CHILDREN (parent deletion), WORKFLOW_PUBLICATION_CONFLICT (stale or conflicting publication), WORKFLOW_DRAFT_TERMINAL (published/discarded draft). Recovery reasons: RESTORE_EXPIRED, RECOVERY_EXPIRED, RECOVERY_UNAVAILABLE (recovery window closed or content no longer recoverable). HTTP 403 preserves error.code FORBIDDEN and the generic message; Shared feature gates add details code SHARED_ACTIVATION_GATED or SHARED_RETENTION_UNAVAILABLE. Other conflicts may omit details; clients must retain generic fallback handling.',
    },
    paths: {
      ...teamCustodyPaths,
      ...adminPaths,
      ...filePaths(),
      ...taskPaths(),
      ...taskToolPaths(),
      ...planningPaths(),
      ...calendarPaths(),
      ...habitPaths(),
      ...personalCompletionPaths(),
      ...goalPaths(),
      ...focusPaths(),
      ...writingPaths(),
      ...financePaths(),
      ...notificationPaths(),
      ...insightPaths(),
      ...lifecyclePaths(),
      ...collaborationPaths(),
      ...projectPaths(),
      ...teamPaths(),
      ...teamWorkPaths(),
      ...teamAnalyticsPaths(),
      ...teamInteractionsPaths(),
      ...teamCompletionPaths(),
      ...companyCompletionPaths(),
      ...backendCompletionPaths(),
      ...clientInvitationPaths(),
      ...recoveryPaths(),
      ...teamFilePaths(),
      ...gapClosurePaths(),
      ...finalClosurePaths(),
      ...messagingPaths(),
      ...meetingPaths(),
      ...socialPaths(),
      ...socialActivityPaths(),
      ...socialLendingPaths(),
      ...socialGoalPaths(),
      ...socialLifecyclePaths(),
      ...communicationLifecyclePaths(),
      ...advancedMessagingPaths(),
      ...messagingMediaPaths(),
      ...teamLifecyclePaths(),
      ...companyPaths(),
      ...companyStaffPaths(),
      ...companyFinancePaths(),
      ...companySettlementPaths(),
      ...companyKnowledgePaths(),
      ...companyLifecyclePaths(),
      ...companyAssociationPaths(),
      ...workPaths(),
      ...unifiedPersonalPaths(),
      ...projectToolPaths(),
      ...projectExecutionPaths(),
      ...projectCollaborationPaths(),
      ...extraPaths,
      [healthRoutes.live]: { get: operation('healthLive', 'LiveHealth') },
      [healthRoutes.ready]: { get: operation('healthReady', 'ReadyHealth') },
      ...engagementPaths(),
      ...commercePaths(),
      ...configurationPaths(),
      ...analyticsPaths(),
      ...adminEngagementPaths,
    },
    components: {
      securitySchemes: {
        adminCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'mehran-admin.session_token',
          description:
            'Production uses __Secure-mehran-admin.session_token; separate admin-only cookie path.',
        },
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'better-auth.session_token',
          description:
            'HttpOnly cookie; production uses the __Secure- prefix. Better Auth owns signing, expiration and validation.',
        },
      },
      schemas: {
        ApiError: json(ApiErrorSchema),
        LiveHealth: json(LiveHealthSchema),
        ReadyHealth: json(ReadyHealthSchema),
        CursorQuery: json(CursorQuerySchema),
      },
    },
  };
  const paths = document.paths as Record<string, Record<string, unknown>>;
  for (const [path, operations] of Object.entries({
    ...projectGapPaths(),
    ...teamGapPaths(),
    ...companyGapPaths(),
    ...messagesMeetingsGapPaths(),
  }))
    paths[path] = { ...paths[path], ...operations };
  applyP10Deprecations(paths);
  return document;
}

import { teamInteractionsPaths } from './team-interactions-openapi.js';
import { teamCompletionPaths } from './team-completion-openapi.js';
import { companyCompletionPaths } from './company-completion-openapi.js';
import { backendCompletionPaths } from './backend-completion-openapi.js';
import { teamFilePaths } from './team-files-openapi.js';
import { gapClosurePaths } from './gap-closure-openapi.js';
import { finalClosurePaths } from './final-closure-openapi.js';

import { teamLifecyclePaths } from './team-lifecycle-openapi.js';

import { companyFinancePaths } from './company-finance-openapi.js';

import { companySettlementPaths } from './company-settlements-openapi.js';
import { messagingPaths, advancedMessagingPaths } from './messaging-openapi.js';
import { messagingMediaPaths } from './messaging-media-openapi.js';
import { personalCompletionPaths } from './personal-completion-openapi.js';
import { clientInvitationPaths } from './client-invitations-openapi.js';
import { configurationPaths } from './admin-configuration-openapi.js';
