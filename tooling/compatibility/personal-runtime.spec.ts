import fs from 'node:fs';
import { it, expect } from 'vitest';
import { createOpenApiDocument } from '../../packages/api-contracts/src/openapi.js';
import {
  apiSignatures,
  assertApiCompatible,
  approvedPersonalFinalHash,
} from './openapi-compatibility.js';
it('freezes the exact Personal additions and preserves security, export and finance contracts', () => {
  const transitions = JSON.parse(
    fs.readFileSync(
      'tooling/compatibility/personal-runtime-api-extensions.json',
      'utf8',
    ),
  ) as Record<string, { previous: string[]; approved: string }>;
  const baseline = Object.fromEntries(
    Object.entries(transitions).map(([key, value]) => [
      key,
      value.previous[0]!,
    ]),
  );
  const document = createOpenApiDocument(),
    signatures = apiSignatures(document);
  expect(Object.keys(transitions).length).toBe(60);
  for (const [key, value] of Object.entries(transitions)) {
    expect(key).toMatch(
      / \/api\/v1\/(?:tasks|task-templates|saved-task-filters|goals|habits|capture|search|sync)(?:[ /]|$)/,
    );
    expect(key).not.toContain(' security');
    expect(signatures[key]).toBe(
      approvedPersonalFinalHash(key, value.approved),
    );
  }
  expect(() => assertApiCompatible(document, baseline)).not.toThrow();
  const broken = structuredClone(document);
  const path = (broken.paths as Record<string, unknown>)[
    '/api/v1/capture/{id}/triage'
  ] as {
    post: { security: unknown };
  };
  path.post.security = [];
  const currentSecurity =
    apiSignatures(document)['post /api/v1/capture/{id}/triage security']!;
  expect(() =>
    assertApiCompatible(broken, {
      'post /api/v1/capture/{id}/triage security': currentSecurity,
    }),
  ).toThrow('compatibility');
});
