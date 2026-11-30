import { z } from 'zod';

// ─── Health ──────────────────────────────────────────────────────────
export interface HealthResponse {
  status: 'ok';
}

export interface ReadyResponse {
  status: 'ok' | 'degraded';
  database: 'connected' | 'disconnected';
}

// ─── Enums ───────────────────────────────────────────────────────────
export const UserRole = z.enum(['admin', 'developer', 'viewer']);
export type UserRole = z.infer<typeof UserRole>;

export const EnvironmentName = z.enum(['development', 'staging', 'production']);
export type EnvironmentName = z.infer<typeof EnvironmentName>;

export const EnvironmentStatus = z.enum(['unknown', 'healthy', 'degraded', 'failed', 'drifted']);
export type EnvironmentStatus = z.infer<typeof EnvironmentStatus>;

export const WorkflowRunStatus = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatus>;
export type WorkflowStatus = WorkflowRunStatus;

export const WorkflowStepStatus = z.enum(['waiting', 'running', 'succeeded', 'failed', 'skipped']);
export type WorkflowStepStatus = z.infer<typeof WorkflowStepStatus>;

export const ServiceProvisioningStatus = z.enum(['provisioning', 'ready', 'failed']);
export type ServiceProvisioningStatus = z.infer<typeof ServiceProvisioningStatus>;

export const DeploymentStatus = z.enum([
  'pending_approval',
  'rejected',
  'queued',
  'in_progress',
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
]);
export type DeploymentStatus = z.infer<typeof DeploymentStatus>;

/** What a deployment row asks for: a new image, a return to an earlier one, or removal. */
export const DeploymentAction = z.enum(['deploy', 'rollback', 'undeploy']);
export type DeploymentAction = z.infer<typeof DeploymentAction>;

export const ApprovalDecision = z.enum(['pending', 'approved', 'rejected', 'cancelled']);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/** Environments whose changes need an approval step. */
export const APPROVAL_REQUIRED_ENVIRONMENTS: readonly EnvironmentName[] = ['production'];

// ─── Service validation ─────────────────────────────────────────────
// Lowercase letters, numbers, hyphens; starts with a letter; 3-40 chars.
// Rejects path-traversal patterns (../, /, \).
const slugPattern = /^[a-z][a-z0-9-]{2,39}$/;
const dangerousPattern = /[/\\]|\.\./;

export const serviceNameSchema = z
  .string()
  .regex(
    slugPattern,
    'Name must be lowercase letters, numbers, hyphens; start with a letter; 3 to 40 characters'
  )
  .refine((v) => !dangerousPattern.test(v), 'Name contains invalid characters');

export const serviceSlugSchema = z
  .string()
  .regex(
    slugPattern,
    'Slug must be lowercase letters, numbers, hyphens; start with a letter; 3-40 chars'
  )
  .refine((v) => !dangerousPattern.test(v), 'Slug contains invalid characters');

// Shared repository URL schema: http/https only, optional, max 2048, empty/whitespace transformed to undefined
export const repositoryUrlSchema = z
  .string()
  .max(2048, 'Repository URL must be at most 2048 characters')
  .transform((val) => val.trim())
  .transform((val) => (val === '' ? undefined : val))
  .optional()
  .superRefine((val, ctx) => {
    if (val === undefined) return;
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Repository URL must start with http:// or https://',
        });
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Repository URL must start with http:// or https://',
      });
    }
  });

export const createServiceSchema = z.object({
  name: serviceNameSchema,
  description: z.string().max(500).optional(),
  repositoryUrl: repositoryUrlSchema,
  templateId: z.string().uuid('Must be a valid UUID').optional(),
});
export type CreateServiceInput = z.infer<typeof createServiceSchema>;

export const updateServiceSchema = z.object({
  name: serviceNameSchema.optional(),
  description: z.string().max(500).optional(),
  repositoryUrl: z.union([repositoryUrlSchema, z.null()]).optional(),
});
export type UpdateServiceInput = z.infer<typeof updateServiceSchema>;

export const scaffoldServiceSchema = z.object({
  name: serviceNameSchema,
  description: z.string().max(300, 'Description must be at most 300 characters').optional(),
  templateId: z.string().uuid('Must be a valid UUID'),
  database: z.literal('postgresql').default('postgresql'),
  repositoryVisibility: z.enum(['private', 'public']).default('private'),
  environment: z.literal('local-docker').default('local-docker'),
});
export type ScaffoldServiceInput = z.infer<typeof scaffoldServiceSchema>;

