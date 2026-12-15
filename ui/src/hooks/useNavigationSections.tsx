// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  LayoutGrid,
  Layers,
  Package,
  Settings,
  Sparkles,
  SquareTerminal,
  UserCheck,
} from 'lucide-react';
import * as React from 'react';
import { useConfig } from '@/contexts/ConfigContext';

/** A page the current user can open from the app navigation. */
export type NavigationLink = {
  to: string;
  text: string;
  icon: React.ReactNode;
  /** Paths that also mark this link active; defaults to `to` and its children. */
  activePaths?: string[];
  /**
   * Pages reached through this link's page. The sidebar shows only this link,
   * active on any of them; the command palette lists each.
   */
  subpages?: NavigationLink[];
};

export type NavigationSection<T = NavigationLink> = {
  key: string;
  label: string;
  items: T[];
};

/**
 * Streamlined navigation for the Multi-Session AI Workflow Workspace.
 */
export function useNavigationSections(): {
  mainItems: NavigationLink[];
  sections: NavigationSection[];
} {
  const config = useConfig();

  const mainItems: NavigationLink[] = [
    {
      to: '/',
      text: '任务总览',
      icon: <LayoutGrid size={16} />,
      activePaths: ['/', '/sessions'],
    },
    {
      to: '/cockpit',
      text: '人类待办看板',
      icon: <UserCheck size={16} />,
      activePaths: ['/cockpit'],
    },
    {
      to: '/queues',
      text: '执行队列',
      icon: <Layers size={16} />,
    },
    {
      to: '/artifacts',
      text: '交付产物',
      icon: <Package size={16} />,
    },
  ];

  const configItems: NavigationLink[] = [
    {
      to: '/skills',
      text: 'Agent 技能',
      icon: <Sparkles size={16} />,
    },
    ...(config.terminalEnabled
      ? [
          {
            to: '/terminal',
            text: '本机终端',
            icon: <SquareTerminal size={16} />,
          },
        ]
      : []),
    {
      to: '/settings',
      text: '系统设置',
      icon: <Settings size={16} />,
    },
  ];

  return {
    mainItems,
    sections: [
      {
        key: 'configure',
        label: '工具与设置',
        items: configItems,
      },
    ],
  };
}
