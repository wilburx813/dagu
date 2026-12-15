// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Copy, Loader2, RefreshCw, SquareTerminal, X } from 'lucide-react';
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
import { buildResumeShellCommand, resolveApiURL } from './api';

interface PTYMessage {
  type: 'input' | 'output' | 'resize' | 'close' | 'error';
  data?: string;
  cols?: number;
  rows?: number;
}

export interface AgentResumeModalProps {
  flowSessionId?: string;
  nodeId: string;
  nodeName: string;
  harness: string;
  cliSessionId?: string;
  tmuxSession?: string;
  workingDir?: string;
  isRunning?: boolean;
  onClose: () => void;
}

export function AgentResumeModal({
  flowSessionId,
  nodeId,
  nodeName,
  harness,
  cliSessionId,
  tmuxSession,
  workingDir,
  isRunning = false,
  onClose,
}: AgentResumeModalProps): React.ReactElement {
  const config = useConfig();
  const theme = useResolvedTheme();
  const { showToast } = useSimpleToast();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<
    'connecting' | 'connected' | 'disconnected'
  >('connecting');
  const [reloadNonce, setReloadNonce] = useState(0);

  const resumeCmd = buildResumeShellCommand(harness, {
    cliSessionId,
    tmuxSession,
    workingDir,
  });

  useEffect(() => {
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
    if (flowSessionId) {
      wsURL.searchParams.set('flowSessionId', flowSessionId);
    }
    wsURL.searchParams.set('nodeId', nodeId);
    if (tmuxSession) {
      wsURL.searchParams.set('tmuxSession', tmuxSession);
    }
    if (cliSessionId) {
      wsURL.searchParams.set('sessionId', cliSessionId);
    }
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
    config?.apiURL,
    flowSessionId,
    nodeId,
    harness,
    cliSessionId,
    tmuxSession,
    workingDir,
    theme,
    reloadNonce,
  ]);

  const handleCopyCommand = async () => {
    if (!resumeCmd) return;
    try {
      await navigator.clipboard.writeText(resumeCmd);
      showToast('已复制终端直连命令，可在任意 VS Code 终端粘贴进入同一画面', {
        variant: 'info',
      });
    } catch {
      showToast(resumeCmd, { variant: 'info' });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 md:p-5">
      <div className="flex h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        {/* Clean Native Terminal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <SquareTerminal size={15} className="shrink-0 text-primary" />
            <span className="truncate text-sm font-semibold text-foreground">
              {nodeName}
            </span>
            <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-primary">
              {harness || 'codex'}
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
                status === 'connected'
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  : status === 'connecting'
                    ? 'bg-blue-500/15 text-blue-600 dark:text-blue-400'
                    : 'bg-muted text-muted-foreground'
              )}
            >
              {isRunning && status === 'connected' ? (
                <>
                  <Loader2 size={10} className="animate-spin" />
                  运行中 · 实时 TUI
                </>
              ) : status === 'connected' ? (
                '已直连 TUI'
              ) : status === 'connecting' ? (
                '正在连接…'
              ) : (
                '连接已断开'
              )}
            </span>
            {cliSessionId && (
              <span className="hidden truncate font-mono text-[11px] text-muted-foreground lg:inline">
                {cliSessionId}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {resumeCmd && (
              <button
                type="button"
                onClick={() => void handleCopyCommand()}
                title={resumeCmd}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-muted"
              >
                <Copy size={12} />
                复制终端命令
              </button>
            )}
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="重新附着终端画面"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-muted"
            >
              <RefreshCw size={12} />
              重连
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭窗口仅断开画面，后台终端与节点继续保持运行"
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80"
            >
              <X size={13} />
              关闭
            </button>
          </div>
        </div>

        {/* Full-bleed xterm.js TUI attached directly to tmux */}
        <div className="relative min-h-[460px] flex-1 bg-[#0b0d12]">
          <div
            ref={containerRef}
            className="absolute inset-2 overflow-hidden"
          />
        </div>
      </div>
    </div>
  );
}
