import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DeviceCaptureService, type CaptureBatch, type L0Sink } from "../../src/device-capture/service.js";
import { DeviceCaptureStore } from "../../src/device-capture/store.js";
import { READ_ALL } from "../../src/device-capture/read-access.js";
import { claudeExchangeRows } from "../../src/device-capture/test-support.js";
import { sourceOf, type CapturedTurn, type ReplaySource } from "./source.js";
import type { Pane } from "./snapshot-double.js";

/** Shared pieces of the replay tests: a hermetic git environment, local remotes, and a real Core capture store with the history routes on it. */

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const CHUNK = 192 * 1024;
const T0 = Date.parse("2026-12-09T04:00:00Z");
const A = { deviceId: "dev-a", userId: "user-a" };

export interface Sandbox {
  root: string;
  restore(): void;
}

/** A temp folder with a git setup that does not read the user's: identity, `main`, and local-file transport allowed. */
export function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "replay-")));
  const config = join(root, "gitconfig");
  writeFileSync(config, "[user]\n\temail = t@t\n\tname = t\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n[commit]\n\tgpgsign = false\n");
  const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HOME"] as const;
  const saved = keys.map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", HOME: root });
  return {
    root,
    restore() {
      for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const gitOk = (cwd: string, ...a: string[]) => {
  try {
    return git(cwd, ...a);
  } catch {
    return "";
  }
};
export function write(path: string, text: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A bare remote with one commit on `main`, and the clone that made it. It filters and gives any commit, like a hosted server. */
export function bare(root: string, name: string, files: Record<string, string> = { readme: `${name}\n`, ".gitignore": "node_modules/\n*.local\nbuild/\n" }, strict = false): { remote: string; seed: string } {
  const remote = join(root, `${name}.git`);
  const seed = join(root, `seed-${name}`);
  git(root, "init", "-q", "--bare", remote);
  // A strict remote is a server that cannot filter and does not give a commit by its id.
  if (!strict) git(remote, "config", "uploadpack.allowFilter", "true"), git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(root, "clone", "-q", remote, seed);
  for (const [p, t] of Object.entries(files)) write(join(seed, p), t);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return { remote, seed };
}

let seq = 0;
let clock = 0;

/** A real Core capture store (the service the history routes read) and a way to put a snapshot of a pane into it. */
export function coreStore() {
  const dir = mkdtempSync(join(tmpdir(), "replay-core-"));
  const store = new DeviceCaptureStore(join(dir, "metadata.db"));
  store.init();
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => T0,
    log: { info: () => undefined, warn: () => undefined },
  });
  const stage = (blob: Buffer) => {
    const total = Math.ceil(blob.length / CHUNK) || 1;
    const sha256 = sha(blob);
    for (let index = 0; index < total; index++) service.ingestPart(A, { stream_id: "s1", seq: 0, upload_id: sha256, sha256, total, index, data: blob.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64") });
    return { sha256, size: blob.length, total };
  };
  /** Every history query a replay made, to check what it asked for. */
  const calls: { turn_id?: string; session_id?: string }[] = [];
  const source: ReplaySource = sourceOf({
    history: async (q) => (calls.push(q), await service.history("user-a", READ_ALL, { limit: q.limit, offset: q.offset, turnId: q.turn_id })) as unknown as { turns: CapturedTurn[]; next_offset: number | null },
    blob: async (q) => {
      const s = service.gitBlobSlice("user-a", READ_ALL, { turnId: q.turn_id, sha256: q.sha256, offset: q.offset, length: q.length });
      if (!s) throw new Error(`no such blob ${q.sha256} in turn ${q.turn_id}`);
      return s;
    },
  });
  return {
    source,
    calls,
    service,
    close: () => {
      store.close?.();
      rmSync(dir, { recursive: true, force: true });
    },
    /** A turn that carries no git field, of a session that never had a snapshot (a pane with no task link, or a native turn). */
    async turnWithoutGit(session: string): Promise<string> {
      const n = ++seq;
      const id = `${session}-${n}-plain`;
      const endedAt = T0 + ++clock * 1000;
      const from = n * 3 - 2;
      const rows = claudeExchangeRows(from, "ag1", `question ${id}`, `answer ${id}`, endedAt - 500) as CaptureBatch["rows"];
      const body = { turn_id: id, session_id: session, tool: "claude", key: { agent: session, pid: null }, end_seq: from + 2, ended_at: endedAt, injected: null };
      await service.ingest(A, { batch_id: `b-${id}`, stream_id: "s1", from_seq: from, to_seq: from + 2, rows, turns: [{ ...body, d: sha(JSON.stringify(body)) } as never] });
      return id;
    },
    /** One turn of a pane: its git snapshot goes up as the plugin sends it (manifest and blobs as staged chunks). `stored` is false for a quiet turn, which carries no git field. The session of the turn is the pane, as for a Paseo hook turn. */
    async turn(pane: Pane, label: string): Promise<{ id: string; stored: boolean }> {
      const snap = await pane.take();
      const n = ++seq;
      const id = `${pane.id}-${n}-${label.replace(/\W+/g, "-").slice(0, 30)}`;
      const endedAt = T0 + ++clock * 1000;
      let git: unknown;
      if (snap) {
        for (const blob of snap.blobs.values()) stage(blob);
        const manifest = stage(Buffer.from(JSON.stringify(snap.content)));
        git = { pane: pane.id, tree_hash: snap.treeHash, manifest };
      }
      const from = n * 3 - 2;
      const rows = claudeExchangeRows(from, "ag1", `question ${id}`, `answer ${id}`, endedAt - 500) as CaptureBatch["rows"];
      const body = { turn_id: id, session_id: pane.id, tool: "claude", key: { agent: pane.id, pid: null }, end_seq: from + 2, ended_at: endedAt, injected: null, ...(git ? { git } : {}) };
      const mark = { ...body, d: sha(JSON.stringify(body)) };
      await service.ingest(A, { batch_id: `b-${id}`, stream_id: "s1", from_seq: from, to_seq: from + 2, rows, turns: [mark as never] });
      return { id, stored: snap !== null };
    },
  };
}
