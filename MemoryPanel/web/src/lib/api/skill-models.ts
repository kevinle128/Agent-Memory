import { metaPost } from './base';

export interface SkillModelSetting {
  configured: boolean;
  source_group_id: string;
  source_name: string | null;
  model: string;
  thinking: string;
  problem: string | null;
}

export interface SkillModelChoice {
  source_group_id: string;
  model: string;
}

export const skillModelsApi = {
  get: (step: string) => metaPost<SkillModelSetting>(`${step}/get`, {}),
  update: (step: string, choice: SkillModelChoice) => metaPost<SkillModelSetting>(`${step}/update`, { ...choice }),
};
