import fs from 'node:fs';
import { it, expect } from 'vitest';
import { createOpenApiDocument } from '../../packages/api-contracts/src/openapi.js';
import {
  apiSignatures,
  assertApiCompatible,
  assertOpenApiContract,
  approvedP02Hash,
} from './openapi-compatibility.js';

it('freezes the exact final Personal extensions while preserving security and deferred contracts', () => {
  const changes = JSON.parse(
    fs.readFileSync(
      'tooling/compatibility/personal-final-api-extensions.json',
      'utf8',
    ),
  ) as Record<string, { previous: string[]; approved: string }>;
  const doc = createOpenApiDocument(),
    signatures = apiSignatures(doc);
  expect(assertOpenApiContract(doc).operations).toBe(1597);
  expect(Object.keys(changes)).toHaveLength(76);
  for (const [key, value] of Object.entries(changes)) {
    expect(key).not.toContain(' security');
    expect(key).not.toMatch(/personal-data|account-deletion|finance/);
    expect(signatures[key]).toBe(approvedP02Hash(key, value.approved));
  }
  const old = Object.fromEntries(
    Object.entries(changes).map(([k, v]) => [k, v.previous[0]!]),
  );
  expect(() => assertApiCompatible(doc, old)).not.toThrow();
  const broken = structuredClone(doc) as unknown as {
    paths: Record<string, Record<string, { security: unknown }>>;
  };
  const key = 'get /api/v1/labels security';
  broken.paths['/api/v1/labels']!.get!.security = [];
  expect(() =>
    assertApiCompatible(broken, { [key]: signatures[key]! }),
  ).toThrow('compatibility');
});
