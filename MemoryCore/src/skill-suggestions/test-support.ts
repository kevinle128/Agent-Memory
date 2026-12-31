/** A capture service with a fake L0 sink and identity, a clock, and the search started on it. */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "../device-capture/service.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { httpRequest, httpResponse, sse } from "../device-capture/test-support.js";
import { SkillSuggestionStore } from "./store.js";
import { startSkillSuggestions, type DueSession, type SkillSuggestionOptions } from "./worker.js";

export const T0 = Date.parse("2026-12-20T04:00:00Z");
export const IDLE_MS = 3 * 60 * 60_000;
export const USER = { deviceId: "dev-a", userId: "user-a" };
/** A second person of the same team. */
export const OTHER_USER = { deviceId: "dev-b", userId: "user-b" };

/** `dir` opens an earlier folder again, as a restart of Core does; `sessionsFile` sets the switch of the second capture file. */
export function setup(o: { dir?: string; sessionsFile?: boolean } = {}) {
  const dir = o.dir ?? mkdtempSync(path.join(tmpdir(), "ss-"));
  const file = path.join(dir, "metadata.db");
  const store = new DeviceCaptureStore(file, { sessionsFile: o.sessionsFile });
  store.init();
  const clock = { now: T0 };
  /** Sessions whose history cannot be written, and users with no team. */
  const failL0 = new Set<string>();
  const noTeam = new Set<string>();
  const l0: string[] = [];
  /** The rows of the history as capture writes them. */
  const l0Rows: Parameters<L0Sink["upsert"]>[0] = [];
  const notified: unknown[] = [];
  const logs: string[] = [];
  const sink: L0Sink = {
    upsert: async (records) => {
      if (records.some((r) => failL0.has(String(r.sessionId)))) throw new Error("L0 write failed");
      for (const r of records) l0.push(String(r.messageText));
      l0Rows.push(...records);
    },
    deleteIds: async () => {},
  };
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async (userId, taskTeamId) => {
      if (noTeam.has(userId)) return { teamId: null, identity: null, reason: "no_team" };
      const teamId = taskTeamId ?? "team-1";
      return { teamId, identity: { teamId, agentId: "agent-1", taskId: "default" }, reason: null };
    },
    // A turn that carries the task `<team>/<n>` belongs to that team.
    checkTask: async ({ claim }) => ({ taskId: claim, teamId: claim ? claim.split("/")[0]! : null, refused: false }),
    afterL0: async (n) => void notified.push(n),
    now: () => clock.now,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  const ingest = async (batch: CaptureBatch, who = USER) => {
    const out = await service.ingest(who, batch);
    await service.settle();
    return out;
  };

  const runs: DueSession[] = [];
  /** What a run does; a test replaces it. */
  const h: { handler: (s: DueSession) => Promise<void>; models?: SkillSuggestionOptions["models"]; team?: SkillSuggestionOptions["team"]; analysisModels?: SkillSuggestionOptions["analysisModels"] } = {
    handler: async (s) => void runs.push(s),
  };
  const start = () => {
    // As on an install where the search ran before: with the switch off, the history file gets no new table.
    new SkillSuggestionStore(store.connection()).init({ now: clock.now });
    const models = async () => (await h.models?.()) ?? {};
    const team = async (teamId: string, userId: string) => (await h.team?.(teamId, userId)) ?? { on: true, wasOn: () => true };
    const analysisModels = async () => (await h.analysisModels?.()) ?? {};
    return startSkillSuggestions(true, { capture: store, run: (s) => h.handler(s), models, team, analysisModels, now: () => clock.now, log: { warn: (m) => logs.push(m) } })!;
  };
  const state = (sessionId: string) =>
    store.connection().prepare("SELECT * FROM skill_suggestion_sessions WHERE session_id = ?").get(sessionId) as
      | { user_id: string; status: string; reason: string; tries: number; next_at: number; first_turn_end: number; last_turn_end: number; covered_turn_end: number | null }
      | undefined;
  const cleanup = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, file, store, service, clock, failL0, noTeam, l0, l0Rows, notified, logs, runs, h, start, ingest, state, cleanup };
}

// ── Claude exchanges as the recorder writes them ─────────────────────────────────────────────────