export interface ScaffoldServiceResponse {
  serviceId: string;
  workflowId: string;
  status: 'queued';
}

// ─── Query params ────────────────────────────────────────────────────
export const listServicesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().optional(),
  owner: z.string().uuid().optional(),
  health: EnvironmentStatus.optional(),
  sort: z.enum(['name', 'createdAt']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export type ListServicesQuery = z.infer<typeof listServicesQuerySchema>;

// ─── API error shape ─────────────────────────────────────────────────
export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// ─── Dashboard summary ──────────────────────────────────────────────
export interface EnvironmentOverviewItem {
  name: EnvironmentName;
  namespace: string;
  /** Services with something deployed in this environment. */
  deployedServices: number;
  statusCounts: Record<EnvironmentStatus, number>;
  nodePorts: number[];
}

export interface DashboardSummary {
  /** Production requests waiting for a decision. */
  pendingApprovals: number;
  environments: EnvironmentOverviewItem[];
  totalServices: number;
  healthyCount: number;
  unhealthyCount: number;
  unknownCount: number;
  activeDeployments: number;
  failedBuilds: number;
  failedWorkflows: number;
  activeWorkflows: number;
}

// ─── User ────────────────────────────────────────────────────────────
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface UserProfile {
  id: string;
  clerkId: string;
  name: string | null;
  email: string;
  role: UserRole;
  createdAt: string;
}

export const listAuditLogsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  action: z.string().trim().min(1).max(100).optional(),
  resourceType: z.string().trim().min(1).max(100).optional(),
  actorId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

export interface AuditLogItem {
  id: string;
  actorId: string;
  actorName: string | null;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  timestamp: string;
}

// ─── Template ────────────────────────────────────────────────────────
export interface TemplateItem {
  id: string;
  name: string;
  slug: string;
  language: string;
  framework: string;
  version: string;
  sourceLocation: string;
  available: boolean;
  createdAt: string;
}

// ─── Service ─────────────────────────────────────────────────────────
export interface ServiceListItem {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  ownerId: string;
  ownerName: string | null;
  repositoryUrl: string | null;
  templateId: string | null;
  templateName: string | null;
  provisioningStatus: ServiceProvisioningStatus;
  templateVersion: string | null;
  latestWorkflowId: string | null;
  health: EnvironmentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentItem {
  id: string;
  serviceId: string;
  name: EnvironmentName;
  cluster: string | null;
  namespace: string | null;
  deployedVersion: string | null;
  status: EnvironmentStatus;
  nodePort?: number | null;
  url?: string | null;
  deployedImage?: string | null;
  deployedCommitSha?: string | null;
  observedImage?: string | null;
  observedReplicas?: number | null;
  observedReadyReplicas?: number | null;
  lastObservedAt?: string | null;
  lastObservedError?: string | null;
  gitopsRevision?: string | null;
  argocdSyncStatus?: string | null;
  argocdHealthStatus?: string | null;
  argocdMessage?: string | null;
  observedRestarts?: number | null;
}

// ─── CI Runs & Deployments ───────────────────────────────────────────
export interface CiJobItem {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string | null;
}

export interface CiRunItem {
  id: string;
  serviceId: string;
  githubRunId: number;
  runAttempt: number;
  headSha: string;
  headBranch: string | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  jobs: CiJobItem[];
  publishSucceeded: boolean;
  runStartedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListCiRunsResponse {
  data: CiRunItem[];
}

export interface SyncCiRunsResponse {
  data: CiRunItem[];
  synced: number;
}

export interface DeployableCommitItem {
  commitSha: string;
  shortSha: string;
  ciRunId: string;
  htmlUrl: string | null;
  completedAt: string;
}

export interface ListDeployableCommitsResponse {
  data: DeployableCommitItem[];
}

export interface DeploymentItem {
  id: string;
  serviceId: string;
  environmentId: string;
  workflowRunId: string | null;
  commitSha: string;
  image: string;
  status: DeploymentStatus;
  action: DeploymentAction;
  environment: EnvironmentName | null;
  rollbackOf: string | null;
  triggeredBy: string | null;
  approval: DeploymentApprovalSummary | null;
  helmRevision: number | null;
  gitopsCommitSha: string | null;
  argocdSyncStatus: string | null;
  argocdHealthStatus: string | null;
  errorSummary: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface DeploymentApprovalSummary {
  id: string;
  decision: ApprovalDecision;
  requestedBy: string;
  requestedByName: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export const deployServiceSchema = z.object({
  environment: EnvironmentName.default('development'),
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, 'commitSha must be a 40-character lowercase hex SHA')
    .optional(),
});
export type DeployServiceInput = z.infer<typeof deployServiceSchema>;

export const rollbackDeploymentSchema = z.object({
  environment: EnvironmentName.default('development'),
});
export type RollbackDeploymentInput = z.infer<typeof rollbackDeploymentSchema>;

export const listDeploymentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: DeploymentStatus.optional(),
  serviceId: z.string().uuid().optional(),
  environment: EnvironmentName.optional(),
});
export type ListDeploymentsQuery = z.infer<typeof listDeploymentsQuerySchema>;

export interface DeployServiceResponse {
  deploymentId: string;
  workflowId: string | null;
  status: 'queued' | 'succeeded' | 'pending_approval';
  approvalId?: string;
  noop?: boolean;
}

export interface UndeployServiceResponse {
  deploymentId: string;
  workflowId: string | null;
  status: 'queued' | 'pending_approval';
  approvalId?: string;
}

// ─── Approvals ───────────────────────────────────────────────────────
export const approveDeploymentSchema = z.object({
  comment: z.string().trim().max(500).optional(),
});
export type ApproveDeploymentInput = z.infer<typeof approveDeploymentSchema>;

export const rejectDeploymentSchema = z.object({
  reason: z.string().trim().min(1, 'A reason is required to reject').max(500),
});
export type RejectDeploymentInput = z.infer<typeof rejectDeploymentSchema>;

export const listApprovalsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: ApprovalDecision.optional(),
});
export type ListApprovalsQuery = z.infer<typeof listApprovalsQuerySchema>;

