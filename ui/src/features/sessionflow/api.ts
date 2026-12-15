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

export type NodeKind = 'agent' | 'human' | 'shell';
export type RunStatus =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'succeeded'
  | 'failed'
  | 'stopped';

export interface NodeSpec {
  id: string;
  name: string;
  kind: NodeKind;
  harness?: 'codex' | 'agy' | string;
  model?: string;
  effort?: string;
  sandbox?: string;
  prompt?: string;
  isolateContext?: boolean;
  x?: number;
  y?: number;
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
  workingDir?: string;
  maxSteps?: number;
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

export function useSessionFlowSSE(activeSessionId?: string) {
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
        };
        void mutate(['sessionflow-list', apiURL]);
        if (
          activeSessionId &&
          (!payload.sessionId || payload.sessionId === activeSessionId)
        ) {
          void mutate(['sessionflow-detail', apiURL, activeSessionId]);
        }
      } catch {
        // Ignore malformed ping
      }
    };
    return () => es.close();
  }, [apiURL, activeSessionId, mutate]);
}

export async function createSessionFlow(req: {
  title?: string;
  workingDir?: string;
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
