// pnpm --filter @forgeflow/api template:upgrade <service-slug> [--force]
// Upgrades a generated repository to the current template version (one commit) and records
// the new version on the service. Refuses repositories with non-ForgeFlow commits unless --force.
import dotenv from 'dotenv';

dotenv.config({ path: new URL('../.env', import.meta.url).pathname });

const { getGitHubConfig } = await import('../src/config/env.js');
const { RealGitHubClient } = await import('../src/github/client.js');
const { getOrCreateLocalUser } = await import('../src/middleware/auth.js');
const { upgradeServiceTemplate } = await import('../src/templates/upgrade.js');
const { pool } = await import('../src/db/client.js');

const args = process.argv.slice(2);
const slug = args.find((a) => !a.startsWith('--'));
const force = args.includes('--force');
if (!slug) {
  console.error('usage: pnpm --filter @forgeflow/api template:upgrade <service-slug> [--force]');
  process.exit(1);
}

try {
  const cfg = getGitHubConfig();
  if (!cfg.configured || !cfg.config) throw new Error(cfg.error ?? 'GitHub App is not configured');
  const actor = await getOrCreateLocalUser();
  const res = await upgradeServiceTemplate({
    gh: new RealGitHubClient(cfg.config),
    serviceSlug: slug,
    actorId: actor.id,
    force,
  });
  if (res.from === res.to && !res.committed) {
    console.log(`${slug} is already on template ${res.to}; nothing to do.`);
  } else {
    console.log(`Upgraded ${slug}: ${res.from ?? 'unknown'} -> ${res.to}`);
    console.log(
      res.committed
        ? `Commit ${res.commitSha} changed ${res.changedFiles.length} file(s): ${res.changedFiles.join(', ')}`
        : 'Repository already matched the template; no commit needed.'
    );
    console.log('CI runs on that commit; when Publish Image succeeds the service can be deployed.');
  }
} catch (err) {
  console.error(`Upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
