// pnpm --filter @forgeflow/api report:results
// Read-only report of measured results from ForgeFlow's own database: service creation time,
// CI pipeline success rate and deployment duration. Prints Markdown. Every number comes from
// recorded timestamps; nothing is estimated.
import dotenv from 'dotenv';

dotenv.config({ path: new URL('../.env', import.meta.url).pathname, quiet: true });

const { pool } = await import('../src/db/client.js');

type Row = Record<string, unknown>;
const q = async (sql: string): Promise<Row[]> => (await pool.query(sql)).rows as Row[];

function stats(values: number[]) {
  const v = [...values].sort((a, b) => a - b);
  const pick = (p: number) => v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
  return v.length === 0
    ? null
    : { n: v.length, min: v[0], median: pick(50), p90: pick(90), max: v[v.length - 1] };
}

const fmt = (s: number) => (s < 120 ? `${s.toFixed(1)} s` : `${(s / 60).toFixed(1)} min`);
function statLine(label: string, values: number[]): string {
  const s = stats(values);
  if (!s) return `| ${label} | 0 | – | – | – | – |`;
  return `| ${label} | ${s.n} | ${fmt(s.median)} | ${fmt(s.p90)} | ${fmt(s.min)} | ${fmt(s.max)} |`;
}
const pct = (num: number, den: number) => (den === 0 ? '–' : `${((100 * num) / den).toFixed(1)}%`);
const seconds = (rows: Row[], key = 'seconds') => rows.map((r) => Number(r[key]));

