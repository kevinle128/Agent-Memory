/**
 * The packet of one stored use: the text of the skill and the history of its task. The text of a body is read from the
 * rows of its turn, or from the Langfuse of the team when the rows are gone. No error here quotes a session.
 */

import { langfuseReads, readLangfuseCall, type LangfuseReads } from "../device-capture/conversation-read.js";
import { LangfuseError, listCalls, readCall, type LangfuseConnection, type RawCall } from "../device-capture/langfuse-client.js";
import { callRecordId, pause, turnTraceId } from "../device-capture/langfuse-trace.js";
import { asRecord, jsonOf, parseJson, readHttp } from "../device-capture/parse.js";
import { ownSkillText, skillBodyParts, skillBodyText, skillTextSha, type SkillLoad } from "../device-capture/skill-loads.js";
import type { CaptureRow, StoredSkillLoad, TurnCall, TurnRecord } from "../device-capture/store.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { NoLoadLine, packetAsync, readText, type PacketMeta } from "./packet.js";

export interface UsePacketInput {
  use: StoredSkillLoad;
  /** The items of the task of the use, in order. */
  items: readonly SessionItem[];
  /** The loads of the same task, the use among them or not. */
  loads: readonly StoredSkillLoad[];
  rowsForTurn: (turn: TurnRecord) => Promise<CaptureRow[]>;
  /** The calls of a turn that stand in a conversation; a turn without one is read as one from before the conversations. */
  turnCalls?: (turn: TurnRecord) => TurnCall[];
  /** The Langfuse of the team of the use; null when the team has none. */
  langfuse: LangfuseConnection | null;
}

export type UsePacket =
  /** `loadOfBody` leads from the id of each body item to the item key of its load. */
  | { state: "packet"; text: string; meta: Omit<PacketMeta, "id">; loadOfBody: Record<string, string> }
  /** `other_load_no_text`: the text of the use is there, and the text of another load of its task is not. */
  | { state: "unjudgeable"; reason: "no_skill_text" | "no_load_line" | "other_load_no_text" }
  /** `conversation_not_ready`: the text is not found, and Langfuse does not give the request of every call of a turn. */
  | { state: "wait"; reason: "langfuse_unreachable" | "langfuse_keys_refused" | "langfuse_not_connected" | "conversation_not_ready" };

type Unmade = Exclude<UsePacket, { state: "packet" }>;

const NO_TEXT: Unmade = { state: "unjudgeable", reason: "no_skill_text" };
const NO_LINE: Unmade = { state: "unjudgeable", reason: "no_load_line" };
/** A call starts at its first row, shortly before the request that names the time of a load. */
const BEFORE_LOAD_MS = 24 * 60 * 60_000;
/** A team admin chooses the address: a server that always names a next page must not hold the read. */
const MAX_PAGES = 20;

