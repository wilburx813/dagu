// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  ArrowRight,
  Bot,
  FolderGit2,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  UserCheck,
} from 'lucide-react';
import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { components } from '@/api/v1/schema';
import { Button } from '@/components/ui/button';
import { useSimpleToast } from '@/components/ui/simple-toast';
import { AppBarContext } from '@/contexts/AppBarContext';
import { useRemoteNode } from '@/contexts/RemoteNodeContext';
import { useClient } from '@/hooks/api';
import { cn } from '@/lib/utils';
import {
  createLocalSession,
  EFFORT_LABELS,
  useLocalHarnesses,
} from './api';
import {
  sessionDisplayTitle,
  sessionStatusMeta,
  SessionStatusIcon,
  useSessionsList,
} from './SessionSidebarList';

type DAGFile = components['schemas']['DAGFile'];
type FilterTab = 'all' | 'waiting' | 'running' | 'draft' | 'done';

const PRESET_PROMPTS = [
  {
    label: '双 Agent 并行分析 + 汇总 + 人类拍板',
    prompt:
      '创建两路并行节点：一路用 codex (high) 做技术方案设计，另一路用 agy (high) 独立排查风险与遗漏点；下游用一个 codex (medium) 节点综合两份输出写入 summary.md，最后接一个人类节点让我审阅 summary.md（支持填写意见打回汇总节点重做）。',
  },
  {
    label: '方案调研 → 人类确认 → 执行代码与测试',
    prompt:
      '先用一个 codex (high) 节点调研代码库并给出修改计划产出 plan.md；接着放一个人类审核节点让我确认或打回修改计划；人工确认通过后，再用一个 codex (xhigh) 节点落地实现，最后接一个命令节点跑验证脚本。',
  },
  {
    label: 'AGY 深度排查 + Codex 复核 + 人类终审',
    prompt:
      '先让 agy (high) 深入定位性能瓶颈并输出根因报告，再交给 codex (high) 交叉复核验证，最后进入人类审核节点拍板结论。',
  },
];

