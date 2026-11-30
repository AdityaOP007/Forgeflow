import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, Info, ShieldCheck, XCircle } from 'lucide-react';
import type { ApprovalDecision, ApprovalItem } from '@forgeflow/shared-types';
import {
  approveDeployment,
  cancelDeploymentRequest,
  fetchApprovalSettings,
  fetchApprovals,
  rejectDeployment,
} from '../lib/api-client';
import { useAppAuth } from '../context/auth-context';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent } from '../components/ui/card';
import { Textarea } from '../components/ui/input';
import { Skeleton } from '../components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

const FILTERS: { value: ApprovalDecision | ''; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: '', label: 'All' },
];

export function DecisionBadge({ decision }: { decision: ApprovalDecision }) {
  switch (decision) {
    case 'pending':
      return <Badge variant="degraded">Pending approval</Badge>;
    case 'approved':
      return <Badge variant="healthy">Approved</Badge>;
    case 'rejected':
      return <Badge variant="failed">Rejected</Badge>;
    default:
      return <Badge variant="unknown">Cancelled</Badge>;
  }
}

type DialogState = { kind: 'approve' | 'reject'; item: ApprovalItem } | null;

export function ApprovalsPage() {
  const { user, role } = useAppAuth();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<ApprovalDecision | ''>('pending');
  const [dialog, setDialog] = useState<DialogState>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const {
    data,
    isLoading,
    error: loadError,
  } = useQuery({
    queryKey: ['approvals', filter],
    queryFn: () => fetchApprovals({ status: filter || undefined, pageSize: 50 }),
    refetchInterval: 10000,
  });
  const { data: settings } = useQuery({
    queryKey: ['approvalSettings'],
    queryFn: fetchApprovalSettings,
  });

  const done = () => {
    setDialog(null);
    setText('');
    setError(null);
    queryClient.invalidateQueries({ queryKey: ['approvals'] });
    queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
  };
  const onError = (err: Error) => setError(err.message);

  const approve = useMutation({
    mutationFn: (v: { id: string; comment: string }) =>
      approveDeployment(v.id, v.comment.trim() || undefined),
    onSuccess: done,
    onError,
  });
  const reject = useMutation({
    mutationFn: (v: { id: string; reason: string }) => rejectDeployment(v.id, v.reason.trim()),
    onSuccess: done,
    onError,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => cancelDeploymentRequest(id),
    onSuccess: done,
    onError,
  });

  const isAdmin = role === 'admin';
  const selfApprovalBlocked = (item: ApprovalItem) =>
    Boolean(settings?.distinctApproverRequired && user?.id === item.requestedBy);
  const pending = approve.isPending || reject.isPending;

  return (
    <div className="max-w-7xl space-y-6">
      <div>
        <h1 className="flex items-center space-x-2 text-2xl font-bold tracking-tight text-white">
          <ShieldCheck className="h-6 w-6 text-indigo-400" />
          <span>Approvals</span>
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Every production change (deploy, rollback, undeploy) waits here until an admin approves or
          rejects it. Approving starts the workflow.
        </p>
      </div>

      {settings?.singleUserMode && !settings.distinctApproverRequired && (
        <div
          role="note"
          className="flex items-start gap-2 rounded-lg border border-indigo-500/30 bg-indigo-950/30 p-3 text-sm text-indigo-200"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Single-user mode: you can approve your own requests. The four-eyes rule
            (APPROVAL_DISTINCT_APPROVER) only applies when requests come from distinct users.
          </span>
        </div>
      )}

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by decision">
        {FILTERS.map((f) => (
          <button
            key={f.label}
            type="button"
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
            className={`rounded-md border px-3 py-1.5 text-sm ${
              filter === f.value
                ? 'border-indigo-500 bg-indigo-600 text-white'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error && !dialog && (
        <div className="rounded border border-rose-500/30 bg-rose-500/15 p-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          {isLoading ? (
            <div className="space-y-2 p-6">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : loadError ? (
            <div className="p-6 text-sm text-rose-300">
              Could not load approvals: {(loadError as Error).message}
            </div>
          ) : !data || data.data.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-400">
              {filter === 'pending'
                ? 'No requests are waiting for approval.'
                : 'No requests match this filter.'}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Service</TableHead>
                  <TableHead>Change</TableHead>
                  <TableHead>Requested</TableHead>
                  <TableHead>Decision</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.data.map((item) => (
                  <TableRow key={item.id} data-testid={`approval-${item.deploymentId}`}>
                    <TableCell>
                      <Link
                        to={`/services/${item.serviceId}`}
                        className="font-medium text-indigo-400 hover:underline"
                      >
                        {item.serviceName}
                      </Link>
                      <div className="font-mono text-[11px] text-slate-500">{item.environment}</div>
                    </TableCell>
                    <TableCell className="text-xs">
                      <span className="capitalize text-slate-200">{item.action}</span>{' '}
                      <span className="font-mono text-slate-400" title={item.commitSha}>
                        {item.commitSha.slice(0, 7)}
                      </span>
                      {item.workflowRunId && (
                        <Link
                          to={`/workflows/${item.workflowRunId}`}
                          className="ml-2 font-mono text-indigo-400 hover:underline"
                        >
                          workflow
                        </Link>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-slate-400">
                      <div className="text-slate-200">
                        {item.requestedByName ?? item.requestedByEmail}
                      </div>
                      <div className="font-mono">{new Date(item.createdAt).toLocaleString()}</div>
                    </TableCell>
                    <TableCell className="text-xs text-slate-400">
                      <DecisionBadge decision={item.decision} />
                      {item.decidedBy && (
                        <div className="mt-1">
                          by{' '}
                          <span className="text-slate-200">
                            {item.decidedByName ?? item.decidedByEmail}
                          </span>
                          {item.decidedAt && (
                            <span className="font-mono">
                              {' '}
                              · {new Date(item.decidedAt).toLocaleString()}
                            </span>
                          )}
                        </div>
                      )}
                      {item.reason && (
                        <div className="mt-1 max-w-xs italic text-slate-300">“{item.reason}”</div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {item.decision === 'pending' && (
                        <div className="flex justify-end gap-2">
                          {isAdmin && (
                            <>
                              <Button
                                size="sm"
                                onClick={() => {
                                  setError(null);
                                  setText('');
                                  setDialog({ kind: 'approve', item });
                                }}
                                disabled={selfApprovalBlocked(item)}
                                title={
                                  selfApprovalBlocked(item)
                                    ? 'Another approver must decide your own request'
                                    : undefined
                                }
                              >
                                Approve
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="border-rose-500/30 text-rose-300 hover:bg-rose-950/30"
                                onClick={() => {
                                  setError(null);
                                  setText('');
                                  setDialog({ kind: 'reject', item });
                                }}
                              >
                                Reject
                              </Button>
                            </>
                          )}
                          {user?.id === item.requestedBy && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => cancel.mutate(item.deploymentId)}
                              disabled={cancel.isPending}
                            >
                              Withdraw
                            </Button>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          {dialog && (
            <>
              <DialogHeader>
                <DialogTitle
                  className={`flex items-center gap-2 ${
                    dialog.kind === 'approve' ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {dialog.kind === 'approve' ? (
                    <CheckCircle2 className="h-5 w-5" />
                  ) : (
                    <XCircle className="h-5 w-5" />
                  )}
                  {dialog.kind === 'approve' ? 'Approve' : 'Reject'} {dialog.item.action} of{' '}
                  {dialog.item.serviceName}
                </DialogTitle>
                <DialogDescription>
                  {dialog.item.environment} ·{' '}
                  <span className="font-mono">{dialog.item.commitSha.slice(0, 7)}</span> · requested
                  by {dialog.item.requestedByName ?? dialog.item.requestedByEmail}.{' '}
                  {dialog.kind === 'approve'
                    ? 'Approving starts the workflow immediately.'
                    : 'Nothing is changed; the requester can submit a new request.'}
                </DialogDescription>
              </DialogHeader>
              <label className="block space-y-1.5">
                <span className="text-xs font-semibold uppercase text-slate-300">
                  {dialog.kind === 'approve' ? 'Comment (optional)' : 'Reason (required)'}
                </span>
                <Textarea
                  value={text}
                  maxLength={500}
                  rows={3}
                  onChange={(e) => setText(e.target.value)}
                  aria-label={dialog.kind === 'approve' ? 'Comment' : 'Reason'}
                  placeholder={
                    dialog.kind === 'approve'
                      ? 'For example: staging verified'
                      : 'Why is this rejected?'
                  }
                />
              </label>
              {error && (
                <div className="rounded border border-rose-500/30 bg-rose-500/15 p-2 text-xs text-rose-300">
                  {error}
                </div>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDialog(null)}
                  disabled={pending}
                >
                  Cancel
                </Button>
                {dialog.kind === 'approve' ? (
                  <Button
                    type="button"
                    disabled={pending}
                    onClick={() => approve.mutate({ id: dialog.item.deploymentId, comment: text })}
                  >
                    {approve.isPending ? 'Approving...' : 'Approve and start'}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={pending || text.trim().length === 0}
                    onClick={() => reject.mutate({ id: dialog.item.deploymentId, reason: text })}
                  >
                    {reject.isPending ? 'Rejecting...' : 'Reject request'}
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
