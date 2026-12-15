// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  Activity,
  Bot,
  Copy,
  Loader2,
  RefreshCw,
  SquareTerminal,
  Wrench,
  X,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useSimpleToast } from '@/components/ui/simple-toast';
import { useConfig } from '@/contexts/ConfigContext';
import { useResolvedTheme } from '@/contexts/UserPreference';
import { cn } from '@/lib/utils';
import {
  base64ToBytes,
  binaryStringToBase64,
  stringToBase64,
} from '@/pages/terminal/encoding';
import {
  buildResumeShellCommand,
  resolveApiURL,
  useCLITranscript,
} from './api';

interface PTYMessage {
  type: 'input' | 'output' | 'resize' | 'close' | 'error';
  data?: string;
  cols?: number;
  rows?: number;
}

export interface AgentResumeModalProps {
  nodeName: string;
  harness: string;
  cliSessionId: string;
  workingDir?: string;
  isRunning?: boolean;
  onClose: () => void;
}

export function AgentResumeModal({
  nodeName,
  harness,
  cliSessionId,
  workingDir,
  isRunning = false,
  onClose,
}: AgentResumeModalProps): React.ReactElement {
  const config = useConfig();
  const theme = useResolvedTheme();
  const { showToast } = useSimpleToast();

  // Default to Live Transcript Stream (conflict-free real-time step tailing!),
  // with instant switch to Interactive PTY Terminal when desired.
  const [tab, setTab] = useState<'live' | 'pty'>('live');
  const { data: transcriptData, isLoading: transcriptLoading } =
    useCLITranscript(harness, cliSessionId, tab === 'live');
  const scrollBottomRef = useRef<HTMLDivElement | null>(null);
  const lastEntryCountRef = useRef(0);

  const entries = transcriptData?.entries ?? [];
  useEffect(() => {
    if (tab === 'live' && entries.length !== lastEntryCountRef.current) {
      lastEntryCountRef.current = entries.length;
      scrollBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [tab, entries.length]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<
    'connecting' | 'connected' | 'disconnected'
  >('connecting');
  const [reloadNonce, setReloadNonce] = useState(0);

  const resumeCmd = buildResumeShellCommand(harness, cliSessionId, workingDir);

  useEffect(() => {
    if (tab !== 'pty') return;
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Menlo, Monaco, "SF Mono", "Courier New", monospace',
      theme: {
        background: theme === 'dark' ? '#0b0d12' : '#0f172a',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
        selectionBackground: '#334155',
      },
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(el);
    setTimeout(() => {
      try {
        fitAddon.fit();
        term.focus();
      } catch {
        // Ignore transient layout before paint
      }
    }, 40);

    const apiURL = resolveApiURL(config?.apiURL);
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsURL = new URL(
      `${apiURL}/sessionflow/pty`,
      `${proto}//${window.location.host}`
    );
    wsURL.searchParams.set('harness', harness || 'codex');
    wsURL.searchParams.set('sessionId', cliSessionId);
    if (workingDir?.trim()) {
      wsURL.searchParams.set('cwd', workingDir.trim());
    }

    setStatus('connecting');
    const ws = new WebSocket(wsURL.toString());

    ws.onopen = () => {
      setStatus('connected');
      setTimeout(() => {
        try {
          fitAddon.fit();
          ws.send(
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            })
          );
          term.focus();
        } catch {
          // Ignore
        }
      }, 80);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as PTYMessage;
        if (msg.type === 'output' && msg.data) {
          term.write(base64ToBytes(msg.data));
        } else if (msg.type === 'error' && msg.data) {
          term.write(`\r\n\x1b[31m${msg.data}\x1b[0m\r\n`);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onerror = () => setStatus('disconnected');
    ws.onclose = () => setStatus('disconnected');

    const dataDisp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data: stringToBase64(data) }));
      }
    });

    const binDisp = term.onBinary((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({ type: 'input', data: binaryStringToBase64(data) })
        );
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            })
          );
        }
      } catch {
        // Ignore
      }
    });
    resizeObserver.observe(el);

    return () => {
      resizeObserver.disconnect();
      dataDisp.dispose();
      binDisp.dispose();
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        try {
          ws.send(JSON.stringify({ type: 'close' }));
        } catch {
          // Ignore
        }
        ws.close(1000, 'closed');
      }
      term.dispose();
    };
  }, [
    tab,
    config?.apiURL,
    harness,
    cliSessionId,
    workingDir,
    theme,
    reloadNonce,
  ]);

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(resumeCmd);
      showToast('已复制终端 Resume 命令，等该轮结束可在任意终端重进交互', {
        variant: 'info',
      });
    } catch {
      showToast(resumeCmd, { variant: 'info' });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 md:p-6">
      <div className="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold text-foreground">
              {nodeName}
            </span>
            <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-primary">
              {harness || 'codex'}
            </span>
            <span className="hidden truncate font-mono text-[11px] text-muted-foreground md:inline">
              {cliSessionId}
            </span>

            {/* Mode Switcher: Live Transcript Stream vs Interactive PTY */}
            <div className="ml-1 inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
              <button
                type="button"
                onClick={() => setTab('live')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  tab === 'live'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <Activity size={12} className="text-emerald-500" />
                实时动作追踪
                {isRunning && (
                  <Loader2 size={11} className="animate-spin text-blue-500" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setTab('pty')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  tab === 'pty'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <SquareTerminal size={12} />
                交互终端 (TUI)
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopyCommand()}
              title={resumeCmd}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-muted"
            >
              <Copy size={12} />
              复制 Resume 命令
            </button>
            {tab === 'pty' && (
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                title="重新连接交互终端"
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-muted"
              >
                <RefreshCw size={12} />
                重连
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title="关闭窗口（不影响后台正在运行的节点）"
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80"
            >
              <X size={13} />
              关闭
            </button>
          </div>
        </div>

        {/* Body */}
        {tab === 'live' ? (
          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto bg-background p-4 text-xs">
            {isRunning && (
              <div className="flex items-center justify-between rounded-lg border border-blue-500/30 bg-blue-500/8 px-3 py-2 text-[11px] text-blue-700 dark:text-blue-300">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Loader2 size={13} className="animate-spin" />
                  正在实时追踪会话磁盘日志（每 1.2 秒自动同步最新工具调用与回复，无多进程冲突）
                </span>
              </div>
            )}

            {transcriptLoading && entries.length === 0 ? (
              <div className="flex items-center justify-center py-16 text-muted-foreground">
                <Loader2 size={15} className="mr-2 animate-spin" />
                正在读取会话轨迹…
              </div>
            ) : entries.length === 0 ? (
              <div className="py-16 text-center text-muted-foreground">
                暂未读取到会话记录（刚启动时可能需等待数秒落盘）
              </div>
            ) : (
              entries.map((ent, idx) => {
                const isUser = ent.kind === 'user';
                const isToolCall = ent.kind === 'tool_call';
                const isToolResult = ent.kind === 'tool_result';
                const isThought = ent.kind === 'thought';

                return (
                  <div
                    key={`${ent.index}-${idx}`}
                    className={cn(
                      'rounded-lg border p-3',
                      isUser
                        ? 'border-primary/30 bg-primary/5'
                        : isToolResult
                          ? 'border-border/70 bg-muted/30 font-mono text-[11px]'
                          : isToolCall
                            ? 'border-amber-500/25 bg-amber-500/5'
                            : 'border-border bg-card'
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                        {isToolCall || isToolResult ? (
                          <Wrench size={11} className="text-amber-500" />
                        ) : (
                          <Bot size={12} className="text-primary" />
                        )}
                        {ent.title || ent.kind}
                        <span className="font-mono text-[10px] font-normal text-muted-foreground">
                          #{ent.index}
                        </span>
                      </span>
                      {ent.timestamp && (
                        <span className="font-mono text-[10px]">
                          {new Date(ent.timestamp).toLocaleTimeString('zh-CN')}
                        </span>
                      )}
                    </div>

                    {ent.tools && ent.tools.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {ent.tools.map((t, ti) => (
                          <code
                            key={ti}
                            className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-800 dark:text-amber-300"
                          >
                            {t}
                          </code>
                        ))}
                      </div>
                    )}

                    {ent.text && (
                      <pre
                        className={cn(
                          'mt-1.5 max-h-80 overflow-y-auto whitespace-pre-wrap leading-relaxed',
                          isToolResult
                            ? 'font-mono text-[11px] text-muted-foreground'
                            : isThought
                              ? 'font-sans italic text-muted-foreground'
                              : 'font-sans text-xs text-foreground'
                        )}
                      >
                        {ent.text}
                      </pre>
                    )}
                  </div>
                );
              })
            )}
            <div ref={scrollBottomRef} />
          </div>
        ) : (
          <div className="relative min-h-[420px] flex-1 bg-[#0b0d12]">
            {isRunning && harness === 'agy' && (
              <div className="relative z-10 border-b border-amber-500/30 bg-amber-950/90 px-3 py-1.5 text-[11px] text-amber-200">
                提示：AGY 后台正在执行中时，`agy -r` TUI 只显示打开瞬间的快照（且会提示 Conversation already open）；运行中建议切到左上方「实时动作追踪」看实时跳字，等停在人类节点后再在这里交互。
              </div>
            )}
            <div
              ref={containerRef}
              className={cn(
                'absolute inset-x-2 bottom-2 overflow-hidden',
                isRunning && harness === 'agy' ? 'top-9' : 'top-2'
              )}
            />
          </div>
        )}
      </div>
    </div>
  );
}
