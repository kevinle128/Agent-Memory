/**
 * State and view rules of the Session analysis page, without React, so tests can drive them.
 *
 * The page has one Save: first the changed models, each with its test call, then the switch of the team. An answer for an
 * earlier team is dropped.
 */
import { blankDraft, draftActions, draftOf, saveFields, switchOf, type SwitchDraft } from '../../../components/team-switch/switch-draft';
import { apiSources } from '../../../lib/model-source';
import type { ProviderGroup } from '../../../lib/api/model-providers';
import type { SkillModelChoice, SkillModelSetting } from '../../../lib/api/skill-models';
import type { AnalysisModel, SaveBody, TeamSkillAnalysis } from '../../../lib/api/team-skill-analysis';
import type { TeamMember } from '../../../lib/api/types';
import { observable } from '../../SessionHistoryPage/lib/stores';
import {
  changedRows,
  saveRows,
  SKILL_STEPS,
  standingFailure,
  suggestedDrafts,
  unofferedModels,
  type PerStep,
  type SkillStep,
} from './skill-models';

export interface SessionAnalysisApi {
  get(teamId: string): Promise<TeamSkillAnalysis>;
  save(body: SaveBody): Promise<TeamSkillAnalysis>;
  members(teamId: string): Promise<TeamMember[]>;
  /** The three calls below are for a System Admin only. */
  setting(step: SkillStep): Promise<SkillModelSetting>;
  update(step: SkillStep, choice: SkillModelChoice): Promise<SkillModelSetting>;
  sources(): Promise<ProviderGroup[]>;
}

export type SaveFault = 'conflict' | 'modelMissing' | 'other';
type Settings = Record<SkillStep, SkillModelSetting>;

/** What the last Save did. */
export type SaveResult =
  | { kind: 'saved'; models: number; switched: boolean }
  | { kind: 'refused'; saved: number; switched: boolean }
  | { kind: 'switchFailed'; models: number };

export interface SessionAnalysisState extends SwitchDraft {
  teamId: string;
  systemAdmin: boolean;
  /** The stored row; null until it is read. */
  saved: TeamSkillAnalysis | null;
  loadFailed: boolean;
  /** The settings of the steps; only a System Admin reads them. */
  settings: Settings | 'loading' | 'failed';
  sources: ProviderGroup[];
  drafts: PerStep<SkillModelChoice>;
  failures: PerStep<string>;
  saving: boolean;
  /** A save that is testing models. */
  testing: boolean;
  error: SaveFault | null;
  result: SaveResult | null;
}

const blank = (teamId: string, systemAdmin = false): SessionAnalysisState => ({
  teamId, systemAdmin, saved: null, ...blankDraft(), loadFailed: false, settings: 'loading', sources: [],
  drafts: {}, failures: {}, saving: false, testing: false, error: null, result: null,
});

/** Core puts its code at the start of the message. */
const FAULTS: Record<string, SaveFault> = { WRITE_CONFLICT: 'conflict', SKILL_ANALYSIS_MODEL_MISSING: 'modelMissing' };
const faultOf = (err: unknown): SaveFault =>
  FAULTS[String((err as { rawMessage?: string } | null)?.rawMessage ?? '').split(':')[0]!] ?? 'other';

const sameChoice = (row: TeamSkillAnalysis, draft: SwitchDraft) =>
  row.mode === draft.mode && [...row.user_ids].sort().join() === [...saveFields(draft).user_ids].sort().join();