const streamOf = (turn: TurnRecord) => `${turn.deviceId}/${turn.streamId}`;
const keyOf = ({ turn, load }: StoredSkillLoad) => `${streamOf(turn)}/${load.itemKey}`;
/** The second skill of one shell command has the key of its call and a number. */
const callKeyOf = (l: StoredSkillLoad) => keyOf(l).replace(/#\d+$/, "");
/** The row number of an item; NaN for an item that came from no row. */
const rowOf = (item: SessionItem) => Number(/\/s(\d+)$/.exec(item.call)?.[1]);

/** The one body part of these requests that is the text of the load; none when the parts that fit differ. */
function partOf(requests: unknown[], load: SkillLoad): string | undefined {
  const fits = requests
    .flatMap((r) => {
      const messages = asRecord(r).messages;
      return Array.isArray(messages) ? skillBodyParts(messages) : [];
    })
    .filter((p) => skillTextSha(skillBodyText(p.text)) === load.sha256 && (!load.callId || p.resultIds.includes(load.callId)));
  const texts = new Set(fits.map((p) => p.text));
  return texts.size === 1 ? fits[0]!.text : undefined;
}

/** The requests in the rows of a turn at the time of the load, without those of a subagent. */
async function requestsOfRows(rows: CaptureRow[], at: number): Promise<unknown[]> {
  const requests: unknown[] = [];
  for (const r of rows) {
    if (r.kind !== "req" || !r.raw || r.t !== at) continue;
    const http = await readHttp(Buffer.from(r.raw, "base64"));
    const body = http && !http.headers["x-claude-code-agent-id"] ? jsonOf(http) : null;
    // A row whose request cannot be read counts as gone.
    if (body) requests.push(body);
  }
  return requests;
}

/**
 * The requests of the calls that ran in the turn at the time of the load. A call that the export cut gives none. For a turn
 * with `calls` in a conversation, a record of the new form counts only when the list names it.
 */
async function requestsOfLangfuse(cfg: LangfuseConnection, turn: TurnRecord, at: number, calls: TurnCall[], reads: LangfuseReads): Promise<unknown[]> {
  const traceId = turnTraceId(turn);
  // A turn can be longer than the time before a load: then the list begins where its conversation began.
  const from = Math.min(at - BEFORE_LOAD_MS, ...calls.map((c) => c.startedAt));
  const listed: RawCall[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    if (pages++ === MAX_PAGES) throw new LangfuseError("LANGFUSE_UNREACHABLE", "too many pages of calls");
    const page: Awaited<ReturnType<typeof listCalls>> = await listCalls(cfg, { traceId, fromStartTime: new Date(from).toISOString(), ...(cursor && { cursor }) });
    listed.push(...page.calls);
    cursor = page.cursor;
  } while (cursor);
  const own = new Set(calls.map((c) => callRecordId(traceId, c.seq)));
  const found: { record: RawCall; request: unknown }[] = [];
  // Langfuse is not trusted to keep to the trace that was asked for.
  for (const record of listed.filter((c) => c.trace_id === traceId && Date.parse(c.started_at) <= at && at <= Date.parse(c.ended_at))) {
    // A record of the new form that the list does not name is of a subagent or another team, or is not proved.
    if (calls.length && record.call !== undefined && !own.has(record.id)) continue;
    const call = calls.length ? await readLangfuseCall(cfg, reads, { traceId, id: record.id }) : await readCall(cfg, { traceId, id: record.id });
    if (call && call !== "not_ready" && !call.cut) {
      await pause();
      found.push({ record, request: parseJson(call.request) });
    }
  }
  // A call can have a record of each form: the new one counts.
  const replaced = new Set(found.filter((f) => own.has(f.record.id)).map((f) => f.record.exchange));
  return found.filter((f) => !replaced.has(f.record.id)).map((f) => f.request);
}

/** True when Langfuse gives the request of every call of the list. The newest call is asked first, as it arrives last. */
async function allCallsThere(cfg: LangfuseConnection, turn: TurnRecord, calls: TurnCall[], reads: LangfuseReads): Promise<boolean> {
  const traceId = turnTraceId(turn);
  for (const { seq } of calls) {
    const call = await readLangfuseCall(cfg, reads, { traceId, id: callRecordId(traceId, seq) });
    if (!call || call === "not_ready") return false;
  }
  return true;
}

async function bodyOf({ turn, load }: StoredSkillLoad, input: UsePacketInput, reads: LangfuseReads): Promise<string | Unmade> {
  // Rows that are gone or cannot be opened are the same here: Langfuse has the turn or nothing has.
  const rows = await input.rowsForTurn(turn).catch(() => []);
  const requests = await requestsOfRows(rows, load.ts);
  if (requests.length > 0) return partOf(requests, load) ?? NO_TEXT;
  if (!input.langfuse) return { state: "wait", reason: "langfuse_not_connected" };
  const calls = input.turnCalls?.(turn) ?? [];
  try {
    const part = partOf(await requestsOfLangfuse(input.langfuse, turn, load.ts, calls, reads), load);
    if (part !== undefined) return part;
    // "No text" is stored as final, so it is said only when no call of the list is left to arrive.
    return (await allCallsThere(input.langfuse, turn, calls, reads)) ? NO_TEXT : { state: "wait", reason: "conversation_not_ready" };
  } catch (e) {
    if (!(e instanceof LangfuseError)) throw e;
    return { state: "wait", reason: e.code === "LANGFUSE_KEYS_REFUSED" ? "langfuse_keys_refused" : "langfuse_unreachable" };
  }
}

/** The order of the loads: their time, then the row and the place in it, which two bodies of one request differ in. */
export function inOrder(a: SkillLoad, b: SkillLoad): number {
  return a.ts - b.ts || a.itemKey.localeCompare(b.itemKey, "en", { numeric: true });
}

/** After its call; without a call, after the last item of its row or an earlier one, in its stream or in time. */
export function placeOf(items: readonly SessionItem[], of: StoredSkillLoad): number {
  if (of.load.callId) {
    const call = items.findIndex((i) => i.key === callKeyOf(of));
    return call < 0 ? -1 : call + 1;
  }
  const stream = `${streamOf(of.turn)}/`;
  const row = Number(/^s(\d+)\./.exec(of.load.itemKey)?.[1]);
  return items.findLastIndex((i) => (i.key.startsWith(stream) ? rowOf(i) <= row : i.ts <= of.load.ts)) + 1;
}

export async function buildUsePacket(input: UsePacketInput): Promise<UsePacket> {
  const { use } = input;
  let text = "";
  // The line that shows the load: its call, or the body of a slash command, which has no call.
  let line = callKeyOf(use);
  if (use.load.how === "read") {
    const call = input.items.find((i) => i.key === line);
    if (call?.type !== "tool_call") return NO_LINE;
    if (call.name === "Read" || call.name === "read_file") text = readText(call.name, call.result ?? "");
    else {
      // A shell call can print several skills: each load takes its own part.
      const ofCall = new Map([...input.loads, use].filter((l) => callKeyOf(l) === line).map((l) => [keyOf(l), l.load.name]));
      text = ownSkillText(call.name, call.result ?? "", use.load, [...ofCall.values()]).trim();
    }
    if (!text) return NO_TEXT;
  } else if (use.load.how === "skill_call") return NO_TEXT;

  const items = [...input.items];
  const loadOfBody: Record<string, string> = {};
  const bodies = new Map([use, ...input.loads].filter((l) => l.load.how === "body").map((l) => [keyOf(l), l]));
  let ownGone = false;
  let otherGone = false;
  // One read of each record for the packet: the text of a conversation can be tens of megabytes.
  const reads = langfuseReads();
  for (const [key, of] of [...bodies].sort(([, a], [, b]) => inOrder(a.load, b.load))) {
    const part = await bodyOf(of, input, reads);
    if (typeof part !== "string") {
      // A wait ends the build; a text that is gone is noted, so that the reason says which one.
      if (part.state === "wait") return part;
      if (key === keyOf(use)) ownGone = true;
      else otherGone = true;
      continue;
    }
    const id = `${streamOf(of.turn)}/body.${of.load.itemKey}`;
    if (key === keyOf(use)) {
      text = skillBodyText(part);
      if (!use.load.callId) line = id;
    }
    const at = placeOf(items, of);
    if (at < 0) continue;
    const row = `${streamOf(of.turn)}/${of.load.itemKey.split(".")[0]}`;
    items.splice(at, 0, { id, key: id, call: row, turn: "", ts: of.load.ts, type: "user_message", text: part });
    loadOfBody[id] = key;
  }
  if (ownGone || !text) return NO_TEXT;
  if (otherGone) return { state: "unjudgeable", reason: "other_load_no_text" };

  try {
    // A row number is unique in its stream only, so the packet names each item by its key.
    const made = await packetAsync({ skill: use.load.name, text, items: items.map((i) => ({ ...i, id: i.key })), load: line, partial: use.load.partial });
    return { state: "packet", ...made, loadOfBody };
  } catch (e) {
    if (e instanceof NoLoadLine) return NO_LINE;
    throw e;
  }
}
