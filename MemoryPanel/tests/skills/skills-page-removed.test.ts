import { describe, expect, it, vi } from 'vitest';

// Only the route table is under test, so the screens it mounts are stubs.
vi.mock('../../web/node_modules/react-router-dom', () => ({ createHashRouter: () => ({}) }));
vi.mock('../../web/src/pages/WorkbenchPage', () => ({ WorkbenchPage: () => null }));
vi.mock('../../web/src/pages/WikiPage', () => ({ WikiPage: () => null }));
vi.mock('../../web/src/pages/CodePage', () => ({ CodePage: () => null }));
vi.mock('../../web/src/pages/ChatMemoryPage', () => ({ ChatMemoryPage: () => null }));
vi.mock('../../web/src/pages/MembersPage', () => ({ MembersPage: () => null }));
vi.mock('../../web/src/pages/AgentsPage', () => ({ AgentsPage: () => null }));
vi.mock('../../web/src/pages/ApiKeysPage', () => ({ ApiKeysPage: () => null }));
vi.mock('../../web/src/pages/SubscriptionPoolPage', () => ({ SubscriptionPoolPage: () => null }));
vi.mock('../../web/src/pages/ModelProviderPage', () => ({ ModelProviderPage: () => null }));
vi.mock('../../web/src/pages/GuidePage', () => ({ GuidePage: () => null }));
vi.mock('../../web/src/pages/AnalyticsPage', () => ({ AnalyticsPage: () => null }));
vi.mock('../../web/src/pages/ProcessingHistoryPage', () => ({ ProcessingHistoryPage: () => null }));
vi.mock('../../web/src/pages/SessionHistoryPage', () => ({ SessionHistoryPage: () => null }));
vi.mock('../../web/src/pages/LangfusePage', () => ({ LangfusePage: () => null }));
vi.mock('../../web/src/pages/SessionAnalysisPage', () => ({ SessionAnalysisPage: () => null }));
vi.mock('../../web/src/pages/MemoryExtractionPage', () => ({ MemoryExtractionPage: () => null }));
vi.mock('../../web/src/layouts/ConsoleLayout', () => ({ ConsoleLayout: () => null }));
vi.mock('../../web/src/extensions/registry', () => ({ WEB_EXTENSIONS: [], useAdvertisedPages: () => [], useEnabledExtensions: () => [] }));
vi.mock('../../web/src/extensions/ExtensionRoute', () => ({ extensionRouteObjects: () => [] }));

const { CORE_PAGE_PATHS } = await import('../../web/src/constants/menu');
const { routes } = await import('../../web/src/routes/index');

describe('the web Skills page', () => {
  it('has no route', () => {
    const paths = routes[0]!.children!.map((route) => route.path);
    expect(paths).toContain('session-history');
    expect(paths).not.toContain('skills');
  });

  it('has no menu entry', () => {
    expect(Object.values(CORE_PAGE_PATHS)).toContain('/session-history');
    expect(Object.values(CORE_PAGE_PATHS)).not.toContain('/skills');
  });
});
