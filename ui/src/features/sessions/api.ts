// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import useSWR from 'swr';
import { useConfig } from '@/contexts/ConfigContext';

declare function getConfig(): { apiURL: string };

function resolveApiURL(fromHook?: string): string {
  if (fromHook) return fromHook;
  if (typeof getConfig === 'function') {
    return getConfig().apiURL;
  }
  return '/api/v1';
}

export interface LocalHarnessModel {
  id: string;
  displayName: string;
}

export interface LocalHarnessInfo {
  id: string;
  label: string;
  installed: boolean;
  defaultModel?: string;
  models: LocalHarnessModel[];
  efforts: string[];
}

export interface LocalHarnessesResponse {
  harnesses: LocalHarnessInfo[];
}

export interface PlannerMessage {
  role: 'user' | 'assistant';
  content: string;
  yaml?: string;
  provider?: string;
  effort?: string;
  timestamp: string;
}

export interface PlannerStateResponse {
  provider: string;
  effort: string;
  messages: PlannerMessage[];
}

export interface PlannerChatRequest {
  message: string;
  provider: string;
  model?: string;
  effort?: string;
  currentYaml?: string;
  autoApply?: boolean;
}

export interface PlannerChatResponse {
  reply: string;
  yaml?: string;
  applied: boolean;
  messages: PlannerMessage[];
}

export interface CreateSessionRequest {
  title?: string;
  workingDir?: string;
  provider?: string;
  effort?: string;
  initialPrompt?: string;
}

export interface CreateSessionResponse {
  fileName: string;
  title: string;
  plannerError?: string;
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

export function useLocalHarnesses() {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<LocalHarnessesResponse>(
    ['local-harnesses', apiURL],
    () => fetchJSON<LocalHarnessesResponse>(`${apiURL}/local-harnesses`),
    {
      revalidateOnFocus: false,
      dedupingInterval: 60_000,
    }
  );
}

export function usePlannerState(fileName: string | null) {
  const config = useConfig();
  const apiURL = resolveApiURL(config?.apiURL);
  return useSWR<PlannerStateResponse>(
    fileName ? ['local-planner', apiURL, fileName] : null,
    () =>
      fetchJSON<PlannerStateResponse>(
        `${apiURL}/local-planner/${encodeURIComponent(fileName!)}`
      ),
    {
      revalidateOnFocus: false,
    }
  );
}

export async function createLocalSession(
  req: CreateSessionRequest
): Promise<CreateSessionResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON<CreateSessionResponse>(`${apiURL}/local-sessions`, {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

export async function sendPlannerTurn(
  fileName: string,
  req: PlannerChatRequest
): Promise<PlannerChatResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON<PlannerChatResponse>(
    `${apiURL}/local-planner/${encodeURIComponent(fileName)}`,
    {
      method: 'POST',
      body: JSON.stringify(req),
    }
  );
}

export async function clearPlannerHistory(fileName: string): Promise<void> {
  const apiURL = resolveApiURL();
  await fetchJSON<{ ok: boolean }>(
    `${apiURL}/local-planner/${encodeURIComponent(fileName)}`,
    {
      method: 'DELETE',
    }
  );
}

export const EFFORT_LABELS: Record<string, string> = {
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '超高 (XHigh)',
  max: '满血 (Max)',
};
