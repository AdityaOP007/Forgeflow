import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { services, templates } from '../db/schema.js';
import type { GitHubClient } from '../github/types.js';
import { parseGitHubRepoUrl } from '../modules/ci/service.js';
import { writeAuditLog } from '../modules/services/service.js';
import { renderTemplate } from './engine.js';
import { getTemplateEntry, isTemplateAvailable } from './registry.js';

/** Head-commit subjects ForgeFlow itself writes to a generated repository. */
const FORGEFLOW_SUBJECTS = [
  /^Initial scaffold from ForgeFlow template /,
  /^Upgrade to ForgeFlow template /,
];

export class TemplateUpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateUpgradeError';
  }
}

export interface TemplateUpgradeResult {
  serviceSlug: string;
  from: string | null;
  to: string;
  committed: boolean;
  commitSha: string | null;
  changedFiles: string[];
}

/**
 * Upgrades a generated repository to the current version of its template: renders the
 * template, commits the files that differ as ONE normal (fast-forward) commit, and records
 * the new version on the service only after that commit exists.
 *
 * Refuses when the repository head was not written by ForgeFlow (someone changed the code),
 * unless `force` is set, because rendered files would overwrite their work. Files that are
 * not part of the template are left alone.
 */
export async function upgradeServiceTemplate(opts: {
  gh: GitHubClient;
  serviceSlug: string;
  actorId: string;
  force?: boolean;
}): Promise<TemplateUpgradeResult> {
  const { gh, serviceSlug, actorId, force = false } = opts;
  const [svc] = await db.select().from(services).where(eq(services.slug, serviceSlug)).limit(1);
  if (!svc) throw new TemplateUpgradeError(`Service '${serviceSlug}' not found`);
  if (svc.provisioning_status !== 'ready') {
    throw new TemplateUpgradeError(`Service '${serviceSlug}' is not ready`);
  }
  const repo = parseGitHubRepoUrl(svc.repository_url);
  if (!repo) throw new TemplateUpgradeError(`Service '${serviceSlug}' has no GitHub repository`);
  if (!svc.template_id) throw new TemplateUpgradeError(`Service '${serviceSlug}' has no template`);

  const [tpl] = await db.select().from(templates).where(eq(templates.id, svc.template_id)).limit(1);
  const entry = tpl ? getTemplateEntry(tpl.slug) : undefined;
  if (!tpl || !entry || !isTemplateAvailable(tpl.slug)) {
    throw new TemplateUpgradeError(`Template of '${serviceSlug}' is not available`);
  }
  const target = entry.version;
  const result: TemplateUpgradeResult = {
    serviceSlug,
    from: svc.template_version,
    to: target,
    committed: false,
    commitSha: null,
    changedFiles: [],
  };
  if (svc.template_version === target) return result;

  const branch = (await gh.getRepository(repo.repo)).defaultBranch || 'main';
  const head = await gh.getHeadCommit(repo.repo, branch);
  const subject = head.message.split('\n')[0];
  if (!force && !FORGEFLOW_SUBJECTS.some((re) => re.test(subject))) {
    throw new TemplateUpgradeError(
      `The latest commit on ${repo.repo}/${branch} was not made by ForgeFlow ('${subject.slice(0, 80)}'); ` +
        'upgrading would overwrite those changes. Re-run with --force to upgrade anyway.'
    );
  }

  const rendered = renderTemplate(tpl.slug, {
    serviceName: svc.slug,
    description: svc.description ?? '',
    templateVersion: target,
  });
  for (const file of rendered) {
    const current = await gh.getFileContent(repo.repo, head.sha, file.path);
    if (current !== file.content) result.changedFiles.push(file.path);
  }

  if (result.changedFiles.length > 0) {
    const contentByPath = new Map(rendered.map((f) => [f.path, f.content]));
    const commit = await gh.commitChanges({
      repo: repo.repo,
      branch,
      base: head,
      changes: result.changedFiles.map((path) => ({ path, content: contentByPath.get(path)! })),
      message:
        `Upgrade to ForgeFlow template ${tpl.slug}@${target}\n\n` +
        `ForgeFlow-Upgrade: ${svc.template_version ?? 'unknown'} -> ${target}\n`,
    });
    result.committed = true;
    result.commitSha = commit.sha;
  }

  await db
    .update(services)
    .set({ template_version: target, updated_at: new Date() })
    .where(eq(services.id, svc.id));
  await writeAuditLog(actorId, 'service.template_upgraded', 'service', svc.id);
  return result;
}
