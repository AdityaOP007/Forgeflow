import type { EnvironmentName } from '@forgeflow/shared-types';

export const DEFAULT_GITOPS_REPO = 'forgeflow-gitops';
export const DEFAULT_ARGOCD_NAMESPACE = 'argocd';
export const DEFAULT_APPLICATIONSET_NAME = 'forgeflow-services';
/** Username recorded on Application operations the worker starts. */
export const ARGOCD_INITIATOR = 'forgeflow-worker';

export const ENVIRONMENT_NAMESPACES: Record<EnvironmentName, string> = {
  development: 'forgeflow-dev',
  staging: 'forgeflow-staging',
  production: 'forgeflow-production',
};

export function namespaceForEnvironment(env: EnvironmentName): string {
  return ENVIRONMENT_NAMESPACES[env];
}

/** Directory in the gitops repo holding one environment of one service. */
export function gitopsDir(serviceSlug: string, env: EnvironmentName): string {
  return `services/${serviceSlug}/${env}`;
}

/** Name the ApplicationSet gives the Application ('{{.service}}-{{.environment}}'). */
export function applicationName(serviceSlug: string, env: EnvironmentName): string {
  return `${serviceSlug}-${env}`;
}

export interface GitopsConfigJson {
  service: string;
  environment: EnvironmentName;
  namespace: string;
  nodePort: number;
}

export function buildConfigJson(cfg: GitopsConfigJson): string {
  return (
    JSON.stringify(
      {
        service: cfg.service,
        environment: cfg.environment,
        namespace: cfg.namespace,
        nodePort: cfg.nodePort,
      },
      null,
      2
    ) + '\n'
  );
}

export function buildCommitMessage(
  action: 'deploy' | 'undeploy',
  serviceSlug: string,
  env: EnvironmentName,
  workflowRunId: string,
  commitSha?: string
): string {
  const subject =
    action === 'deploy' && commitSha
      ? `deploy ${serviceSlug}/${env} ${commitSha.slice(0, 7)}`
      : `undeploy ${serviceSlug}/${env}`;
  const trailers = [`ForgeFlow-Workflow: ${workflowRunId}`];
  if (commitSha) trailers.push(`ForgeFlow-Commit: ${commitSha}`);
  return `${subject}\n\n${trailers.join('\n')}\n`;
}
