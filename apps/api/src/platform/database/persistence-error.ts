import { Prisma } from '../../generated/prisma/client.js';

/**
 * pg-pool's own error when a request waited longer than `connectionTimeoutMillis` for a pooled connection
 * (pg-pool index.js). With the PrismaPg driver adapter this replaces Prisma's native P2024 for the same
 * condition (SH-B1, reproduced locally): an established overload, not an application defect.
 */
const POOL_ACQUIRE_TIMEOUT = 'timeout exceeded when trying to connect';

/** Class-checked provider errors only. Never serialize message, meta or constraint names. */
export function persistenceStatus(error: unknown): number | undefined {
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
      case 'P1001':
      case 'P1002':
      case 'P1017':
        return 503;
    }
  }
  if (error instanceof Prisma.PrismaClientInitializationError) return 503;
  if (
    error instanceof Error &&
    error.constructor === Error &&
    error.message === POOL_ACQUIRE_TIMEOUT
  )
    return 503;
  return undefined;
}
