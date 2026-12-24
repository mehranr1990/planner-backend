import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createECDH } from 'node:crypto';
import { isIP } from 'node:net';

const DatabaseUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ['postgres:', 'postgresql:'].includes(url.protocol) &&
        url.pathname.length > 1
      );
    } catch {
      return false;
    }
  });
const EnvironmentSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ADMIN_BULK_MAX: z.coerce.number().int().min(1).max(100).default(25),
  DATABASE_URL: DatabaseUrlSchema,
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DB_HEALTH_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(10000)
    .default(2000),
  /** Pooled DB connections per API/worker process. The default (20) was chosen from P11 load measurements (a page load fires ~25 parallel requests; with 5 connections 4 simultaneous page loads already hit pool timeouts, with 20 they do not). The API and the worker each hold one pool: keep (API + worker) below Postgres max_connections (default 100). */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(20),
  BETTER_AUTH_SECRET: z
    .string()
    .min(32)
    .refine((value) => !value.startsWith('REPLACE_')),
  BETTER_AUTH_URL: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ['http:', 'https:'].includes(url.protocol) &&
          url.origin === value &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    }),
  CORS_ORIGINS: z.string().default(''),
  TRUSTED_PROXY_ADDRESSES: z.string().default(''),
  MAIL_MODE: z.enum(['sink', 'smtp']).default('sink'),
  MAIL_SINK_DIR: z.string().min(1).default('.tools/mail'),
  INVITATION_ACCEPT_URL: z.url().optional(),
  MAIL_FROM: z.string().email().default('no-reply@localhost.invalid'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  STORAGE_ROOT: z.string().min(1).default('.tools/private-files'),
  OPERATIONS_CONTROL_ROOT: z.string().min(1).optional(),
  ERASURE_CONTROL_ROOT: z.string().min(1).optional(),
  PERSONAL_EVIDENCE_KEYS: z.string().min(1).optional(),
  PERSONAL_EVIDENCE_ACTIVE_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,40}$/)
    .optional(),
  PERSONAL_EVIDENCE_LEGACY_KEY: z.string().min(32).optional(),
  SHARED_CONTROL_ROOT: z.string().min(1).optional(),
  SHARED_CONTROL_KEYS: z.string().min(1).optional(),
  /** Worker-side Shared control compaction (default off; enabling is an operator decision, see P11 design). */
  SHARED_CONTROL_COMPACTION: z.enum(['off', 'on']).default('off'),
  SHARED_CONTROL_ACTIVE_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,40}$/)
    .optional(),
  SHARED_SECURITY_ACCEPTANCE_REFERENCE: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional(),
  SHARED_LOCAL_DEVELOPMENT_TEST_MODE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  PERSONAL_ERASURE_POLICY_VERSION: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,80}$/)
    .optional(),
  FILE_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(104857600)
    .default(10485760),
  FILE_UPLOAD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(300000)
    .default(120000),
  /** BE-07: server-authoritative Undo window after an accepted ordinary file delete. */
  FILE_DELETE_UNDO_SECONDS: z.coerce.number().int().min(5).max(60).default(10),
  FILE_UPLOAD_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(600)
    .max(86400)
    .default(3600),
  JOBS_SCHEMA: z
    .string()
    .regex(/^planner_jobs(?:_test_[a-f0-9]{32})?$/)
    .default('planner_jobs'),
  JOBS_POLL_SECONDS: z.coerce.number().int().min(1).max(30).default(1),
  NOTIFICATION_EMAIL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  NOTIFICATION_SINK_DIR: z.string().min(1).default('.tools/notifications'),
  PUSH_MODE: z.enum(['disabled', 'sink', 'webpush']).default('disabled'),
  PUSH_VAPID_PUBLIC_KEY: z.string().optional(),
  PUSH_VAPID_PRIVATE_KEY: z.string().optional(),
  PUSH_VAPID_SUBJECT: z.string().optional(),
  FILE_LINK_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  // Business file bytes move only with a CLEAN verdict; disabled blocks them.
  MALWARE_SCANNER: z.enum(['disabled', 'clamav']).default('disabled'),
  CLAMAV_HOST: z.string().min(1).default('127.0.0.1'),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  MALWARE_SCAN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(300000)
    .default(30000),
  MALWARE_SCAN_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(1073741824)
    .default(67108864),
  MALWARE_SIGNATURE_MAX_AGE_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .default(48),
});
export type AppConfig = Readonly<z.infer<typeof EnvironmentSchema>>;