export function createSessionAnalysisStore(api: SessionAnalysisApi) {
  const store = observable<SessionAnalysisState>(blank(''));
  const put = (part: Partial<SessionAnalysisState>) => store.set({ ...store.getState(), ...part });
  let generation = 0;
  // A change of the input ends what the last Save said about it.
  const switchActions = draftActions(store.getState, (part) => put({ ...part, error: null, result: null }));

  async function readModels(mine: number) {
    try {
      const [values, sources] = await Promise.all([
        Promise.all(SKILL_STEPS.map(({ step }) => api.setting(step))),
        api.sources(),
      ]);
      const settings = Object.fromEntries(SKILL_STEPS.map(({ step }, i) => [step, values[i]!]));
      if (mine === generation) put({ settings, sources });
    } catch {
      if (mine === generation) put({ settings: 'failed' });
    }
  }

  async function load(teamId: string, systemAdmin: boolean) {
    const mine = ++generation;
    store.set(blank(teamId, systemAdmin));
    const models = systemAdmin ? readModels(mine) : Promise.resolve();
    try {
      const [saved, members] = await Promise.all([api.get(teamId), api.members(teamId)]);
      if (mine === generation) put({ saved, ...draftOf(saved, members) });
    } catch {
      if (mine === generation) put({ loadFailed: true });
    }
    await models;
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    load,
    ...switchActions,
    async retryModels() {
      put({ settings: 'loading' });
      await readModels(generation);
    },
    choose(step: SkillStep, choice: SkillModelChoice) {
      const { drafts, failures } = store.getState();
      put({ drafts: { ...drafts, [step]: choice }, failures: { ...failures, [step]: undefined }, error: null, result: null });
    },
    useSuggested() {
      const { settings, drafts, sources, failures } = store.getState();
      if (typeof settings === 'string') return;
      const filled = suggestedDrafts(settings, drafts, apiSources(sources));
      const kept = Object.fromEntries(Object.entries(failures).filter(([step]) => !(step in filled)));
      put({ drafts: { ...drafts, ...filled }, failures: kept, error: null, result: null });
    },
    async save() {
      const state = store.getState();
      const view = viewOf(state);
      if (!state.saved || !view.canSave) return;
      const mine = generation;
      const { teamId, saved } = state;
      const rows = view.changedModels;
      const switched = view.changed;
      const sent = saveFields(state);
      put({ saving: true, testing: rows.length > 0, failures: {}, error: null, result: null });

      let refused = 0;
      let stored = 0;
      if (rows.length) {
        const answer = await saveRows(rows, api.update, api.setting);
        if (mine !== generation) return;
        const now = store.getState();
        stored = Object.keys(answer.saved).length;
        refused = Object.keys(answer.failures).length;
        put({
          settings: { ...(now.settings as Settings), ...answer.saved } as Settings,
          drafts: Object.fromEntries(Object.entries(now.drafts).filter(([step]) => !(step in answer.saved))),
          failures: answer.failures,
          testing: false,
        });
      }

      if (switched && !refused) {
        try {
          const version = saved.version === null ? {} : { expected_version: saved.version };
          const row = await api.save({ team_id: teamId, ...sent, ...version });
          if (mine !== generation) return;
          put({ saved: row, ...draftOf(row, store.getState().members), saving: false, result: { kind: 'saved', models: stored, switched } });
        } catch (err) {
          // The write can be stored, or somebody else wrote: read what is stored now. The view stays until it is here.
          const read = await api.get(teamId).catch(() => null);
          if (mine !== generation) return;
          const fault = faultOf(err);
          // A lost answer of a stored change is no failure: a message would make the person turn it back.
          if (fault === 'other' && read && sameChoice(read, store.getState())) {
            put({ saved: read, saving: false, result: { kind: 'saved', models: stored, switched } });
          } else {
            put({ saved: read ?? saved, saving: false, error: fault, result: stored ? { kind: 'switchFailed', models: stored } : null });
          }
        }
        return;
      }

      // The states of the models are the ones of now; the choice of the person stays while it is not saved.
      const read = await api.get(teamId).catch(() => null);
      if (mine !== generation) return;
      put({
        saved: read ?? saved,
        ...(read && !switched ? draftOf(read, store.getState().members) : {}),
        saving: false,
        result: refused ? { kind: 'refused', saved: stored, switched } : { kind: 'saved', models: stored, switched },
      });
    },
  };
}

export type SessionAnalysisActions = Omit<ReturnType<typeof createSessionAnalysisStore>, 'getState' | 'subscribe' | 'load'>;

const PROBLEMS = ['auth', 'quota', 'rate_limit', 'limited', 'unreachable', 'level_refused', 'not_found'];
/** Problems whose way out for a step is on this page. */
const ON_THIS_PAGE = ['level_refused', 'not_found'];

function rowOf([key, { state, stop }]: [string, AnalysisModel]) {
  const step = SKILL_STEPS.find((s) => s.model === key)?.step;
  const name = step ? `skillModels.step.${step}.name` : `sessionAnalysis.model.${key === 'embedding' ? 'embedding' : 'other'}.name`;
  const what = step ? `skillModels.step.${step}.what` : key === 'embedding' ? 'sessionAnalysis.model.embedding.what' : null;
  // A word that the page does not know is never shown.
  const word = PROBLEMS.includes(stop?.problem ?? '') ? stop!.problem! : 'stopped';
  const tag =
    state === 'ready'
      ? { tone: 'ok', key: 'sessionAnalysis.tag.ready' }
      : state === 'missing'
        ? { tone: 'warn', key: 'sessionAnalysis.tag.notSet' }
        : { tone: 'bad', key: `sessionAnalysis.tag.${word}` };
  const problem = state === 'stopped' ? `sessionAnalysis.problem.${word}${step && ON_THIS_PAGE.includes(word) ? 'Step' : ''}` : null;
  return { key, step, name, what, state, stop, tag, problem };
}

