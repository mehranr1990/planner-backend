/**
 * Generates docs/planexa-operation-inventory.json: one row per operation of the canonical
 * OpenAPI contract with its area, Client/Admin binding and the verification evidence that is
 * recorded per operation in the three repositories. Read-only; it never contacts a server.
 *
 * Requires the sibling checkouts ../planner and ../planner-admin-front.
 *   node tooling/scripts/planexa-inventory.mjs
 *
 * Evidence sources (exact, per operation):
 *   Personal: ../planner/docs/personal-c01-c12-evidence/acceptance-inventory.json (adapter, UI, local
 *             assertion) and ../planner/docs/personal-final-live-evidence/operation-inventory.json (live).
 *   Admin:    ../planner-admin-front/docs/admin-final-operation-matrix.md (generated matrix).
 * Static analysis (lower bounds, literal call sites only):
 *   Client adapter binding: `request("<method>", "/api/v1/...")` or `"<METHOD> /api/v1/..."` in
 *   non-test, non-generated ../planner/src files.
 *   Backend HTTP test reference: Supertest `.get|post|put|patch|delete('/api/v1/...')` literals in
 *   apps/api/test, apps/api/src/**\/*.spec.ts and tooling specs, with `${...}` treated as one path
 *   parameter. Service-level tests are not mappable to operations and are not counted.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const root = process.cwd();
const client = join(root, '..', 'planner');
const admin = join(root, '..', 'planner-admin-front');
const contractFile = join(root, 'docs/api/openapi.json');
const contractBytes = readFileSync(contractFile);
const contract = JSON.parse(contractBytes.toString('utf8'));
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function walk(dir, accept, out = []) {
  for (const name of readdirSync(dir)) {
    if (
      name === 'node_modules' ||
      name === '.next' ||
      name === 'dist' ||
      name.startsWith('.')
    )
      continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

function area(path) {
  const s = path.split('/')[3] ?? '';
  if (path.startsWith('/health/')) return 'Platform health';
  if (s === 'admin') return 'Super Admin';
  if (s === 'projects' || s === 'project-invitations') return 'Project';
  if (s === 'teams' || s === 'team-invitations') return 'Team';
  if (s === 'companies' || s === 'company-invitations') return 'Company';
  if (s.startsWith('social')) return 'Social';
  if (s === 'commerce') return 'Commerce (customer billing)';
  return 'Shared';
}

const personalLocal = new Map(
  JSON.parse(
    readFileSync(
      join(client, 'docs/personal-c01-c12-evidence/acceptance-inventory.json'),
      'utf8',
    ),
  ).operations.map((o) => [`${o.method} ${o.path}`, o]),
);
const personalLive = new Map(
  JSON.parse(
    readFileSync(
      join(
        client,
        'docs/personal-final-live-evidence/operation-inventory.json',
      ),
      'utf8',
    ),
  ).operations.map((o) => [o.operation, o]),
);

const adminRows = new Map();
for (const line of readFileSync(
  join(admin, 'docs/admin-final-operation-matrix.md'),
  'utf8',
).split('\n')) {
  const cells = line.split('|').map((c) => c.trim());
  const m = /^(GET|POST|PUT|PATCH|DELETE) `([^`]+)`$/.exec(cells[2] ?? '');
  if (!m) continue;
  adminRows.set(`${m[1]} ${m[2]}`, {
    schemaChange: cells[4],
    historicalDeployed: cells[9],
    currentLocalLive: cells[10],
    localContract: cells[11],
    mockBrowser: cells[12],
    deployment: cells[13],
    remainingNeed: cells[14],
  });
}

const templates = [];
for (const [path, item] of Object.entries(contract.paths))
  for (const method of METHODS)
    if (item[method]) {
      const re = new RegExp(`^${path.replace(/\{[^}]+\}/g, '[^/]+')}$`);
      templates.push({
        key: `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        path,
        re,
        op: item[method],
      });
    }
const resolve = (method, literal) => {
  const exact = templates.find(
    (t) => t.method === method && t.path === literal,
  );
  if (exact) return exact.key;
  const concrete = literal.replace(/\$\{[^}]*\}/g, 'x').replace(/\?.*$/, '');
  return templates.find((t) => t.method === method && t.re.test(concrete))?.key;
};

const clientBound = new Map();
for (const file of walk(
  join(client, 'src'),
  (f) => /\.(ts|tsx)$/.test(f) && !/\.test\.|[\\/]generated[\\/]/.test(f),
)) {
  const text = readFileSync(file, 'utf8');
  const hits = [
    ...text.matchAll(
      /request\(\s*["'](get|post|put|patch|delete)["']\s*,\s*["'`](\/api\/v1[^"'`]*)/g,
    ),
    ...text.matchAll(/["'](GET|POST|PUT|PATCH|DELETE) (\/api\/v1[^"']*)["']/g),
  ];
  for (const h of hits) {
    const key = resolve(h[1].toUpperCase(), h[2]);
    if (key)
      clientBound.set(key, [
        ...(clientBound.get(key) ?? []),
        relative(client, file).replaceAll('\\', '/'),
      ]);
  }
}

// Indirect bindings: `request("<method>", CONST)` where CONST is a string constant in the same
// file, and typed references `<"/api/v1/...", "<method>">` (generic helpers typed per operation).
// Path-only literals without a method make the operation's method uncertain.
const clientIndirect = new Set();
const clientPathRefs = new Set();
for (const file of walk(
  join(client, 'src'),
  (f) => /\.(ts|tsx)$/.test(f) && !/\.test\.|[\\/]generated[\\/]/.test(f),
)) {
  const text = readFileSync(file, 'utf8');
  const consts = new Map(
    [
      ...text.matchAll(
        /const\s+([A-Za-z_$][\w$]*)\s*=\s*["'`](\/api\/v1[^"'`]*)["'`]/g,
      ),
    ].map((m) => [m[1], m[2]]),
  );
  for (const m of text.matchAll(
    /request\(\s*["'](get|post|put|patch|delete)["']\s*,\s*([A-Za-z_$][\w$]*)\s*[,)]/g,
  )) {
    const key =
      consts.has(m[2]) && resolve(m[1].toUpperCase(), consts.get(m[2]));
    if (key) clientIndirect.add(key);
  }
  for (const m of text.matchAll(
    /["'`](\/api\/v1[^"'`]*)["'`]\s*,\s*["'](get|post|put|patch|delete)["']\s*>/g,
  )) {
    const key = resolve(m[2].toUpperCase(), m[1]);
    if (key) clientIndirect.add(key);
  }
  for (const m of text.matchAll(/["'`](\/api\/v1\/[^"'`\s]*)["'`]/g)) {
    const concrete = m[1].replace(/\$\{[^}]*\}/g, 'x').replace(/\?.*$/, '');
    for (const t of templates)
      if (t.path === m[1] || t.re.test(concrete)) clientPathRefs.add(t.path);
  }
}

const personalClass = (p) => {
  if (p.adapterReady) return 'Bound (recorded adapter)';
  if (p.browserOwned) return 'Browser-owned callback (no adapter by design)';
  if (p.ownerDeferred || /OWNER-DEFERRED/.test(p.status))
    return 'Owner-deferred';
  if (
    p.intentionallyUnsupported ||
    p.legacySuperseded ||
    /INTENTIONALLY UNSUPPORTED/.test(p.status)
  )
    return 'Intentionally unsupported';
  return 'Uncertain classification';
};
const bindingClass = (key, path, a) => {
  if (a === 'Platform health') return 'Internal or non-Client operation';
  if (a === 'Super Admin')
    return 'Internal or non-Client operation (Admin frontend)';
  if (clientBound.has(key)) return 'Bound (literal call site)';
  if (clientIndirect.has(key)) return 'Generic or indirect binding';
  if (clientPathRefs.has(path))
    return 'Uncertain classification (path referenced, method not established)';
  return 'No adapter binding found';
};

const backendTested = new Map();
const backendTestFiles = [
  ...walk(join(root, 'apps/api/test'), (f) => /\.ts$/.test(f)),
  ...walk(join(root, 'apps/api/src'), (f) => /\.spec\.ts$/.test(f)),
  ...walk(join(root, 'tooling'), (f) => /\.spec\.ts$/.test(f)),
];
for (const file of backendTestFiles) {
  const text = readFileSync(file, 'utf8');
  for (const h of text.matchAll(
    /\.(get|post|put|patch|delete)\(\s*[`'"]((?:\/api\/v1|\/health)[^`'"]*)/g,
  )) {
    const key = resolve(h[1].toUpperCase(), h[2]);
    if (key)
      backendTested.set(
        key,
        new Set([
          ...(backendTested.get(key) ?? []),
          relative(root, file).replaceAll('\\', '/'),
        ]),
      );
  }
}

const operations = templates.map(({ key, method, path, op }) => {
  const p = personalLocal.get(key);
  const live = personalLive.get(key);
  const a = adminRows.get(key);
  const row = {
    operation: key,
    method,
    path,
    operationId: op.operationId ?? null,
    tags: op.tags ?? [],
    area: p ? 'Personal' : area(path),
    backendHttpTestFiles: [...(backendTested.get(key) ?? [])].sort(),
    clientStaticCallSites: [...new Set(clientBound.get(key) ?? [])].sort(),
    clientBindingClass: p
      ? personalClass(p)
      : bindingClass(key, path, area(path)),
  };
  if (p)
    Object.assign(row, {
      personal: {
        adapterBound: p.adapterReady,
        uiConnected: p.uiConnected,
        localAssertion: p.localVerification ? p.localVerification.test : null,
        localStatus: p.status,
        liveClassification: live?.classification ?? null,
        newlyLiveAdapterVerified: live?.newlyLiveAdapterVerified ?? false,
        historicalLiveRetained: live?.historicalLiveRetained ?? false,
      },
    });
  if (a) row.admin = a;
  return row;
});

writeFileSync(
  join(root, 'docs/planexa-operation-inventory.json'),
  `${JSON.stringify(
    {
      generatedBy: 'node tooling/scripts/planexa-inventory.mjs',
      contract: {
        file: 'docs/api/openapi.json',
        sha256: createHash('sha256').update(contractBytes).digest('hex'),
        operations: operations.length,
      },
      operations,
    },
    null,
    2,
  )}\n`,
);
console.log(`${operations.length} operations written`);
