// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { useEffect } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { useConfig } from '@/contexts/ConfigContext';

declare function getConfig(): { apiURL: string };

export function resolveApiURL(fromHook?: string): string {
  if (fromHook) return fromHook;
  if (typeof getConfig === 'function') {
    return getConfig().apiURL;
  }
  return '/api/v1';
}

export type NodeKind = 'agent' | 'human';
export type RunStatus =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'succeeded'
  | 'failed'
  | 'stopped';

export interface ContextNote {
  id: string;
  title: string;
  content: string;
  global?: boolean;
}

export interface NodeSpec {
  id: string;
  name: string;
  kind: NodeKind;
  harness?: 'codex' | 'agy' | string;
  model?: string;
  effort?: string;
  sandbox?: string;
  sessionId?: string;
  prompt?: string;
  contexts?: string[];
  isolateContext?: boolean;
  x?: number;
  y?: number;
}

export interface NodePreset {
  id: string;
  name: string;
  description?: string;
  kind: NodeKind;
  harness?: 'codex' | 'agy' | string;
  model?: string;
  effort?: string;
  prompt?: string;
  isolateContext?: boolean;
}

export interface EdgeSpec {
  id?: string;
  from: string;
  to: string;
  label?: string;
  condition?: string;
  loop?: boolean;
  maxLoops?: number;
}

export interface SessionGraph {
  id: string;
  title: string;
  description?: string;
  workingDir?: string;
  maxSteps?: number;
  contexts?: ContextNote[];
  nodes: NodeSpec[];
  edges: EdgeSpec[];
}

export interface NodeTurnRecord {
  round: number;
  startedAt: string;
  finishedAt?: string;
  triggeredBy?: string[];
  handoffIn?: string;
  output: string;
  log?: string;
  chosenNext?: string[];
  error?: string;
}

export interface NodeRunState {
  nodeId: string;
  status: RunStatus;
  iterations: number;
  cliSessionId?: string;
  tmuxSession?: string;
  latestOutput?: string;
  latestLog?: string;
  latestError?: string;
  pendingFrom?: string[];
  history?: NodeTurnRecord[];
}

export interface RunState {
  runId: string;
  sessionId: string;
  status: RunStatus;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  error?: string;
  totalSteps: number;
  activeNodes: string[];
  waitingNodes: string[];
  nodeStates: Record<string, NodeRunState>;
  edgeCounts: Record<string, number>;
}

export interface SessionSummary {
  id: string;
  title: string;
  description?: string;
  workingDir?: string;
  nodeCount: number;
  edgeCount: number;
  loopCount: number;
  status: RunStatus;
  waitingNodes?: string[];
  activeNodes?: string[];
  updatedAt: string;
}

export interface SessionListResponse {
  sessions: SessionSummary[];
  sessionsDir: string;
}

export interface SessionDetailResponse {
  graph: SessionGraph;
  yaml: string;
  runState?: RunState | null;
  filePath: string;
}

export interface TemplateSummary {
  id: string;
  title: string;
  description?: string;
  nodeCount: number;
  edgeCount: number;
  loopCount: number;
  updatedAt: string;
}

export interface TemplateListResponse {
  templates: TemplateSummary[];
  templatesDir: string;
}

export interface TemplateDetailResponse {
  graph: SessionGraph;
  yaml: string;
  filePath: string;
}

export interface NodePresetListResponse {
  presets: NodePreset[];
  presetsFile: string;
}

export interface LocalFSEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface LocalFSListResponse {
  dir: string;
  parent: string;
  entries: LocalFSEntry[];
}

export interface LocalCLISessionSummary {
  id: string;
  harness: 'codex' | 'agy' | string;
  title: string;
  cwd?: string;
  updatedAt: string;
}

