// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Copy, RefreshCw, SquareTerminal, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useSimpleToast } from '@/components/ui/simple-toast';
import { useConfig } from '@/contexts/ConfigContext';
import { useResolvedTheme } from '@/contexts/UserPreference';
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
  nodeName: string;
  harness: string;
  cliSessionId: string;
  workingDir?: string;
  onClose: () => void;
}

export function AgentResumeModal({
  nodeName,
  harness,
  cliSessionId,
  workingDir,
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

  const resumeCmd = buildResumeShellCommand(harness, cliSessionId, workingDir);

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
    }, 30);

    const apiURL = resolveApiURL(config?.apiURL);
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsURL = new URL(`${apiURL}/sessionflow/pty`, `${proto}//${window.location.host}`);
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
          // Ignore if already closed
        }
      }, 60);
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

    ws.onerror = () => {
      setStatus('disconnected');
    };

    ws.onclose = () => {
      setStatus('disconnected');
    };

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
        // Ignore resize race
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
  }, [config?.apiURL, harness, cliSessionId, workingDir, theme, reloadNonce]);

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(resumeCmd);
      showToast('已复制终端 Resume 命令，可直接贴到 VS Code 终端打开', {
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
            <SquareTerminal size={16} className="shrink-0 text-primary" />
            <span className="truncate text-sm font-semibold text-foreground">
              {nodeName}
            </span>
            <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-primary">
              {harness || 'codex'}
            </span>
            <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">
              {cliSessionId}
            </span>
            <span
              className={
                status === 'connected'
                  ? 'rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400'
                  : status === 'connecting'
                    ? 'rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400'
                    : 'rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground'
              }
            >
              {status === 'connected'
                ? '已接入会话'
                : status === 'connecting'
                  ? '正在连接…'
                  : '终端已退出'}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopyCommand()}
              title={resumeCmd}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-muted"
            >
              <Copy size={12} />
              复制 VS Code 终端命令
            </button>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="重新连接交互终端"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-muted"
            >
              <RefreshCw size={12} />
              重连
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭观察窗口（不影响后台正在运行的节点）"
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/80"
            >
              <X size={13} />
              关闭
            </button>
          </div>
        </div>

        {/* Terminal Viewport */}
        <div className="min-h-0 flex-1 bg-[#0b0d12] p-2">
          <div ref={containerRef} className="h-full w-full overflow-hidden" />
        </div>
      </div>
    </div>
  );
}
