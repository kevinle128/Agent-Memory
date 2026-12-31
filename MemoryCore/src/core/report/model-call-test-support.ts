/** Invented model calls and a reader of the file that keeps them, for tests. */

import { createRequire } from "node:module";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import type { ModelCallRecord } from "./llm-call-types.js";
import { MODEL_CALLS_FILE } from "./model-call-store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export const modelCall = (over: Partial<ModelCallRecord> = {}): ModelCallRecord => ({
  createdAtMs: 1_790_000_000_000, durationMs: 12, stage: "memory.l1-extract", model: "model-x", teamId: "team-1", userId: "user-1",
  system: "SYSTEM RULES", prompt: "the question", answer: "the answer", sessions: [{ userId: "user-1", sessionId: "sess-1" }], ...over,
});

export function queryModelCalls(dir: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dir, MODEL_CALLS_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** Each record with its texts unpacked and the sessions it names, in the order of the writes. */
export function storedCalls(dir: string): (Record<string, unknown> & { system: string; prompt: string; answer: string; sessions: string[] })[] {
  const text = (blob: unknown) => gunzipSync(blob as Uint8Array).toString("utf8");
  const sessions = queryModelCalls(dir, "SELECT call_id, user_id, session_id FROM model_call_sessions ORDER BY rowid");
  return queryModelCalls(dir, "SELECT c.*, t.text AS system FROM model_calls c JOIN model_call_texts t ON t.sha256 = c.system_sha ORDER BY c.rowid")
    .map((row) => ({
      ...row,
      system: String(row.system), prompt: text(row.prompt), answer: text(row.answer),
      sessions: sessions.filter((s) => s.call_id === row.id).map((s) => `${s.user_id}/${s.session_id}`),
    }));
}