export interface Reply {
  thinking?: string;
  text?: string;
  tool?: { id: string; name: string; input: unknown };
  /** The stream is cut before its end events. */
  cut?: boolean;
  /** An HTTP status of a failed request; the reply then holds only the error. */
  status?: number;
}

export function claudeReply(reply: Reply): string {
  const blocks: unknown[] = [];
  if (reply.thinking) blocks.push({ type: "thinking", thinking: reply.thinking });
  if (reply.text) blocks.push({ type: "text", text: reply.text });
  if (reply.tool) blocks.push({ type: "tool_use", ...reply.tool });
  const events: unknown[] = [{ type: "message_start", message: { id: "m", role: "assistant", content: [] } }];
  blocks.forEach((block, index) => events.push({ type: "content_block_start", index, content_block: block }, { type: "content_block_stop", index }));
  if (!reply.cut) events.push({ type: "message_stop" });
  return sse(...events);
}

export const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
export const assistantText = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
export const toolUse = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] });
export const toolResult = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });

let exchange = 0;
/** One request and its reply: three rows from `seq`. */
export function claudeCall(seq: number, agent: string, messages: unknown[], reply: Reply, headers: Record<string, string> = {}, t = T0): CaptureRow[] {
  const ex = `x${++exchange}`;
  const req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, stream: true, messages }, headers);
  const status = reply.status ?? 200;
  const res = httpResponse(status, reply.status ? '{"type":"error","error":{"type":"overloaded_error"}}' : claudeReply(reply), { chunk: true });
  return [
    { seq, t, kind: "open", ex, tool: "claude", agent },
    { seq: seq + 1, t, kind: "req", ex, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: req.toString("base64") },
    { seq: seq + 2, t: t + 5, kind: "res", ex, tool: "claude", agent, pid: null, status, raw: res.toString("base64") },
  ];
}

/** The `tool_use` and `tool_result` blocks of one call. */
export interface ToolBlocks {
  tool_use: { id: string; name: string; input: unknown };
  tool_result: unknown;
}

/** The calls of a fixture file, as the Claude provider captures them. */
export function parentLinkCases(name: "paseo-create-agent" | "slp-seat-create"): (ToolBlocks & { kind: string })[] {
  return JSON.parse(readFileSync(new URL(`./__fixtures__/parent-link-${name}.json`, import.meta.url), "utf8")).cases;
}

/** A turn of `calls` model calls: every one but the last asks for a tool. The first ones make the calls of `made`. */
export function toolLoop(seq: number, agent: string, calls: number, question = "fix the failing build", made: ToolBlocks[] = []): CaptureRow[] {
  const messages: unknown[] = [userText(question)];
  const rows: CaptureRow[] = [];
  for (let i = 1; i <= calls; i++) {
    const id = `tool-${agent}-${i}`;
    const own = made[i - 1];
    const tool = own ? { id: own.tool_use.id, name: own.tool_use.name, input: own.tool_use.input } : { id, name: "Bash", input: { command: "ls" } };
    rows.push(...claudeCall(seq + (i - 1) * 3, agent, [...messages], i < calls ? { tool } : { text: "Done." }));
    if (own) messages.push({ role: "assistant", content: [own.tool_use] }, { role: "user", content: [own.tool_result] });
    else messages.push(toolUse(id), toolResult(id));
  }
  return rows;
}

/** The end of a turn of the session `sess-<agent>`. */
export const mark = (turn: string, agent: string, endSeq: number, over: Partial<CaptureTurnMark> = {}): CaptureTurnMark => ({
  turn_id: turn, session_id: `sess-${agent}`, tool: "claude", key: { agent, pid: null }, end_seq: endSeq, ended_at: T0 + 1000, injected: null, ...over,
});

export const batch = (id: string, from: number, to: number, rows: CaptureRow[], turns: CaptureTurnMark[] = [], stream = "s1"): CaptureBatch => ({
  batch_id: id, stream_id: stream, from_seq: from, to_seq: to, rows, turns,
});

/** One turn of one model call that answers `question`. */
export const oneTurn = (turn: string, agent: string, seq: number, over: Partial<CaptureTurnMark> = {}, question = "what changed?"): CaptureBatch =>
  batch(`b-${turn}`, seq, seq + 2, claudeCall(seq, agent, [userText(question)], { text: "Nothing." }), [mark(turn, agent, seq + 2, over)]);