export interface ApprovalItem {
  id: string;
  deploymentId: string;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  environment: EnvironmentName;
  action: DeploymentAction;
  commitSha: string;
  image: string;
  deploymentStatus: DeploymentStatus;
  workflowRunId: string | null;
  decision: ApprovalDecision;
  requestedBy: string;
  requestedByName: string | null;
  requestedByEmail: string;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedByEmail: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface ApprovalDecisionResponse {
  approvalId: string;
  deploymentId: string;
  decision: ApprovalDecision;
  status: DeploymentStatus;
  workflowId: string | null;
}

export interface ApprovalSettingsResponse {
  /** True while ForgeFlow runs as one built-in local user (no authentication). */
  singleUserMode: boolean;
  /** APPROVAL_DISTINCT_APPROVER: the requester may not approve their own request. */
  distinctApproverRequired: boolean;
  approvalRequiredEnvironments: EnvironmentName[];
}

export const environmentParamSchema = z.object({
  env: EnvironmentName,
});
export type EnvironmentParam = z.infer<typeof environmentParamSchema>;

export interface SyncEnvironmentResponse {
  workflowId: string;
  status: 'queued';
}

export interface ListDeploymentsResponse {
  data: DeploymentItem[];
}

export interface WorkflowRunItem {
  id: string;
  serviceId: string;
  type: string;
  status: WorkflowRunStatus;
  externalRunId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  errorSummary: string | null;
}

export interface WorkflowStep {
  id: string;
  workflowRunId: string;
  key: string;
  name: string;
  position: number;
  status: WorkflowStepStatus;
  startedAt: string | null;
  completedAt: string | null;
  errorSummary: string | null;
}

export interface WorkflowLog {
  id: number;
  workflowRunId: string;
  stepKey: string | null;
  level: 'info' | 'warn' | 'error';
  message: string;
  createdAt: string;
}

export interface WorkflowRun {
  id: string;
  serviceId: string;
  type: string;
  status: WorkflowStatus;
  input: Record<string, unknown>;
  resources: Record<string, unknown>;
  attempts: number;
  lockedAt: string | null;
  lockedBy: string | null;
  cancelRequested: boolean;
  createdBy: string | null;
  startedAt: string | null;
  completedAt: string | null;
  errorSummary: string | null;
  createdAt: string;
}

export interface ServiceDetail extends ServiceListItem {
  environments: EnvironmentItem[];
  workflowRuns: WorkflowRunItem[];
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ─── Workflows API ───────────────────────────────────────────────────
export const WorkflowType = z.enum(['scaffold', 'deploy', 'undeploy', 'sync']);
export type WorkflowType = z.infer<typeof WorkflowType>;

export const listWorkflowsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: WorkflowRunStatus.optional(),
  type: WorkflowType.optional(),
  serviceId: z.string().uuid().optional(),
});
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;

export const workflowLogsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(200),
});
export type WorkflowLogsQuery = z.infer<typeof workflowLogsQuerySchema>;

export interface WorkflowListItem {
  id: string;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  type: string;
  status: WorkflowRunStatus;
  attempts: number;
  cancelRequested: boolean;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  errorSummary: string | null;
}

