/**
 * Helpers that several pages share: known skill error codes, system-written
 * summaries, line diff and time format.
 * No React and no alias imports, so unit tests can load this file directly.
 */

// ---------------------------------------------------------------- errors

export const SKILL_ERROR_KEY: Record<number, string> = {
  42204: 'skillScope.error.nameOtherScope',
  42205: 'skillScope.error.projectRequired',
  40901: 'skillScope.error.versionMoved',
  40902: 'skillScope.error.proposalNotPending',
};

/** i18n key for a known skill error code, or null for any other error. */
export function skillErrorKey(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? (SKILL_ERROR_KEY[code] ?? null) : null;
}

// ---------------------------------------------------------------- summaries

/** Summaries written by the system start with "(auto) ". */
export function isAutoSummary(item: string): boolean {
  return item.startsWith('(auto) ');
}

export function stripAuto(item: string): string {
  return isAutoSummary(item) ? item.slice('(auto) '.length) : item;
}

// ---------------------------------------------------------------- time

const SAIGON_TZ = 'Asia/Ho_Chi_Minh';

/** "YYYY-MM-DD HH:mm" in Asia/Saigon (UTC+7), independent of the browser zone. */
export function formatSaigon(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SAIGON_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

// ---------------------------------------------------------------- diff

export interface DiffRow {
  type: 'added' | 'removed' | 'unchanged';
  text: string;
  old_line?: number;
  new_line?: number;
}

/** Line diff by longest common subsequence. Used where no stored version exists to diff against. */
export function diffLines(before: string, after: string): { lines: DiffRow[]; added: number; removed: number } {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  const n = a.length;
  const m = b.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines: DiffRow[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      lines.push({ type: 'unchanged', text: a[i], old_line: i + 1, new_line: j + 1 });
      i++;
      j++;
    } else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) {
      // Removed lines come before the added lines that replace them.
      lines.push({ type: 'removed', text: a[i], old_line: i + 1 });
      removed++;
      i++;
    } else {
      lines.push({ type: 'added', text: b[j], new_line: j + 1 });
      added++;
      j++;
    }
  }
  return { lines, added, removed };
}

export type DiffBlock =
  | { kind: 'line'; row: DiffRow }
  | { kind: 'collapsed'; count: number };

/** Keep `context` unchanged lines around each change and collapse the rest. */
export function collapseUnchanged(lines: DiffRow[], context = 2): DiffBlock[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((row, idx) => {
    if (row.type === 'unchanged') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) keep[k] = true;
  });
  const out: DiffBlock[] = [];
  let hidden = 0;
  lines.forEach((row, idx) => {
    if (keep[idx]) {
      if (hidden > 0) {
        out.push({ kind: 'collapsed', count: hidden });
        hidden = 0;
      }
      out.push({ kind: 'line', row });
    } else {
      hidden++;
    }
  });
  if (hidden > 0) out.push({ kind: 'collapsed', count: hidden });
  return out;
}
