import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VectorStore } from "../store/sqlite/memory-store.js";
import { maskKeepingIds, MODEL_CALLS_FILE } from "./model-call-store.js";
import { modelCall, queryModelCalls } from "./model-call-test-support.js";

// Whether a record is written depends on the free space, so no test may depend on the disk of its machine.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bsize: 4096, bavail: 1e9 }) }));

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** Invented secrets, built from parts so that no scanner takes them for real ones. */
const HEX40 = "0123456789abcdef".repeat(3).slice(0, 40);
const HEX64 = "fedcba9876543210".repeat(4);
const GLPAT = ["gl", "pat-", "a1B2c3D4".repeat(3)].join("");
const AKIA = ["AK", "IA", "ABCD2345".repeat(2)].join("");
const JWT = ["ey", "JhbGciOiJ9", ".", "eyJzdWIiOiIxIn0", ".", "c2lnbmF0dXJl"].join("");
const PRIVATE_KEY = ["-----BEGIN ", "PRIVATE KEY-----\n", "MIIEvQIBADANBgkq".repeat(3), "\n-----END ", "PRIVATE KEY-----"].join("");

describe("maskKeepingIds", () => {
  it.each([
    ["api_key=", (v: string) => `api_key=${v}`],
    ["GITHUB_TOKEN=", (v: string) => `GITHUB_TOKEN=${v}`],
    ["Bearer", (v: string) => `Authorization: Bearer ${v}`],
    ["?token=", (v: string) => `https://example.com/x?token=${v}&a=1`],
    ['"password": "', (v: string) => `{"password": "${v}"}`],
    ["address password", (v: string) => `postgres://reader:${v}@example.com/db`],
    ["sk-", (v: string) => `use sk-${v} here`],
    ["Authorization: token", (v: string) => `curl -H "Authorization: token ${v}" https://example.com`],
    ["--token", (v: string) => `deploy --token ${v} --now`],
    ["a key setting", (v: string) => `export SIGNING_KEY=${v}`],
    ["a token in an address", (v: string) => `git clone https://${v}@example.com/repo.git`],
    ["curl -u", (v: string) => `curl -u reader:${v} https://example.com`],
    ["words before it", (v: string) => `the api key of the runner is ${v}`],
    ["a name on the line before", (v: string) => `token:\n${v}`],
    ["a Vietnamese name", (v: string) => `mật khẩu là ${v}`],
  ])("hides a long hex value after %s", (_name, text) => {
    for (const value of [HEX40, HEX64]) {
      const masked = maskKeepingIds(text(value));
      expect(masked).not.toContain(value);
      expect(masked).toContain("[redacted]");
    }
  });

  it.each([["a GitLab token", GLPAT], ["an AWS key id", AKIA], ["a JWT", JWT], ["a private key", PRIVATE_KEY]])("hides %s", (_name, secret) => {
    const masked = maskKeepingIds(`before ${secret} after`);
    expect(masked).not.toContain(secret);
    expect(masked).toContain("before ");
  });

  it("does not keep an id whose session part is a secret", () => {
    for (const secret of [GLPAT, AKIA, `x_sk-${"abcd1234".repeat(2)}`, `x:sk-${"abcd1234".repeat(2)}`]) {
      const id = `l0_${secret}_1790000000000_0_ab12cd`;
      expect(maskKeepingIds(`[${id}] said`)).not.toContain(secret);
    }
  });

  it.each([
    ["the id of a captured turn", `[l0-${HEX40}] [user] said`],
    ["the id of a hook message", `[l0_${"0f8fad5b-d9cb-469f-a165-70867728950e"}_1790000000000_12_ab12cd] [user] said`],
    ["an id whose session has colons", `[l0_agent:main:direct:0f8fad5b-d9cb-469f-a165-70867728950e_1790000000000_3_ab12cd] said`],
    ["a git hash", `commit ${HEX40} changed the reader`],
    ["a file hash", `sha256 ${HEX64}  notes.txt`],
    ["an email address and a name", "Ask Alex Example at alex@example.com."],
  ])("keeps %s", (_name, text) => {
    expect(maskKeepingIds(text)).toBe(text);
  });

  it("keeps an id at the start of a line that names a token later", () => {
    const line = `[l0-${HEX40}] [user]: rotate the token after commit`;
    expect(maskKeepingIds(line)).toBe(line);
  });

  it("returns a text that holds the signs of the replacement unchanged", () => {
    const text = `keptword0q and keptwordk0q stay, as does commit ${HEX40}`;
    expect(maskKeepingIds(text)).toBe(text);
  });
});

