import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import type { ApiError, ErrorCode } from '@mehran/api-contracts';
import type { ContextRequest } from './request-context.js';
import {
  overloadReason,
  persistenceStatus,
} from '../platform/database/persistence-error.js';
import { RateLimitException, rateLimitHeaders } from './rate-limit.js';
import { AccountSuspendedException } from '../platform/auth/account-suspended.exception.js';

const errors: Record<number, [ErrorCode, string]> = {
  400: ['BAD_REQUEST', 'Invalid request'],
  401: ['UNAUTHORIZED', 'Authentication required'],
  403: ['FORBIDDEN', 'Access denied'],
  404: ['NOT_FOUND', 'Resource not found'],
  409: ['CONFLICT', 'Resource conflict'],
  413: ['PAYLOAD_TOO_LARGE', 'Request payload too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'Unsupported media type'],
  422: ['VALIDATION_ERROR', 'Invalid request'],
  429: ['RATE_LIMITED', 'Too many requests'],
  503: ['SERVICE_UNAVAILABLE', 'Service temporarily unavailable'],
};

// Only reviewed public reasons may cross this boundary. Never forward exception
// messages, persistence metadata or arbitrary domain codes.
const projectConflictReasons = new Set([
  'PROJECT_KEY_CONFLICT',
  'TASK_HAS_ACTIVE_CHILDREN',
  'WORKFLOW_DRAFT_TERMINAL',
  'WORKFLOW_PUBLICATION_CONFLICT',
  // P6-06: Social Group leave/delete needs a fresh balance confirmation.
  'OUTSTANDING_BALANCE_CONFIRMATION_REQUIRED',
  // Retention v2 recovery window outcomes.
  'RESTORE_EXPIRED',
  'RECOVERY_EXPIRED',
  'RECOVERY_UNAVAILABLE',
  // P03: explicit e-mail eligibility outcomes, only ever returned to an authorised issuer.
  'RECIPIENT_NOT_REGISTERED',
  'RECIPIENT_NOT_VERIFIED',
  'RECIPIENT_NOT_ELIGIBLE',
  // P06-A: reviewed Company finance routing outcomes, returned only to a member who may act on the request.
  'APPROVAL_POLICY_REQUIRED',
  'APPROVAL_POLICY_AMBIGUOUS',
  'APPROVAL_POLICY_WORKFLOW_MISMATCH',
  'APPROVAL_POLICY_OVERLAP',
  'APPROVAL_POLICY_CRITERIA_INVALID',
  'APPROVAL_ALREADY_BOUND',
  'PUBLISHED_WORKFLOW_REQUIRED',
  'ESCALATION_DESTINATION_REQUIRED',
  'WORKFLOW_KIND_MISMATCH',
  'CONTROLLED_FINANCIAL_APPROVAL_REQUIRED',
  'FINANCIAL_SOURCE_CHANGED',
  'RECEIPT_NOT_READY',
  'COMPANY_CURRENCY_REQUIRED',
  'INVALID_EXACT_MONEY',
  // P06-B: reviewed reimbursement, payment-run and budget outcomes. Each is a fixed code; no amount, identifier or name is forwarded.
  'EFFECTIVE_APPROVED_EXPENSE_REQUIRED',
  'REIMBURSEMENT_SOURCE_SUPERSEDED',
  'REIMBURSEMENT_BALANCE_CONFLICT',
  'DUPLICATE_ITEM',
  'NOT_ELIGIBLE',
  'COMPANY_CURRENCY_MISMATCH',
  'RUN_CLOSED',
  'RUN_ITEM_CHANGED',
  'BUDGET_LIMIT_EXCEEDED',
  'BUDGET_CHANGE_APPROVAL_REQUIRED',
  'BUDGET_CHANGE_PENDING',
  'BUDGET_CHANGE_CLOSED',
  'BUDGET_CHANGED',
  'COMMITMENT_EXHAUSTED',
  // P06-C: reviewed resource, workflow and custody outcomes; fixed codes only (STALE_REVISION stays unpublished).
  'RESOURCE_UNAVAILABLE',
  'RESOURCE_APPROVAL_WORKFLOW_REQUIRED',
  'PHYSICAL_ASSET_REQUIRED',
  'WORKFLOW_VERSION_IMMUTABLE',
  'ASSET_TAG_CONFLICT',
  'RETURN_DATE_INVALID',
  // P06-D: reviewed Company completion outcomes; fixed codes only, no identifier or content is forwarded.
  'SENSITIVE_ERASURE_DISPOSITION_REQUIRED',
  'EXPLICIT_DEFAULT_OVERRIDE_REQUIRED',
  'FUTURE_OBSERVATION_FORBIDDEN',
  'PORTFOLIO_SOURCE_CHANGED',
  // P07: Social ledger currency lock; fixed code only (the ledger currency is not forwarded).
  'LEDGER_CURRENCY_LOCKED',
  // P08: one live pending invitation per recipient in a meeting or conversation; fixed code only.
  'INVITATION_ALREADY_PENDING',
]);
// Feature-level Shared gates; they reveal no resource, member or policy content.
const forbiddenReasons = new Set([
  'SHARED_ACTIVATION_GATED',
  'SHARED_RETENTION_UNAVAILABLE',
  // P06-A: a person may not hold two stages of one approval.
  'DISTINCT_STAGE_ACTORS_REQUIRED',
  // P06-B: the caller is the beneficiary or requester of the item they tried to pay or decide.
  'SELF_APPROVAL_FORBIDDEN',
  'SELF_PAYMENT_FORBIDDEN',
  // P06-C: the caller's role does not match the pending approval step.
  'APPROVAL_ROLE_REQUIRED',
  // P06-D: file content is unavailable while malware scanning is not enforced.
  'UNSCANNED_FILES_BLOCKED',
]);
const publicReasons: Partial<Record<number, Set<string>>> = {
  403: forbiddenReasons,
  409: projectConflictReasons,
  // P11: SETTLEMENT_EXCEEDS_BALANCE = a new Social settlement above what is still owed; fixed code only.
  // P11B: PARTICIPANT_INELIGIBLE is public at 422 only (the settlement debtor-to-creditor / ledger-party rule); its 409 uses stay private.
  422: new Set([
    'LEDGER_CURRENCY_MISMATCH',
    'SETTLEMENT_EXCEEDS_BALANCE',
    'PARTICIPANT_INELIGIBLE',
  ]),
};

/**
 * P11 diagnosis of unexplained 500s: log only the error class and fixed-shape codes (Prisma Pxxxx, SQLSTATE, Node errno), never the
 * message, meta or any value, so a 5xx is attributable without leaking data.
 */
function diagnosticFields(exception: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  const code = (value: unknown): string | undefined =>
    typeof value === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(value)
      ? value
      : undefined;
  const describe = (prefix: string, value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    const name = (value as { constructor?: { name?: unknown } }).constructor
      ?.name;
    if (typeof name === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(name))
      fields[prefix + 'Class'] = name;
    const c = code((value as { code?: unknown }).code);
    if (c) fields[prefix + 'Code'] = c;
  };
  describe('error', exception);
  const reason =
    overloadReason(exception) ??
    (exception instanceof Error ? overloadReason(exception.cause) : undefined);
  if (reason) fields.errorReason = reason;
  // Prisma carries the database SQLSTATE (5 chars, e.g. 57014 statement timeout) in meta.code.
  const meta = (exception as { meta?: { code?: unknown } } | null)?.meta;
  const dbCode =
    typeof meta === 'object' && meta !== null ? meta.code : undefined;
  if (typeof dbCode === 'string' && /^[0-9A-Z]{5}$/.test(dbCode))
    fields.dbCode = dbCode;
  if (exception instanceof Error) describe('cause', exception.cause);
  return fields;
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<ContextRequest>();
    const response = http.getResponse<Response>();
    this.reply(exception, request, response);
  }

  reply(exception: unknown, request: ContextRequest, response: Response): void {
    if (response.destroyed) return;
    if (response.headersSent) {
      request.log?.error({ statusCode: 500 }, 'Stream request failed');
      if (!response.destroyed) response.destroy();
      return;
    }
    if (exception instanceof AccountSuspendedException)
      response.setHeader(
        'X-Account-Suspension-Reason',
        encodeURIComponent(exception.publicReason),
      );
    // Express JSON parser errors carry a status but are not Nest HttpExceptions.
    const parserError =
      exception instanceof Error &&
      'type' in exception &&
      ['entity.parse.failed', 'entity.too.large'].includes(
        String(exception.type),
      );
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : parserError &&
            'status' in exception &&
            typeof exception.status === 'number'
          ? exception.status
          : (persistenceStatus(exception) ?? 500);
    const [code, message] = errors[status] ?? [
      'INTERNAL_ERROR',
      'An unexpected error occurred',
    ];
    if (exception instanceof RateLimitException) {
      for (const [name, value] of Object.entries(
        rateLimitHeaders(exception.state),
      ))
        response.setHeader(name, value);
      response.setHeader('Retry-After', String(exception.state.reset));
    } else if (status === 429 && !response.getHeader('Retry-After')) {
      // Named Nest throttlers suffix their retry header. Keep their real block delay.
      const delay = Number(
        response.getHeader('Retry-After-files') ??
          response.getHeader('Retry-After-lifecycle'),
      );
      response.setHeader(
        'Retry-After',
        Number.isSafeInteger(delay) && delay >= 0
          ? String(Math.max(1, delay))
          : '60',
      );
    }
    const body: ApiError = { error: { code, message, requestId: request.id } };
    const reasons = publicReasons[status];
    if (exception instanceof HttpException && reasons) {
      const detail = exception.getResponse();
      if (
        typeof detail === 'object' &&
        'code' in detail &&
        typeof detail.code === 'string' &&
        reasons.has(detail.code)
      )
        body.error.details = [{ path: '', code: detail.code }];
    }
    if (exception instanceof HttpException && status === 400) {
      const detail = exception.getResponse();
      if (
        typeof detail === 'object' &&
        'code' in detail &&
        detail.code === 'VALIDATION_ERROR' &&
        'details' in detail &&
        Array.isArray(detail.details)
      ) {
        body.error.code = 'VALIDATION_ERROR';
        body.error.details = detail.details as NonNullable<
          ApiError['error']['details']
        >;
      }
    }
    if (status >= 500)
      request.log?.error(
        { statusCode: status, ...diagnosticFields(exception) },
        'Request failed',
      );
    response.status(status).json(body);
  }
}
