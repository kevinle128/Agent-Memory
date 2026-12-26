/**
 * State of the Langfuse page, without React, so tests can drive it.
 *
 * An answer for an earlier team is dropped. The answer of a test is also dropped when a field
 * changed while it ran: Save needs a passed test of exactly the present values.
 */
import type {
  LangfuseSaveBody,
  LangfuseTestBody,
  TeamLangfuse,
} from '../../../lib/api/team-langfuse';
import { observable } from '../../SessionHistoryPage/lib/stores';

export interface LangfuseApi {
  get(teamId: string): Promise<TeamLangfuse>;
  test(body: LangfuseTestBody): Promise<{ project_name: string }>;
  save(body: LangfuseSaveBody): Promise<TeamLangfuse>;
}

export interface LangfuseForm {
  on: boolean;
  host: string;
  publicKey: string;
  secret: string;
}

export type LangfuseResult =
  { kind: 'connected'; project: string } | { kind: 'saved' } | { kind: 'error'; code: string };

export interface LangfuseState {
  teamId: string;
  /** The stored row; null until it is read. */
  saved: TeamLangfuse | null;
  loadFailed: boolean;
  form: LangfuseForm;
  /** The present values passed a test. */
  tested: boolean;
  testing: boolean;
  saving: boolean;
  result: LangfuseResult | null;
}

const EMPTY_FORM: LangfuseForm = { on: false, host: '', publicKey: '', secret: '' };

const blank = (teamId: string): LangfuseState => ({
  teamId,
  saved: null,
  loadFailed: false,
  form: EMPTY_FORM,
  tested: false,
  testing: false,
  saving: false,
  result: null,
});

const formOf = (row: TeamLangfuse): LangfuseForm => ({
  on: row.enabled,
  host: row.host,
  publicKey: row.public_key,
  secret: '',
});

/** Core puts its code at the start of the message ("LANGFUSE_KEYS_REFUSED: ..."). */
const codeOf = (err: unknown) =>
  String((err as { rawMessage?: string } | null)?.rawMessage ?? '')
    .split(':')[0]!
    .trim();

const values = (form: LangfuseForm) => {
  const secret = form.secret.trim();
  return {
    host: form.host.trim(),
    public_key: form.publicKey.trim(),
    ...(secret ? { secret_key: secret } : {}),
  };
};

/** What the page lets the person do with the present values. */
export function formRules({ saved, form, tested }: LangfuseState) {
  const { host, public_key, secret_key } = values(form);
  // The saved secret key belongs to the saved address and public key, and to no other.
  const keep = !!saved?.configured && host === saved.host && public_key === saved.public_key;
  const changed = host !== saved?.host || public_key !== saved?.public_key || !!secret_key;
  const needsTest = form.on && (changed || !saved?.enabled);
  return {
    keep,
    canTest: !!host && !!public_key && (!!secret_key || keep),
    canSave: form.on ? needsTest && tested : !!saved?.enabled,
    hint:
      needsTest && !tested
        ? ('test' as const)
        : !form.on && saved?.enabled
          ? ('turnOff' as const)
          : null,
    secretHelp: keep
      ? ('keep' as const)
      : saved?.configured
        ? ('changed' as const)
        : ('new' as const),
  };
}

export function createLangfuseStore(api: LangfuseApi) {
  const store = observable<LangfuseState>(blank(''));
  const put = (part: Partial<LangfuseState>) => store.set({ ...store.getState(), ...part });
  let generation = 0;
  /** Counts the changes of the form, to know whether a test answer is about the present values. */
  let edits = 0;

  async function load(teamId: string) {
    const mine = ++generation;
    store.set(blank(teamId));
    try {
      const row = await api.get(teamId);
      if (mine === generation) put({ saved: row, form: formOf(row) });
    } catch {
      if (mine === generation) put({ loadFailed: true });
    }
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    load,
    edit(change: Partial<LangfuseForm>) {
      edits++;
      put({ form: { ...store.getState().form, ...change }, tested: false, result: null });
    },
    async test() {
      const state = store.getState();
      if (state.testing || state.saving || !formRules(state).canTest) return;
      const mine = generation;
      const tried = edits;
      put({ testing: true, result: null });
      let tested = false;
      let result: LangfuseResult;
      try {
        const { project_name } = await api.test({ team_id: state.teamId, ...values(state.form) });
        tested = true;
        result = { kind: 'connected', project: project_name };
      } catch (err) {
        result = { kind: 'error', code: codeOf(err) };
      }
      if (mine !== generation) return;
      put(tried === edits ? { testing: false, tested, result } : { testing: false });
    },
    async save() {
      const state = store.getState();
      const { saved, form, teamId } = state;
      if (!saved || state.saving || !formRules(state).canSave) return;
      const mine = generation;
      const version = saved.version === null ? {} : { expected_version: saved.version };
      put({ saving: true });
      try {
        const row = await api.save(
          form.on
            ? { team_id: teamId, enabled: true, ...values(form), ...version }
            : { team_id: teamId, enabled: false, ...version },
        );
        if (mine !== generation) return;
        put({
          saving: false,
          saved: row,
          form: formOf(row),
          tested: false,
          result: row.enabled ? { kind: 'saved' } : null,
        });
      } catch (err) {
        if (mine !== generation) return;
        const code = codeOf(err);
        const result: LangfuseResult = { kind: 'error', code };
        if (code !== 'WRITE_CONFLICT') {
          put({ saving: false, result });
          return;
        }
        // Somebody else saved: show the stored row, then say why.
        await load(teamId);
        if (store.getState().teamId === teamId) put({ result });
      }
    },
  };
}
