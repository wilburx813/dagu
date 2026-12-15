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

export interface CreateSessionRequest {
  title?: string;
  workingDir?: string;
}

export interface CreateSessionResponse {
  fileName: string;
  title: string;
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

export async function createLocalSession(
  req: CreateSessionRequest
): Promise<CreateSessionResponse> {
  const apiURL = resolveApiURL();
  return fetchJSON<CreateSessionResponse>(`${apiURL}/local-sessions`, {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

export const EFFORT_LABELS: Record<string, string> = {
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '超高 (XHigh)',
  max: '满血 (Max)',
};
