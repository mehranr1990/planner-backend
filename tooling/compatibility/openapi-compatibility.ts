import { createHash } from 'node:crypto';
import { historicalCompanyCustodyResponses } from './company-custody-responses.ts';
import fs from 'node:fs';

// Owner-approved consolidated API gaps (2026-11-13): exact success-response
// transitions only. Keep every released baseline, request and security hash intact.
const responseExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./consolidated-api-response-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string; approved: string }>;
// P2-GAP-CLOSURE: reviewed exact extensions of Project contracts and unified
// Task projections. Historical baselines remain immutable, including older hashes.
const teamExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./team-gap-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedTeamHash(contract: string, previous: string) {
  const change = teamExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
const projectExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./project-gap-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedProjectHash(
  contract: string,
  previous: string,
): string {
  const change = projectExtensions[contract];
  return approvedTeamHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL(
        './social-integration-api-response-extensions.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);
// Owner-approved stabilization (2026-11-13): exact transitions that only add
// an optional request field/alternative (M-X4) and response fields (M-A1).
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./stabilization-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);

// Owner-approved Company completion (2026-11-13): resource responses add the
// nullable manager-defined typeId only (C-M4). Exact transitions; nothing else.
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./company-completion-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);

// Owner-approved backend completion (2026-11-13): exact transitions that only add
// optional fields (LS settings, M-X6/M-X7 minutes attribution, AN Thanks Project,
// approval-history reason) or the required rejection reason (ER/AT) to requests.
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./backend-completion-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);

// Owner-approved gap closure (2026-11-13): KPI `goals` becomes a nullable measured summary (OD-2).
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./gap-closure-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);

