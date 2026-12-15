// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  ArrowRight,
  FolderGit2,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useSimpleToast } from '@/components/ui/simple-toast';
import { AppBarContext } from '@/contexts/AppBarContext';
import {
  createSessionFlow,
  deleteSessionFlow,
  type SessionSummary,
  useSessionFlowList,
} from '@/features/sessionflow/api';
import { cn } from '@/lib/utils';
import {
  sessionFlowStatusMeta,
  SessionStatusIcon,
} from './SessionSidebarList';

type FilterTab = 'all' | 'waiting' | 'running' | 'idle' | 'done';

function formatShortTime(raw?: string): string | undefined {
  if (!raw || raw.startsWith('0001-')) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function SessionsPage(): React.ReactElement {
  const appBar = useContext(AppBarContext);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast } = useSimpleToast();

  const { data, isLoading, mutate } = useSessionFlowList();

  const [showNewForm, setShowNewForm] = useState(false);
  const [title, setTitle] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [creating, setCreating] = useState(false);
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [keyword, setKeyword] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    appBar.setTitle('任务工作台 (Sessions)');
  }, [appBar]);

  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setShowNewForm(true);
      setTimeout(() => titleInputRef.current?.focus(), 0);
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const sessions = data?.sessions ?? [];
  const sessionsDir = data?.sessionsDir || '~/.dagu/sessions';

  const counts = useMemo(() => {
    const c = { all: sessions.length, waiting: 0, running: 0, idle: 0, done: 0 };
    for (const s of sessions) {
      const k = sessionFlowStatusMeta(s.status).kind;
      if (k === 'waiting') c.waiting++;
      else if (k === 'running') c.running++;
      else if (k === 'idle') c.idle++;
      else c.done++;
    }
    return c;
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return [...sessions]
      .filter((item) => {
        const k = sessionFlowStatusMeta(item.status).kind;
        if (filterTab === 'waiting' && k !== 'waiting') return false;
        if (filterTab === 'running' && k !== 'running') return false;
        if (filterTab === 'idle' && k !== 'idle') return false;
        if (
          filterTab === 'done' &&
          k !== 'succeeded' &&
          k !== 'failed' &&
          k !== 'stopped'
        ) {
          return false;
        }
        if (!kw) return true;
        return (
          (item.title || '').toLowerCase().includes(kw) ||
          item.id.toLowerCase().includes(kw) ||
          (item.workingDir || '').toLowerCase().includes(kw)
        );
      })
      .sort((a, b) => {
        const rank = (s: SessionSummary) => {
          const k = sessionFlowStatusMeta(s.status).kind;
          if (k === 'waiting') return 0;
          if (k === 'running') return 1;
          if (k === 'idle') return 2;
          return 3;
        };
        const r = rank(a) - rank(b);
        if (r !== 0) return r;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });
  }, [sessions, filterTab, keyword]);

  const handleCreate = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const resp = await createSessionFlow({
        title: title.trim() || undefined,
        workingDir: workingDir.trim() || undefined,
      });
      setTitle('');
      setShowNewForm(false);
      await mutate();
      navigate(`/sessions/${encodeURIComponent(resp.graph.id)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (e: React.MouseEvent, item: SessionSummary) => {
    e.stopPropagation();
    if (confirmDeleteId !== item.id) {
      setConfirmDeleteId(item.id);
      return;
    }
    setConfirmDeleteId(null);
    try {
      await deleteSessionFlow(item.id);
      await mutate();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败', {
        variant: 'info',
      });
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 overflow-y-auto px-6 py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-foreground">
            任务 Sessions
          </h1>
          <p className="text-xs text-muted-foreground">
            本地 Agent 写入{' '}
            <code className="rounded bg-muted px-1">{sessionsDir}</code>{' '}
            会自动同步；点击任意节点即可直接改 Prompt / Codex & AGY 模型 / 推理强度，支持多路循环图与上下文自动交接
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          onClick={() => {
            setShowNewForm((v) => !v);
            setTimeout(() => titleInputRef.current?.focus(), 0);
          }}
        >
          <Plus size={14} className="mr-1" />
          新建任务 Session
        </Button>
      </div>

      {showNewForm && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3"
        >
          <input
            ref={titleInputRef}
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Session 标题（例如：MUSA 算子延迟排查与循环优化）"
            className="h-8 min-w-[220px] flex-1 rounded-md border border-border bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <div className="relative flex min-w-[240px] flex-1 items-center">
            <FolderGit2
              size={13}
              className="pointer-events-none absolute left-2.5 text-muted-foreground"
            />
            <input
              type="text"
              value={workingDir}
              onChange={(e) => setWorkingDir(e.target.value)}
              placeholder="工作目录 working_dir（默认 /Users/z.ai/Desktop/workspace）"
              className="h-8 w-full rounded-md border border-border bg-background pl-7 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>
          <Button type="submit" size="sm" disabled={creating} className="h-8">
            {creating ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              '创建并打开画布'
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowNewForm(false)}
            className="h-8"
          >
            取消
          </Button>
        </form>
      )}

      {/* Filter Tabs + Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: '全部', count: counts.all },
              { id: 'waiting', label: '待人类决策', count: counts.waiting },
              { id: 'running', label: '执行中', count: counts.running },
              { id: 'idle', label: '待运行', count: counts.idle },
              { id: 'done', label: '已结束', count: counts.done },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterTab(tab.id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border px-3 py-1 text-xs font-medium transition-colors',
                filterTab === tab.id
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground',
                tab.id === 'waiting' &&
                  tab.count > 0 &&
                  filterTab !== 'waiting' &&
                  'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400'
              )}
            >
              <span>{tab.label}</span>
              <span className="rounded-full bg-background/80 px-1.5 text-[11px]">
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        <div className="relative w-60">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索 Session 标题或 ID…"
            className="h-8 w-full rounded-md border border-border bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      {/* Session Grid */}
      {isLoading ? (
        <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
          <Loader2 size={16} className="mr-2 animate-spin" />
          正在加载任务 Sessions…
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/40 py-16 text-center">
          <p className="text-sm font-medium text-foreground">暂无任务 Session</p>
          <p className="mt-1 text-xs text-muted-foreground">
            在本地终端让 Agent 编排写入{' '}
            <code className="rounded bg-muted px-1">{sessionsDir}</code>
            ，或点右上角「新建任务 Session」直接在画布上添加节点
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {filteredSessions.map((item) => {
            const meta = sessionFlowStatusMeta(item.status);
            const targetUrl = `/sessions/${encodeURIComponent(item.id)}`;
            const lastActive = formatShortTime(item.updatedAt);

            return (
              <div
                key={item.id}
                onClick={() => navigate(targetUrl)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') navigate(targetUrl);
                }}
                className={cn(
                  'group flex cursor-pointer flex-col justify-between rounded-xl border bg-card p-4 transition-all hover:border-primary/50 hover:shadow-sm',
                  meta.kind === 'waiting'
                    ? 'border-amber-500/50 ring-1 ring-amber-500/20'
                    : 'border-border'
                )}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate text-sm font-semibold text-foreground group-hover:text-primary">
                        {item.title?.trim() || item.id}
                      </h3>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {item.id}.yaml
                      </p>
                    </div>
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                        meta.badgeClass
                      )}
                    >
                      <SessionStatusIcon kind={meta.kind} size={12} />
                      {meta.label}
                    </span>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                      <GitBranch size={11} />
                      {item.nodeCount} 节点 · {item.edgeCount} 连线
                    </span>
                    {item.loopCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded bg-violet-500/10 px-1.5 py-0.5 font-medium text-violet-600 dark:text-violet-400">
                        <RefreshCw size={10} />
                        {item.loopCount} 循环边
                      </span>
                    )}
                    {lastActive && (
                      <span className="text-[11px] text-muted-foreground">
                        更新于 {lastActive}
                      </span>
                    )}
                  </div>

                  {item.workingDir && (
                    <div className="mt-2 flex items-center gap-1 truncate font-mono text-[11px] text-muted-foreground/80">
                      <FolderGit2 size={11} className="shrink-0" />
                      <span className="truncate">{item.workingDir}</span>
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-border/60 pt-2.5 text-xs">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 font-medium',
                      meta.kind === 'waiting'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-primary'
                    )}
                  >
                    {meta.kind === 'waiting'
                      ? '进入画布选择分支或输入意见'
                      : '打开轻量画布'}
                    <ArrowRight size={13} />
                  </span>

                  <button
                    type="button"
                    title="删除该 Session"
                    onClick={(e) => void handleDelete(e, item)}
                    onBlur={() => {
                      if (confirmDeleteId === item.id) {
                        setConfirmDeleteId(null);
                      }
                    }}
                    className={cn(
                      'rounded px-1.5 py-1 text-[11px] transition-opacity',
                      confirmDeleteId === item.id
                        ? 'bg-rose-500 text-white opacity-100'
                        : 'text-muted-foreground opacity-0 hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100'
                    )}
                  >
                    {confirmDeleteId === item.id ? (
                      '确认删除？'
                    ) : (
                      <Trash2 size={13} />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
