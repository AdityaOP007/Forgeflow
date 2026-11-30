import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { auditLogs, services, templates } from '../src/db/schema.js';
import { renderTemplate } from '../src/templates/engine.js';
import { getTemplateEntry } from '../src/templates/registry.js';
import { TemplateUpgradeError, upgradeServiceTemplate } from '../src/templates/upgrade.js';
import { seed } from '../src/db/seed.js';
import { FakeGitHubClient } from './fakes/fake-github-client.js';
import { cleanTables, seedUsers, testUsers } from './setup.js';

const TARGET = getTemplateEntry('python-fastapi')!.version;

/** A repository as the old scaffold left it: one ForgeFlow commit with older file contents. */
async function seedOldService(gh: FakeGitHubClient, headMessage?: string) {
  await seed(db);
  const tpl = (await db.select().from(templates).where(eq(templates.slug, 'python-fastapi')))[0];
  const [svc] = await db
    .insert(services)
    .values({
      name: 'inventory-service',
      slug: 'inventory-service',
      description: 'Tracks warehouse inventory.',
      owner_id: testUsers.devOwner.id,
      repository_url: 'https://github.com/forgeflow-test-org/inventory-service',
      template_id: tpl.id,
      template_version: '1.0.0',
      provisioning_status: 'ready',
    })
    .returning();
  await gh.createRepository({ name: 'inventory-service' });
  const current = renderTemplate('python-fastapi', {
    serviceName: 'inventory-service',
    description: 'Tracks warehouse inventory.',
    templateVersion: '1.0.0',
  });
  // Simulate the older generation: no metrics module, an older CI file and README.
  const old = current
    .filter((f) => f.path !== 'app/metrics.py' && f.path !== 'tests/test_metrics.py')
    .map((f) =>
      f.path === '.github/workflows/ci.yml'
        ? { ...f, content: 'name: CI\n# 1.0.0 workflow without Publish Image\n' }
        : f
    );
  await gh.createCommitWithFiles({
    repo: 'inventory-service',
    branch: 'main',
    files: old,
    message:
      headMessage ??
      'Initial scaffold from ForgeFlow template python-fastapi@1.0.0\n\nForgeFlow-Workflow: test\n',
  });
  return svc;
}

describe('Template upgrade for an existing service', () => {
  beforeEach(async () => {
    await cleanTables();
    await seedUsers();
  });

  it('commits only the files that differ, then records the new version and an audit row', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    const svc = await seedOldService(gh);
    const before = gh.branchCommits('inventory-service').length;

    const res = await upgradeServiceTemplate({
      gh,
      serviceSlug: 'inventory-service',
      actorId: testUsers.admin.id,
    });

    expect(res).toMatchObject({ from: '1.0.0', to: TARGET, committed: true });
    const changed = [...res.changedFiles].sort();
    expect(changed).toContain('app/metrics.py');
    expect(changed).toContain('tests/test_metrics.py');
    expect(changed).toContain('.github/workflows/ci.yml');
    expect(changed).toContain('README.md');
    expect(changed).not.toContain('app/models.py'); // unchanged files are not rewritten

    const commits = gh.branchCommits('inventory-service');
    expect(commits).toHaveLength(before + 1);
    const last = commits.at(-1)!;
    expect(last.sha).toBe(res.commitSha);
    expect(last.message).toBe(
      `Upgrade to ForgeFlow template python-fastapi@${TARGET}\n\nForgeFlow-Upgrade: 1.0.0 -> ${TARGET}\n`
    );
    const rendered = renderTemplate('python-fastapi', {
      serviceName: 'inventory-service',
      description: 'Tracks warehouse inventory.',
      templateVersion: TARGET,
    });
    for (const f of rendered) expect(last.files.get(f.path)).toBe(f.content);

    const row = (await db.select().from(services).where(eq(services.id, svc.id)))[0];
    expect(row.template_version).toBe(TARGET);
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.resource_id, svc.id));
    expect(audit.map((a) => [a.action, a.actor_id])).toEqual([
      ['service.template_upgraded', testUsers.admin.id],
    ]);
  });

  it('is idempotent: a second run makes no commit', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    await seedOldService(gh);
    await upgradeServiceTemplate({
      gh,
      serviceSlug: 'inventory-service',
      actorId: testUsers.admin.id,
    });
    const count = gh.branchCommits('inventory-service').length;
    const again = await upgradeServiceTemplate({
      gh,
      serviceSlug: 'inventory-service',
      actorId: testUsers.admin.id,
    });
    expect(again).toMatchObject({ from: TARGET, to: TARGET, committed: false, changedFiles: [] });
    expect(gh.branchCommits('inventory-service')).toHaveLength(count);
  });

  it('refuses to overwrite a repository whose head was not written by ForgeFlow, unless forced', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    const svc = await seedOldService(gh, 'fix: hand-written change to the items endpoint\n');
    await expect(
      upgradeServiceTemplate({ gh, serviceSlug: 'inventory-service', actorId: testUsers.admin.id })
    ).rejects.toThrow(TemplateUpgradeError);
    await expect(
      upgradeServiceTemplate({ gh, serviceSlug: 'inventory-service', actorId: testUsers.admin.id })
    ).rejects.toThrow(/was not made by ForgeFlow/);
    expect(
      (await db.select().from(services).where(eq(services.id, svc.id)))[0].template_version
    ).toBe('1.0.0');

    const forced = await upgradeServiceTemplate({
      gh,
      serviceSlug: 'inventory-service',
      actorId: testUsers.admin.id,
      force: true,
    });
    expect(forced.committed).toBe(true);
  });

  it('rejects unknown services and services without a repository', async () => {
    const gh = new FakeGitHubClient({ org: 'forgeflow-test-org' });
    await expect(
      upgradeServiceTemplate({ gh, serviceSlug: 'nope-service', actorId: testUsers.admin.id })
    ).rejects.toThrow(/not found/);
    await db.insert(services).values({
      name: 'no-repo-svc',
      slug: 'no-repo-svc',
      owner_id: testUsers.devOwner.id,
      provisioning_status: 'ready',
    });
    await expect(
      upgradeServiceTemplate({ gh, serviceSlug: 'no-repo-svc', actorId: testUsers.admin.id })
    ).rejects.toThrow(/no GitHub repository/);
  });
});
