/**
 * 路由表定义
 *
 * 使用 react-router 的 createBrowserRouter / RouterProvider。
 * ConsoleLayout 作为父路由，各页面作为子路由。
 */
import { createHashRouter, type RouteObject } from 'react-router-dom';
import { ConsoleLayout } from '@/layouts/ConsoleLayout';
import { WorkbenchPage } from '@/pages/WorkbenchPage';
import { WikiPage } from '@/pages/WikiPage';
import { CodePage } from '@/pages/CodePage';
import { ChatMemoryPage } from '@/pages/ChatMemoryPage';
import { MembersPage } from '@/pages/MembersPage';
import { AgentsPage } from '@/pages/AgentsPage';
import { ApiKeysPage } from '@/pages/ApiKeysPage';
import { SubscriptionPoolPage } from '@/pages/SubscriptionPoolPage';
import { ModelProviderPage } from '@/pages/ModelProviderPage';
import { GuidePage } from '@/pages/GuidePage';
import { AnalyticsPage } from '@/pages/AnalyticsPage';
import { ProcessingHistoryPage } from '@/pages/ProcessingHistoryPage';
import { SessionHistoryPage } from '@/pages/SessionHistoryPage';
import { LangfusePage } from '@/pages/LangfusePage';
import { SessionAnalysisPage } from '@/pages/SessionAnalysisPage';
import { MemoryExtractionPage } from '@/pages/MemoryExtractionPage';
import { extensionRouteObjects } from '@/extensions/ExtensionRoute';

export const routes: RouteObject[] = [
  {
    path: '/',
    element: <ConsoleLayout />,
    children: [
      { index: true, element: <WorkbenchPage /> },
      { path: 'wiki', element: <WikiPage /> },
      { path: 'code', element: <CodePage /> },
      { path: 'memory', element: <ChatMemoryPage /> },
      { path: 'session-history', element: <SessionHistoryPage /> },
      { path: 'processing-history', element: <ProcessingHistoryPage /> },
      { path: 'analytics', element: <AnalyticsPage /> },
      { path: 'langfuse', element: <LangfusePage /> },
      { path: 'session-analysis', element: <SessionAnalysisPage /> },
      { path: 'memory-extraction', element: <MemoryExtractionPage /> },
      { path: 'team/members', element: <MembersPage /> },
      { path: 'team/agents', element: <AgentsPage /> },
      { path: 'team/api-keys', element: <ApiKeysPage /> },
      { path: 'team/subscription-pool', element: <SubscriptionPoolPage /> },
      { path: 'team/model-provider', element: <ModelProviderPage /> },
      { path: 'guide', element: <GuidePage /> },
      ...extensionRouteObjects(),
    ],
  },
];

/**
 * 使用 HashRouter — 保持与旧版 hash 路由兼容，
 * 避免刷新 404（静态部署不需要服务端 fallback 配置）。
 */
export const router = createHashRouter(routes);