// Owner-approved final closure (2026-11-14): Insights patterns add the measured 'estimates'
// pattern (B4); room bookings add the nullable, privacy-filtered booker title.
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./final-closure-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
// ADR 0052: optional recoverable Focus request/response metadata; legacy baselines remain fixed.
Object.assign(
  responseExtensions,
  JSON.parse(
    fs.readFileSync(
      new URL('./personal-completion-api-extensions.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { previous: string; approved: string }>,
);
function stable(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + stable(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const digest = (value: Json) =>
  createHash('sha256').update(stable(value)).digest('hex');
export function apiSignatures(document: unknown): Record<string, string> {
  const doc = document as {
    paths: Record<string, Record<string, Record<string, Json>>>;
    components: { schemas: Record<string, Json> };
  };
  const signatures: Record<string, string> = {};
  for (const [path, operations] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      signatures[`${method} ${path} security`] = digest(
        operation.security ?? [],
      );
      signatures[`${method} ${path} request`] = digest(
        operation.requestBody ?? null,
      );
      // New optional headers are additive. Required headers/query/path contracts remain fixed.
      signatures[`${method} ${path} parameters`] = digest(
        ((operation.parameters ?? []) as Array<Record<string, Json>>).filter(
          (parameter) =>
            parameter.in !== 'header' || parameter.required === true,
        ),
      );
      for (const [status, response] of Object.entries(
        operation.responses as Record<string, Record<string, Json>>,
      ))
        signatures[`${method} ${path} response ${status}`] = digest(
          response.content ?? null,
        );
    }
  }
  for (const [name, schema] of Object.entries(doc.components.schemas))
    signatures[`schema ${name}`] = digest(schema);
  return signatures;
}

/** Offline checks complement Zod/HTTP tests; snapshot equality cannot detect dangling refs. */
export function assertOpenApiContract(document: unknown): {
  references: number;
  operations: number;
} {
  const doc = document as {
    openapi: string;
    paths: Record<
      string,
      Record<string, { operationId?: string; responses?: object }>
    >;
  };
  if (doc.openapi !== '3.1.0' || !doc.paths)
    throw new Error('Invalid OpenAPI root');
  const ids = new Set<string>();
  let references = 0;
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === 'string') {
      if (!record.$ref.startsWith('#/'))
        throw new Error('Nonlocal OpenAPI reference requires review');
      let target: unknown = document;
      for (const segment of decodeURIComponent(record.$ref.slice(2)).split(
        '/',
      )) {
        const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
        target =
          target && typeof target === 'object'
            ? Object.prototype.hasOwnProperty.call(target, key)
              ? (target as Record<string, unknown>)[key]
              : undefined
            : undefined;
      }
      if (target === undefined)
        throw new Error(`Unresolved OpenAPI reference: ${record.$ref}`);
      references++;
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(document);
  for (const item of Object.values(doc.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (
        ![
          'get',
          'post',
          'put',
          'patch',
          'delete',
          'head',
          'options',
          'trace',
        ].includes(method)
      )
        continue;
      if (
        !operation.operationId ||
        ids.has(operation.operationId) ||
        !operation.responses ||
        !Object.keys(operation.responses).length
      )
        throw new Error(
          'Missing/duplicate operation identity or response contract',
        );
      ids.add(operation.operationId);
    }
  }
  return { references, operations: ids.size };
}
const companyGapExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./company-gap-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedCompanyHash(contract: string, previous: string) {
  const change = companyGapExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
const messagesMeetingsExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./messages-meetings-gap-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedMessagesMeetingsHash(
  contract: string,
  previous: string,
) {
  const change = messagesMeetingsExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
export function assertApiCompatible(
  document: unknown,
  baseline: Record<string, string>,
): void {
  const current = apiSignatures(historicalCompanyCustodyResponses(document));
  for (const [contract, hash] of Object.entries(baseline)) {
    if (current[contract] === approvedClientBackendHash(contract, hash))
      continue;
    if (current[contract] === approvedFiveFeaturesHash(contract, hash))
      continue;
    const extension = responseExtensions[contract];
    if (
      current[contract] !==
        [
          approvedProjectHash,
          approvedTeamHash,
          approvedCompanyHash,
          approvedMessagesMeetingsHash,
          approvedSocialLendingHash,
          approvedSocialGoalsHash,
          approvedSocialLifecycleHash,
          approvedSocialLedgerActorHash,
          approvedP02Hash,
          approvedP03Hash,
          approvedP07Hash,
          approvedP11Hash,
        ].reduce((value, approve) => approve(contract, value), hash) &&
      !(
        extension?.previous === hash &&
        approvedMessagesMeetingsHash(
          contract,
          approvedCompanyHash(
            contract,
            approvedTeamHash(contract, extension.approved),
          ),
        ) === current[contract]
      )
    )
      throw new Error(
        `Approved API compatibility contract changed: ${contract}`,
      );
  }
}
// Exact additive contract transitions authorized by the five-feature request.
const fiveFeaturesExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./five-features-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedFiveFeaturesHash(contract: string, previous: string) {
  const change = fiveFeaturesExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// ADR 0075: exact optional Client metadata/staff-field extensions. Historical
// baselines, required inputs, permissions and every unlisted contract stay frozen.
const clientBackendExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./client-backend-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedClientBackendHash(contract: string, previous: string) {
  const change = clientBackendExtensions[contract];
  return approvedPersonalRuntimeHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// Owner-authorized B03-B07: exact additive Personal changes only; old baselines remain intact.
const personalRuntimeExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./personal-runtime-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
function approvedPersonalRuntimeHash(contract: string, previous: string) {
  const change = personalRuntimeExtensions[contract];
  return approvedPersonalFinalHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// Owner-authorized C01-C12: exact reviewed compatible transitions, never security or Full Account Export.
const personalFinalExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./personal-final-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedPersonalFinalHash(contract: string, previous: string) {
  const change = personalFinalExtensions[contract];
  return change?.previous.includes(previous) ? change.approved : previous;
}
// ADR 0064 decision B: the reviewed SocialNotice kind enum widening (P6-04 lending
// and Lost & Found kinds); no field, status or request contract changed.
const socialLendingExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./social-lending-gap-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedSocialLendingHash(contract: string, previous: string) {
  const change = socialLendingExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// ADR 0065: the reviewed SocialNotice kind enum widening (P6-05 Social goal kinds);
// no field, status or request contract changed.
const socialGoalsExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./social-goals-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedSocialGoalsHash(contract: string, previous: string) {
  const change = socialGoalsExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// ADR 0066: the leave request gains one optional confirmation field; an empty
// or absent body stays valid. No response, status or other contract changed.
const socialLifecycleExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./social-lifecycle-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedSocialLifecycleHash(
  contract: string,
  previous: string,
) {
  const change = socialLifecycleExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}
// ADR 0067 (owner decision D3): additive Group ledger actor references
// (payerActorId, payeeActorId, shares[].actorId, balance actorId); every
// existing userId field and request form is unchanged and still accepted.
const socialLedgerActorExtensions = JSON.parse(
  fs.readFileSync(
    new URL('./social-ledger-actor-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedSocialLedgerActorHash(
  contract: string,
  previous: string,
) {
  const change = socialLedgerActorExtensions[contract];
  return approvedClientBackendHash(
    contract,
    change?.previous.includes(previous) ? change.approved : previous,
  );
}

// P02 Backend extensions (BE-03/04/07/18 additive fields and request selectors; see
// P02_HANDOFF). Every approved transition lists the exact previous signature.
const p02Extensions = JSON.parse(
  fs.readFileSync(
    new URL('./p02-backend-extensions-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedP02Hash(contract: string, previous: string) {
  const change = p02Extensions[contract];
  return change?.previous.includes(previous) ? change.approved : previous;
}

// P03 guest invitations (owner-approved 2026-12-21): an e-mail recipient selector next to
// recipientUserId on the two Project resource-grant offer requests. Exact transitions only.
const p03Extensions = JSON.parse(
  fs.readFileSync(
    new URL('./p03-guest-email-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedP03Hash(contract: string, previous: string) {
  const change = p03Extensions[contract];
  return change?.previous.includes(previous) ? change.approved : previous;
}

// P07 Social completion (owner-approved 2026-12-23): `targetUserId` on the DM/Social block record and
// `eligibleCounterparties` on former ledgers. Exact additive transitions only.
const p07Extensions = JSON.parse(
  fs.readFileSync(
    new URL('./p07-social-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedP07Hash(contract: string, previous: string) {
  const change = p07Extensions[contract];
  return change?.previous.includes(previous) ? change.approved : previous;
}

// P11 corrections (owner-approved 2026-12-24): optional `clientOperationId` on POST /time-entries (durable Focus duplicate
// protection) and optional `payees` on the member-scoped Social balances read. Exact additive transitions only.
const p11Extensions = JSON.parse(
  fs.readFileSync(
    new URL('./p11-api-extensions.json', import.meta.url),
    'utf8',
  ),
) as Record<string, { previous: string[]; approved: string }>;
export function approvedP11Hash(contract: string, previous: string) {
  const change = p11Extensions[contract];
  return change?.previous.includes(previous) ? change.approved : previous;
}
