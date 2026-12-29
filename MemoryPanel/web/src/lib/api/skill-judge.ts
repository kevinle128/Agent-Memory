import { metaPost } from './base';

export const SKILL_JUDGE_PROBLEMS = [
  'source_missing',
  'source_off',
  'model_missing',
  'level_missing',
  'auth',
  'quota',
  'unreachable',
] as const;

export type SkillJudgeProblem = (typeof SKILL_JUDGE_PROBLEMS)[number];

export interface SkillJudgeSetting {
  configured: boolean;
  enabled: boolean;
  source_group_id: string;
  source_name: string | null;
  model: string;
  thinking: string;
  problem: SkillJudgeProblem | null;
  levels: Record<string, string[]>;
}

export interface SkillJudgeInput {
  source_group_id: string;
  model: string;
  thinking: string;
}

export const skillJudgeApi = {
  get: () => metaPost<SkillJudgeSetting>('skill-judge/get', {}),
  update: (input: SkillJudgeInput) => metaPost<SkillJudgeSetting>('skill-judge/update', { ...input }),
  toggle: (enabled: boolean) => metaPost<SkillJudgeSetting>('skill-judge/toggle', { enabled }),
};
