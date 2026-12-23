/** Which skills a captured turn loaded, from fixtures that have the wire shapes of each tool. */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { detectSkillLoads, skillTextSha } from "./skill-loads.js";
import type { CaptureRow } from "./store.js";
import { buildTimeline, type TimelineItem } from "./timeline.js";
import { httpRequest, httpResponse, sse } from "./test-support.js";

const T = 1_700_000_000_000;

interface Fixture {
  tool: "claude" | "codex" | "agy";
  exchanges: { messages?: unknown[]; input?: unknown[]; contents?: unknown[]; reply?: unknown[]; output?: unknown[]; headers?: Record<string, string> }[];
}

export const fixture = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./__fixtures__/skill-loads-${name}.json`, import.meta.url), "utf8")) as Fixture;

/** The rows the recorder keeps of the fixture's exchanges, numbered from 1. */
export function rowsOf(f: Fixture): CaptureRow[] {
  return f.exchanges.flatMap((x, i) => {
    const seq = i * 2 + 1;
    let req: Buffer;
    let res: Buffer;
    if (f.tool === "claude") {
      req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 4096, messages: x.messages }, x.headers);
      res = httpResponse(200, JSON.stringify({ content: x.reply }), { type: "application/json" });
    } else if (f.tool === "codex") {
      req = httpRequest("/backend-api/codex/responses", { model: "gpt", input: x.input });
      res = httpResponse(200, sse(...x.output!.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { id: "r" } }));
    } else {
      req = httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from(JSON.stringify({ request: { contents: x.contents } }))));
      res = httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts: x.reply } }] } }));
    }
    return [
      { seq, t: T + seq, kind: "req", ex: `e${seq}`, tool: f.tool, raw: req.toString("base64") },
      { seq: seq + 1, t: T + seq + 1, kind: "res", ex: `e${seq}`, tool: f.tool, raw: res.toString("base64") },
    ];
  });
}

export const build = (name: string) => buildTimeline(fixture(name).tool, rowsOf(fixture(name)), { injected: null, startSeq: 0 });

describe("the items of a turn that loads skills", () => {
  it.each(["claude", "codex", "agy", "resume", "fork", "subagent"])("are the same as before loads were found: %s", async (name) => {
    expect(JSON.stringify((await build(name)).items, null, 1)).toMatchSnapshot();
  });
});

/** The fields a reader checks; the hashes are compared to the text they are of. */
const found = async (name: string) => (await build(name)).loads.map((l) => [l.name, l.how, l.partial ? "partial" : "full", l.edited ? "edited" : "-", l.callId, l.path, l.sha256]);
const sha = skillTextSha;
const CLAUDE = "/home/u1/.claude/skills";

describe("skill loads of a turn", () => {
  it("claude: a typed command body, a Skill call with its body, a call without one, a full and a partial read", async () => {
    expect(await found("claude")).toEqual([
      ["log-check", "body", "full", "edited", null, `${CLAUDE}/log-check/SKILL.md`, sha("# Log check\n\nRead the log.")],
      ["release-steps", "body", "full", "-", "tu1", `${CLAUDE}/release-steps/SKILL.md`, sha("# Release steps\n\n1. Tag the build.")],
      ["tools:lint-notes", "skill_call", "full", "-", "tu2", null, null],
      ["db-notes", "read", "full", "-", "tu3", `${CLAUDE}/db-notes/SKILL.md`, sha("---\nname: db-notes\ndescription: Notes.\n---\n# Db notes\n")],
      ["api-notes", "read", "partial", "-", "tu4", `${CLAUDE}/api-notes/SKILL.md`, null],
    ]);
  });

  it("claude: the item key is the call's item, or one of the request that carried the body", async () => {
    const out = await build("claude");
    const byCall = new Map(out.items.flatMap((i) => (i.type === "tool_call" ? [[i.call_id, i.id] as const] : [])));
    expect(out.loads.map((l) => l.itemKey)).toEqual(["s1.0", byCall.get("tu1"), byCall.get("tu2"), byCall.get("tu3"), byCall.get("tu4")]);
  });

  it("codex: print commands load; a failed read, a search, a list and a find do not; a patch of the file marks it edited", async () => {
    const H = "/home/u1/.codex/skills";
    expect(await found("codex")).toEqual([
      ["release-steps", "read", "full", "-", "c1", `${H}/release-steps/SKILL.md`, sha("---\nname: release-steps\n---\n# Release steps\n")],
      ["db-notes", "read", "partial", "edited", "c2", ".agents/skills/db-notes/SKILL.md", null],
      ["api-notes", "read", "partial", "-", "c3", `${H}/api-notes/SKILL.md`, null],
    ]);
  });

  it("agy: a file view of SKILL.md loads; a shell search and a view of another file do not", async () => {
    expect(await found("agy")).toEqual([
      ["release-steps", "read", "full", "-", expect.any(String), "/home/u1/.gemini/skills/release-steps/SKILL.md", sha("---\nname: release-steps\n---\n")],
      ["db-notes", "read", "partial", "-", expect.any(String), "/home/u1/.agents/skills/db-notes/SKILL.md", null],
    ]);
  });

  it("gives no load for the history that a resumed request carries", async () => {
    expect((await build("resume")).loads).toEqual([]);
  });

  it("gives only the new body of an import or a fork, not the old calls and bodies", async () => {
    expect((await found("fork")).map((l) => l[0])).toEqual(["api-notes"]);
  });

  it("does not see a load inside a native subagent", async () => {
    expect((await build("subagent")).loads).toEqual([]);
  });

  it("counts a request that was sent again once", async () => {
    const f = fixture("claude");
    f.exchanges = [f.exchanges[0]!, f.exchanges[0]!];
    const out = await buildTimeline("claude", rowsOf(f), { injected: null, startSeq: 0 });
    expect(out.loads.filter((l) => l.how === "body")).toHaveLength(1);
  });
});

const shellCall = (cmd: string, output: string, id = "s2.0"): TimelineItem => ({ id, type: "tool_call", ts: T, call_id: "k", name: "exec_command", args: { cmd }, status: "ok", result: output });
const readBy = (cmd: string, output = "text") => detectSkillLoads("codex", [shellCall(cmd, output)]).map((l) => [l.name, l.partial ? "partial" : "full"]);

describe("codex shell commands", () => {
  it.each([
    ["cat a/SKILL.md", "full"],
    ["nl -ba a/SKILL.md", "full"],
    ["Get-Content .\\a\\SKILL.md", "full"],
    ["type a\\SKILL.md", "full"],
    ["less a/SKILL.md", "full"],
    ["sed -n 1,80p a/SKILL.md", "partial"],
    ["tail -n 20 a/SKILL.md", "partial"],
    ["cat a/SKILL.md | head -50", "partial"],
    ["cat a/SKILL.md | cut -c1-90", "partial"],
    ["cat a/{SKILL.md,lib/run.mjs}", "full"],
    ["cat \"$W/a/SKILL.md\"", "full"],
    ["Get-Content -TotalCount 20 a/SKILL.md", "partial"],
  ])("`%s` is a %s read", (cmd, how) => {
    expect(readBy(cmd)).toEqual([["a", how]]);
  });

  it.each([
    "rg -n deploy a/SKILL.md",
    "rg -n type a/SKILL.md",
    "grep -r x . --include SKILL.md",
    "ls a/SKILL.md",
    "find . -name SKILL.md",
    "wc -l a/SKILL.md",
    "cat a/SKILL.md | grep name",
    "sed -i s/x/y/ a/SKILL.md",
    "head -5 skills/*/SKILL.md",
    "cat a/SKILL.md.bak",
    "cat notes.md > a/SKILL.md",
    "git show HEAD:a/SKILL.md",
  ])("`%s` is not a load", (cmd) => {
    expect(readBy(cmd)).toEqual([]);
  });

  it("is not a load when the output is empty or says that the file is missing", () => {
    expect(readBy("cat a/SKILL.md", "")).toEqual([]);
    expect(readBy("cat a/SKILL.md", "cat: a/SKILL.md: No such file or directory")).toEqual([]);
  });

  it("is partial with no hash when Codex cut the output", () => {
    const [load] = detectSkillLoads("codex", [shellCall("cat a/SKILL.md", "Warning: truncated output (original token count: 9)\nx")]);
    expect(load).toMatchObject({ partial: true, sha256: null });
  });

  it("keeps one key for each of two files that one call prints, with no hash for either", () => {
    const loads = detectSkillLoads("codex", [shellCall("cat a/SKILL.md; cat b/SKILL.md", "text")]);
    expect(loads.map((l) => [l.name, l.itemKey, l.sha256])).toEqual([["a", "s2.0", null], ["b", "s2.0#2", null]]);
  });

  it("names each skill of a brace path and keeps the folder before a quoted part", () => {
    const loads = detectSkillLoads("codex", [shellCall('cat "$root"/{a,b}/SKILL.md', "text")]);
    expect(loads.map((l) => [l.name, l.path, l.sha256])).toEqual([["a", "$root/a/SKILL.md", null], ["b", "$root/b/SKILL.md", null]]);
  });

  it.each(["sed -i s/x/y/ /w/a/SKILL.md", "echo x >> a/SKILL.md", "printf y > ./a/SKILL.md"])("`%s` in the same turn marks the read as edited", (write) => {
    const loads = detectSkillLoads("codex", [shellCall("cat /w/a/SKILL.md", "text"), shellCall(write, "done", "s4.0")]);
    expect(loads.map((l) => l.edited)).toEqual([true]);
  });
});
