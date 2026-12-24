import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
  HttpException,
} from '@nestjs/common';
import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { ApiErrorSchema } from '@mehran/api-contracts';
import { Prisma } from '../generated/prisma/client.js';
import { ApiExceptionFilter } from './api-exception.filter.js';
import type { ContextRequest } from './request-context.js';
import { RateLimitException } from './rate-limit.js';

function reply(exception: unknown) {
  const json = vi.fn(),
    status = vi.fn().mockReturnThis(),
    id = randomUUID();
  new ApiExceptionFilter().reply(
    exception,
    { id } as ContextRequest,
    { status, json } as unknown as Response,
  );
  return { status, body: ApiErrorSchema.parse(json.mock.calls[0]![0]), id };
}

it.each([
  'PROJECT_KEY_CONFLICT',
  'TASK_HAS_ACTIVE_CHILDREN',
  'WORKFLOW_DRAFT_TERMINAL',
  'WORKFLOW_PUBLICATION_CONFLICT',
  'RESTORE_EXPIRED',
  'RECOVERY_EXPIRED',
  'RECOVERY_UNAVAILABLE',
])(
  'exposes only the reviewed %s reason with the existing conflict envelope',
  (code) => {
    const { status, body, id } = reply(
      new ConflictException({
        code,
        message: 'private SQL',
        taskId: 'private-id',
      }),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Resource conflict',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
  },
);

it.each([
  'NOT_ELIGIBLE',
  'RUN_CLOSED',
  'RUN_ITEM_CHANGED',
  'REIMBURSEMENT_BALANCE_CONFLICT',
  'REIMBURSEMENT_SOURCE_SUPERSEDED',
  'EFFECTIVE_APPROVED_EXPENSE_REQUIRED',
  'DUPLICATE_ITEM',
  'COMPANY_CURRENCY_MISMATCH',
  'BUDGET_LIMIT_EXCEEDED',
  'BUDGET_CHANGE_APPROVAL_REQUIRED',
  'BUDGET_CHANGE_PENDING',
  'BUDGET_CHANGE_CLOSED',
  'BUDGET_CHANGED',
  'COMMITMENT_EXHAUSTED',
])(
  'exposes the reviewed P06-B %s reason without any amount, identifier or name',
  (code) => {
    const { body, id } = reply(
      new ConflictException({
        code,
        reimbursementId: 'private-id',
        amount: '123.45',
        message: 'private SQL',
      }),
    );
    expect(body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Resource conflict',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/private|123\.45/);
  },
);

it.each(['SELF_APPROVAL_FORBIDDEN', 'SELF_PAYMENT_FORBIDDEN'])(
  'exposes the reviewed P06-B %s reason with the generic forbidden envelope',
  (code) => {
    const { body, id } = reply(
      new ForbiddenException({ code, accessId: 'private-id' }),
    );
    expect(body).toEqual({
      error: {
        code: 'FORBIDDEN',
        message: 'Access denied',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/private/);
  },
);

it.each([
  'RESOURCE_UNAVAILABLE',
  'RESOURCE_APPROVAL_WORKFLOW_REQUIRED',
  'PHYSICAL_ASSET_REQUIRED',
  'WORKFLOW_VERSION_IMMUTABLE',
  'ASSET_TAG_CONFLICT',
  'RETURN_DATE_INVALID',
])(
  'exposes the reviewed P06-C %s reason without any identifier or detail',
  (code) => {
    const { body, id } = reply(
      new ConflictException({
        code,
        resourceId: 'private-id',
        assetTag: 'private-tag',
        message: 'private SQL',
      }),
    );
    expect(body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Resource conflict',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/private/);
  },
);

it.each([
  'SENSITIVE_ERASURE_DISPOSITION_REQUIRED',
  'EXPLICIT_DEFAULT_OVERRIDE_REQUIRED',
  'FUTURE_OBSERVATION_FORBIDDEN',
  'PORTFOLIO_SOURCE_CHANGED',
])(
  'exposes the reviewed P06-D %s reason only as a conflict, with no internal data',
  (code) => {
    const { status, body, id } = reply(
      new ConflictException({
        code,
        holdId: 'private-id',
        scopeId: 'private-scope',
        message: 'private SQL',
      }),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Resource conflict',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/private/);
  },
);

it('exposes UNSCANNED_FILES_BLOCKED only as a forbidden envelope', () => {
  const { status, body, id } = reply(
    new ForbiddenException({
      code: 'UNSCANNED_FILES_BLOCKED',
      scanner: 'private-scanner',
    }),
  );
  expect(status).toHaveBeenCalledWith(403);
  expect(body).toEqual({
    error: {
      code: 'FORBIDDEN',
      message: 'Access denied',
      requestId: id,
      details: [{ path: '', code: 'UNSCANNED_FILES_BLOCKED' }],
    },
  });
  expect(JSON.stringify(body)).not.toMatch(/private/);
});

it('does not publish a P06-D reason on a status it was not reviewed for', () => {
  for (const exception of [
    new ForbiddenException({ code: 'SENSITIVE_ERASURE_DISPOSITION_REQUIRED' }),
    new ForbiddenException({ code: 'EXPLICIT_DEFAULT_OVERRIDE_REQUIRED' }),
    new ForbiddenException({ code: 'FUTURE_OBSERVATION_FORBIDDEN' }),
    new ForbiddenException({ code: 'PORTFOLIO_SOURCE_CHANGED' }),
    new ConflictException({ code: 'UNSCANNED_FILES_BLOCKED' }),
    new NotFoundException({ code: 'UNSCANNED_FILES_BLOCKED' }),
    new BadRequestException({ code: 'FUTURE_OBSERVATION_FORBIDDEN' }),
  ])
    expect(reply(exception).body.error.details).toBeUndefined();
});

it('exposes the reviewed APPROVAL_ROLE_REQUIRED reason only as a forbidden envelope', () => {
  const { body, id } = reply(
    new ForbiddenException({
      code: 'APPROVAL_ROLE_REQUIRED',
      accessId: 'private-id',
    }),
  );
  expect(body).toEqual({
    error: {
      code: 'FORBIDDEN',
      message: 'Access denied',
      requestId: id,
      details: [{ path: '', code: 'APPROVAL_ROLE_REQUIRED' }],
    },
  });
  expect(JSON.stringify(body)).not.toMatch(/private/);
});

it('keeps STALE_REVISION unpublished and does not publish a P06-C reason on another status', () => {
  for (const exception of [
    new ConflictException({ code: 'STALE_REVISION' }),
    new ForbiddenException({ code: 'RESOURCE_UNAVAILABLE' }),
    new NotFoundException({ code: 'RESOURCE_UNAVAILABLE' }),
    new ConflictException({ code: 'APPROVAL_ROLE_REQUIRED' }),
  ])
    expect(reply(exception).body.error.details).toBeUndefined();
});

it('does not publish a payment reason on a status it was not reviewed for', () => {
  for (const exception of [
    new ForbiddenException({ code: 'NOT_ELIGIBLE' }),
    new ConflictException({ code: 'SELF_PAYMENT_FORBIDDEN' }),
  ])
    expect(reply(exception).body.error.details).toBeUndefined();
});

it.each(['SHARED_ACTIVATION_GATED', 'SHARED_RETENTION_UNAVAILABLE'])(
  'exposes only the reviewed %s gate with the generic forbidden envelope',
  (code) => {
    const { status, body, id } = reply(
      new ForbiddenException({ code, message: 'private policy', spaceId: 'x' }),
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(body).toEqual({
      error: {
        code: 'FORBIDDEN',
        message: 'Access denied',
        requestId: id,
        details: [{ path: '', code }],
      },
    });
  },
);

it('keeps unknown, unstructured and non-conflict exceptions private', () => {
  for (const exception of [
    new ConflictException({
      code: 'private SQL',
      details: [{ path: 'password', code: 'secret' }],
    }),
    new ConflictException('private SQL'),
    new ForbiddenException({ code: 'PROJECT_KEY_CONFLICT' }),
    new BadRequestException({ code: 'PROJECT_KEY_CONFLICT' }),
    new ForbiddenException({ code: 'SHARED_PRIVATE_POLICY' }),
    new ConflictException({ code: 'SHARED_ACTIVATION_GATED' }),
    new BadRequestException({ code: 'RECOVERY_EXPIRED' }),
    new HttpException({ code: 'RESTORE_EXPIRED' }, 404),
  ]) {
    const { body } = reply(exception);
    expect(body.error.details).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(
      /private|SQL|password|secret|PROJECT_KEY_CONFLICT|SHARED_|RE(STORE|COVERY)_/,
    );
  }
});

it('preserves provider retry timing and emits the actual Shared limiting budget', () => {
  for (const shared of [false, true]) {
    const headers = new Map<string, string>([['Retry-After', '7']]);
    const response = {
      getHeader: (name: string) => headers.get(name),
      setHeader: (name: string, value: string) => headers.set(name, value),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    new ApiExceptionFilter().reply(
      shared
        ? new RateLimitException({ limit: 20, remaining: 0, reset: 17 })
        : new HttpException('private provider detail', 429),
      { id: randomUUID() } as ContextRequest,
      response,
    );
    expect(headers.get('Retry-After')).toBe(shared ? '17' : '7');
    if (shared) {
      expect(headers.get('RateLimit-Limit')).toBe('20');
      expect(headers.get('RateLimit-Remaining')).toBe('0');
      expect(headers.get('RateLimit-Reset')).toBe('17');
    }
  }
});

it.each(['files', 'lifecycle'])(
  'maps the %s throttler delay to Retry-After',
  (name) => {
    const headers = new Map<string, string>([['Retry-After-' + name, '12']]);
    const response = {
      getHeader: (key: string) => headers.get(key),
      setHeader: (key: string, value: string) => headers.set(key, value),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    new ApiExceptionFilter().reply(
      new HttpException('private', 429),
      { id: randomUUID() } as ContextRequest,
      response,
    );
    expect(headers.get('Retry-After')).toBe('12');
  },
);

it('exposes the reviewed ledger currency reasons only on their own status and without the ledger currency', () => {
  const mismatch = reply(
    new UnprocessableEntityException({
      code: 'LEDGER_CURRENCY_MISMATCH',
      ledgerCurrency: 'private-usd',
    }),
  );
  expect(mismatch.body).toEqual({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Invalid request',
      requestId: mismatch.id,
      details: [{ path: '', code: 'LEDGER_CURRENCY_MISMATCH' }],
    },
  });
  const locked = reply(
    new ConflictException({
      code: 'LEDGER_CURRENCY_LOCKED',
      ledgerCurrency: 'private-usd',
    }),
  );
  expect(locked.body.error.details).toEqual([
    { path: '', code: 'LEDGER_CURRENCY_LOCKED' },
  ]);
  expect(JSON.stringify([mismatch.body, locked.body])).not.toMatch(/private/);
  expect(
    reply(
      new UnprocessableEntityException({ code: 'SETTLEMENT_EXCEEDS_BALANCE' }),
    ).body.error.details,
  ).toEqual([{ path: '', code: 'SETTLEMENT_EXCEEDS_BALANCE' }]);
  expect(
    reply(new ConflictException({ code: 'SETTLEMENT_EXCEEDS_BALANCE' })).body
      .error.details,
  ).toBeUndefined();
  expect(
    reply(new UnprocessableEntityException({ code: 'PARTICIPANT_INELIGIBLE' }))
      .body.error.details,
  ).toEqual([{ path: '', code: 'PARTICIPANT_INELIGIBLE' }]);
  expect(
    reply(new ConflictException({ code: 'PARTICIPANT_INELIGIBLE' })).body.error
      .details,
  ).toBeUndefined();
  const pending = reply(
    new ConflictException({ code: 'INVITATION_ALREADY_PENDING' }),
  );
  expect(pending.body.error).toMatchObject({
    code: 'CONFLICT',
    details: [{ path: '', code: 'INVITATION_ALREADY_PENDING' }],
  });
  expect(
    reply(new ForbiddenException({ code: 'INVITATION_ALREADY_PENDING' })).body
      .error.details,
  ).toBeUndefined();
  for (const exception of [
    new ConflictException({ code: 'LEDGER_CURRENCY_MISMATCH' }),
    new ForbiddenException({ code: 'LEDGER_CURRENCY_MISMATCH' }),
    new UnprocessableEntityException({ code: 'LEDGER_CURRENCY_LOCKED' }),
    new ForbiddenException({ code: 'LEDGER_CURRENCY_LOCKED' }),
  ])
    expect(reply(exception).body.error.details).toBeUndefined();
});

it('logs only the error class and fixed-shape codes for a 5xx, never the message', () => {
  const error = vi.fn();
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  const cause = Object.assign(new Error('secret value 42'), { code: '57014' });
  const exception = Object.assign(
    new Error('private SQL secret@example.test'),
    {
      code: 'P2099',
      cause,
    },
  );
  new ApiExceptionFilter().reply(
    exception,
    { id: randomUUID(), log: { error } } as unknown as ContextRequest,
    { status, json } as unknown as Response,
  );
  expect(status).toHaveBeenCalledWith(500);
  expect(error).toHaveBeenCalledTimes(1);
  const [fields] = error.mock.calls[0]!;
  expect(fields).toEqual({
    statusCode: 500,
    errorClass: 'Error',
    errorCode: 'P2099',
    causeClass: 'Error',
    causeCode: '57014',
  });
  expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
});

it.each([
  ['Query read timeout', 'PG_QUERY_READ_TIMEOUT'],
  ['timeout exceeded when trying to connect', 'PG_POOL_ACQUIRE_TIMEOUT'],
  ['Connection terminated unexpectedly', 'PG_CONNECTION_TERMINATED'],
])(
  'answers a pg overload error (%s) with 503 and logs only its fixed reason',
  (message, reason) => {
    const error = vi.fn();
    const json = vi.fn();
    const status = vi.fn().mockReturnThis();
    new ApiExceptionFilter().reply(
      new Error(message),
      { id: randomUUID(), log: { error } } as unknown as ContextRequest,
      { status, json } as unknown as Response,
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(error.mock.calls[0]![0]).toMatchObject({
      statusCode: 503,
      errorReason: reason,
    });
  },
);

it('keeps an unrelated plain Error at 500 and never echoes its message', () => {
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  new ApiExceptionFilter().reply(
    new Error('Query read timeout (custom wrapper)'),
    { id: randomUUID() } as ContextRequest,
    { status, json } as unknown as Response,
  );
  expect(status).toHaveBeenCalledWith(500);
  expect(JSON.stringify(json.mock.calls)).not.toContain('wrapper');
});

it('answers Prisma P2039 and a wrapped pg overload with 503 and logs a SQLSTATE only in fixed shape', () => {
  const run = (exception: unknown) => {
    const error = vi.fn();
    const json = vi.fn();
    const status = vi.fn().mockReturnThis();
    new ApiExceptionFilter().reply(
      exception,
      { id: randomUUID(), log: { error } } as unknown as ContextRequest,
      { status, json } as unknown as Response,
    );
    return {
      status,
      fields: error.mock.calls[0]?.[0] as Record<string, string>,
    };
  };
  const p2039 = new Prisma.PrismaClientKnownRequestError('private details', {
    code: 'P2039',
    clientVersion: 'test',
    meta: { code: '57014', message: 'private' },
  });
  const first = run(p2039);
  expect(first.status).toHaveBeenCalledWith(503);
  expect(first.fields).toMatchObject({ errorCode: 'P2039', dbCode: '57014' });
  expect(JSON.stringify(first.fields)).not.toContain('private');
  const wrapped = run(
    Object.assign(new Error('auth wrapper'), {
      cause: new Error('Query read timeout'),
    }),
  );
  expect(wrapped.status).toHaveBeenCalledWith(503);
  expect(wrapped.fields).toMatchObject({
    errorReason: 'PG_QUERY_READ_TIMEOUT',
  });
});
