import { createHash } from "node:crypto";
import { checkAbort, ReplayError } from "./git.js";

/** A stored value: base64 text when it is small, else a blob that is read in slices. */
export type GitValue = string | { sha256: string; size: number };

export interface RepoCheckpoint {
  path: string;
  head: string;
  anchor?: string;
  patch: GitValue;
}
export interface Checkpoint {
  taken_at: number;
  top_remote: string;
  repos: RepoCheckpoint[];
  submodules: Record<string, string>;
  /** Paths of the submodules that were initialised on the pane's machine; absent from an older plugin. */
  initialized?: string[];
}
export interface Untracked {
  path: string;
  mode: number;
  link?: string;
  data?: GitValue;
}
export interface Changes {
  /** How the turn's `tree_hash` was computed; absent from an older plugin (version 1). */
  tree_hash_version?: number;
  repos: { path: string; diff: GitValue; untracked: Untracked[] }[];
}

/** The git state of one turn as `history` returns it: a manifest by reference, or the inline form. */
export interface TurnGit {
  pane: string;
  tree_hash?: string;
  error?: string;
  manifest?: { sha256: string; size: number };
  checkpoint?: Checkpoint;
  changes?: Changes;
}
export interface CapturedTurn {
  turn_id: string;
  /** For a turn of a Paseo pane this is the pane (agent) id. */
  session_id: string;
  ended_at: number;
  git?: TurnGit;
}

/** Where a replay reads from: the history of one owner and the blobs of the turns. */
export interface ReplaySource {
  turn(turnId: string): Promise<CapturedTurn | null>;
  /** The turns of `session` that ended at or before `turn` (not `turn` itself), newest first. */
  turnsBefore(turn: CapturedTurn, session: string): AsyncIterable<CapturedTurn>;
  /** `length` bytes of a blob that the turn names, from `offset`. */
  blobSlice(turnId: string, sha256: string, offset: number, length: number): Promise<{ size: number; data: Buffer }>;
}

/** The two calls of the history routes; `sourceOf` builds a `ReplaySource` on them. */
export interface HistoryApi {
  history(q: { turn_id?: string; session_id?: string; limit: number; offset: number }): Promise<{ turns: CapturedTurn[]; next_offset: number | null }>;
  blob(q: { turn_id: string; sha256: string; offset: number; length: number }): Promise<{ size: number; data: string }>;
}

const SLICE = 4 * 1024 * 1024;

export function sourceOf(api: HistoryApi): ReplaySource {
  return {
    async turn(turnId) {
      return (await api.history({ turn_id: turnId, limit: 1, offset: 0 })).turns.find((t) => t.turn_id === turnId) ?? null;
    },
    async *turnsBefore(turn, session) {
      for (let offset: number | null = 0; offset !== null; ) {
        const page = await api.history({ session_id: session, limit: 200, offset });
        for (const t of page.turns) if (t.turn_id !== turn.turn_id && t.ended_at <= turn.ended_at) yield t;
        offset = page.next_offset;
      }
    },
    async blobSlice(turnId, sha256, offset, length) {
      const s = await api.blob({ turn_id: turnId, sha256, offset, length });
      return { size: s.size, data: Buffer.from(s.data, "base64") };
    },
  };
}

/** Streams a stored value to `sink` slice by slice and checks its size and sha256 at the end; nothing is held as a whole. */
export async function streamValue(src: ReplaySource, turnId: string, v: GitValue, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
  if (typeof v === "string") return sink(Buffer.from(v, "base64"));
  const hash = createHash("sha256");
  let offset = 0;
  while (offset < v.size) {
    checkAbort();
    const s = await src.blobSlice(turnId, v.sha256, offset, Math.min(SLICE, v.size - offset));
    if (s.data.length === 0) throw new ReplayError(`blob ${v.sha256} ended at ${offset} of ${v.size} bytes`);
    hash.update(s.data);
    await sink(s.data);
    offset += s.data.length;
  }
  if (hash.digest("hex") !== v.sha256) throw new ReplayError(`blob ${v.sha256} does not match its hash`);
}

export async function readValue(src: ReplaySource, turnId: string, v: GitValue): Promise<Buffer> {
  const parts: Buffer[] = [];
  await streamValue(src, turnId, v, async (c) => void parts.push(c));
  return Buffer.concat(parts);
}
