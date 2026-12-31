/**
 * The request and answer of one call as the Langfuse of a team holds it. A record of the old form holds the request. A
 * record of the new form holds ranges: the request is put together from the text of its conversation and compared with its
 * hash. No error here quotes a session.
 */

import { hash } from "node:crypto";
import { rebuild, type Range } from "./conversation.js";
import { readCallRecord, readConversation, type LangfuseConnection } from "./langfuse-client.js";
import { conversationRecordId, pause } from "./langfuse-trace.js";

/** What one packet, or one request of a page, has read, so that the text of a conversation is read once for all its calls. */
export interface LangfuseReads {
  calls: Map<string, ReturnType<typeof readCallRecord>>;
  conversations: Map<string, ReturnType<typeof readConversation>>;
}

export const langfuseReads = (): LangfuseReads => ({ calls: new Map(), conversations: new Map() });

function once<T>(done: Map<string, T>, key: string, read: () => T): T {
  let found = done.get(key);
  if (found === undefined) done.set(key, (found = read()));
  return found;
}

/** `not_ready`: the record is there, and Langfuse does not have, or not yet, all that gives its request. Null: no such call. */
export type LangfuseCall = { request: string; response: string; cut: boolean } | "not_ready" | null;

export async function readLangfuseCall(cfg: LangfuseConnection, reads: LangfuseReads, q: { traceId: string; id: string }): Promise<LangfuseCall> {
  const record = await once(reads.calls, `${q.traceId}/${q.id}`, () => readCallRecord(cfg, q));
  if (!record) return null;
  const { answer: response, cut } = record;
  if (Number.isNaN(record.n)) return { request: record.ranges, response, cut };

  const traceId = record.conversation;
  const conversation = await once(reads.conversations, traceId, () => readConversation(cfg, { traceId, id: conversationRecordId(traceId) }));
  if (!conversation || !(conversation.cursor >= record.n)) return "not_ready";
  // Two pauses let other requests in before the long steps: the first after a network read ends in the same turn of the event loop.
  await pause();
  await pause();
  let request: Buffer;
  try {
    request = rebuild(JSON.parse(record.ranges) as Range[], (at, length) => conversation.text.subarray(at, at + length));
  } catch {
    // A list of ranges that was cut or damaged.
    return "not_ready";
  }
  if (hash("sha256", request, "hex") !== record.sha256) return "not_ready";
  await pause();
  return { request: request.toString("utf8"), response, cut };
}
