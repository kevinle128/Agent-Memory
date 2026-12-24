import { describe, expect, it } from 'vitest';
import {
  collapseUnchanged,
  diffLines,
  formatSaigon,
  skillErrorKey,
} from '../../web/src/lib/skill-scope';

describe('skillErrorKey', () => {
  it('maps known codes', () => {
    expect(skillErrorKey({ code: 42204 })).toBe('skillScope.error.nameOtherScope');
    expect(skillErrorKey({ code: 42205 })).toBe('skillScope.error.projectRequired');
    expect(skillErrorKey({ code: 40901 })).toBe('skillScope.error.versionMoved');
    expect(skillErrorKey({ code: 40902 })).toBe('skillScope.error.proposalNotPending');
  });
  it('returns null for any other error', () => {
    expect(skillErrorKey(Object.assign(new Error('boom'), { code: 50000 }))).toBeNull();
    expect(skillErrorKey('plain')).toBeNull();
  });
});

describe('formatSaigon', () => {
  it('formats in UTC+7 whatever the host zone is', () => {
    // 2026-10-24T01:05:00Z is 08:05 in Asia/Saigon.
    expect(formatSaigon(Date.UTC(2026, 9, 24, 1, 5))).toBe('2026-10-24 08:05');
    // Crosses midnight: 18:30Z is 01:30 the next day.
    expect(formatSaigon(Date.UTC(2026, 9, 24, 18, 30))).toBe('2026-10-25 01:30');
  });
  it('returns empty text for no time', () => {
    expect(formatSaigon(0)).toBe('');
  });
});

describe('diffLines', () => {
  it('marks added and removed lines with line numbers', () => {
    const d = diffLines('a\nb\nc', 'a\nB\nc\nd');
    expect(d.removed).toBe(1);
    expect(d.added).toBe(2);
    expect(d.lines.map((l) => `${l.type[0]}:${l.text}`)).toEqual(['u:a', 'r:b', 'a:B', 'u:c', 'a:d']);
    expect(d.lines[1].old_line).toBe(2);
    expect(d.lines[2].new_line).toBe(2);
  });
  it('shows a whole text as added when there is no base', () => {
    const d = diffLines('', 'x\ny');
    expect(d.added).toBe(2);
    expect(d.removed).toBe(0);
  });
  it('reports no change for equal text', () => {
    const d = diffLines('same', 'same');
    expect(d.added + d.removed).toBe(0);
  });
  it('collapses long unchanged runs around changes', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'changed');
    const blocks = collapseUnchanged(diffLines(before, after).lines, 2);
    expect(blocks[0]).toEqual({ kind: 'collapsed', count: 8 });
    expect(blocks.filter((b) => b.kind === 'collapsed')).toHaveLength(2);
  });
});