try {
  const [{ first, last }] = await q(
    `SELECT min(created_at) AS first, max(created_at) AS last FROM workflow_runs`
  );
  const out: string[] = [];
  out.push('# ForgeFlow measured results');
  out.push('');
  out.push(
    `Generated ${new Date().toISOString()} by \`pnpm --filter @forgeflow/api report:results\` from the local ForgeFlow database.`
  );
  out.push(
    `Data covers workflow runs from ${new Date(String(first)).toISOString().slice(0, 10)} to ${new Date(String(last)).toISOString().slice(0, 10)}: everything run on this machine while building and demonstrating ForgeFlow, including development mistakes. Durations are wall-clock times between recorded timestamps.`
  );
  out.push('');
  out.push(
    'Percentiles use the nearest-rank method. "p90" with fewer than ten samples is close to the maximum.'
  );
  out.push('');

  // 1. Service creation
  const scaffold = await q(`
    SELECT EXTRACT(EPOCH FROM (completed_at - started_at)) AS seconds
    FROM workflow_runs WHERE type = 'scaffold' AND status = 'succeeded'
      AND started_at IS NOT NULL AND completed_at IS NOT NULL`);
  const scaffoldCounts = await q(`
    SELECT status, count(*)::int AS n FROM workflow_runs WHERE type = 'scaffold' GROUP BY status ORDER BY status`);
  const toDeployable = await q(`
    WITH firsts AS (
      SELECT s.id, s.slug, w.completed_at AS scaffolded,
             (SELECT min(c.completed_at) FROM ci_runs c
               WHERE c.service_id = s.id AND c.head_branch = 'main' AND c.conclusion = 'success'
                 AND c.jobs @> '[{"name":"Publish Image","conclusion":"success"}]'::jsonb) AS first_image
      FROM services s
      JOIN LATERAL (SELECT completed_at, resources FROM workflow_runs
                    WHERE service_id = s.id AND type = 'scaffold' AND status = 'succeeded'
                    ORDER BY completed_at LIMIT 1) w ON true
      WHERE coalesce(w.resources->'template'->>'version', '1.0.0') <> '1.0.0')
    SELECT slug, EXTRACT(EPOCH FROM (first_image - scaffolded)) AS seconds
    FROM firsts WHERE first_image IS NOT NULL AND first_image > scaffolded`);

  out.push('## 1. Service creation time');
  out.push('');
  out.push('| Measure | n | median | p90 | min | max |');
  out.push('| :-- | --: | --: | --: | --: | --: |');
  out.push(
    statLine('Scaffold workflow (validate, render, create repo, push files)', seconds(scaffold))
  );
  out.push(
    statLine(
      'Scaffold finished → first published image (green CI with Publish Image)',
      seconds(toDeployable)
    )
  );
  out.push('');
  out.push(
    `Scaffold runs by outcome: ${scaffoldCounts.map((r) => `${r.status} ${r.n}`).join(', ')}. The second row only counts services scaffolded on a template whose CI publishes images (1.1.0+); it is GitHub Actions time including GitHub's queueing.`
  );
  out.push('');

  // 2. CI pipeline success rate
  const ci = await q(`
    SELECT coalesce(conclusion, 'none') AS conclusion, count(*)::int AS n
    FROM ci_runs WHERE status = 'completed' GROUP BY 1 ORDER BY 2 DESC`);
  const ciTotal = ci.reduce((n, r) => n + Number(r.n), 0);
  const ciOk = Number(ci.find((r) => r.conclusion === 'success')?.n ?? 0);
  const ciCancelled = Number(ci.find((r) => r.conclusion === 'cancelled')?.n ?? 0);
  const ciDur = await q(`
    SELECT EXTRACT(EPOCH FROM (completed_at - run_started_at)) AS seconds
    FROM ci_runs WHERE status = 'completed' AND conclusion = 'success'
      AND run_started_at IS NOT NULL AND completed_at IS NOT NULL`);
  out.push('## 2. CI pipeline success rate (generated repositories, GitHub Actions)');
  out.push('');
  out.push(
    `Completed CI runs recorded by ForgeFlow: **${ciTotal}**; succeeded **${ciOk}** → success rate **${pct(ciOk, ciTotal)}** (${pct(ciOk, ciTotal - ciCancelled)} excluding ${ciCancelled} cancelled).`
  );
  out.push('');
  out.push('| Conclusion | Runs |');
  out.push('| :-- | --: |');
  for (const r of ci) out.push(`| ${r.conclusion} | ${r.n} |`);
  out.push('');
  out.push('| Measure | n | median | p90 | min | max |');
  out.push('| :-- | --: | --: | --: | --: | --: |');
  out.push(statLine('Successful CI run duration (start → completed)', seconds(ciDur)));
  out.push('');

  // 3. Deployment duration
  // Measured on the linked workflow run (worker claims it -> run finishes) so every era is
  // timed the same way; deployments.started_at was set at different points over the phases.
  const deployRuns = (where: string) =>
    q(`
    SELECT EXTRACT(EPOCH FROM (w.completed_at - w.started_at)) AS seconds
    FROM deployments d JOIN workflow_runs w ON w.id = d.workflow_run_id
    WHERE d.action IN ('deploy', 'rollback') AND ${where}
      AND w.started_at IS NOT NULL AND w.completed_at IS NOT NULL AND w.attempts = 1`);
  const gitopsDeploys = await deployRuns(
    `d.status IN ('succeeded', 'rolled_back') AND d.gitops_commit_sha IS NOT NULL`
  );
  const helmDeploys = await deployRuns(
    `d.status IN ('succeeded', 'rolled_back') AND d.gitops_commit_sha IS NULL`
  );
  const failedGitops = await deployRuns(`d.status = 'failed' AND d.gitops_commit_sha IS NOT NULL`);
  const depCounts = await q(`
    SELECT CASE WHEN gitops_commit_sha IS NOT NULL THEN 'gitops' ELSE 'pre-gitops' END AS era,
           status, count(*)::int AS n
    FROM deployments WHERE action IN ('deploy', 'rollback') GROUP BY 1, 2 ORDER BY 1, 2`);
  const approvalWait = await q(`
    SELECT EXTRACT(EPOCH FROM (decided_at - created_at)) AS seconds
    FROM approvals WHERE decision = 'approved' AND decided_at IS NOT NULL`);
  const gitopsFinished = depCounts.filter(
    (r) => r.era === 'gitops' && ['succeeded', 'rolled_back', 'failed'].includes(String(r.status))
  );
  const gitopsOk = gitopsFinished
    .filter((r) => r.status !== 'failed')
    .reduce((n, r) => n + Number(r.n), 0);
  const gitopsAll = gitopsFinished.reduce((n, r) => n + Number(r.n), 0);

  out.push('## 3. Deployment duration');
  out.push('');
  out.push(
    'Duration of the deploy workflow, from the worker claiming it to the end of verification (image, readiness, HTTP health). For GitOps deploys this includes rendering, the Git commit and waiting for Argo CD. Retried runs are excluded so every sample is one uninterrupted attempt.'
  );
  out.push('');
  out.push('| Measure | n | median | p90 | min | max |');
  out.push('| :-- | --: | --: | --: | --: | --: |');
  out.push(statLine('Successful GitOps deploy or rollback (Phase 4)', seconds(gitopsDeploys)));
  out.push(
    statLine(
      'Successful Helm deploy or rollback (Phase 3, superseded by GitOps)',
      seconds(helmDeploys)
    )
  );
  out.push(
    statLine(
      'Failed GitOps deploy (time until ForgeFlow reported the failure)',
      seconds(failedGitops)
    )
  );
  out.push(
    statLine(
      'Production approval wait (request → approval; includes scripted approvals)',
      seconds(approvalWait)
    )
  );
  out.push('');
  out.push(
    `GitOps deploys that reached a final state: ${gitopsAll}; succeeded ${gitopsOk} (${pct(gitopsOk, gitopsAll)}). By era and status: ${depCounts.map((r) => `${r.era} ${r.status} ${r.n}`).join(', ')}.`
  );
  out.push('');

  // 4. ForgeFlow workflows
  const wf = await q(`
    SELECT type, count(*) FILTER (WHERE status = 'succeeded')::int AS ok,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
           count(*)::int AS total
    FROM workflow_runs GROUP BY type ORDER BY type`);
  out.push('## 4. ForgeFlow workflow outcomes');
  out.push('');
  out.push('| Workflow | total | succeeded | failed | cancelled | success rate |');
  out.push('| :-- | --: | --: | --: | --: | --: |');
  for (const r of wf) {
    out.push(
      `| ${r.type} | ${r.total} | ${r.ok} | ${r.failed} | ${r.cancelled} | ${pct(Number(r.ok), Number(r.total))} |`
    );
  }
  out.push('');
  console.log(out.join('\n'));
} finally {
  await pool.end();
}
