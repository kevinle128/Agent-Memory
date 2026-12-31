/**
 * A Langfuse that holds what the export sends to it. As the real one it lists only generations, from the asked time on, and
 * gives the span of a conversation by its id.
 */
import type { LangfuseSender } from "./langfuse-export.js";
import { fakeLangfuse, sendJson } from "./test-support.js";

export interface Stored {
  id: string;
  traceId: string;
  type?: string;
  userId?: string;
  sessionId?: string;
  startTime: string;
  endTime: string;
  input?: string;
  output?: string;
  metadata: Record<string, string>;
}

const METADATA = "langfuse.observation.metadata.";

/** A span of the export as Langfuse holds it. */
export function storedOf(span: { spanId: string; traceId: string; startTimeUnixNano: string; endTimeUnixNano: string; attributes: { key: string; value: { stringValue: string } }[] }): Stored {
  const attr = (key: string) => span.attributes.find((a) => a.key === key)?.value.stringValue;
  const time = (nano: string) => new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
  return {
    id: span.spanId, traceId: span.traceId, type: attr("langfuse.observation.type"), userId: attr("user.id"), sessionId: attr("session.id"),
    startTime: time(span.startTimeUnixNano), endTime: time(span.endTimeUnixNano), input: attr("langfuse.observation.input"), output: attr("langfuse.observation.output"),
    metadata: Object.fromEntries(span.attributes.filter((a) => a.key.startsWith(METADATA)).map((a) => [a.key.slice(METADATA.length), a.value.stringValue])),
  };
}

export async function langfuseStandIn() {
  const records = new Map<string, Stored>();
  /** `anyRecord`: a list comes back with every generation, as from a server that keeps to nothing but a record id. */
  const state = { anyRecord: false };
  const server = await fakeLangfuse((req, res) => {
    const filters = JSON.parse(req.query.get("filter") ?? "[]") as { column: string; value: string & string[] }[];
    const of = (column: string) => filters.find((f) => f.column === column)?.value;
    const asked = {
      id: of("id"), traces: of("traceId"), trace: req.query.get("traceId"), session: req.query.get("sessionId"), user: req.query.get("userId"),
      from: req.query.get("fromStartTime") ?? "", generations: req.query.get("type") === "GENERATION",
    };
    const all = [...records.values()]
      .filter((r) => (!asked.generations || r.type === "generation") && r.startTime >= asked.from)
      .filter(
        (r) => (!asked.id || [asked.id].flat().includes(r.id)) && (state.anyRecord || ((!asked.traces || asked.traces.includes(r.traceId)) && (!asked.trace || r.traceId === asked.trace) && (!asked.session || r.sessionId === asked.session) && (!asked.user || r.userId === asked.user))),
      )
      .sort((a, b) => b.startTime.localeCompare(a.startTime));
    const at = Number(req.query.get("cursor") ?? 0);
    const size = Number(req.query.get("limit") ?? 100);
    sendJson(res, { data: all.slice(at, at + size), meta: at + size < all.length ? { cursor: String(at + size) } : {} });
  });
  const sender: LangfuseSender = {
    send: async (json) => {
      for (const span of JSON.parse(json).resourceSpans[0].scopeSpans[0].spans) records.set(span.spanId, storedOf(span));
      return { outcome: "sent" };
    },
  };
  return { records, state, server, sender, connection: { host: server.url, publicKey: "pk", secretKey: "sk" } };
}
