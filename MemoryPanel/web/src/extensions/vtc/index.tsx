// Relative imports only: the menu module loads this file and the Panel tests have no '@' alias.
import { lazy } from 'react';
import type { WebExtension } from '../types';
import { enUS } from './i18n/en-US';
import { viVN } from './i18n/vi-VN';
import { zhCN } from './i18n/zh-CN';

export const vtcWebExtension: WebExtension = {
  id: 'vtc',
  namespace: 'ext-vtc',
  i18n: { 'en-US': enUS, 'zh-CN': zhCN, 'vi-VN': viVN },
  pages: [
    {
      id: 'ext.vtc.accounts',
      path: '/ext/vtc/accounts',
      group: 'organization',
      // After Pending users (0.5), before Agents (1).
      order: 0.6,
      labelKey: 'menu.accounts',
      descKey: 'menu.accountsDesc',
      icon: (
        <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      ),
      visibleTo: 'all',
      Component: lazy(() => import('./pages/AccountsPage')),
    },
    {
      id: 'ext.vtc.pending_users',
      path: '/ext/vtc/pending-users',
      group: 'organization',
      // Directly under Members (order 0), before Agents (order 1).
      order: 0.5,
      labelKey: 'menu.pendingUsers',
      descKey: 'menu.pendingUsersDesc',
      icon: (
        <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="8" r="3.2" />
          <path d="M3 20c0-3.3 2.7-6 6-6" />
          <circle cx="17" cy="16" r="4" />
          <path d="M17 14v2.2l1.4 1" />
        </svg>
      ),
      visibleTo: 'team_admin',
      Badge: lazy(() => import('./components/PendingCountBadge')),
      Component: lazy(() => import('./pages/PendingUsersPage')),
    },
  ],
};
