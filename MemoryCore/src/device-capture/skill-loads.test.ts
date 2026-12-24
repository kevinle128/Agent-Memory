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

/** Commands that print a SKILL.md, and whether they print all of it. */
const PRINTS = [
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
] as const;
/** Commands that name a SKILL.md and do not load it. */
const NOT_LOADS = [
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
];

describe("codex shell commands", () => {
  it.each(PRINTS)("`%s` is a %s read", (cmd, how) => {
    expect(readBy(cmd)).toEqual([["a", how]]);
  });

  it.each(NOT_LOADS)("`%s` is not a load", (cmd) => {
    expect(readBy(cmd)).toEqual([]);
  });

  it("is not a load when the output is empty or says that the file is missing", () => {
    expect(readBy("cat a/SKILL.md", "")).toEqual([]);
    expect(readBy("cat a/SKILL.md", "cat: a/SKILL.md: No such file or directory")).toEqual([]);
  });

  it("has the hash of the text that one cat prints, when it starts with the frontmatter line", () => {
    const [load] = detectSkillLoads("codex", [shellCall("cat a/SKILL.md", "---\nname: a\n---\nSteps.\n")]);
    expect(load).toMatchObject({ partial: false, sha256: skillTextSha("---\nname: a\n---\nSteps.\n") });
  });

  it("is a load with no hash when a line is printed before the file", () => {
    const [load] = detectSkillLoads("codex", [shellCall("cat a/SKILL.md", "/home/u1/.profile: line 2: no such file\n---\nname: a\n---\nSteps.\n")]);
    expect(load).toMatchObject({ name: "a", partial: false, sha256: null });
  });

  it("is a load with no hash for an agy view that does not start with the frontmatter line", () => {
    const view = (result: string): TimelineItem => ({ id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "read_file", args: { Path: "/w/a/SKILL.md" }, status: "ok", result });
    expect(detectSkillLoads("agy", [view("Showing lines 1-1 of 1\n1: # Steps")])).toMatchObject([{ partial: false, sha256: null }]);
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

const bashCall = (command: string, result: string, id = "s2.0", status: "ok" | "failed" = "ok"): TimelineItem => ({ id, type: "tool_call", ts: T, call_id: "k", name: "Bash", args: { command }, status, result });
const bashLoads = (...items: TimelineItem[]) => detectSkillLoads("claude", items);

describe("claude bash commands", () => {
  const FILE = "---\nname: a\n---\nSteps.";

  it("gives the loads of the fixture: a full and a head read, a cut output, and a line before the file", async () => {
    const H = "/home/u1/.claude/skills";
    expect(await found("claude-bash")).toEqual([
      ["release-steps", "read", "full", "-", "b1", `${H}/release-steps/SKILL.md`, sha("---\nname: release-steps\n---\n# Release steps\n")],
      ["db-notes", "read", "partial", "edited", "b2", `${H}/db-notes/SKILL.md`, null],
      ["long-notes", "read", "partial", "-", "b7", `${H}/long-notes/SKILL.md`, null],
      ["api-notes", "read", "full", "-", "b8", `${H}/api-notes/SKILL.md`, null],
    ]);
  });

  /** The commands of the shared table that print at most 60 lines, which a Claude `Bash` call does not load. */
  const SHORT = ["tail -n 20 a/SKILL.md", "cat a/SKILL.md | head -50"];

  it.each(PRINTS)("`%s` is a %s read, or no load when it is short", (cmd, how) => {
    expect(bashLoads(bashCall(cmd, "text")).map((l) => [l.name, l.partial ? "partial" : "full"])).toEqual(SHORT.includes(cmd) ? [] : [["a", how]]);
  });

  it.each(NOT_LOADS)("`%s` is not a load", (cmd) => {
    expect(bashLoads(bashCall(cmd, "text"))).toEqual([]);
  });

  it("is not a load when the call failed, printed nothing or says that the file is missing", () => {
    expect(bashLoads(bashCall("cat a/SKILL.md", FILE, "s2.0", "failed"))).toEqual([]);
    expect(bashLoads(bashCall("cat a/SKILL.md", "(Bash completed with no output)"))).toEqual([]);
    expect(bashLoads(bashCall("cat a/SKILL.md", "(Bash completed with no output)\nShell cwd was reset to /w"))).toEqual([]);
    expect(bashLoads(bashCall("cat a/SKILL.md; true", "cat: a/SKILL.md: No such file or directory"))).toEqual([]);
  });

  it("has the hash of the file: the tool drops its final line break and can add a notice after it", () => {
    expect(bashLoads(bashCall("cat a/SKILL.md", FILE))[0]).toMatchObject({ partial: false, sha256: skillTextSha(`${FILE}\n`) });
    expect(bashLoads(bashCall("cat a/SKILL.md", `${FILE}\nShell cwd was reset to /work/repo`))[0]!.sha256).toBe(skillTextSha(`${FILE}\n`));
  });

  it("removes the notice when one line break ends it", () => {
    expect(bashLoads(bashCall("cat a/SKILL.md", `${FILE}\nShell cwd was reset to /work\n`))[0]!.sha256).toBe(skillTextSha(`${FILE}\n`));
    expect(bashLoads(bashCall("cat a/SKILL.md", "(Bash completed with no output)\nShell cwd was reset to /work\n"))).toEqual([]);
  });

  it.each([
    ["spaces at its end", `${FILE}  `, `${FILE}  \n`],
    ["two line breaks at its end", `${FILE}\n\n`, `${FILE}\n\n`],
    ["a line break at its end", `${FILE}\n`, `${FILE}\n`],
  ])("changes no other white space of an output with %s", (_, output, hashed) => {
    expect(bashLoads(bashCall("cat a/SKILL.md", output))[0]!.sha256).toBe(skillTextSha(hashed));
  });

  it("removes the notice only when it is the appended last line", () => {
    const quoted = `${FILE}\nShell cwd was reset to /x is what the tool prints.\nEnd.`;
    expect(bashLoads(bashCall("cat a/SKILL.md", quoted))[0]!.sha256).toBe(skillTextSha(`${quoted}\n`));
    const inline = `${FILE} Shell cwd was reset to /x`;
    expect(bashLoads(bashCall("cat a/SKILL.md", inline))[0]!.sha256).toBe(skillTextSha(`${inline}\n`));
  });

  it("has no hash when a line is printed before the file, and is partial when the tool cut the output", () => {
    expect(bashLoads(bashCall("cat a/SKILL.md", `warning\n${FILE}`))[0]).toMatchObject({ partial: false, sha256: null });
    expect(bashLoads(bashCall("cat a/SKILL.md", `${FILE}\n... [1200 characters truncated] ...\nend`))[0]).toMatchObject({ partial: true, sha256: null });
  });

  it.each(["sed -i s/x/y/ /w/a/SKILL.md", "echo x >> a/SKILL.md", "printf y > ./a/SKILL.md", "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: a/SKILL.md\n*** End Patch\nEOF"])("`%s` in the same turn marks every load of the file as edited", (write) => {
    const read: TimelineItem = { id: "s3.0", type: "tool_call", ts: T, call_id: "r", name: "Read", args: { file_path: "/w/a/SKILL.md" }, status: "ok", result: "1\tSteps." };
    const body = { at: "0.0", seq: 1, ts: T, text: "Base directory for this skill: /w/a\n\nSteps.", resultIds: [] };
    const loads = detectSkillLoads("claude", [read, bashCall("cat /w/a/SKILL.md", FILE), bashCall(write, "done", "s4.0")], [body]);
    expect(loads.map((l) => [l.how, l.edited])).toEqual([["body", true], ["read", true], ["read", true]]);
  });
});

/** Name and reading of each load of one Claude `Bash` command whose output is `text`. */
const loadedBy = (command: string, output = "text") => bashLoads(bashCall(command, output)).map((l) => [l.name, l.partial ? "partial" : "full"]);

describe("claude bash reads of a short part", () => {
  it.each([
    "head -n 20 a/SKILL.md",
    "head -20 a/SKILL.md",
    "head -n5 a/SKILL.md",
    "tail -n 20 a/SKILL.md",
    "tail -20 a/SKILL.md",
    "head a/SKILL.md",
    "tail a/SKILL.md",
    "sed -n '1,20p' a/SKILL.md",
    "sed -n 40,60p a/SKILL.md",
    "sed -n '7p' a/SKILL.md",
    "head -n 60 a/SKILL.md",
    "sed -n 1,60p a/SKILL.md",
    "cat a/SKILL.md | head -20",
    "cat -n a/SKILL.md | sed -n 8,12p",
    "sed -n 1,200p a/SKILL.md | head -40",
    "head -n 100 a/SKILL.md | tail -n 10",
    "head -5 a/SKILL.md 2>/dev/null",
    "cd /work/repo && head -5 a/SKILL.md",
  ])("`%s` is no load", (cmd) => {
    expect(loadedBy(cmd)).toEqual([]);
  });

  it.each(["head -n 61 a/SKILL.md", "sed -n 1,61p a/SKILL.md", "tail -n 200 a/SKILL.md", "cat a/SKILL.md | head -61"])("`%s` prints more than 60 lines and is a load", (cmd) => {
    expect(loadedBy(cmd)).toEqual([["a", "partial"]]);
  });

  it("adds the lines of all prints of one file", () => {
    expect(loadedBy("sed -n 1,29p a/SKILL.md; sed -n 60,90p a/SKILL.md")).toEqual([]);
    expect(loadedBy("sed -n 1,30p a/SKILL.md; sed -n 60,90p a/SKILL.md")).toEqual([["a", "partial"]]);
    // One print without a count keeps the load, and the `cat` shows the whole file.
    expect(loadedBy("head -5 a/SKILL.md; cat a/SKILL.md")).toEqual([["a", "full"]]);
  });

  it("decides each file of a command on its own", () => {
    expect(loadedBy("head -40 a/SKILL.md; head -40 b/SKILL.md")).toEqual([]);
    expect(loadedBy("head -5 a/SKILL.md; cat b/SKILL.md")).toEqual([["b", "full"]]);
  });
});

describe("claude bash reads of a skill's source folder", () => {
  it.each([
    "cat skills/a/SKILL.md",
    "cat ./skills/a/SKILL.md",
    'cat "skills/a/SKILL.md"',
    "cat skills/{a,b}/SKILL.md",
    "cat skills/*/SKILL.md",
    "for s in one two; do cat skills/step-$s/SKILL.md; done",
    "cat skills/$name/SKILL.md",
    'for d in skills/a skills/b; do cat "$d/SKILL.md"; done',
    'for d in skills/*; do cat "${d}/SKILL.md"; done',
    'for f in skills/*/SKILL.md; do cat "$f"; done',
    'for d in ./skills/a; do cat $d/SKILL.md; done',
  ])("`%s` is no load", (cmd) => {
    expect(loadedBy(cmd)).toEqual([]);
  });
});

describe("claude bash reads that the two signs do not decide are recorded", () => {
  it.each([
    ["a range written by a variable", 'sed -n "${from},${to}p" a/SKILL.md'],
    ["a range written by a pattern", "sed -n '/^## Steps/,/^## End/p' a/SKILL.md"],
    ["all lines from one line on", "tail -n +5 a/SKILL.md"],
    ["all lines but the last ones", "head -n -5 a/SKILL.md"],
    ["a count of characters", "head -c 400 a/SKILL.md"],
    ["a count written in the long form", "head --lines=20 a/SKILL.md"],
  ])("%s: `%s`", (_, cmd) => {
    expect(loadedBy(cmd)).toEqual([["a", "partial"]]);
  });

  it.each([
    ["an output that the tool cut", "cat a/SKILL.md", "---\n... [1200 characters truncated] ...\nend", "a", "partial"],
    ["an absolute path into a skills folder", "cat /work/repo/skills/a/SKILL.md", "text", "a", "full"],
    ["a path under the home folder", "cat ~/.claude/skills/a/SKILL.md", "text", "a", "full"],
    ["a path that starts with a variable", 'cat "$root/skills/a/SKILL.md"', "text", "a", "full"],
    ["a path that is all in a variable", 'cat "$S/SKILL.md"', "text", "$S", "full"],
    ["a loop whose list is not all in skills/", 'for d in skills/a other/b; do cat "$d/SKILL.md"; done', "text", "$d", "full"],
    ["a path from another command", "cat $(find . -name SKILL.md)", "text", "", "full"],
    ["a path under a folder that the command went to", "cd skills && cat a/SKILL.md", "text", "a", "full"],
    ["a written path in a while-read loop", "while read -r x; do cat a/SKILL.md; done", "text", "a", "full"],
  ])("%s: `%s`", (_, cmd, output, name, how) => {
    expect(loadedBy(cmd, output)).toEqual([[name, how]]);
  });

  it("adds no load for a range that awk selects: awk was never a print program", () => {
    expect(loadedBy("awk 'NR<=20' /work/repo/a/SKILL.md")).toEqual([]);
    expect(loadedBy("cat /work/repo/a/SKILL.md | awk 'NR<=20'")).toEqual([]);
  });
});

describe("the tools that keep their rules", () => {
  it("Codex and the Claude Read tool load a short part of a skill in a skills folder", () => {
    const codex = detectSkillLoads("codex", [shellCall("head -5 skills/a/SKILL.md", "text")]);
    const read: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "r", name: "Read", args: { file_path: "/work/repo/skills/a/SKILL.md", limit: 5 }, status: "ok", result: "1\ttext" };
    for (const loads of [codex, bashLoads(read)]) expect(loads.map((l) => [l.name, l.partial])).toEqual([["a", true]]);
  });

  it("Antigravity loads a view of a short part of a skill in a skills folder", () => {
    const view: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "read_file", args: { Path: "skills/a/SKILL.md" }, status: "ok", result: "Showing lines 1-5 of 40\n1: ---" };
    expect(detectSkillLoads("agy", [view]).map((l) => [l.name, l.partial])).toEqual([["a", true]]);
  });
});
