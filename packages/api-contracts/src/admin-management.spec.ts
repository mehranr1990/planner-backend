import { describe, it, expect } from 'vitest';
import {
  adminManagementRoutes,
  adminManagementResponses,
  AdminUserDetailSchema,
  AdminWorkspaceCreateSchema,
  AdminWorkspaceProfileSchema,
} from './admin-management.js';
import { adminPaths } from './admin-openapi.js';
describe('Admin retention catalog contract (G-1)', () => {
  const query =
    adminManagementRoutes['GET workspaces/retention-policies'].schema;
  it('reads Team, Company and the Personal policy; context stays required', () => {
    for (const context of ['TEAM', 'COMPANY', 'PERSONAL'])
      expect(query.safeParse({ context }).success, context).toBe(true);
    for (const bad of [
      {},
      { context: 'PROJECT' },
      { context: 'SOCIAL_GROUP' },
      { context: 'TEAM', extra: 1 },
    ])
      expect(query.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('never makes Personal a creatable Workspace type', () => {
    expect(AdminWorkspaceCreateSchema.shape.type.options).toEqual([
      'TEAM',
      'COMPANY',
    ]);
  });
  it('publishes the runtime requirement and keeps defaulted filters optional', () => {
    const params = (path: string) =>
      (
        adminPaths[path]!.get as {
          parameters: Array<{
            name: string;
            in: string;
            required?: boolean;
            schema: { enum?: string[] };
          }>;
        }
      ).parameters;
    const context = params('/api/v1/admin/workspaces/retention-policies').find(
      (p) => p.name === 'context',
    )!;
    expect(context.required).toBe(true);
    expect(context.schema.enum).toEqual(['TEAM', 'COMPANY', 'PERSONAL']);
    const limit = params('/api/v1/admin/users').find(
      (p) => p.in === 'query' && p.name === 'limit',
    )!;
    expect(limit.required).toBeUndefined();
  });
});
describe('Platform Admin P1 contract boundaries', () => {
  it('defines a concrete nonempty success contract for every JSON operation', () => {
    expect(Object.keys(adminManagementResponses).sort()).toEqual(
      Object.keys(adminManagementRoutes).sort(),
    );
    for (const [route, schema] of Object.entries(adminManagementResponses))
      if (!route.endsWith('/export'))
        expect(schema.safeParse({}).success, route).toBe(false);
  });
  it('rejects unused filters and ownership/security mass assignment', () => {
    expect(
      adminManagementRoutes['GET users'].schema.safeParse({ type: 'TEAM' })
        .success,
    ).toBe(false);
    expect(
      adminManagementRoutes['GET workspaces'].schema.safeParse({
        status: 'INACTIVE',
      }).success,
    ).toBe(false);
    expect(
      AdminWorkspaceProfileSchema.safeParse({
        revision: 1,
        title: 'Name',
        reason: 'Correction',
        ownerUserId: '00000000-0000-4000-8000-000000000001',
      }).success,
    ).toBe(false);
    expect(
      AdminUserDetailSchema.safeParse({ password: 'secret' }).success,
    ).toBe(false);
  });
});