/** What the page shows for its state. The main switch of the server wins over all other states. */
export function viewOf(state: SessionAnalysisState) {
  const { saved, drafts } = state;
  const settings = typeof state.settings === 'string' ? null : state.settings;
  const order = (key: string) => {
    const i = SKILL_STEPS.findIndex((s) => s.model === key);
    return i >= 0 ? i : SKILL_STEPS.length + (key === 'embedding' ? 0 : 1);
  };
  const models = Object.entries(saved?.models ?? {}).sort(([a], [b]) => order(a) - order(b)).map(rowOf);
  const changedModels = settings ? changedRows(settings, drafts, apiSources(state.sources)) : [];
  const { changed, visible, empty } = switchOf(saved, state);
  const serverOff = !!saved && !saved.server_enabled;
  const on = !!saved && saved.mode !== 'off' && !serverOff;
  const missing = serverOff ? [] : models.filter((r) => r.state === 'missing');
  // While the team is off, a stopped model shows only in the list.
  const stopped = on ? models.filter((r) => r.state === 'stopped') : [];

  const onNow = (userId: string) => saved?.mode === 'all' || (saved?.mode === 'some' && saved.user_ids.includes(userId));
  const switchesOn = state.mode === 'all' ? saved?.mode !== 'all' : state.mode === 'some' && state.selected.some((id) => !onNow(id));
  // A step counts as there when a changed choice for it is saved first; the other models count as they are stored.
  const missingAfter = models.filter((r) => r.state === 'missing' && !changedModels.some((c) => c.step === r.step));
  const blocked = changed && switchesOn && missingAfter.length > 0;
  // A "some" that lost all its members is no change of the switch, and does not hold back the models.
  const nobody = changed && empty;
  const dirty = changed || changedModels.length > 0;
  const refused = settings
    ? SKILL_STEPS.filter(({ step }) => standingFailure(settings[step]!, drafts[step], state.failures[step]) !== undefined).length
    : 0;

  const present = new Set(state.members.map((member) => member.user_id));
  const count = saved?.user_ids.filter((id) => present.has(id)).length ?? 0;
  const status = !on ? ('off' as const) : missing.length || stopped.length ? ('paused' as const) : saved!.mode === 'all' ? ('all' as const) : ('some' as const);

  return {
    status,
    count,
    serverOff,
    changed,
    visible,
    empty,
    models,
    missing,
    // A team that is on is paused until the Save; one that is off only hears of what this Save would not bring.
    boxed: saved?.mode === 'off' && !serverOff ? missingAfter : missing,
    stopped,
    changedModels,
    canSave: !!saved && !state.saving && dirty && !nobody && !blocked,
    canSuggest: !!settings && Object.keys(suggestedDrafts(settings, drafts, apiSources(state.sources))).length > 0,
    unoffered: settings ? unofferedModels(settings, drafts, apiSources(state.sources)) : [],
    since: on ? saved!.on_since : null,
    sessions: saved && saved.mode !== 'off' ? saved.sessions : null,
    footer: footerOf(state, { dirty, empty: nobody, blocked, refused, models: changedModels.length }),
  };
}

/** The line beside Save: its parts, each a text and its values. */
function footerOf(
  { saving, result, failures }: SessionAnalysisState,
  now: { dirty: boolean; empty: boolean; blocked: boolean; refused: number; models: number },
): { tone: '' | 'ok' | 'part'; key: string; values?: Record<string, number> } | null {
  if (saving) return null;
  if (result?.kind === 'refused') {
    // A later read can show that a refused row is stored after all; it then counts as saved.
    const saved = result.saved + Object.keys(failures).length - now.refused;
    if (now.refused) {
      const key = result.switched ? 'sessionAnalysis.foot.partSwitch' : 'skillModels.foot.part';
      return { tone: 'part', key, values: { saved, failed: now.refused } };
    }
    if (!now.dirty) return { tone: 'ok', key: 'skillModels.foot.saved', values: { count: saved } };
  }
  if (result?.kind === 'switchFailed') return { tone: 'part', key: 'sessionAnalysis.foot.modelsOnly' };
  if (now.dirty) {
    if (now.empty) return { tone: '', key: 'sessionAnalysis.foot.pickOne' };
    if (now.blocked) return { tone: '', key: 'sessionAnalysis.foot.missing' };
    return now.models ? { tone: '', key: 'skillModels.foot.changed', values: { count: now.models } } : { tone: '', key: 'sessionAnalysis.foot.changed' };
  }
  if (result?.kind === 'saved') {
    return !result.switched
      ? { tone: 'ok', key: 'skillModels.foot.saved', values: { count: result.models } }
      : { tone: 'ok', key: 'sessionAnalysis.foot.saved' };
  }
  return null;
}

/** Day, month, year and time in the language of the page. */
export const formatTime = (iso: string, language: string, timeZone?: string) =>
  new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));
