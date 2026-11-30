import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/client.js';
import { auditLogs, services } from '../src/db/schema.js';
import { app, cleanTables, seedUsers, testAuthVerifier, testUsers } from './setup.js';

interface RouteEntry {
  method: string;
  path: string;
}

function normalizePath(p: string): string {
  return p.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

function enumerateAppRoutes(expressApp: ReturnType<typeof createApp>): RouteEntry[] {
  const routes: RouteEntry[] = [];

  function walk(stack: unknown[], prefix: string): void {
    for (const rawLayer of stack) {
      const layer = rawLayer as {
        route?: { path: string | string[]; methods: Record<string, boolean> };
        name?: string;
        handle?: { stack?: unknown[] };
        regexp?: RegExp & { fast_slash?: boolean };
      };
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          const full = normalizePath(prefix + p);
          for (const [method, enabled] of Object.entries(layer.route.methods)) {
            if (enabled) {
              routes.push({ method: method.toUpperCase(), path: full });
            }
          }
        }
      } else if (layer.name === 'router' && layer.handle?.stack) {
        let subPrefix = '';
        if (layer.regexp && !layer.regexp.fast_slash) {
          const src = layer.regexp.source
            .replace(/^\^\\\//, '/')
            .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
            .replace(/\\\//g, '/');
          subPrefix = src.startsWith('/') ? src : `/${src}`;
        }
        walk(layer.handle.stack, normalizePath(prefix + subPrefix));
      }
    }
  }

  const rootStack = (expressApp as unknown as { _router?: { stack?: unknown[] } })._router?.stack;
  if (rootStack) {
    walk(rootStack, '');
  }
  return routes;
}

describe('Audit Logs, Route Enumeration & Role Matrix', () => {
  beforeEach(async () => {
    await cleanTables();
    await seedUsers();
  });

  describe('GET /api/audit-logs', () => {
    it('enforces role matrix, scopes developers to own actions and owned services, supports filters, newest first, and exact camelCase keys', async () => {
      const [ownedSvc] = await db
        .insert(services)
        .values({
          name: 'audit-owned-svc',
          slug: 'audit-owned-svc',
          owner_id: testUsers.devOwner.id,
        })
        .returning();
      const [otherSvc] = await db
        .insert(services)
        .values({
          name: 'audit-other-svc',
          slug: 'audit-other-svc',
          owner_id: testUsers.otherDev.id,
        })
        .returning();

      await db.insert(auditLogs).values([
        {
          actor_id: testUsers.devOwner.id,
          action: 'service.create',
          resource_type: 'service',
          resource_id: ownedSvc.id,
          timestamp: new Date('2026-11-27T10:00:00.000Z'),
        },
        {
          actor_id: testUsers.admin.id,
          action: 'service.owner_updated',
          resource_type: 'service',
          resource_id: ownedSvc.id,
          timestamp: new Date('2026-11-28T09:00:00.000Z'),
        },
        {
          actor_id: testUsers.admin.id,
          action: 'service.update',
          resource_type: 'service',
          resource_id: otherSvc.id,
          timestamp: new Date('2026-11-28T09:30:00.000Z'),
        },
        {
          actor_id: testUsers.admin.id,
          action: 'user.role_updated',
          resource_type: 'user',
          resource_id: testUsers.viewer.id,
          timestamp: new Date('2026-11-28T10:00:00.000Z'),
        },
      ]);

      // Viewer gets 403
      expect(
        (await request(app).get('/api/audit-logs').set('Authorization', 'Bearer viewer-token'))
          .status
      ).toBe(403);

      // Developer sees own actions + actions on services they own (2 entries)
      const devRes = await request(app)
        .get('/api/audit-logs')
        .set('Authorization', 'Bearer dev-owner-token');
      expect(devRes.status).toBe(200);
      expect(devRes.body.data).toHaveLength(2);
      expect(devRes.body.data.map((d: { action: string }) => d.action)).toEqual([
        'service.owner_updated',
        'service.create',
      ]);
      expect(Object.keys(devRes.body.data[0]).sort()).toEqual([
        'action',
        'actorEmail',
        'actorId',
        'actorName',
        'id',
        'resourceId',
        'resourceType',
        'timestamp',
      ]);

      // Admin sees everything (4 entries), newest first
      const adminRes = await request(app)
        .get('/api/audit-logs')
        .set('Authorization', 'Bearer admin-token');
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data).toHaveLength(4);
      expect(adminRes.body.data[0].action).toBe('user.role_updated');

      // Filter by action and resourceType
      const filtered = await request(app)
        .get('/api/audit-logs?action=service.create&resourceType=service')
        .set('Authorization', 'Bearer admin-token');
      expect(filtered.status).toBe(200);
      expect(filtered.body.data).toHaveLength(1);
      expect(filtered.body.data[0].actorEmail).toBe(testUsers.devOwner.email);
    });
  });

  describe('Route Enumeration & Table-Driven Role Matrix', () => {
    it('enumerates all mounted routes, ensures zero missing routes, and enforces auth & RBAC across all of them', async () => {
      const dummyId = '00000000-0000-0000-0000-000000000000';
      const enumerated = enumerateAppRoutes(app);

      interface MatrixSpec {
        method: string;
        path: string;
        public?: boolean;
        webhook?: boolean;
        unauthStatus: number;
        viewerStatus: number[];
        otherDevStatus: number[];
        ownerDevStatus: number[];
        adminStatus: number[];
      }

      const matrix: MatrixSpec[] = [
        {
          method: 'GET',
          path: '/health',
          public: true,
          unauthStatus: 200,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/health/ready',
          public: true,
          unauthStatus: 200,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'POST',
          path: '/api/webhooks/github',
          webhook: true,
          unauthStatus: 503,
          viewerStatus: [503],
          otherDevStatus: [503],
          ownerDevStatus: [503],
          adminStatus: [503],
        },
        {
          method: 'GET',
          path: '/api/me',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/audit-logs',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/templates',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/services',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'POST',
          path: '/api/services/scaffold',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [400],
          ownerDevStatus: [400],
          adminStatus: [400],
        },
        {
          method: 'POST',
          path: '/api/services',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [400],
          ownerDevStatus: [400],
          adminStatus: [400],
        },
        {
          method: 'GET',
          path: '/api/services/:id',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'PATCH',
          path: '/api/services/:id',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'DELETE',
          path: '/api/services/:id',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/services/:id/ci-runs',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/services/:id/ci-runs/sync',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404, 503],
          ownerDevStatus: [404, 503],
          adminStatus: [404, 503],
        },
        {
          method: 'GET',
          path: '/api/services/:id/deployable-commits',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/services/:id/deployments',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/services/:id/deployments',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/services/:id/environments/:env/undeploy',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/services/:id/environments/:env/sync',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/deployments',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/deployments/:id',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/deployments/:id/rollback',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/deployments/:id/approve',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [403],
          ownerDevStatus: [403],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/deployments/:id/reject',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [403],
          ownerDevStatus: [403],
          adminStatus: [400, 404],
        },
        {
          method: 'POST',
          path: '/api/deployments/:id/cancel',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/approvals',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/approvals/settings',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/services/:id/environments/:env/metrics',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/observability/summary',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/workflows',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/workflows/:id',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/workflows/:id/logs',
          unauthStatus: 401,
          viewerStatus: [404],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/workflows/:id/retry',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'POST',
          path: '/api/workflows/:id/cancel',
          unauthStatus: 401,
          viewerStatus: [403],
          otherDevStatus: [404],
          ownerDevStatus: [404],
          adminStatus: [404],
        },
        {
          method: 'GET',
          path: '/api/dashboard/summary',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/integrations/github',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
        {
          method: 'GET',
          path: '/api/integrations/status',
          unauthStatus: 401,
          viewerStatus: [200],
          otherDevStatus: [200],
          ownerDevStatus: [200],
          adminStatus: [200],
        },
      ];

      const matrixSet = new Set(matrix.map((m) => `${m.method} ${m.path}`));
      const enumSet = new Set(enumerated.map((e) => `${e.method} ${e.path}`));
      const missingFromMatrix = [...enumSet].filter((r) => !matrixSet.has(r));
      expect(missingFromMatrix).toEqual([]);
      console.log('Enumerated routes:', [...enumSet].sort());

      let reqCount = 0;
      let matrixApp = createApp({ auth: testAuthVerifier });

      const execRoute = async (spec: MatrixSpec, token?: string) => {
        if (reqCount > 0 && reqCount % 80 === 0) {
          matrixApp = createApp({ auth: testAuthVerifier });
        }
        reqCount++;
        const targetPath = spec.path.replace(/:id/g, dummyId).replace(/:env/g, 'development');
        let req =
          request(matrixApp)[spec.method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](
            targetPath
          );
        if (token) {
          req = req.set('Authorization', `Bearer ${token}`);
        }
        if (spec.webhook) {
          return req.set('Content-Type', 'application/json').send({});
        }
        return req.send({});
      };

      for (const spec of matrix) {
        const unauthRes = await execRoute(spec);
        expect(unauthRes.status, `unauth ${spec.method} ${spec.path}`).toBe(spec.unauthStatus);

        const vRes = await execRoute(spec, 'viewer-token');
        expect(spec.viewerStatus, `viewer ${spec.method} ${spec.path}`).toContain(vRes.status);

        const oRes = await execRoute(spec, 'other-dev-token');
        expect(spec.otherDevStatus, `otherDev ${spec.method} ${spec.path}`).toContain(oRes.status);

        const dRes = await execRoute(spec, 'dev-owner-token');
        expect(spec.ownerDevStatus, `ownerDev ${spec.method} ${spec.path}`).toContain(dRes.status);

        const aRes = await execRoute(spec, 'admin-token');
        expect(spec.adminStatus, `admin ${spec.method} ${spec.path}`).toContain(aRes.status);
      }
    });

    it('webhook route works without auth when configured', async () => {
      const crypto = await import('node:crypto');
      const secret = 'test-webhook-secret-4a';
      const payload = JSON.stringify({ action: 'ping' });
      const sig = `sha256=${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`;
      const whApp = createApp({
        auth: testAuthVerifier,
        webhooks: { getWebhookSecret: () => secret },
      });
      const res = await request(whApp)
        .post('/api/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'ping')
        .set('X-GitHub-Delivery', '4a-ping-1')
        .set('X-Hub-Signature-256', sig)
        .send(payload);
      expect(res.status).toBe(200);
    });
  });
});
