// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  CheckCircle2,
  Circle,
  Loader2,
  Plus,
  UserCheck,
  XCircle,
} from 'lucide-react';
import React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  PathsDagsGetParametersQueryOrder,
  PathsDagsGetParametersQuerySort,
  type components,
} from '@/api/v1/schema';
import { useRemoteNode } from '@/contexts/RemoteNodeContext';
import { useQuery } from '@/hooks/api';
import { useDAGsListSSE } from '@/hooks/useDAGsListSSE';
import { sseFallbackOptions } from '@/hooks/useSSECacheSync';
import { cn } from '@/lib/utils';

type DAGFile = components['schemas']['DAGFile'];

export function sessionStatusMeta(item: DAGFile): {
  kind: 'waiting' | 'running' | 'succeeded' | 'failed' | 'draft';
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  const label = item.latestDAGRun?.statusLabel;
  const runId = item.latestDAGRun?.dagRunId;
  if (!runId || !label || label === 'not_started') {
    return {
      kind: 'draft',
      label: '待运行',
      dotClass: 'text-muted-foreground',
      badgeClass: 'bg-muted text-muted-foreground border-border',
    };
  }
  switch (label) {
    case 'waiting':
      return {
        kind: 'waiting',
        label: '待你决策',
        dotClass: 'text-amber-500',
        badgeClass:
          'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
      };
    case 'running':
    case 'queued':
      return {
        kind: 'running',
        label: label === 'queued' ? '排队中' : '执行中',
        dotClass: 'text-blue-500',
        badgeClass:
          'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30',
      };
    case 'succeeded':
    case 'partially_succeeded':
      return {
        kind: 'succeeded',
        label: '已完成',
        dotClass: 'text-emerald-500',
        badgeClass:
          'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
      };
    default:
      return {
        kind: 'failed',
        label: label === 'aborted' ? '已中止' : '失败',
        dotClass: 'text-rose-500',
        badgeClass:
          'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
      };
  }
}

export function sessionDisplayTitle(item: DAGFile): string {
  const desc = item.dag?.description?.trim();
  if (desc) return desc;
  return item.dag?.name || item.fileName;
}

export function useSessionsList() {
  const remoteNode = useRemoteNode() || 'local';
  const queryParams = React.useMemo(
    () => ({
      remoteNode,
      page: 1,
      perPage: 100,
      sort: PathsDagsGetParametersQuerySort.name,
      order: PathsDagsGetParametersQueryOrder.desc,
    }),
    [remoteNode]
  );
  const sse = useDAGsListSSE(queryParams, true);
  return useQuery(
    '/dags',
    { params: { query: queryParams } },
    sseFallbackOptions(sse)
  );
}

export function SessionStatusIcon({
  kind,
  size = 13,
}: {
  kind: ReturnType<typeof sessionStatusMeta>['kind'];
  size?: number;
}) {
  switch (kind) {
    case 'waiting':
      return <UserCheck size={size} className="shrink-0 text-amber-500" />;
    case 'running':
      return (
        <Loader2 size={size} className="shrink-0 animate-spin text-blue-500" />
      );
    case 'succeeded':
      return <CheckCircle2 size={size} className="shrink-0 text-emerald-500" />;
    case 'failed':
      return <XCircle size={size} className="shrink-0 text-rose-500" />;
    default:
      return (
        <Circle size={size - 2} className="shrink-0 text-muted-foreground/70" />
      );
  }
}

export function SessionSidebarList({
  isOpen,
  onNavItemClick,
}: {
  isOpen: boolean;
  onNavItemClick?: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { data } = useSessionsList();
  const sessions = data?.dags ?? [];

  const sortedSessions = React.useMemo(() => {
    const rank = (d: DAGFile) => {
      const k = sessionStatusMeta(d).kind;
      if (k === 'waiting') return 0;
      if (k === 'running') return 1;
      if (k === 'draft') return 2;
      if (k === 'failed') return 3;
      return 4;
    };
    return [...sessions].sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      return b.fileName.localeCompare(a.fileName);
    });
  }, [sessions]);

  return (
    <div className="space-y-1.5 px-1">
      <button
        type="button"
        onClick={() => {
          navigate('/?new=1');
          onNavItemClick?.();
        }}
        title="新建任务 Session"
        className={cn(
          'flex w-full items-center gap-2 rounded-md border border-primary/30 bg-primary/10 text-xs font-medium text-primary transition-colors hover:bg-primary/15',
          isOpen ? 'h-8 px-2.5' : 'h-8 w-9 justify-center px-0'
        )}
      >
        <Plus size={15} className="shrink-0" />
        {isOpen && <span className="truncate">新建任务 Session</span>}
      </button>

      {isOpen && sortedSessions.length > 0 && (
        <div className="pt-1">
          <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-medium text-muted-foreground">
            <span>任务 Sessions</span>
            <span>{sortedSessions.length}</span>
          </div>
          <div className="max-h-[46vh] space-y-0.5 overflow-y-auto pr-0.5">
            {sortedSessions.map((item) => {
              const meta = sessionStatusMeta(item);
              const target = `/dags/${encodeURIComponent(item.fileName)}`;
              const active =
                location.pathname === target ||
                location.pathname.startsWith(`${target}/`);
              return (
                <Link
                  key={item.fileName}
                  to={target}
                  onClick={onNavItemClick}
                  title={`${sessionDisplayTitle(item)} (${meta.label})`}
                  className={cn(
                    'flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors',
                    active
                      ? 'bg-sidebar-active font-medium text-sidebar-foreground'
                      : 'text-sidebar-foreground/85 hover:bg-sidebar-hover'
                  )}
                >
                  <SessionStatusIcon kind={meta.kind} size={13} />
                  <span className="min-w-0 flex-1 truncate">
                    {sessionDisplayTitle(item)}
                  </span>
                  {meta.kind === 'waiting' && (
                    <span className="shrink-0 rounded bg-amber-500/20 px-1 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                      待批
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
