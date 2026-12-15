// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  CheckCircle2,
  Circle,
  Layers,
  Loader2,
  Plus,
  Square,
  UserCheck,
  XCircle,
} from 'lucide-react';
import React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  type RunStatus,
  type SessionSummary,
  useSessionFlowList,
  useSessionFlowSSE,
} from '@/features/sessionflow/api';
import { cn } from '@/lib/utils';

export type SessionVisualKind =
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'idle';

export function sessionFlowStatusMeta(status?: RunStatus): {
  kind: SessionVisualKind;
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (status) {
    case 'waiting_human':
      return {
        kind: 'waiting',
        label: '待你决策',
        dotClass: 'text-amber-500',
        badgeClass:
          'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
      };
    case 'running':
      return {
        kind: 'running',
        label: '执行中',
        dotClass: 'text-blue-500',
        badgeClass:
          'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30',
      };
    case 'succeeded':
      return {
        kind: 'succeeded',
        label: '已完成',
        dotClass: 'text-emerald-500',
        badgeClass:
          'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
      };
    case 'failed':
      return {
        kind: 'failed',
        label: '失败',
        dotClass: 'text-rose-500',
        badgeClass:
          'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
      };
    case 'stopped':
      return {
        kind: 'stopped',
        label: '已停止',
        dotClass: 'text-muted-foreground',
        badgeClass: 'bg-muted text-muted-foreground border-border',
      };
    default:
      return {
        kind: 'idle',
        label: '待运行',
        dotClass: 'text-muted-foreground',
        badgeClass: 'bg-muted text-muted-foreground border-border',
      };
  }
}

export function SessionStatusIcon({
  kind,
  size = 13,
}: {
  kind: SessionVisualKind;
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
      return (
        <CheckCircle2 size={size} className="shrink-0 text-emerald-500" />
      );
    case 'failed':
      return <XCircle size={size} className="shrink-0 text-rose-500" />;
    case 'stopped':
      return (
        <Square size={size - 2} className="shrink-0 text-muted-foreground" />
      );
    default:
      return (
        <Circle
          size={size - 2}
          className="shrink-0 text-muted-foreground/70"
        />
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
  useSessionFlowSSE();
  const { data } = useSessionFlowList();
  const sessions = data?.sessions ?? [];

  const sortedSessions = React.useMemo(() => {
    const rank = (s: SessionSummary) => {
      const k = sessionFlowStatusMeta(s.status).kind;
      if (k === 'waiting') return 0;
      if (k === 'running') return 1;
      if (k === 'idle') return 2;
      if (k === 'failed') return 3;
      return 4;
    };
    return [...sessions].sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
  }, [sessions]);

  return (
    <div className="space-y-1.5 px-1">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => {
            navigate('/?new=1');
            onNavItemClick?.();
          }}
          title="新建任务 Session（可选模板）"
          className={cn(
            'flex items-center gap-1.5 rounded-md border border-primary/30 bg-primary/10 text-xs font-medium text-primary transition-colors hover:bg-primary/15',
            isOpen ? 'h-8 flex-1 px-2.5' : 'h-8 w-9 justify-center px-0'
          )}
        >
          <Plus size={15} className="shrink-0" />
          {isOpen && <span className="truncate">新建任务</span>}
        </button>

        {isOpen && (
          <button
            type="button"
            onClick={() => {
              navigate('/?tab=templates');
              onNavItemClick?.();
            }}
            title="打开 Session 模板库"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Layers size={13} />
            <span>模板</span>
          </button>
        )}
      </div>

      {isOpen && sortedSessions.length > 0 && (
        <div className="pt-1">
          <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-medium text-muted-foreground">
            <span>任务 Sessions</span>
            <span>{sortedSessions.length}</span>
          </div>
          <div className="max-h-[52vh] space-y-0.5 overflow-y-auto pr-0.5">
            {sortedSessions.map((item) => {
              const meta = sessionFlowStatusMeta(item.status);
              const target = `/sessions/${encodeURIComponent(item.id)}`;
              const active =
                location.pathname === target ||
                location.pathname.startsWith(`${target}/`);
              const displayTitle = item.title?.trim() || item.id;
              return (
                <Link
                  key={item.id}
                  to={target}
                  onClick={onNavItemClick}
                  title={`${displayTitle} (${meta.label})`}
                  className={cn(
                    'flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors',
                    active
                      ? 'bg-sidebar-active font-medium text-sidebar-foreground'
                      : 'text-sidebar-foreground/85 hover:bg-sidebar-hover'
                  )}
                >
                  <SessionStatusIcon kind={meta.kind} size={13} />
                  <span className="min-w-0 flex-1 truncate">
                    {displayTitle}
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
