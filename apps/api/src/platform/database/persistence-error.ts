import { Prisma } from '../../generated/prisma/client.js';

/**
 * pg-pool's own error when a request waited longer than `connectionTimeoutMillis` for a pooled connection
 * (pg-pool index.js). With the PrismaPg driver adapter this replaces Prisma's native P2024 for the same
 * condition (SH-B1, reproduced locally): an established overload, not an application defect.
 */
const POOL_ACQUIRE_TIMEOUT = 'timeout exceeded when trying to connect';
/**
 * P11 (unexplained 500s under concurrent load): pg itself raises these plain Errors when the DB cannot answer in time
 * (client query_timeout = DB_HEALTH_TIMEOUT_MS on the 5-connection pool) or drops the connection. Same overload class as the
 * pool-acquire timeout above, so they answer 503, not 500. Matched by exact fixed text only, never echoed.
 */
const OVERLOAD_REASONS: ReadonlyMap<string, string> = new Map([
  [POOL_ACQUIRE_TIMEOUT, 'PG_POOL_ACQUIRE_TIMEOUT'],
  ['Query read timeout', 'PG_QUERY_READ_TIMEOUT'],
  ['Connection terminated', 'PG_CONNECTION_TERMINATED'],
  ['Connection terminated unexpectedly', 'PG_CONNECTION_TERMINATED'],
  ['Connection terminated due to connection timeout', 'PG_CONNECTION_TIMEOUT'],
]);

/** A fixed label for a pg overload error (for diagnostics); undefined for anything else. */
export function overloadReason(error: unknown): string | undefined {
  return error instanceof Error && error.constructor === Error
    ? OVERLOAD_REASONS.get(error.message)
    : undefined;
}

/** Class-checked provider errors only. Never serialize message, meta or constraint names. */
export function persistenceStatus(error: unknown): number | undefined {
  const direct = directStatus(error);
  if (direct !== undefined) return direct;
  // A wrapper (for example the auth library's APIError) keeps the provider error as `cause`. Only the overload class (503)
  // is taken from it, so no other wrapped status changes.
  const wrapped =
    error instanceof Error ? directStatus(error.cause) : undefined;
  return wrapped === 503 ? 503 : undefined;
}

function directStatus(error: unknown): number | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    switch (error.code) {
      case 'P2002':
      case 'P2034':
        return 409;
      case 'P2003':
        return 400;
      case 'P2025':
        return 404;
      case 'P2024':
      // SH-B1: an interactive transaction could not start within maxWait (no pooled connection free).
      case 'P2028':
      // P11: Prisma could not start an interactive transaction (connection/timeout pressure), observed under parallel load.
      case 'P2039':
      case 'P1001':
      case 'P1002':
      case 'P1017':
        return 503;
    }
  }
  if (error instanceof Prisma.PrismaClientInitializationError) return 503;
  if (overloadReason(error) !== undefined) return 503;
  return undefined;
}
