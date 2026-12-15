// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  Bot,
  Loader2,
  RotateCcw,
  Send,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useSimpleToast } from '@/components/ui/simple-toast';
import {
  clearPlannerHistory,
  EFFORT_LABELS,
  sendPlannerTurn,
  usePlannerState,
} from '@/features/sessions/api';
import { cn } from '@/lib/utils';
import { useWorkspaceRefresh } from '../data';
import { useWorkspaceEditor } from './WorkspaceEditorContext';

const QUICK_CHIPS = [
  {
    label: '+ 插入人类审核节点',
    text: '在当前流程的合适位置（或最后一个 Agent 节点之后）增加一个人类审核节点 (action: human.task)，支持审阅结果并填写修改意见打回前序节点重做。',
  },
  {
    label: '⇄ 改为 Codex + AGY 并行后汇总',
    text: '把分析阶段改成两路并行：一路用 codex (high)，一路用 agy (high)，下游增加一个汇总节点综合两份结果后再进入人类审核节点。',
  },
  {
    label: '+ 末尾增加测试验证脚本',
    text: '在人类审核节点通过之后，追加一个命令节点执行验证脚本。',
  },
];

export function PlannerPanel({
  fileName,
  savedSpec,
}: {
  fileName: string;
  savedSpec?: string;
}): React.ReactElement {
  const { handle, state } = useWorkspaceEditor();
  const refreshDag = useWorkspaceRefresh();
  const { showToast } = useSimpleToast();
  const { data: plannerState, mutate } = usePlannerState(fileName);

  const [provider, setProvider] = useState<'codex' | 'agy'>('codex');
  const [effort, setEffort] = useState('medium');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (
      plannerState?.provider === 'codex' ||
      plannerState?.provider === 'agy'
    ) {
      setProvider(plannerState.provider);
    }
    if (plannerState?.effort) {
      setEffort(plannerState.effort);
    }
  }, [plannerState?.provider, plannerState?.effort]);

  const messages = plannerState?.messages ?? [];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, sending]);

  const handleSend = async (customText?: string) => {
    const text = (customText ?? input).trim();
    if (!text || sending) return;
    if (!customText) setInput('');
    setSending(true);

    try {
      const liveBuffer = handle?.getBuffer()?.trim();
      const currentYaml = liveBuffer || savedSpec || '';
      const resp = await sendPlannerTurn(fileName, {
        message: text,
        provider,
        effort,
        currentYaml,
        autoApply: true,
      });
      await mutate(
        {
          provider,
          effort,
          messages: resp.messages,
        },
        { revalidate: false }
      );
      if (resp.applied && resp.yaml) {
        // Clear any unsaved local draft and reload the newly saved spec onto the canvas.
        if (state?.dirty) {
          handle?.discard();
        }
        await refreshDag();
        showToast('已更新任务编排画布', { variant: 'info' });
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
      if (!customText) setInput(text);
    } finally {
      setSending(false);
    }
  };

  const handleReset = async () => {
    if (sending) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    await clearPlannerHistory(fileName);
    await mutate(
      { provider, effort, messages: [] },
      { revalidate: false }
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-card text-xs">
      {/* Top Engine Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5">
            {(['codex', 'agy'] as const).map((p) => (
              <button
                key={p}
                type="button"
                disabled={sending}
                onClick={() => setProvider(p)}
                className={cn(
                  'rounded px-2 py-0.5 text-[11px] font-medium transition-colors',
                  provider === p
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {p === 'codex' ? 'Codex' : 'AGY'}
              </button>
            ))}
          </div>
          <select
            aria-label="编排推理强度"
            disabled={sending}
            value={effort}
            onChange={(e) => setEffort(e.target.value)}
            className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
          >
            {(['low', 'medium', 'high', 'xhigh'] as const).map((lvl) => (
              <option key={lvl} value={lvl}>
                {EFFORT_LABELS[lvl]}
              </option>
            ))}
          </select>
        </div>

        {messages.length > 0 && (
          <button
            type="button"
            disabled={sending}
            onClick={() => void handleReset()}
            onBlur={() => setConfirmClear(false)}
            title="重置编排对话"
            className={cn(
              'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]',
              confirmClear
                ? 'bg-rose-500 text-white'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            <RotateCcw size={12} />
            {confirmClear ? '确认清空？' : '清空对话'}
          </button>
        )}
      </div>

      {/* Message Stream */}
      <div
        ref={scrollRef}
        className="flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {messages.length === 0 ? (
          <div className="space-y-3 rounded-lg border border-dashed border-border bg-muted/20 p-3">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <Sparkles size={14} className="text-primary" />
              <span>让 Agent 帮你编排与调整任务图</span>
            </div>
            <p className="leading-relaxed text-muted-foreground">
              直接用中文描述节点拓扑、每个节点用哪个 Harness（
              <code className="rounded bg-muted px-1">codex</code> /{' '}
              <code className="rounded bg-muted px-1">agy</code>
              ）、什么模型强度（
              <code className="rounded bg-muted px-1">high</code> /{' '}
              <code className="rounded bg-muted px-1">xhigh</code>
              ），以及在哪里插入人类审核节点。生成后你也可以直接点击左侧画布节点微调细节。
            </p>
            <div className="flex flex-col gap-1.5 pt-1">
              {QUICK_CHIPS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  disabled={sending}
                  onClick={() => void handleSend(chip.text)}
                  className="rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-[11px] text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            return (
              <div
                key={`${msg.timestamp}-${idx}`}
                className={cn(
                  'flex flex-col gap-1 rounded-lg p-2.5',
                  isUser
                    ? 'ml-4 bg-primary/10 text-foreground'
                    : 'mr-2 border border-border bg-muted/30 text-foreground'
                )}
              >
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1 font-medium">
                    {isUser ? (
                      <>
                        <UserCheck size={11} />你
                      </>
                    ) : (
                      <>
                        <Bot size={11} className="text-primary" />
                        编排助手 ({(msg.provider || provider).toUpperCase()})
                      </>
                    )}
                  </span>
                  {!isUser && msg.yaml && (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.2 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                      已同步到画布
                    </span>
                  )}
                </div>
                <div className="whitespace-pre-wrap leading-relaxed">
                  {msg.content}
                </div>
              </div>
            );
          })
        )}

        {sending && (
          <div className="mr-2 flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-2.5 text-muted-foreground">
            <Loader2 size={13} className="animate-spin text-primary" />
            <span>
              正在调用 {provider.toUpperCase()} ({effort}) 生成并校验节点图…
            </span>
          </div>
        )}
      </div>

      {/* Bottom Input */}
      <div className="border-t border-border p-2.5">
        {messages.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1">
            {QUICK_CHIPS.map((chip) => (
              <button
                key={chip.label}
                type="button"
                disabled={sending}
                onClick={() => void handleSend(chip.text)}
                className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
              >
                {chip.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <textarea
            rows={3}
            disabled={sending}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                (e.metaKey || e.ctrlKey) &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="输入编排修改指令（⌘+Enter 发送），例如：把第二个节点换成 agy high，后面加一个人类拍板节点…"
            className="w-full resize-none rounded-md border border-border bg-background p-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-muted-foreground">
              也可以直接点击画布上的「+」或节点卡片手动精调
            </span>
            <Button
              type="button"
              size="sm"
              disabled={sending || !input.trim()}
              onClick={() => void handleSend()}
              className="h-7 px-3 text-xs"
            >
              {sending ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <>
                  <Send size={12} className="mr-1" />
                  发送编排
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
