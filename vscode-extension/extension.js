// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

const vscode = require('vscode');

/** @type {vscode.WebviewPanel | undefined} */
let activePanel;

function getServerBaseUrl() {
  const cfg = vscode.workspace.getConfiguration('daguWorkspace');
  const raw = (cfg.get('serverUrl') || 'http://127.0.0.1:8080').trim();
  return raw.replace(/\/+$/, '');
}

function getWorkspacePath() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return '';
}

function buildTargetUrl(subPath) {
  const base = getServerBaseUrl();
  const cleanSub = subPath && subPath.startsWith('/') ? subPath : '/';
  const url = new URL(base + cleanSub);
  const cwd = getWorkspacePath();
  if (cwd && cleanSub === '/' && !url.searchParams.has('cwd')) {
    url.searchParams.set('cwd', cwd);
  }
  return url.toString();
}

function buildHtml(targetUrl, nonce) {
  const origin = new URL(targetUrl).origin;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; frame-src ${origin} http://127.0.0.1:* http://localhost:*; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background);
    }
    .bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 28px;
      padding: 0 10px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      background: var(--vscode-editorWidget-background);
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      box-sizing: border-box;
    }
    .actions {
      display: flex;
      gap: 6px;
    }
    button {
      cursor: pointer;
      border: 1px solid var(--vscode-button-border, rgba(128,128,128,0.3));
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border-radius: 4px;
      padding: 2px 8px;
      font-size: 11px;
    }
    button:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    iframe {
      border: 0;
      width: 100%;
      height: calc(100% - 28px);
      display: block;
      background: #fff;
    }
  </style>
</head>
<body>
  <div class="bar">
    <span>任务工作台 · ${origin}</span>
    <div class="actions">
      <button id="homeBtn" type="button">返回多 Session 首页</button>
      <button id="reloadBtn" type="button">刷新画布</button>
      <button id="extBtn" type="button">浏览器打开</button>
    </div>
  </div>
  <iframe
    id="canvasFrame"
    src="${targetUrl}"
    allow="clipboard-read; clipboard-write"
    sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
  ></iframe>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const frame = document.getElementById('canvasFrame');
    document.getElementById('homeBtn').addEventListener('click', () => {
      frame.src = ${JSON.stringify(targetUrl)};
    });
    document.getElementById('reloadBtn').addEventListener('click', () => {
      frame.src = frame.src;
    });
    document.getElementById('extBtn').addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'openExternal', url: frame.src });
    });
  </script>
</body>
</html>`;
}

function openWorkspacePanel(column, subPath) {
  const targetUrl = buildTargetUrl(subPath || '/');
  const parsedPort = Number(new URL(targetUrl).port) || 8080;

  if (activePanel) {
    activePanel.reveal(column || activePanel.viewColumn);
    if (subPath) {
      const nonce = String(Date.now());
      activePanel.webview.html = buildHtml(targetUrl, nonce);
    }
    return;
  }

  activePanel = vscode.window.createWebviewPanel(
    'daguWorkspace.canvas',
    '任务工作台 (Dagu)',
    column || vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      portMapping: [
        { webviewPort: parsedPort, extensionHostPort: parsedPort },
      ],
    }
  );

  const render = (url) => {
    if (!activePanel) return;
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activePanel.webview.html = buildHtml(url, nonce);
  };

  render(targetUrl);

  activePanel.webview.onDidReceiveMessage((msg) => {
    if (msg && msg.type === 'openExternal' && typeof msg.url === 'string') {
      vscode.env.openExternal(vscode.Uri.parse(msg.url));
    }
  });

  activePanel.onDidDispose(() => {
    activePanel = undefined;
  });
}

function activate(context) {
  const statusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusItem.text = '$(git-merge) 任务工作台';
  statusItem.tooltip = '在 VS Code 内打开多 Session AI 任务编排画布 (⌘⌥D)';
  statusItem.command = 'daguWorkspace.open';
  statusItem.show();

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('daguWorkspace.open', (subPath) => {
      openWorkspacePanel(
        vscode.ViewColumn.Active,
        typeof subPath === 'string' ? subPath : '/'
      );
    }),
    vscode.commands.registerCommand('daguWorkspace.openBeside', () => {
      openWorkspacePanel(vscode.ViewColumn.Beside, '/');
    }),
    vscode.commands.registerCommand('daguWorkspace.reload', () => {
      if (activePanel) {
        const targetUrl = buildTargetUrl('/');
        activePanel.webview.html = buildHtml(targetUrl, String(Date.now()));
      } else {
        openWorkspacePanel(vscode.ViewColumn.Active, '/');
      }
    }),
    vscode.window.registerUriHandler({
      handleUri(uri) {
        const sub = uri.query
          ? `${uri.path || '/'}?${uri.query}`
          : uri.path || '/';
        const normalized =
          sub === '/open' || sub.startsWith('/open?')
            ? sub.replace(/^\/open/, '/')
            : sub;
        openWorkspacePanel(vscode.ViewColumn.Active, normalized);
      },
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