export function parseEnvironment(environment: NodeJS.ProcessEnv): AppConfig {
  const result = EnvironmentSchema.safeParse(environment);
  if (!result.success) {
    const keys = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.'))),
    ];
    // Never include Zod's raw input, URLs, passwords or issue messages.
    throw new Error(
      `Invalid configuration: ${keys.join(', ')}. See .env.example.`,
    );
  }
  const config = result.data;
  parseTrustedProxies(config.TRUSTED_PROXY_ADDRESSES);
  if (config.SHARED_LOCAL_DEVELOPMENT_TEST_MODE) {
    const database = new URL(config.DATABASE_URL);
    const loopback = (host: string) =>
      ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
    if (
      environment.NODE_ENV !== 'development' ||
      !loopback(config.HOST) ||
      !loopback(database.hostname) ||
      database.pathname !== '/mehran_dev' ||
      database.search ||
      database.hash ||
      !loopback(new URL(config.BETTER_AUTH_URL).hostname) ||
      config.CORS_ORIGINS.split(',').some((origin) => {
        if (!origin.trim()) return false;
        try {
          return !loopback(new URL(origin.trim()).hostname);
        } catch {
          return true;
        }
      })
    )
      throw new Error(
        'Invalid configuration: SHARED_LOCAL_DEVELOPMENT_TEST_MODE requires explicit development, loopback binding/origins and local mehran_dev without URL options.',
      );
  }
  if (
    config.MALWARE_SCANNER === 'clamav' &&
    config.MALWARE_SCAN_MAX_BYTES < config.FILE_MAX_BYTES
  )
    throw new Error(
      'Invalid configuration: MALWARE_SCAN_MAX_BYTES must cover FILE_MAX_BYTES.',
    );
  if (
    config.NODE_ENV === 'production' &&
    (config.PUSH_MODE === 'sink' || config.JOBS_SCHEMA !== 'planner_jobs')
  )
    throw new Error(
      'Invalid configuration: PUSH_MODE/JOBS_SCHEMA test settings forbidden in production.',
    );
  if (
    config.PUSH_MODE === 'webpush' &&
    (!/^[A-Za-z0-9_-]{87}$/.test(config.PUSH_VAPID_PUBLIC_KEY ?? '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(config.PUSH_VAPID_PRIVATE_KEY ?? '') ||
      !config.PUSH_VAPID_SUBJECT ||
      !/^(?:mailto:[^@\s]+@[^@\s]+|https:\/\/[^\s]+)$/.test(
        config.PUSH_VAPID_SUBJECT,
      ))
  )
    throw new Error(
      'Invalid configuration: PUSH_VAPID keys/subject required for webpush.',
    );
  if (config.PUSH_MODE === 'webpush') {
    try {
      const key = createECDH('prime256v1');
      key.setPrivateKey(
        Buffer.from(config.PUSH_VAPID_PRIVATE_KEY!, 'base64url'),
      );
      if (
        key.getPublicKey().toString('base64url') !==
        config.PUSH_VAPID_PUBLIC_KEY
      )
        throw new Error();
      const subject = new URL(config.PUSH_VAPID_SUBJECT!);
      if (subject.username || subject.password || subject.hash)
        throw new Error();
    } catch {
      throw new Error('Invalid configuration: PUSH_VAPID key pair/subject.');
    }
  }
  // Source and compiled bootstrap have the same workspace depth. Relative local
  // roots must not move when pnpm dev changes cwd to apps/api.
  const storageRoot = path.resolve(
    fileURLToPath(new URL('../../../../', import.meta.url)),
    config.STORAGE_ROOT,
  );
  if (
    storageRoot === path.parse(storageRoot).root ||
    (config.NODE_ENV === 'production' && !path.isAbsolute(config.STORAGE_ROOT))
  )
    throw new Error(
      'Invalid configuration: STORAGE_ROOT must be a private directory (absolute in production).',
    );
  const origins = config.CORS_ORIGINS.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    origins.some((value) => {
      try {
        const url = new URL(value);
        return (
          url.origin !== value || !['http:', 'https:'].includes(url.protocol)
        );
      } catch {
        return true;
      }
    })
  )
    throw new Error('Invalid configuration: CORS_ORIGINS. See .env.example.');
  if (
    config.NODE_ENV === 'production' &&
    (!config.BETTER_AUTH_URL.startsWith('https:') ||
      origins.some((value) => !value.startsWith('https:')) ||
      config.MAIL_MODE !== 'smtp')
  )
    throw new Error(
      'Invalid configuration: production requires HTTPS origins and SMTP. See .env.example.',
    );
  if (
    config.MAIL_MODE === 'smtp' &&
    (!config.SMTP_HOST || !config.SMTP_USER || !config.SMTP_PASSWORD)
  )
    throw new Error(
      'Invalid configuration: SMTP_HOST, SMTP_USER, SMTP_PASSWORD. See .env.example.',
    );
  const controlRoot = path.resolve(
    config.ERASURE_CONTROL_ROOT ?? storageRoot + '-erasure-control',
  );
  const relative = path.relative(storageRoot, controlRoot),
    reverse = path.relative(controlRoot, storageRoot);
  if (
    !relative ||
    !reverse ||
    (!relative.startsWith('..') && !path.isAbsolute(relative)) ||
    (!reverse.startsWith('..') && !path.isAbsolute(reverse)) ||
    controlRoot === path.parse(controlRoot).root
  )
    throw new Error(
      'Invalid configuration: ERASURE_CONTROL_ROOT must be independent of planner storage.',
    );
  if (config.OPERATIONS_CONTROL_ROOT) {
    const operations = path.resolve(config.OPERATIONS_CONTROL_ROOT);
    for (const root of [
      storageRoot,
      controlRoot,
      ...(config.SHARED_CONTROL_ROOT
        ? [path.resolve(config.SHARED_CONTROL_ROOT)]
        : []),
    ]) {
      if (
        operations === path.parse(operations).root ||
        operations === root ||
        operations.startsWith(root + path.sep) ||
        root.startsWith(operations + path.sep)
      )
        throw new Error(
          'Invalid configuration: OPERATIONS_CONTROL_ROOT must be independent of data and replay controls.',
        );
    }
  }
  return Object.freeze({
    ...result.data,
    STORAGE_ROOT: storageRoot,
    ERASURE_CONTROL_ROOT: controlRoot,
  });
}

export function trustedOrigins(config: AppConfig): string[] {
  return [
    config.BETTER_AUTH_URL,
    ...config.CORS_ORIGINS.split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  ];
}

/**
 * Explicit reverse-proxy hops (IP or CIDR) whose X-Forwarded-For is honoured.
 * Never `true`, hop counts, named ranges or /0: an unlisted peer's forwarded
 * headers are ignored and req.ip stays the connecting socket address.
 */
export function parseTrustedProxies(value: string): string[] {
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.split('/');
    const family = isIP(address);
    if (
      !family ||
      extra !== undefined ||
      (prefix !== undefined &&
        (!/^[0-9]{1,3}$/.test(prefix) ||
          Number(prefix) < 1 ||
          Number(prefix) > (family === 4 ? 32 : 128)))
    )
      throw new Error(
        'Invalid configuration: TRUSTED_PROXY_ADDRESSES. See .env.example.',
      );
  }
  return entries;
}

/** Express resolves req.ip from the right, stopping at the first untrusted hop. */
export function applyTrustedProxies(
  app: { set(setting: string, value: unknown): unknown },
  value: string,
): void {
  const proxies = parseTrustedProxies(value);
  app.set('trust proxy', proxies.length ? proxies : false);
}