describe("the file of the model calls", () => {
  let dir: string;
  let store: VectorStore;
  const file = () => join(dir, MODEL_CALLS_FILE);
  const read = (sql: string) => queryModelCalls(dir, sql);
  const text = (blob: unknown) => gunzipSync(blob as Uint8Array).toString("utf8");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "model-calls-"));
    store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is not there before the first record", () => {
    expect(existsSync(file())).toBe(false);
    store.keepModelCall(modelCall());
    expect(existsSync(file())).toBe(true);
  });

  it("keeps each system text once, with the fields and the sessions of each call", () => {
    store.keepModelCall(modelCall({ maxOutputTokens: 100, thinking: "high", tokensIn: 5, tokensOut: 7, tokensThinking: 3 }));
    store.keepModelCall(modelCall({ teamId: "team-2", sessions: [] }));

    expect(read("SELECT * FROM model_call_texts")).toHaveLength(1);
    const [first, second] = read("SELECT * FROM model_calls ORDER BY rowid");
    expect(first).toMatchObject({
      created_at_ms: 1_790_000_000_000, duration_ms: 12, stage: "memory.l1-extract", model: "model-x", team_id: "team-1", user_id: "user-1",
      max_output_tokens: 100, thinking: "high", tokens_in: 5, tokens_out: 7, tokens_thinking: 3,
    });
    expect(second).toMatchObject({ team_id: "team-2", max_output_tokens: null, thinking: null, tokens_in: null });
    expect(first!.id).not.toBe(second!.id);
    expect(first!.system_sha).toBe(second!.system_sha);
    expect(read("SELECT text FROM model_call_texts")[0]!.text).toBe("SYSTEM RULES");
    expect(read("SELECT user_id, session_id FROM model_call_sessions")).toEqual([{ user_id: "user-1", session_id: "sess-1" }]);
  });

  it("gives back the user text and the answer byte for byte, also a long one", () => {
    const prompt = "Câu hỏi về bản ghi: đã xong chưa?\n\n\ttab và 🚀";
    const answer = "trả lời ".repeat(5_000);
    store.keepModelCall(modelCall({ prompt, answer }));
    const [row] = read("SELECT prompt, answer FROM model_calls");
    expect(text(row!.prompt)).toBe(prompt);
    expect(text(row!.answer)).toBe(answer);
    expect(Buffer.byteLength(answer)).toBeGreaterThan(16 * 1024);
  });

  it("stores no secret of the system text, the user text or the answer", () => {
    const secret = `GITHUB_TOKEN=${HEX40}`;
    store.keepModelCall(modelCall({ system: secret, prompt: secret, answer: secret }));
    const [row] = read("SELECT c.prompt, c.answer, t.text FROM model_calls c JOIN model_call_texts t ON t.sha256 = c.system_sha");
    for (const stored of [text(row!.prompt), text(row!.answer), String(row!.text)]) expect(stored).not.toContain(HEX40);
  });

  it("names no session with an empty name, and each session once", () => {
    const session = { userId: "user-1", sessionId: "sess-1" };
    store.keepModelCall(modelCall({ sessions: [session, session, { userId: "user-1", sessionId: "" }] }));
    expect(read("SELECT session_id FROM model_call_sessions")).toEqual([{ session_id: "sess-1" }]);
  });

  it("fails at once, with no text in the error, when another connection holds the file", () => {
    store.keepModelCall(modelCall());
    const other = new DatabaseSync(file());
    other.exec("BEGIN IMMEDIATE");
    try {
      const from = Date.now();
      let failure: unknown;
      try {
        store.keepModelCall(modelCall({ prompt: "PRIVATE WORDS" }));
      } catch (e) {
        failure = e;
      }
      expect(Date.now() - from).toBeLessThan(1_000);
      expect(failure).toMatchObject({ code: "ERR_SQLITE_ERROR", errstr: "database is locked" });
      expect(String((failure as Error).stack)).not.toContain("PRIVATE WORDS");
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });

  it("fails after the store was closed", () => {
    store.close();
    expect(() => store.keepModelCall(modelCall())).toThrow(expect.objectContaining({ code: "store_closed" }));
    expect(existsSync(file())).toBe(false);
  });

  it("makes no file for a store that lives in memory", () => {
    const memory = new VectorStore(":memory:", 0);
    memory.init();
    memory.keepModelCall(modelCall());
    memory.close();
    expect(existsSync(MODEL_CALLS_FILE)).toBe(false);
  });
});

describe("a slow write of one record", () => {
  /** The write takes `took` milliseconds of a clock that only this test moves. */
  function lines(took: number): string[] {
    const said: string[] = [];
    const say = (m: string) => void said.push(m);
    const folder = mkdtempSync(join(tmpdir(), "slow-write-"));
    const slow = new VectorStore(join(folder, "vectors.db"), 0, { debug: say, info: say, warn: say, error: say });
    slow.init();
    slow.keepModelCall(modelCall());
    said.length = 0;
    let now = 1_000;
    const exec = DatabaseSync.prototype.exec;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const commit = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, sql: string) {
      if (sql === "COMMIT") now += took;
      return exec.call(this, sql);
    });
    try {
      slow.keepModelCall(modelCall({ stage: "skill_judge", system: "PRIVATE rules", prompt: "PRIVATE question", answer: "PRIVATE" }));
    } finally {
      clock.mockRestore();
      commit.mockRestore();
      slow.close();
      rmSync(folder, { recursive: true, force: true });
    }
    return said;
  }

  it("above 50 ms gives one line with the stage, the time and the sizes, and no text or id", () => {
    expect(lines(75)).toEqual(["[model-calls] slow write stage=skill_judge ms=75 input_chars=29 answer_chars=7"]);
  });

  it("of 50 ms or less gives none", () => {
    expect(lines(50)).toEqual([]);
  });
});