export interface WorkflowDetailResponse extends WorkflowRun {
  serviceName: string;
  serviceSlug: string;
  failedStepKey: string | null;
  steps: WorkflowStep[];
}

export interface WorkflowLogsResponse {
  logs: WorkflowLog[];
  nextCursor: number | null;
}

// ─── GitHub Integration ──────────────────────────────────────────────
export interface GitHubIntegrationStatus {
  configured: boolean;
  connected: boolean;
  org: string | null;
  message: string;
}

// ─── Slug generation helper ──────────────────────────────────────────
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

// ─── Safe HTTPS URL check ────────────────────────────────────────────
export const PUBLISH_JOB_NAME = 'Publish Image' as const;

export function isSafeHttpsUrl(url: string | null | undefined): url is string {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://')) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const ALLOWED_APP_PORT_MIN = 30080;
export const ALLOWED_APP_PORT_MAX = 30119;

export function isSafeApplicationUrl(url: string | null | undefined): url is string {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('http://127.0.0.1:')) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (!/^\d+$/.test(parsed.port)) return false;
    const port = Number(parsed.port);
    return port >= ALLOWED_APP_PORT_MIN && port <= ALLOWED_APP_PORT_MAX;
  } catch {
    return false;
  }
}

// ─── Observability (Phase 4E) ────────────────────────────────────────
export const MetricsRange = z.enum(['1h', '6h', '24h']);
export type MetricsRange = z.infer<typeof MetricsRange>;

export const metricsQuerySchema = z.object({
  range: MetricsRange.default('1h'),
});
export type MetricsQuery = z.infer<typeof metricsQuerySchema>;

/** One sample: unix time in seconds and the value (null where Prometheus had no number). */
export interface MetricsPoint {
  timestamp: number;
  value: number | null;
}

export const StatusClass = z.enum(['1xx', '2xx', '3xx', '4xx', '5xx']);
export type StatusClass = z.infer<typeof StatusClass>;

export interface StatusClassSeries {
  statusClass: StatusClass;
  points: MetricsPoint[];
}

export interface ServiceMetricsSeries {
  /** Requests per second, split by HTTP status class. */
  requestRateByStatusClass: StatusClassSeries[];
  /** 95th percentile request duration in seconds. */
  p95LatencySeconds: MetricsPoint[];
  /** Share of requests answered with 5xx (0..1). */
  errorRatio5xx: MetricsPoint[];
}

export interface ServiceMetricsLatest {
  requestRate: number | null;
  p95LatencySeconds: number | null;
  errorRatio5xx: number | null;
}

export interface ServiceMetricsResponse {
  available: boolean;
  /** Why no data is shown (Prometheus unreachable, nothing collected yet, ...). */
  reason?: string;
  serviceId: string;
  environment: EnvironmentName;
  range: MetricsRange;
  /** Window covered by the series, unix seconds (aligned to the step). */
  start: number;
  end: number;
  stepSeconds: number;
  series: ServiceMetricsSeries;
  latest: ServiceMetricsLatest;
}

export interface ObservabilitySummaryItem {
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  environment: EnvironmentName;
  namespace: string | null;
  status: EnvironmentStatus;
  deployedVersion: string | null;
  replicas: number | null;
  readyReplicas: number | null;
  restarts: number | null;
  lastObservedAt: string | null;
  /** Requests per second over the last 5 minutes; null when nothing was collected. */
  requestRate: number | null;
  /** 5xx share over the last 5 minutes; null when there was no traffic or no data. */
  errorRatio5xx: number | null;
}

export interface ObservabilitySummaryResponse {
  prometheusAvailable: boolean;
  reason?: string;
  data: ObservabilitySummaryItem[];
}

// ─── Integrations status (Phase 4F) ──────────────────────────────────
export const IntegrationName = z.enum(['github', 'ghcr', 'argocd', 'prometheus']);
export type IntegrationName = z.infer<typeof IntegrationName>;

export type IntegrationState = 'ok' | 'error' | 'not_configured' | 'unknown';

export interface IntegrationCheck {
  name: IntegrationName;
  label: string;
  state: IntegrationState;
  message: string;
  /** When the check ran (ISO); null when it has never run. */
  checkedAt: string | null;
  /** Who runs it: the API, or the worker (which holds the cluster and GHCR credentials). */
  source: 'api' | 'worker';
  details: Record<string, string | number | boolean>;
}

export interface IntegrationsStatusResponse {
  checks: IntegrationCheck[];
}