function summarizeSessionMeta(item: DAGFile): {
  queue?: string;
  labels: string[];
  lastActive?: string;
  hasArtifacts: boolean;
} {
  const queue = item.dag?.queue?.trim() || undefined;
  const labels = (item.dag?.labels ?? item.dag?.tags ?? []).filter(Boolean);
  const rawTime =
    item.latestDAGRun?.finishedAt ||
    item.latestDAGRun?.startedAt ||
    item.latestDAGRun?.queuedAt;
  let lastActive: string | undefined;
  if (rawTime && !rawTime.startsWith('0001-')) {
    const d = new Date(rawTime);
    if (!Number.isNaN(d.getTime())) {
      lastActive = d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  return {
    queue,
    labels,
    lastActive,
    hasArtifacts: Boolean(item.latestDAGRun?.artifactsAvailable),
  };
}

export default function SessionsPage(): React.ReactElement {
  const appBar = useContext(AppBarContext);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const remoteNode = useRemoteNode() || 'local';
  const client = useClient();
  const { showToast } = useSimpleToast();

  const { data, isLoading, mutate } = useSessionsList();
  const { data: harnessData } = useLocalHarnesses();

  const [title, setTitle] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [initialPrompt, setInitialPrompt] = useState('');
  const [provider, setProvider] = useState<'codex' | 'agy'>('codex');
  const [effort, setEffort] = useState('medium');
  const [creating, setCreating] = useState(false);
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [keyword, setKeyword] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    appBar.setTitle('任务工作台 (Sessions)');
  }, [appBar]);

  useEffect(() => {
    const cwdParam = searchParams.get('cwd')?.trim();
    if (cwdParam) {
      setWorkingDir((prev) => prev || cwdParam);
    }
    if (searchParams.get('new') === '1') {
      promptInputRef.current?.focus();
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const sessions = data?.dags ?? [];

  const counts = useMemo(() => {
    const c = { all: sessions.length, waiting: 0, running: 0, draft: 0, done: 0 };
    for (const s of sessions) {
      const k = sessionStatusMeta(s).kind;
      if (k === 'waiting') c.waiting++;
      else if (k === 'running') c.running++;
      else if (k === 'draft') c.draft++;
      else c.done++;
    }
    return c;
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return [...sessions]
      .filter((item) => {
        const k = sessionStatusMeta(item).kind;
        if (filterTab === 'waiting' && k !== 'waiting') return false;
        if (filterTab === 'running' && k !== 'running') return false;
        if (filterTab === 'draft' && k !== 'draft') return false;
        if (filterTab === 'done' && k !== 'succeeded' && k !== 'failed')
          return false;
        if (!kw) return true;
        return (
          sessionDisplayTitle(item).toLowerCase().includes(kw) ||
          item.fileName.toLowerCase().includes(kw)
        );
      })
      .sort((a, b) => {
        const rank = (d: DAGFile) => {
          const k = sessionStatusMeta(d).kind;
          if (k === 'waiting') return 0;
          if (k === 'running') return 1;
          if (k === 'draft') return 2;
          return 3;
        };
        const r = rank(a) - rank(b);
        if (r !== 0) return r;
        return b.fileName.localeCompare(a.fileName);
      });
  }, [sessions, filterTab, keyword]);

  const handleCreate = async (withAI: boolean) => {
    if (creating) return;
    setCreating(true);
    try {
      const resp = await createLocalSession({
        title: title.trim() || undefined,
        workingDir: workingDir.trim() || undefined,
        provider,
        effort,
        initialPrompt: withAI ? initialPrompt.trim() : undefined,
      });
      if (resp.plannerError) {
        showToast(
          `Session 已创建，但初始自动编排未完成（可在画布右侧继续对话调整）：${resp.plannerError}`,
          { variant: 'info' }
        );
      } else {
        showToast(`已创建任务 Session：${resp.title}`, { variant: 'info' });
      }
      await mutate();
      navigate(`/dags/${encodeURIComponent(resp.fileName)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (e: React.MouseEvent, item: DAGFile) => {
    e.stopPropagation();
    if (confirmDeleteId !== item.fileName) {
      setConfirmDeleteId(item.fileName);
      return;
    }
    setConfirmDeleteId(null);
    const { error } = await client.DELETE('/dags/{fileName}', {
      params: { path: { fileName: item.fileName }, query: { remoteNode } },
    });
    if (error) {
      showToast(error.message || '删除失败', { variant: 'info' });
      return;
    }
    await mutate();
  };

  const installedProviders = useMemo(() => {
    const list = harnessData?.harnesses ?? [];
    return new Map(list.map((h) => [h.id, h.installed]));
  }, [harnessData]);

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-6 overflow-y-auto px-6 py-6">
      {/* Top Hero: Create Session + AI Orchestrator */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Sparkles size={17} />
            </div>
            <div>
              <h1 className="text-base font-semibold text-foreground">
                新建任务 Session
              </h1>
              <p className="text-xs text-muted-foreground">
                每个 Session 是一套独立任务流：可让 Agent 自动编排好节点图，进去后再微调 Harness、模型强度或插入人类节点
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">编排助手：</span>
            <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5">
              {(['codex', 'agy'] as const).map((p) => {
                const ok = installedProviders.get(p) ?? true;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setProvider(p)}
                    className={cn(
                      'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                      provider === p
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                      !ok && 'opacity-60'
                    )}
                  >
                    {p === 'codex' ? 'Codex' : 'AGY'}
                  </button>
                );
              })}
            </div>
            <select
              aria-label="编排推理强度"
              value={effort}
              onChange={(e) => setEffort(e.target.value)}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              {(['low', 'medium', 'high', 'xhigh'] as const).map((lvl) => (
                <option key={lvl} value={lvl}>
                  强度：{EFFORT_LABELS[lvl]}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Session 标题（可选，例如：MUSA 算子延迟瓶颈排查）"
            className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <div className="relative flex items-center">
            <FolderGit2
              size={14}
              className="pointer-events-none absolute left-3 text-muted-foreground"
            />
            <input
              type="text"
              value={workingDir}
              onChange={(e) => setWorkingDir(e.target.value)}
              placeholder="工作目录 working_dir（可选，例如 /Users/z.ai/Desktop/workspace/...）"
              className="h-9 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-3">
          <textarea
            ref={promptInputRef}
            rows={3}
            value={initialPrompt}
            onChange={(e) => setInitialPrompt(e.target.value)}
            placeholder="告诉编排助手你想怎么串这套任务（可留空）：例如「先让 codex high 和 agy 并行分析问题，汇总后加一个人类节点让我拍板，通过后再执行修改」…"
            className="w-full resize-y rounded-md border border-border bg-background p-3 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">快捷模板：</span>
            {PRESET_PROMPTS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setInitialPrompt(preset.prompt)}
                className="rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={creating}
              onClick={() => void handleCreate(false)}
            >
              <Plus size={14} className="mr-1" />
              直接建空白模板画布
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={creating}
              onClick={() => void handleCreate(Boolean(initialPrompt.trim()))}
            >
              {creating ? (
                <>
                  <Loader2 size={14} className="mr-1.5 animate-spin" />
                  {initialPrompt.trim()
                    ? `正在用 ${provider.toUpperCase()} 编排任务图…`
                    : '正在创建…'}
                </>
              ) : (
                <>
                  <Sparkles size={14} className="mr-1.5" />
                  {initialPrompt.trim()
                    ? 'AI 自动编排并进入画布'
                    : '创建并进入画布'}
                </>
              )}
            </Button>
          </div>
        </div>
      </section>

      {/* Bottom List: Filter Tabs + Session Cards */}
      <section className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: '全部 Session', count: counts.all },
                { id: 'waiting', label: '待人类决策', count: counts.waiting },
                { id: 'running', label: '执行中', count: counts.running },
                { id: 'draft', label: '待运行', count: counts.draft },
                { id: 'done', label: '已结束', count: counts.done },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilterTab(tab.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors',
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
                <span className="rounded-full bg-background/80 px-1.5 py-0.2 text-[11px]">
                  {tab.count}
                </span>
              </button>
            ))}
          </div>

          <div className="relative w-64">
            <Search
              size={14}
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

        {isLoading ? (
          <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
            <Loader2 size={16} className="mr-2 animate-spin" />
            正在加载任务 Sessions…
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/40 py-16 text-center">
            <p className="text-sm font-medium text-foreground">
              暂无匹配的任务 Session
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              在上方输入任务目标点击「AI 自动编排并进入画布」，即可开启第一个任务 Session
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
            {filteredSessions.map((item) => {
              const meta = sessionStatusMeta(item);
              const summary = summarizeSessionMeta(item);
              const runId = item.latestDAGRun?.dagRunId;
              const targetUrl =
                runId && (meta.kind === 'waiting' || meta.kind === 'running')
                  ? `/dags/${encodeURIComponent(item.fileName)}?run=${encodeURIComponent(runId)}`
                  : `/dags/${encodeURIComponent(item.fileName)}`;

              return (
                <div
                  key={item.fileName}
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
                          {sessionDisplayTitle(item)}
                        </h3>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {item.fileName}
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
                      {summary.queue && (
                        <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
                          <Bot size={11} />
                          队列: {summary.queue}
                        </span>
                      )}
                      {summary.hasArtifacts && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 font-medium text-emerald-600 dark:text-emerald-400">
                          <UserCheck size={11} />
                          含交付产物
                        </span>
                      )}
                      {summary.labels.slice(0, 3).map((lb) => (
                        <span
                          key={lb}
                          className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5"
                        >
                          <Terminal size={11} />
                          {lb}
                        </span>
                      ))}
                      {summary.lastActive && (
                        <span className="text-[11px] text-muted-foreground">
                          最近活跃 {summary.lastActive}
                        </span>
                      )}
                    </div>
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
                        ? '进入画布处理人工节点'
                        : '打开任务画布'}
                      <ArrowRight size={13} />
                    </span>

                    <button
                      type="button"
                      title="删除该 Session"
                      onClick={(e) => void handleDelete(e, item)}
                      onBlur={() => {
                        if (confirmDeleteId === item.fileName) {
                          setConfirmDeleteId(null);
                        }
                      }}
                      className={cn(
                        'rounded px-1.5 py-1 text-[11px] transition-opacity',
                        confirmDeleteId === item.fileName
                          ? 'bg-rose-500 text-white opacity-100'
                          : 'text-muted-foreground opacity-0 hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100'
                      )}
                    >
                      {confirmDeleteId === item.fileName ? (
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
      </section>
    </div>
  );
}
