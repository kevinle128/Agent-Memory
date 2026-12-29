/** Which skill loads the page lists, what it counts and what it says. */
import { formatSaigon } from '@/lib/skill-scope';
import type { SkillLoad, SkillLoads } from '../../../lib/api/session-history';

type Text = (key: string, opts?: Record<string, unknown>) => string;

/** Some stored loads hold an empty name or a shell variable that was not expanded; neither names a skill. */
export const listedLoads = (loads: SkillLoad[]) => loads.filter((l) => l.name.trim() !== '' && !l.name.includes('$'));

/** The loads of a whole skill that the same turn did not edit. */
export const fullLoads = (loads: SkillLoad[]) => loads.filter((l) => !l.edited && !l.partial);

export function harnessCounts(loads: SkillLoad[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const l of loads) counts.set(l.harness, (counts.get(l.harness) ?? 0) + 1);
  return [...counts];
}

export function versionText(version: SkillLoad['version'], t: Text): string {
  if (typeof version === 'number') return `v${version}`;
  return version === 'unknown' ? t('sessionHistory.loads.versionUnknown') : version.slice(0, 8);
}

/** Text key of the way a load was made. */
export function howKey(load: SkillLoad): string {
  if (load.how !== 'read') return 'sessionHistory.loads.how.call';
  return load.partial ? 'sessionHistory.loads.partial' : 'sessionHistory.loads.how.read';
}

/** Why the records can lack loads of this session; '' when they cover it. */
export function missingLoads(data: SkillLoads, t: Text): string {
  if (data.recording_since === null) return t('sessionHistory.loads.notRecorded');
  return data.no_record_before
    ? t('sessionHistory.loads.before', { date: formatSaigon(Date.parse(data.no_record_before)) })
    : '';
}
