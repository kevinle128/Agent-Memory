/**
 * Page catalog rules. Pure and free of JSX and alias imports, so the Panel Vitest suite can run them.
 */
import type { MenuGroupKey, MenuVisibilityContext, WebExtension, WebExtensionPage } from './types';

export interface CatalogEntry {
  id: string;
  group: MenuGroupKey;
  order: number;
  path: string;
  affix?: boolean;
  visibleTo?: 'system_admin' | 'team_admin' | 'all';
  extensionId?: string;
}

type ExtensionPages = Pick<WebExtension, 'id'> & {
  pages: Array<Pick<WebExtensionPage, 'id' | 'group' | 'order' | 'path' | 'visibleTo'>>;
};

/** The menu rules of the core pages. */
export function coreVisible(id: string, ctx: MenuVisibilityContext): boolean {
  switch (id) {
    case 'team_members':
      return ctx.userRole !== 'reviewer';
    case 'session_history':
    case 'processing_history':
    case 'langfuse':
    case 'session_analysis':
    // Team admins (team owners included) and system admins, as the page itself allows.
    case 'memory_extraction':
      return ctx.historyVisible;
    case 'analytics':
      return ctx.userRole === 'admin' && ctx.analyticsVisible;
    default:
      return true;
  }
}

/**
 * Core entries first, then the pages of every enabled extension. A page of an extension that is off never enters.
 * `advertised` (extension id to the page ids the server advertises, from GET /api/v1/extensions) hides a page the
 * server leaves out, for example a page whose backing feature is off. An extension with no entry keeps all its pages.
 */
export function buildCatalog(
  core: CatalogEntry[],
  extensions: ExtensionPages[],
  enabledIds: readonly string[],
  advertised?: Record<string, string[]>,
): CatalogEntry[] {
  const entries = [...core];
  for (const extension of extensions) {
    if (!enabledIds.includes(extension.id)) continue;
    const shown = advertised?.[extension.id];
    for (const page of extension.pages) {
      // 'ext.<extension>.<page>' is advertised as '<page>'.
      if (shown && !shown.includes(page.id.split('.').slice(2).join('.'))) continue;
      entries.push({
        id: page.id,
        group: page.group,
        order: page.order,
        path: page.path,
        visibleTo: page.visibleTo,
        extensionId: extension.id,
      });
    }
  }
  return entries;
}

function entryVisible(entry: CatalogEntry, ctx: MenuVisibilityContext): boolean {
  if (!entry.extensionId) return coreVisible(entry.id, ctx);
  // A team admin is not a system admin: a system_admin page never shows for one.
  // team_admin follows the active team: userRole is that team's role, and a system admin is always included.
  if (entry.visibleTo === 'team_admin') return ctx.isSystemAdmin || ctx.userRole === 'admin';
  return entry.visibleTo === 'all' || ctx.isSystemAdmin;
}

export function menuGroups(
  entries: CatalogEntry[],
  ctx: MenuVisibilityContext,
  groupOrder: readonly MenuGroupKey[],
): Array<{ group: MenuGroupKey; ids: string[] }> {
  const byGroup = new Map<MenuGroupKey, CatalogEntry[]>();
  for (const entry of entries) {
    if (!entryVisible(entry, ctx)) continue;
    const list = byGroup.get(entry.group) ?? [];
    list.push(entry);
    byGroup.set(entry.group, list);
  }
  return groupOrder
    .filter((group) => byGroup.has(group))
    .map((group) => ({
      group,
      // Array#sort is stable, so equal orders keep the catalog order.
      ids: [...byGroup.get(group)!].sort((a, b) => a.order - b.order).map((entry) => entry.id),
    }));
}

/** Longest path prefix wins; '/' only matches exactly; default 'workbench_board'. */
export function pageForPath(entries: CatalogEntry[], pathname: string): string {
  let best: CatalogEntry | undefined;
  for (const entry of entries) {
    if (entry.path === '/') continue;
    const matches = pathname === entry.path || pathname.startsWith(`${entry.path}/`);
    if (matches && (!best || entry.path.length > best.path.length)) best = entry;
  }
  return best?.id ?? 'workbench_board';
}

/** GET /api/v1/extensions: the page ids each known extension advertises. Extensions that say nothing are left out. */
export function advertisedPagesFrom(status: number, body: unknown, knownIds: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (status !== 200 || typeof body !== 'object' || body === null) return out;
  const list = (body as { extensions?: unknown }).extensions;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const { id, web } = item as { id?: unknown; web?: { pages?: unknown } };
    if (typeof id !== 'string' || !knownIds.includes(id) || !Array.isArray(web?.pages)) continue;
    out[id] = (web!.pages as unknown[])
      .map((page) => (typeof page === 'object' && page !== null ? (page as { id?: unknown }).id : undefined))
      .filter((pageId): pageId is string => typeof pageId === 'string');
  }
  return out;
}

/** GET /api/v1/extensions: ids of known extensions with status active or degraded. Anything else gives []. */
export function enabledIdsFrom(status: number, body: unknown, knownIds: readonly string[]): string[] {
  if (status !== 200 || typeof body !== 'object' || body === null) return [];
  const list = (body as { extensions?: unknown }).extensions;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const { id, status: state } = item as { id?: unknown; status?: unknown };
    if (typeof id !== 'string' || !knownIds.includes(id)) continue;
    if ((state === 'active' || state === 'degraded') && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
