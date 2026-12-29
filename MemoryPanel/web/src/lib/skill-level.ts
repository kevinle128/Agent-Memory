/** Text of a thinking level. Apart from any API client, so that a page can use it alone. */
const LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

export function levelText(t: (key: string) => string, level: string): string {
  return LEVELS.includes(level) ? t(`skillJudge.level.${level}`) : level;
}
