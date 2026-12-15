// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { useCallback, useState } from 'react';
import { writeLocalStorage } from '@/lib/local-storage-migration';

/** Storage key of the right column of the workflow page: 'workflow', 'yaml' or 'none'. */
export const RIGHT_COLUMN_KEY = 'dagu.workspace.rightColumn';

/** The tab that the right column shows. */
export type RightColumnTab = 'workflow' | 'yaml';

/**
 * Defaults to collapsed (null) so the DAG canvas gets maximum horizontal space
 * (especially inside VS Code Simple Browser); clicking a step temporarily opens
 * the step inspector, and users can open Workflow or YAML anytime.
 */
function storedTab(): RightColumnTab | null {
  try {
    const stored = window.localStorage.getItem(RIGHT_COLUMN_KEY);
    if (stored === 'workflow' || stored === 'yaml') return stored;
    return null;
  } catch {
    return null;
  }
}

export function useRightColumn(): [
  RightColumnTab | null,
  (tab: RightColumnTab | null) => void,
] {
  const [tab, setTabState] = useState(storedTab);
  const setTab = useCallback((next: RightColumnTab | null) => {
    setTabState(next);
    writeLocalStorage(RIGHT_COLUMN_KEY, next ?? 'none');
  }, []);
  return [tab, setTab];
}
