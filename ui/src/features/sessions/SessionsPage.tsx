// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  ArrowRight,
  CopyPlus,
  Edit3,
  FolderGit2,
  GitBranch,
  Layers,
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
  createSessionTemplate,
  deleteSessionFlow,
  deleteSessionTemplate,
  type SessionSummary,
  type TemplateSummary,
  useSessionFlowList,
  useSessionTemplates,
} from '@/features/sessionflow/api';
import { cn } from '@/lib/utils';
import {
  sessionFlowStatusMeta,
  SessionStatusIcon,
} from './SessionSidebarList';

type PageView = 'sessions' | 'templates';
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
  const {
    data: tplData,
    isLoading: tplLoading,
    mutate: mutateTemplates,
  } = useSessionTemplates();

  const [pageView, setPageView] = useState<PageView>(
    searchParams.get('tab') === 'templates' ? 'templates' : 'sessions'
  );
  const [showNewForm, setShowNewForm] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [title, setTitle] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [creating, setCreating] = useState(false);
  const [creatingBlankTpl, setCreatingBlankTpl] = useState(false);
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [keyword, setKeyword] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmDeleteTplId, setConfirmDeleteTplId] = useState<string | null>(
    null
  );
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    appBar.setTitle(
      pageView === 'templates'
        ? 'Session 模板库'
        : '任务工作台 (Sessions)'
    );
  }, [appBar, pageView]);

  useEffect(() => {
    const tabParam = searchParams.get('tab');
    if (tabParam === 'templates') {
      setPageView('templates');
    } else if (tabParam === 'sessions') {
      setPageView('sessions');
    }

    if (searchParams.get('new') === '1') {
      setPageView('sessions');
      setShowNewForm(true);
      const tpl = searchParams.get('tpl') ?? '';
      if (tpl) setSelectedTemplateId(tpl);
      setTimeout(() => titleInputRef.current?.focus(), 0);
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      next.delete('tpl');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const switchView = (v: PageView) => {
    setPageView(v);
    const next = new URLSearchParams(searchParams);
    if (v === 'templates') {
      next.set('tab', 'templates');
    } else {
      next.delete('tab');
    }
    setSearchParams(next, { replace: true });
  };

  const sessions = data?.sessions ?? [];
  const sessionsDir = data?.sessionsDir || '~/.dagu/sessions';
  const templates = tplData?.templates ?? [];
  const templatesDir = tplData?.templatesDir || '~/.dagu/templates';

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? null,
    [templates, selectedTemplateId]
  );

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

  const filteredTemplates = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return templates;
    return templates.filter(
      (t) =>
        (t.title || '').toLowerCase().includes(kw) ||
        (t.description || '').toLowerCase().includes(kw) ||
        t.id.toLowerCase().includes(kw)
    );
  }, [templates, keyword]);

  const handleCreateSession = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const resp = await createSessionFlow({
        title: title.trim() || undefined,
        workingDir: workingDir.trim() || undefined,
        templateId: selectedTemplateId || undefined,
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

  const handleUseTemplateToCreate = (tpl: TemplateSummary) => {
    switchView('sessions');
    setSelectedTemplateId(tpl.id);
    setShowNewForm(true);
    setTimeout(() => titleInputRef.current?.focus(), 0);
  };

  const handleCreateBlankTemplate = async () => {
    if (creatingBlankTpl) return;
    setCreatingBlankTpl(true);
    try {
      const created = await createSessionTemplate({
        title: '自定义任务流模板',
      });
      await mutateTemplates();
      navigate(`/templates/${encodeURIComponent(created.graph.id)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setCreatingBlankTpl(false);
    }
  };

  const handleQuickSaveSessionAsTemplate = async (
    e: React.MouseEvent,
    item: SessionSummary
  ) => {
    e.stopPropagation();
    try {
      const created = await createSessionTemplate({
        title: item.title,
        description: item.description,
        sourceSessionId: item.id,
      });
      await mutateTemplates();
      showToast(`已存为模板「${created.graph.title}」`, { variant: 'info' });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    }
  };

  const handleDeleteSession = async (
    e: React.MouseEvent,
    item: SessionSummary
  ) => {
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

  const handleDeleteTemplate = async (
    e: React.MouseEvent,
    tpl: TemplateSummary
  ) => {
    e.stopPropagation();
    if (confirmDeleteTplId !== tpl.id) {
      setConfirmDeleteTplId(tpl.id);
      return;
    }
    setConfirmDeleteTplId(null);
    try {
      await deleteSessionTemplate(tpl.id);
      if (selectedTemplateId === tpl.id) setSelectedTemplateId('');
      await mutateTemplates();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除模板失败', {
        variant: 'info',
      });
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 overflow-y-auto px-6 py-5">
      {/* Top Header + View Switcher (Sessions vs Templates) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg border border-border bg-card p-0.5">
              <button
                type="button"
                onClick={() => switchView('sessions')}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition-colors',
                  pageView === 'sessions'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                任务 Sessions ({sessions.length})
              </button>
              <button
                type="button"
                onClick={() => switchView('templates')}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition-colors',
                  pageView === 'templates'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <Layers size={13} />
                Session 模板库 ({templates.length})
              </button>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            {pageView === 'sessions' ? (
              <>
                本地写入{' '}
                <code className="rounded bg-muted px-1">{sessionsDir}</code>{' '}
                实时同步；可基于模板一键新建任务，进入画布直接拖入预制节点、改 Codex / AGY 模型强度与连多路循环边
              </>
            ) : (
              <>
                保存在{' '}
                <code className="rounded bg-muted px-1">{templatesDir}</code>
                ；可直接在画布里可视化编辑模板节点与循环拓扑，或一键用模板启动新任务 Session
              </>
            )}
          </p>
        </div>

        {pageView === 'sessions' ? (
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
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={creatingBlankTpl}
            onClick={() => void handleCreateBlankTemplate()}
          >
            {creatingBlankTpl ? (
              <Loader2 size={14} className="mr-1 animate-spin" />
            ) : (
              <Plus size={14} className="mr-1" />
            )}
            新建空白模板
          </Button>
        )}
      </div>

      {/* Create New Session Panel (with Template Selector!) */}
      {pageView === 'sessions' && showNewForm && (
        <form
          onSubmit={(e) => void handleCreateSession(e)}
          className="space-y-3 rounded-xl border border-border bg-card p-3.5 shadow-xs"
        >
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">
                选择起点（空白画布或 Session 模板）
              </span>
              <button
                type="button"
                onClick={() => switchView('templates')}
                className="text-[11px] text-primary hover:underline"
              >
                管理模板库 →
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <button
                type="button"
                onClick={() => setSelectedTemplateId('')}
                className={cn(
                  'flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors',
                  selectedTemplateId === ''
                    ? 'border-primary bg-primary/10 ring-1 ring-primary/30'
                    : 'border-border bg-background hover:border-primary/40'
                )}
              >
                <div className="text-xs font-semibold text-foreground">
                  空白 Session
                </div>
                <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                  从精简起点开始，自由拖入预制节点编排
                </div>
              </button>

              {templates.map((tpl) => {
                const active = selectedTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => setSelectedTemplateId(tpl.id)}
                    className={cn(
                      'flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors',
                      active
                        ? 'border-primary bg-primary/10 ring-1 ring-primary/30'
                        : 'border-border bg-background hover:border-primary/40'
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-1">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {tpl.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.2 text-[10px] text-muted-foreground">
                        {tpl.nodeCount}节点
                      </span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                      {tpl.description ||
                        `${tpl.edgeCount} 连线 · ${tpl.loopCount} 循环边`}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input
              ref={titleInputRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                selectedTemplate
                  ? `Session 标题（留空默认用「${selectedTemplate.title}」）`
                  : 'Session 标题（例如：MUSA 算子延迟排查）'
              }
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
              ) : selectedTemplate ? (
                '按所选模板创建并打开'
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
          </div>
        </form>
      )}

      {/* Filter Bar + Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {pageView === 'sessions' ? (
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
        ) : (
          <div className="text-xs text-muted-foreground">
            也可在任意任务画布右上角点击「存为模板」沉淀常用工作流
          </div>
        )}

        <div className="relative w-60">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder={
              pageView === 'sessions'
                ? '搜索 Session 标题或 ID…'
                : '搜索模板名称或说明…'
            }
            className="h-8 w-full rounded-md border border-border bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      {/* Content Grid */}
      {pageView === 'sessions' ? (
        isLoading ? (
          <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
            <Loader2 size={16} className="mr-2 animate-spin" />
            正在加载任务 Sessions…
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/40 py-16 text-center">
            <p className="text-sm font-medium text-foreground">
              暂无任务 Session
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              点右上角「新建任务 Session」可直接从 Session 模板库一键创建，或在本地写入{' '}
              <code className="rounded bg-muted px-1">{sessionsDir}</code>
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

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        title="存为 Session 模板"
                        onClick={(e) =>
                          void handleQuickSaveSessionAsTemplate(e, item)
                        }
                        className="rounded px-1.5 py-1 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
                      >
                        <CopyPlus size={13} />
                      </button>
                      <button
                        type="button"
                        title="删除该 Session"
                        onClick={(e) => void handleDeleteSession(e, item)}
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
                </div>
              );
            })}
          </div>
        )
      ) : tplLoading ? (
        <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
          <Loader2 size={16} className="mr-2 animate-spin" />
          正在加载 Session 模板库…
        </div>
      ) : filteredTemplates.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/40 py-16 text-center">
          <p className="text-sm font-medium text-foreground">
            暂无 Session 模板
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            点右上角「新建空白模板」，或在任意任务 Session 画布顶栏点击「存为模板」
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {filteredTemplates.map((tpl) => {
            const editUrl = `/templates/${encodeURIComponent(tpl.id)}`;
            return (
              <div
                key={tpl.id}
                onClick={() => navigate(editUrl)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') navigate(editUrl);
                }}
                className="group flex cursor-pointer flex-col justify-between rounded-xl border border-border bg-card p-4 transition-all hover:border-violet-500/50 hover:shadow-sm"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate text-sm font-semibold text-foreground group-hover:text-primary">
                        {tpl.title?.trim() || tpl.id}
                      </h3>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {tpl.id}.yaml
                      </p>
                    </div>
                    <span className="shrink-0 rounded-full border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                      模板
                    </span>
                  </div>

                  {tpl.description && (
                    <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {tpl.description}
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                      <GitBranch size={11} />
                      {tpl.nodeCount} 节点 · {tpl.edgeCount} 连线
                    </span>
                    {tpl.loopCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded bg-violet-500/10 px-1.5 py-0.5 font-medium text-violet-600 dark:text-violet-400">
                        <RefreshCw size={10} />
                        {tpl.loopCount} 循环边
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleUseTemplateToCreate(tpl);
                      }}
                      className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                    >
                      <Plus size={12} />
                      用此模板新建
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(editUrl);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                    >
                      <Edit3 size={11} />
                      编辑画布
                    </button>
                  </div>

                  <button
                    type="button"
                    title="删除该模板"
                    onClick={(e) => void handleDeleteTemplate(e, tpl)}
                    onBlur={() => {
                      if (confirmDeleteTplId === tpl.id) {
                        setConfirmDeleteTplId(null);
                      }
                    }}
                    className={cn(
                      'rounded px-1.5 py-1 text-[11px] transition-opacity',
                      confirmDeleteTplId === tpl.id
                        ? 'bg-rose-500 text-white opacity-100'
                        : 'text-muted-foreground opacity-0 hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100'
                    )}
                  >
                    {confirmDeleteTplId === tpl.id ? (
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