async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      typeof data?.message === 'string' && data.message
        ? data.message
        : `请求失败 (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export function useSessionFlowList() {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<SessionListResponse>(
    ['sessionflow-list', apiURL],
    () => fetchJSON<SessionListResponse>(`${apiURL}/sessionflow/sessions`),
    { revalidateOnFocus: true }
  );
}

export function useSessionFlowDetail(sessionId: string | undefined) {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<SessionDetailResponse>(
    sessionId ? ['sessionflow-detail', apiURL, sessionId] : null,
    () =>
      fetchJSON<SessionDetailResponse>(
        `${apiURL}/sessionflow/sessions/${encodeURIComponent(sessionId!)}`
      ),
    { revalidateOnFocus: true }
  );
}

export function useSessionTemplates() {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<TemplateListResponse>(
    ['sessionflow-templates', apiURL],
    () => fetchJSON<TemplateListResponse>(`${apiURL}/sessionflow/templates`),
    { revalidateOnFocus: true }
  );
}

export function useSessionTemplateDetail(templateId: string | undefined) {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<TemplateDetailResponse>(
    templateId ? ['sessionflow-template-detail', apiURL, templateId] : null,
    () =>
      fetchJSON<TemplateDetailResponse>(
        `${apiURL}/sessionflow/templates/${encodeURIComponent(templateId!)}`
      ),
    { revalidateOnFocus: true }
  );
}

export function useNodePresets() {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<NodePresetListResponse>(
    ['sessionflow-node-presets', apiURL],
    () =>
      fetchJSON<NodePresetListResponse>(`${apiURL}/sessionflow/presets/nodes`),
    { revalidateOnFocus: true }
  );
}

let knownServerBootId: string | null = null;

export function useSessionFlowSSE(
  activeId?: string,
  mode: 'session' | 'template' = 'session'
) {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  const { mutate } = useSWRConfig();

  useEffect(() => {
    const es = new EventSource(`${apiURL}/sessionflow/events`);
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data) as {
          type?: string;
          sessionId?: string;
          bootId?: string;
        };
        if (payload.type === 'hello' && payload.bootId) {
          if (knownServerBootId && knownServerBootId !== payload.bootId) {
            window.location.reload();
            return;
          }
          knownServerBootId = payload.bootId;
          return;
        }
        if (payload.type === 'presets_updated') {
          void mutate(['sessionflow-node-presets', apiURL]);
          return;
        }
        if (payload.type === 'templates_updated') {
          void mutate(['sessionflow-templates', apiURL]);
          if (
            mode === 'template' &&
            activeId &&
            (!payload.sessionId || payload.sessionId === activeId)
          ) {
            void mutate(['sessionflow-template-detail', apiURL, activeId]);
          }
          return;
        }
        void mutate(['sessionflow-list', apiURL]);
        if (
          mode === 'session' &&
          activeId &&
          (!payload.sessionId || payload.sessionId === activeId)
        ) {
          void mutate(['sessionflow-detail', apiURL, activeId]);
        }
      } catch {
        // Ignore malformed ping
      }
    };
    return () => es.close();
  }, [apiURL, activeId, mode, mutate]);
}

export async function createSessionFlow(req: {
  title?: string;
  workingDir?: string;
  templateId?: string;
}): Promise<{ graph: SessionGraph; yaml: string }> {
  const apiURL = resolveApiURL();
  return fetchJSON(`${apiURL}/sessionflow/sessions`, {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

export async function saveSessionFlowGraph(
  id: string,
  graph: SessionGraph
): Promise<SessionDetailResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON(`${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ graph }),
  });
}

export async function saveSessionFlowYAML(
  id: string,
  yaml: string
): Promise<SessionDetailResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON(`${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ yaml }),
  });
}

export async function deleteSessionFlow(id: string): Promise<void> {
  const apiURL = resolveApiURL();
  await fetchJSON(`${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function createSessionTemplate(req: {
  id?: string;
  title?: string;
  description?: string;
  sourceSessionId?: string;
  graph?: SessionGraph;
}): Promise<TemplateDetailResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON(`${apiURL}/sessionflow/templates`, {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

export async function saveSessionTemplateGraph(
  id: string,
  graph: SessionGraph
): Promise<TemplateDetailResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/templates/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ graph }),
    }
  );
}

