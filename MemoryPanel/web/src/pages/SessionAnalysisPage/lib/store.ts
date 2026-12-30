/**
 * State and view rules of the Session analysis page, without React, so tests can drive them.
 *
 * An answer for an earlier team is dropped.
 */
import type { AnalysisModel, SaveBody, TeamSkillAnalysis } from '../../../lib/api/team-skill-analysis';
import { observable } from '../../SessionHistoryPage/lib/stores';

export interface SessionAnalysisApi {
  get(teamId: string): Promise<TeamSkillAnalysis>;
  save(body: SaveBody): Promise<TeamSkillAnalysis>;
}

export type SaveFault = 'conflict' | 'modelMissing' | 'other';

export interface SessionAnalysisState {
  teamId: string;
  /** The stored row; null until it is read. */
  saved: TeamSkillAnalysis | null;
  loadFailed: boolean;
  saving: boolean;
  error: SaveFault | null;
}

const blank = (teamId: string): SessionAnalysisState => ({ teamId, saved: null, loadFailed: false, saving: false, error: null });

/** Core puts its code at the start of the message. */
const FAULTS: Record<string, SaveFault> = { WRITE_CONFLICT: 'conflict', SKILL_ANALYSIS_MODEL_MISSING: 'modelMissing' };
const faultOf = (err: unknown): SaveFault =>
  FAULTS[String((err as { rawMessage?: string } | null)?.rawMessage ?? '').split(':')[0]!] ?? 'other';

export function createSessionAnalysisStore(api: SessionAnalysisApi) {
  const store = observable<SessionAnalysisState>(blank(''));
  const put = (part: Partial<SessionAnalysisState>) => store.set({ ...store.getState(), ...part });
  let generation = 0;

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    async load(teamId: string) {
      const mine = ++generation;
      store.set(blank(teamId));
      try {
        const row = await api.get(teamId);
        if (mine === generation) put({ saved: row });
      } catch {
        if (mine === generation) put({ loadFailed: true });
      }
    },
    async toggle(enabled: boolean) {
      const { saved, saving, teamId } = store.getState();
      if (!saved || saving) return;
      const mine = generation;
      put({ saving: true, error: null });
      try {
        const version = saved.version === null ? {} : { expected_version: saved.version };
        const row = await api.save({ team_id: teamId, enabled, ...version });
        if (mine === generation) put({ saved: row, saving: false });
      } catch (err) {
        // The write can be stored, or somebody else wrote: read what is stored now. The view stays until it is here.
        const read = await api.get(teamId).catch(() => null);
        const fault = faultOf(err);
        // A lost answer of a stored change is no failure: a message would make the person turn it back.
        const error = fault === 'other' && read?.enabled === enabled ? null : fault;
        if (mine === generation) put({ saved: read ?? saved, saving: false, error });
      }
    },
  };
}

/** The rows that the page knows, in the order of the list. A new step of Core is one entry and its texts. */
const MODEL_TEXTS: Record<string, { name: string; what: string }> = {
  model: { name: 'skillModels.step.skill-split.name', what: 'skillModels.step.skill-split.what' },
  judge: { name: 'skillModels.step.skill-judge.name', what: 'skillModels.step.skill-judge.what' },
  pair: { name: 'skillModels.step.skill-pair.name', what: 'skillModels.step.skill-pair.what' },
  group: { name: 'skillModels.step.skill-group.name', what: 'skillModels.step.skill-group.what' },
  embedding: { name: 'sessionAnalysis.model.embedding.name', what: 'sessionAnalysis.model.embedding.what' },
};
const OTHER_MODEL = { name: 'sessionAnalysis.model.other.name', what: null };

const PROBLEMS = ['auth', 'quota', 'rate_limit', 'limited', 'unreachable', 'level_refused', 'not_found'];

function rowOf([key, { state, stop }]: [string, AnalysisModel]) {
  // A word that the page does not know is never shown.
  const word = PROBLEMS.includes(stop?.problem ?? '') ? stop!.problem! : 'stopped';
  const tag =
    state === 'ready'
      ? { tone: 'ok', key: 'sessionAnalysis.tag.ready' }
      : state === 'missing'
        ? { tone: 'warn', key: 'sessionAnalysis.tag.notSet' }
        : { tone: 'bad', key: `sessionAnalysis.tag.${word}` };
  const problem = state === 'stopped' ? `sessionAnalysis.problem.${word}` : null;
  return { key, ...(MODEL_TEXTS[key] ?? OTHER_MODEL), state, stop, tag, problem };
}

/** What the page shows for a stored row. The main switch of the server wins over all other states. */
export function viewOf(saved: TeamSkillAnalysis) {
  const known = Object.keys(MODEL_TEXTS);
  const place = (key: string) => (known.includes(key) ? known.indexOf(key) : known.length);
  const rows = Object.entries(saved.models)
    .sort(([a], [b]) => place(a) - place(b))
    .map(rowOf);
  const serverOff = !saved.server_enabled;
  const on = saved.enabled && !serverOff;
  const missing = serverOff ? [] : rows.filter((r) => r.state === 'missing');
  // While the team is off, a stopped model shows only in the list.
  const stopped = on ? rows.filter((r) => r.state === 'stopped') : [];
  return {
    status: !on ? ('off' as const) : missing.length || stopped.length ? ('paused' as const) : ('running' as const),
    // A team that is on can always turn off: Core never refuses that.
    switchDisabled: !saved.enabled && (serverOff || missing.length > 0),
    line: saved.enabled
      ? { key: 'sessionAnalysis.onSince', since: saved.on_since! }
      : { key: 'sessionAnalysis.offLine' },
    serverOff,
    missing,
    stopped,
    sessions: on ? saved.sessions : null,
    rows,
  };
}

/** Day, month, year and time in the language of the page. */
export const formatTime = (iso: string, language: string, timeZone?: string) =>
  new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));
