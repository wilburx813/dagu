// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import { useCallback, useState } from 'react';
import { LAPTOP_QUERY, matchesQuery } from '@/lib/breakpoints';
import { writeLocalStorage } from '@/lib/local-storage-migration';

/** Storage key of the right column of the workflow page: 'planner', 'workflow', 'yaml' or 'none'. */
export const RIGHT_COLUMN_KEY = 'dagu.workspace.rightColumn.v2';

/** The tab that the right column shows. */
export type RightColumnTab = 'planner' | 'workflow' | 'yaml';

/**
 * Defaults to the AI Planner tab so users can immediately orchestrate tasks via
 * natural language while viewing the live canvas.
 */
function storedTab(): RightColumnTab | null {
  try {
    const stored = window.localStorage.getItem(RIGHT_COLUMN_KEY);
    if (stored === 'planner' || stored === 'workflow' || stored === 'yaml')
      return stored;
    if (stored === 'none') return null;
  } catch {
    return 'planner';
  }
  return matchesQuery(LAPTOP_QUERY, true) ? 'planner' : null;
}

/**
 * The tab of the right column of the workflow page and its setter; null
 * collapses the column. The choice is stored for every workflow.
 */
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