export async function saveSessionTemplateYAML(
  id: string,
  yaml: string
): Promise<TemplateDetailResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/templates/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ yaml }),
    }
  );
}

export async function deleteSessionTemplate(id: string): Promise<void> {
  const apiURL = resolveApiURL();
  await fetchJSON(`${apiURL}/sessionflow/templates/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function upsertNodePreset(
  preset: Partial<NodePreset> & { name: string; kind: NodeKind }
): Promise<{ preset: NodePreset; presets: NodePreset[] }> {
  const apiURL = resolveApiURL();
  return fetchJSON(`${apiURL}/sessionflow/presets/nodes`, {
    method: 'POST',
    body: JSON.stringify(preset),
  });
}

export async function deleteNodePreset(
  presetId: string
): Promise<{ presets: NodePreset[] }> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/presets/nodes/${encodeURIComponent(presetId)}`,
    {
      method: 'DELETE',
    }
  );
}

export async function listLocalFS(dir?: string): Promise<LocalFSListResponse> {
  const apiURL = resolveApiURL();
  const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return fetchJSON(`${apiURL}/sessionflow/fs-list${qs}`);
}

export function useLocalCLISessions(harness?: string) {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  const h = harness || 'codex';
  return useSWR<{ sessions: LocalCLISessionSummary[] }>(
    ['sessionflow-cli-sessions', apiURL, h],
    () =>
      fetchJSON<{ sessions: LocalCLISessionSummary[] }>(
        `${apiURL}/sessionflow/cli-sessions?harness=${encodeURIComponent(h)}`
      ),
    { revalidateOnFocus: true }
  );
}

export function buildResumeShellCommand(
  harness: string | undefined,
  opts: {
    cliSessionId?: string;
    tmuxSession?: string;
    workingDir?: string;
  }
): string {
  const h = (harness || 'codex').toLowerCase();
  let fallback = '';
  if (opts.cliSessionId) {
    const cliCmd =
      h === 'agy'
        ? `agy --dangerously-skip-permissions -r '${opts.cliSessionId}'`
        : `codex resume --dangerously-bypass-approvals-and-sandbox '${opts.cliSessionId}'`;
    if (opts.workingDir?.trim()) {
      const escapedDir = opts.workingDir.trim().replace(/'/g, `'\\''`);
      fallback = `cd '${escapedDir}' && ${cliCmd}`;
    } else {
      fallback = cliCmd;
    }
  }
  if (opts.tmuxSession) {
    const attachCmd = `tmux -L dagu attach -t '${opts.tmuxSession}'`;
    return fallback ? `${attachCmd} 2>/dev/null || (${fallback})` : attachCmd;
  }
  return fallback;
}

export async function startSessionFlowRun(
  id: string,
  opts?: { fromNodeId?: string; keepState?: boolean }
): Promise<{ runState: RunState }> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}/start`,
    {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }
  );
}

export async function runSingleSessionNode(
  id: string,
  nodeId: string
): Promise<{ runState: RunState }> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}/nodes/${encodeURIComponent(nodeId)}/run`,
    {
      method: 'POST',
    }
  );
}

export async function stopSessionFlowRun(
  id: string
): Promise<{ runState: RunState }> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}/stop`,
    {
      method: 'POST',
    }
  );
}

export async function resetSessionFlowRun(id: string): Promise<void> {
  const apiURL = resolveApiURL();
  await fetchJSON(
    `${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}/reset`,
    {
      method: 'POST',
    }
  );
}

export async function submitSessionHumanDecision(
  id: string,
  nodeId: string,
  req: { input: string; nextNodeIds?: string[]; finish?: boolean }
): Promise<{ runState: RunState }> {
  const apiURL = resolveApiURL();
  return fetchJSON(
    `${apiURL}/sessionflow/sessions/${encodeURIComponent(id)}/human/${encodeURIComponent(nodeId)}`,
    {
      method: 'POST',
      body: JSON.stringify(req),
    }
  );
}
