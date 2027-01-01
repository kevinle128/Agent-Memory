/** Which skills a captured turn loaded, from fixtures that have the wire shapes of each tool. */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { SKILL_BODY_PREFIX } from "./l0-extract.js";
import { detectSkillLoads, ownSkillText, skillTextSha } from "./skill-loads.js";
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
    ["a path that is all in a variable", 'cat "$S/SKILL.md"', "---\nname: notes\n---\n", "notes", "full"],
    ["a loop whose list is not all in skills/", 'for d in skills/a other/b; do cat "$d/SKILL.md"; done', "---\nname: notes\n---\n", "notes", "full"],
    ["a path from another command", "cat $(find . -name SKILL.md)", "---\nname: notes\n---\n", "notes", "full"],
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

const A = "/work/tools/a/SKILL.md";
const B = "/work/tools/b/SKILL.md";
const seen = (loads: ReturnType<typeof detectSkillLoads>) => loads.map((l) => [l.name, l.path, l.partial ? "partial" : "full"]);
const codex = (cmd: string) => seen(detectSkillLoads("codex", [shellCall(cmd, "text")]));
const claude = (cmd: string) => seen(bashLoads(bashCall(cmd, "text")));
const both = (cmd: string) => [codex(cmd), claude(cmd)];
const a = ["a", A, "full"];
const b = ["b", B, "full"];

describe("a print of the variable of a `for` loop", () => {
  it("loads the file that the `exec` tool of Codex prints", () => {
    const js = `const r = await tools.exec_command({cmd:"for f in ${A}; do wc -c \\"$f\\"; cat \\"$f\\"; done", workdir:"/work"});\ntext(r.output);`;
    const call: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "exec", args: js, status: "ok", result: "text" };
    expect(detectSkillLoads("codex", [call]).map((l) => [l.name, l.path, l.partial, l.sha256])).toEqual([["a", A, false, null]]);
  });

  it.each(['cat "$f"', "cat $f", 'cat "${f}"', "cat ${f}", "(cat $f)"])("loads it for `%s`", (print) => {
    expect(both(`for f in ${A}; do wc -c "$f"; ${print}; done`)).toEqual([[a], [a]]);
  });

  it("reads a loop that is written on more lines", () => {
    expect(both(`for f in ${A}\ndo\n  cat "$f"\ndone`)).toEqual([[a], [a]]);
  });

  it("gives one load for each file of the list", () => {
    expect(both(`for f in ${A} "${B}"; do cat "$f"; done`)).toEqual([[a, b], [a, b]]);
  });

  it("gives no load for a loop that only searches or counts", () => {
    expect(both(`for f in ${A}; do cat "$f"; done`)).toEqual([[a], [a]]);
    expect(both(`for f in ${A}; do wc -l "$f"; grep -n name "$f"; cat "$f" | grep name; done`)).toEqual([[], []]);
  });

  it.each([
    ["different variables", `for f in ${A}; do wc -c "$f"; done; for g in ${B}; do cat "$g"; done`],
    ["the same variable again", `for f in ${A}; do wc -c "$f"; done; for f in ${B}; do cat "$f"; done`],
    ["one loop inside the other", `for f in ${B}; do for g in ${A}; do wc -c "$g"; done; cat "$f"; done`],
    ["the same variable inside the other loop", `for f in ${A}; do for f in ${B}; do cat "$f"; done; done`],
    ["a loop inside that has no list", `for f in ${B}; do while false; do :; done; cat "$f"; done`],
  ])("takes the list of the right loop: %s", (_, cmd) => {
    expect(both(cmd)).toEqual([[b], [b]]);
  });

  it("gives no load for the variable after its loop has ended", () => {
    expect(both(`for f in ${A}; do cat "$f"; done; for f in ${B}; do wc -c "$f"; done; f=/tmp/x; cat "$f"`)).toEqual([[a], [a]]);
  });

  it("sees a loop only where a command starts", () => {
    expect(both(`echo "waiting for f in ${A}"; cat "$f"; cat ${B}`)).toEqual([[b], [b]]);
  });

  it("judges each file of the list as if the print command named it", () => {
    // The source folder of a skill, for Claude only.
    expect(claude(`for f in skills/a/SKILL.md ${B}; do cat "$f"; done`)).toEqual([b]);
    expect(codex(`for f in skills/a/SKILL.md ${B}; do cat "$f"; done`)).toEqual([["a", "skills/a/SKILL.md", "full"], b]);
    // A short read, for Claude only.
    expect(both(`for f in ${A}; do head -n 20 "$f"; done`)).toEqual([[["a", A, "partial"]], []]);
    expect(both(`for f in ${A}; do sed -n 1,80p "$f"; done`)).toEqual([[["a", A, "partial"]], [["a", A, "partial"]]]);
    // A pattern names no file.
    expect(both(`for f in /work/*/SKILL.md ${B}; do cat "$f"; done`)).toEqual([[b], [b]]);
  });

  it("takes no list that a command gives", () => {
    expect(both(`for f in $(find . -name SKILL.md) ${A}; do cat "$f"; done; cat ${B}`)).toEqual([[b], [b]]);
  });
});

describe("a print of a variable that got a written path", () => {
  /** The `exec` tool of Codex: the command is a string literal in JavaScript text. */
  const exec = (command: string) => {
    const js = `const r = await tools.exec_command({cmd:${JSON.stringify(command)}, workdir:"/work"});\ntext(r.output);`;
    return seen(detectSkillLoads("codex", [{ id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "exec", args: js, status: "ok", result: "text" }]));
  };
  const windows = (folder: string) => `C:\\work\\tools\\${folder}\\SKILL.md`;

  it.each(["a", "notes"])("keeps the folder `%s` of a Windows path as the skill name", (folder) => {
    const path = windows(folder);
    const load = [[folder, path, "full"]];
    expect(exec(`$p='${path}'; (Get-Item $p).Length; Get-Content $p`)).toEqual(load);
    expect(exec(`Get-Content '${path}'`)).toEqual(load);
    expect(codex(`$p='${path}'; Get-Content $p`)).toEqual(load);
  });

  it.each([`p='${A}'; cat "$p"`, `p=${A}; cat $p`, `p="${A}" && cat "\${p}"`, `p='${A}'\ncat "$p"`, `cd /work; p=${A}; wc -c "$p"; cat "$p"`])("loads it for `%s`", (cmd) => {
    expect(both(cmd)).toEqual([[a], [a]]);
    expect(exec(cmd)).toEqual([a]);
  });

  it("reads the PowerShell form with spaces around `=`", () => {
    expect(codex(`$p = "${A}"; Get-Content -Raw $p`)).toEqual([a]);
  });

  it("gives no load for a variable that only a command without a print uses", () => {
    expect(both(`p=${A}; cat "$p"`)).toEqual([[a], [a]]);
    expect(both(`p=${A}; wc -c "$p"; grep -n name "$p"; cat "$p" | grep name`)).toEqual([[], []]);
    expect(codex(`$p='${A}'; (Get-Item $p).Length`)).toEqual([]);
  });

  it("takes the last value before the print command", () => {
    expect(both(`p=${A}; p=${B}; cat "$p"`)).toEqual([[b], [b]]);
    expect(both(`p=${A}; p=/work/notes.md; cat "$p"; cat ${B}`)).toEqual([[b], [b]]);
    expect(both(`p=${A}; p=$(find . -name SKILL.md); cat "$p"; cat ${B}`)).toEqual([[b], [b]]);
  });

  it("gives a variable only the word after `=`", () => {
    expect(both(`p=/work/notes.md diff - ${A}; cat "$p"; cat ${B}`)).toEqual([[b], [b]]);
  });

  it("gives no load for a print command before the assignment", () => {
    expect(both(`cat "$p"; p=${A}; cat ${B}`)).toEqual([[b], [b]]);
  });

  it("sees an assignment only where a command starts", () => {
    expect(both(`echo "set p=${A}"; cat "$p"; cat ${B}`)).toEqual([[b], [b]]);
  });

  it("judges the path as if the print command named it", () => {
    expect(claude(`p=skills/a/SKILL.md; cat "$p"`)).toEqual([]);
    expect(codex(`p=skills/a/SKILL.md; cat "$p"`)).toEqual([["a", "skills/a/SKILL.md", "full"]]);
    expect(both(`p=${A}; head -n 20 "$p"`)).toEqual([[["a", A, "partial"]], []]);
  });

  it("takes the later of a loop and an assignment with the same name, and nothing after the loop", () => {
    expect(both(`f=${A}; for f in ${B}; do cat "$f"; done`)).toEqual([[b], [b]]);
    expect(both(`for f in ${A}; do f=${B}; cat "$f"; done`)).toEqual([[b], [b]]);
    expect(both(`f=${A}; for f in ${B}; do wc -c "$f"; done; cat "$f"`)).toEqual([[], []]);
  });
});

describe("the name of a skill whose path gives none", () => {
  const text = (front = "name: deploy-notes") => `---\n${front}\ndescription: Notes.\n---\n# Steps\n`;
  /** Name and path of each load, for Codex and then for Claude `Bash`. */
  const names = (cmd: string, output: string) =>
    [detectSkillLoads("codex", [shellCall(cmd, output)]), bashLoads(bashCall(cmd, output))].map((loads) => loads.map((l) => [l.name, l.path]));
  const named = (path: string) => [[["deploy-notes", path]], [["deploy-notes", path]]];
  const none = [[], []];

  it.each([
    ["cd /work/deploy && cat SKILL.md", "SKILL.md"],
    ["cat ./SKILL.md", "./SKILL.md"],
    ["cat ../SKILL.md", "../SKILL.md"],
    ["cat ~/SKILL.md", "~/SKILL.md"],
    ["Get-Content C:\\SKILL.md", "C:\\SKILL.md"],
    ['cat "$d/SKILL.md"', "$d/SKILL.md"],
    ['cat "${d}/SKILL.md"', "${d}/SKILL.md"],
    ["type %d%\\SKILL.md", "%d%\\SKILL.md"],
    ["Get-Content $env:HOME\\SKILL.md", "$env:HOME\\SKILL.md"],
    ["cat tools/step-$s/SKILL.md", "tools/step-$s/SKILL.md"],
    ["for d in a b; do cat $d/SKILL.md; done", "$d/SKILL.md"],
  ])("`%s` takes the name from the front matter, and none without it", (cmd, path) => {
    expect(names(cmd, text())).toEqual(named(path));
    expect(names(cmd, "text\n")).toEqual(none);
  });

  it("takes it for Codex when the folder is in `workdir`", () => {
    const call = (name: string, args: unknown): TimelineItem => ({ id: "s2.0", type: "tool_call", ts: T, call_id: "k", name, args, status: "ok", result: text() });
    const js = `const r = await tools.exec_command({cmd:"cat SKILL.md", workdir:"/work/deploy"});\ntext(r.output);`;
    for (const c of [call("exec_command", { cmd: "cat SKILL.md", workdir: "/work/deploy" }), call("exec", js)]) {
      expect(detectSkillLoads("codex", [c]).map((l) => [l.name, l.path])).toEqual([["deploy-notes", "SKILL.md"]]);
    }
  });

  it.each(['name: "deploy-notes"', "name: 'deploy-notes'", "name:    deploy-notes   ", 'name :  " deploy-notes "', "license: x\nname: deploy-notes"])("reads `%s`", (front) => {
    expect(names('cat "$d/SKILL.md"', text(front))).toEqual(named("$d/SKILL.md"));
    expect(names('cat "$d/SKILL.md"', text(front).replaceAll("\n", "\r\n"))).toEqual(named("$d/SKILL.md"));
  });

  it.each(["description: x", "name:", 'name: ""', "name: $d", "name: %d%", "name: |", "name: >-", "metadata:\n  name: inner"])("finds no name in `%s`", (front) => {
    expect(names('cat "$d/SKILL.md"', `---\n${front}\n---\n# Steps\n`)).toEqual(none);
  });

  it.each([
    ["no front matter", "## More\n"],
    ["a front matter that is not closed", "---\nname: deploy-notes\ndescription: Notes.\n"],
    ["a name line in the body only", "---\ndescription: x\n---\nname: deploy-notes\n"],
    ["a line before the front matter", `42 SKILL.md\n${text()}`],
    ["a cut output of Codex", `Warning: truncated output (original token count: 9)\n${text()}`],
    ["an output that Claude saved to a file", `<persisted-output>\n${text()}</persisted-output>\n`],
  ])("stores no load for %s", (_, output) => {
    expect(names('cat "$d/SKILL.md"', output)).toEqual(none);
  });

  it("stores no load when the output can be of two files", () => {
    const loop = "for d in a b; do cat $d/SKILL.md; done";
    expect(names(loop, text() + text("name: other-notes"))).toEqual(none);
    // A rule line in the body is no second file.
    expect(names(loop, `${text()}---\nMore.\n---\n`)).toEqual(named("$d/SKILL.md"));
    expect(names("cat SKILL.md; cat b/SKILL.md", text())).toEqual([[["b", "b/SKILL.md"]], [["b", "b/SKILL.md"]]]);
    // Claude does not record the short read, and its text is still in the output.
    expect(bashLoads(bashCall("head -5 a/SKILL.md; cd b && cat SKILL.md", text()))).toEqual([]);
  });

  it.each(["nl -ba", "nl", "cat -n"])("reads the front matter under the line numbers of `%s`", (program) => {
    const numbered = "     1\t---\n     2\tname: deploy-notes\n     3\t---\n      \t\n     4\t# Steps\n";
    expect(names(`${program} "$d/SKILL.md"`, numbered).map((loads) => loads.map(([name]) => name))).toEqual([["deploy-notes"], ["deploy-notes"]]);
  });

  it("is partial for a read of the first lines", () => {
    expect(detectSkillLoads("codex", [shellCall("head -n 80 $d/SKILL.md", text())]).map((l) => [l.name, l.partial])).toEqual([["deploy-notes", true]]);
  });

  it("keeps the folder name when the front matter has another one", () => {
    expect(names("cat a/SKILL.md", text())).toEqual([[["a", "a/SKILL.md"]], [["a", "a/SKILL.md"]]]);
    const read: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "r", name: "Read", args: { file_path: "/work/a//SKILL.md" }, status: "ok", result: "1\ttext" };
    const view: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "v", name: "read_file", args: { Path: "/work/a//SKILL.md" }, status: "ok", result: "Showing lines 1-1 of 1\n1: text" };
    expect([...bashLoads(read), ...detectSkillLoads("agy", [view])].map((l) => l.name)).toEqual(["a", "a"]);
    expect(names("cat /work/a//SKILL.md", "text\n")).toEqual([[["a", "/work/a//SKILL.md"]], [["a", "/work/a//SKILL.md"]]]);
  });

  it.each(["SKILL.md", "$d/SKILL.md", "/work/%d%/SKILL.md"])("stores no load for a `Read` or a view of `%s`", (path) => {
    const read: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "r", name: "Read", args: { file_path: path }, status: "ok", result: "1\ttext" };
    const view: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "v", name: "read_file", args: { Path: path }, status: "ok", result: "Showing lines 1-1 of 1\n1: text" };
    expect([...bashLoads(read), ...detectSkillLoads("agy", [view])]).toEqual([]);
  });

  it.each([".", "/work/$d"])("stores no load for a Claude body of the folder `%s`", (dir) => {
    const body = { at: "1", seq: 1, ts: T, text: `${SKILL_BODY_PREFIX}${dir}\n\n# Steps`, resultIds: [] };
    expect(detectSkillLoads("claude", [], [body])).toEqual([]);
  });

  it("keeps the name of a plugin skill that the `Skill` tool called", () => {
    const call: TimelineItem = { id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "Skill", args: { skill: "plugin:skill" }, status: "ok", result: "ok" };
    expect(bashLoads(call).map((l) => [l.name, l.how])).toEqual([["plugin:skill", "skill_call"]]);
  });
});

describe("reads a long command", () => {
  const spaces = " ".repeat(100_000);

  it.each([
    ["spaces", `${spaces}echo a/SKILL.md`, []],
    ["brackets", `${"(".repeat(100_000)}echo a/SKILL.md`, []],
    ["brackets and spaces", `${"( ".repeat(50_000)}echo a/SKILL.md`, []],
    ["spaces after a bracket", `(${spaces}echo a/SKILL.md`, []],
    ["spaces before a print in brackets", `(${spaces}cat a/SKILL.md)`, ["a"]],
    ["spaces after `do`", `do${spaces}echo a/SKILL.md`, []],
    ["spaces after `cmd:`", `cmd:${" ".repeat(3_000)}echo a/SKILL.md`, []],
    ["spaces after `-lc`", `bash -lc${" ".repeat(3_000)}echo a/SKILL.md`, []],
    ["spaces in an assignment", `$p =${spaces}x; echo a/SKILL.md`, []],
    ["spaces before a loop list", `for f in${spaces}x; echo a/SKILL.md`, []],
  ])("%s", (_, cmd, names) => {
    const from = performance.now();
    expect(detectSkillLoads("codex", [shellCall(cmd, "text")]).map((l) => l.name)).toEqual(names);
    expect(performance.now() - from).toBeLessThan(2000);
  });
});

describe("reads a long loop", () => {
  const paths = Array.from({ length: 4_000 }, (_, i) => `${i}/SKILL.md`).join(" ");
  const folders = Array.from({ length: 4_000 }, (_, i) => String(i));
  const words = "a ".repeat(25_000);
  const onePrint = `cat ${"$f ".repeat(16_000)};`;
  const manyPrints = "cat $f;".repeat(7_000);

  it.each([
    ["short words and one print", `for f in ${words}; do ${onePrint} done`, []],
    ["paths and one print", `for f in ${paths}; do ${onePrint} done`, folders],
    ["short words and many prints", `for f in ${words}; do ${manyPrints} done`, []],
    ["paths and many prints", `for f in ${paths}; do ${manyPrints} done`, folders],
    ["one variable with many values", "p=a/SKILL.md; cat $p; ".repeat(5_000), ["a"]],
  ])("with %s", (_, cmd, names) => {
    const from = performance.now();
    const loads = detectSkillLoads("codex", [shellCall(cmd, "text")]);
    expect(performance.now() - from).toBeLessThan(2000);
    expect(loads.map((l) => l.name)).toEqual(names);
    expect(loads.every((l) => !l.partial)).toBe(true);
  });

  it("with a variable at the start of the paths", () => {
    const below = folders.map((i) => `$d/${i}/SKILL.md`).join(" ");
    const cmd = `for s in skills/x; do cat $s/z/SKILL.md; done; for d in ${words}; do for f in ${below}; do cat $f; done; done`;
    const from = performance.now();
    const loads = bashLoads(bashCall(cmd, "text"));
    expect(performance.now() - from).toBeLessThan(2000);
    // `s` holds a source folder and `d` does not.
    expect(loads.map((l) => l.name)).toEqual(folders);
  });

  it("adds the lines of every print of a path", () => {
    const load = [["a", A, "partial"]];
    expect(claude(`p=${A}; head -n 40 $p`)).toEqual([]);
    expect(claude(`p=${A}; head -n 40 $p; head -n 40 $p`)).toEqual(load);
    expect(claude(`for f in ${A}; do head -n 40 $f $f; done`)).toEqual(load);
    expect(claude(`for f in ${A} ${A}; do head -n 40 $f; done`)).toEqual(load);
    expect(claude(`p=${A}; head -n 40 $p; head -n 40 ${A}`)).toEqual(load);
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

describe("the own part of a shell output", () => {
  const skill = (name: string, body = `# ${name}\n- step of ${name}`) => `---\nname: ${name}\ndescription: Invented.\n---\n${body}\n`;
  const part = (output: string, name: string, names: readonly string[] = [name], tool = "exec_command") => ownSkillText(tool, output, { name }, names);
  const two = ["paint", "glaze"];

  it.each([
    ["`cat a b`", skill("paint") + skill("glaze")],
    ["`=====` lines", `===== x/paint/SKILL.md\n${skill("paint")}\n===== x/glaze/SKILL.md\n${skill("glaze")}`],
    ["`wc -c` lines", `120 x/paint/SKILL.md\n${skill("paint")}120 x/glaze/SKILL.md\n${skill("glaze")}`],
    ["`nl`", (skill("paint") + skill("glaze")).split("\n").map((l, i) => (l ? `${String(i + 1).padStart(6)}\t${l}` : l)).join("\n")],
  ])("gives each of two skills only its own text: %s", (_form, output) => {
    expect(part(output, "paint", two).trim()).toBe(skill("paint").trim());
    expect(part(output, "glaze", two).trim()).toBe(skill("glaze").trim());
  });

  it("splits after a file that has no line break at its end", () => {
    const output = skill("paint").trimEnd() + skill("glaze");
    expect(part(output, "paint", two)).toBe(skill("paint").trimEnd());
    expect(part(output, "glaze", two)).toBe(skill("glaze"));
  });

  it("gives the whole text of the second skill after much other output", () => {
    const output = `${"other output\n".repeat(2000)}${skill("paint")}${skill("glaze")}`;
    expect(part(output, "glaze", two)).toBe(skill("glaze"));
  });

  it("keeps a front matter example that names no load inside its skill", () => {
    const body = `# paint\n\n---\nname: example-skill\n---\nafter the example`;
    const output = skill("paint", body) + skill("glaze");
    expect(part(output, "paint", two)).toBe(skill("paint", body));
  });

  it("finds a front matter after a horizontal rule of the skill before it", () => {
    const body = `# paint\n\n---\n\nmore text\n`;
    const output = skill("paint", body) + skill("glaze");
    expect(part(output, "glaze", two)).toBe(skill("glaze"));
  });

  it("finds a front matter after a rule and a `name:` line of the skill before it", () => {
    const output = skill("paint", "# paint\n\n---\n\nname: sample\non: push") + skill("glaze");
    expect(part(output, "glaze", two)).toBe(skill("glaze"));
    expect(part(output, "paint", two)).not.toContain("step of glaze");
  });

  it.each([
    ["an example has the name of another loaded skill", skill("paint", skill("glaze")) + skill("glaze"), two],
    ["two loads have one name", skill("paint") + skill("paint"), ["paint", "paint"]],
  ])("gives no text to any load of the call when %s", (_why, output, names) => {
    for (const name of names) expect(part(output, name, names)).toBe("");
  });

  it("gives the whole text of one skill without front matter", () => {
    const output = "# Paint\n\n- mix\n";
    expect(part(output, "paint")).toBe(output);
  });

  it("starts at the front matter of the one load, after other output", () => {
    expect(part(`listing\n${skill("paint")}`, "paint")).toBe(skill("paint"));
  });

  it("ends at the mark of a cut, and gives no text for a skill whose start is lost", () => {
    const output = `${skill("paint").trimEnd()}\n…312 tokens truncated…\n# glaze\n- step of glaze\n`;
    expect(part(output, "paint", two).trim()).toBe(skill("paint").trim());
    expect(part(output, "glaze", two)).toBe("");
    const claude = `${skill("paint").trimEnd()} [4000 characters truncated]\nrest\n`;
    expect(part(claude, "paint", two, "Bash").trim()).toBe(skill("paint").trim());
  });

  it.each([["tools:paint"], ["tools-paint"], ['"paint"']])("fits the front matter name %s", (written) => {
    const name = written === "tools-paint" ? "tools-paint" : "paint";
    const output = skill(written === "tools-paint" ? "tools:paint" : written) + skill("glaze");
    expect(part(output, name, [name, "glaze"])).toContain("# ");
    expect(part(output, name, [name, "glaze"])).not.toContain("step of glaze");
  });

  it.each([
    ["zsh: command not found: bat\n"],
    ["zsh:1: no such file or directory: x/paint/SKILL.md\n"],
    ["cat: x/paint/SKILL.md: No such file or directory\n\nzsh: no matches found: x/*\n"],
    ["bash: line 1: bat: command not found\n"],
    ["head: x: Is a directory\nsed: x: Permission denied\n"],
  ])("gives no text for the output of a read that failed: %j", (output) => {
    expect(part(output, "paint")).toBe("");
    for (const name of two) expect(part(output, name, two)).toBe("");
  });

  it("gives the output of a partial read without front matter", () => {
    const output = "- step four\n- step five\n";
    expect(part(output, "paint")).toBe(output);
  });

  it("takes off the header of the tool", () => {
    expect(part(`Chunk ID: a1\nWall time: 0.1 seconds\nOutput:\n${skill("paint")}`, "paint")).toBe(skill("paint"));
    expect(part(`${skill("paint")}Shell cwd was reset to /work\n`, "paint", ["paint"], "Bash")).toBe(skill("paint"));
  });
});

describe("the hash of a skill that a shell command printed", () => {
  const file = (name: string, body = `# ${name}\n- step of ${name}`) => `---\nname: ${name}\ndescription: Invented.\n---\n${body}\n`;
  const [P, G, K] = ["x/paint/SKILL.md", "x/glaze/SKILL.md", "x/kiln/SKILL.md"];
  const [A, B, C] = [file("paint"), file("glaze"), file("kiln")];
  const count = (path: string) => `12 ${path}\n`;
  const claudeHashes = (command: string, output: string) => bashLoads(bashCall(command, output)).map((l) => l.sha256);
  const codexHashes = (args: unknown, output: string) =>
    detectSkillLoads("codex", [{ id: "s2.0", type: "tool_call", ts: T, call_id: "k", name: "exec", args, status: "ok", result: output }]).map((l) => l.sha256);
  const literal = (cmd: string) => JSON.stringify(cmd);
  const inConst = (cmd: string) => `const r = await tools.exec_command({cmd:${literal(cmd)}, workdir:"/w", max_output_tokens: 9000}); text(r.output);\n`;
  const inText = (cmd: string) => `text((await tools.exec_command({cmd: ${literal(cmd)}})).output)`;

  const LOOP_WC = `for f in ${P} ${G}; do wc -c "$f"; cat "$f"; done`;
  const LOOP_ECHO = `for f in ${P} ${G}\ndo\n  echo "== $f"\n  cat "$f"\ndone`;
  const withCounts = count(P) + A + count(G) + B;
  const withMarks = `== ${P}\n${A}== ${G}\n${B}`;

  it.each([
    ["two skills in one cat", `cat ${P} ${G}`, A + B, [A, B]],
    ["three skills in one cat", `cat ${P} ${G} ${K}`, A + B + C, [A, B, C]],
    ["two cats", `cat ${P} && cat ${G}`, A + B, [A, B]],
    ["a loop with `wc`", LOOP_WC, withCounts, [A, B]],
    ["a loop with `echo`", LOOP_ECHO, withMarks, [A, B]],
    ["a loop with `printf`", `for f in ${P} ${G}; do printf '\\n== %s ==\\n' "\${f}"; cat "\${f}"; done`, `\n== ${P} ==\n${A}\n== ${G} ==\n${B}`, [A, B]],
    ["a header that names the next path", `cat ${P}; echo "== ${G}"; cat ${G}`, `${A}== ${G}\n${B}`, [A, B]],
    ["words that print nothing", `cd /w && n=1; cat ${P} ${G}; true`, A + B, [A, B]],
    ["`wc` before one cat", `wc -c ${P}; cat ${P}`, count(P) + A, [A]],
  ])("is the hash of each file: %s", (_, command, output, files) => {
    const hashes = files.map(skillTextSha);
    expect(claudeHashes(command, output)).toEqual(hashes);
    expect(codexHashes(inConst(command), output)).toEqual(hashes);
    expect(codexHashes(inText(command), output)).toEqual(hashes);
  });

  it("puts back the line break that the Claude tool drops from the end of the output", () => {
    expect(claudeHashes(`cat ${P} ${G}`, (A + B).slice(0, -1))).toEqual([A, B].map(skillTextSha));
  });

  it("is the hash of one file in the `const` form of the `exec` tool", () => {
    expect(codexHashes(inConst(`cat ${P}`), A)).toEqual([skillTextSha(A)]);
  });

  it.each([
    ["a body line of a number, a tab and a text", file("paint", "1\tstep")],
    ["a front matter name that is not the folder name", file("brush")],
  ])("stays the hash of the whole output for one plain cat: %s", (_, text) => {
    expect(claudeHashes(`cat ${P}`, text)).toEqual([skillTextSha(text)]);
  });

  const both = `cat ${P} ${G}`;
  const loop = (body: string) => `for f in ${P} ${G}; do ${body}; done`;

  it.each([
    ["a partial read in the same call", `cat ${P}; head -n 100 ${G}`, A + B],
    ["an earlier other command", `git status; ${both}`, A + B],
    ["a later `git status`", `${both}; git status`, `${A}${B}On branch main\n`],
    ["a later `tail`", `${both}; tail -n 100 notes.md`, `${A}${B}a note\n`],
    ["a later `python`", `${both}; python3 build.py`, `${A}${B}built\n`],
    ["another file before", `cat notes.md; ${both}`, `a note\n${A}${B}`],
    ["another file as an argument", `cat ${P} other.md ${G}`, `${A}a note\n${B}`],
    ["a pipe", `${both} | cat`, A + B],
    ["an option of `cat`", `cat -n ${P} ${G}`, A + B],
    ["a redirect", `${both} 2>/dev/null`, A + B],
    ["`||`", `cat ${P} || cat ${G}`, A + B],
    ["a command substitution", `echo "$(date)"; ${both}`, `today\n${A}${B}`],
    ["backticks", `echo "\`date\`"; ${both}`, `today\n${A}${B}`],
    ["`cd -`, which prints the folder", `cat ${P}; cd -; cat ${G}`, `${A}/w\n${B}`],
    ["a command behind an assignment", `cat ${P}; n=1 env; cat ${G}`, `${A}n=1\n${B}`],
    ["a header that goes into another command", `echo git status | sh; ${both}`, A + B],
    ["a loop over another file", `${both}; for f in notes.md; do cat "$f"; done`, `${A}${B}a note\n`],
    ["a quote that is open", `echo 'x; ${both}`, A + B],
    ["a header with `name:`", `echo "name: paint"; ${both}`, `name: paint\n${A}${B}`],
    ["a header that names no path", `cat ${P}; echo ---; cat ${G}`, `${A}---\n${B}`],
    ["a header that names the file before", `cat ${P}; wc -c ${P}; cat ${G}`, A + count(P) + B],
    ["a count of two files between", `cat ${P}; wc -c ${G} ${P}; cat ${G}`, `${A}${count(G)}${count(P)}24 total\n${B}`],
    ["a header in a loop that names nothing", loop(`echo ---; cat "$f"`), `---\n${A}---\n${B}`],
    ["a header with a variable in single quotes", loop(`echo '== $f'; cat "$f"`), `== $f\n${A}== $f\n${B}`],
    ["a header with a longer variable name", loop(`echo "== $fx"; cat "$f"`), `== \n${A}== \n${B}`],
    ["a header with no line break", loop(`echo -n "== $f "; cat "$f"`), `== ${P} ${A}== ${G} ${B}`],
    ["a `printf` with no line break", loop(`printf '== %s ' "$f"; cat "$f"`), `== ${P} ${A}== ${G} ${B}`],
    ["a `printf` with a line that names no path", loop(`printf '== %s\\ntext\\n' "$f"; cat "$f"`), `== ${P}\ntext\n${A}== ${G}\ntext\n${B}`],
    ["a header at the end", `${both}; echo done`, `${A}${B}done\n`],
    ["a variable after its loop", `for f in ${P} ${G}; do true; done; cat ${P} "$f"`, A + B],
    ["a loop variable that got another value", loop(`f=notes.md; cat ${P} "$f" ${G}`), A + B],
    ["a variable that is no loop variable", `f=${P}; cat "$f" ${G}`, A + B],
    ["a path of a source folder, which is no load", `cat ${G} skills/paint/SKILL.md`, B + A],
    ["an error line behind the files", both, `${A}${B}zsh:1: command not found: wc\n`],
    ["a body line of a number and a tab", `cat ${P}; echo "== ${G}"; cat ${G}`, `${file("paint", "1\tstep")}== ${G}\n${B}`],
    ["a mark of a cut in a body", `cat ${P}; echo "== ${G}"; cat ${G}`, `${file("paint", "see …5 tokens truncated… here")}== ${G}\n${B}`],
    ["a line above the first front matter", both, `<!-- note -->\n${A}${B}`],
    ["another front matter name and an example of the right one", `wc -c ${P}; cat ${P}`, count(P) + file("brush", A)],
    ["one file that `cat` printed two times", `cat ${P}; cat ${P}`, A + A],
    ["one file that is two times an argument", `cat ${P} ${P}`, A + A],
    ["one file that a loop names two times", `for f in ${P} ${P}; do cat "$f"; done`, A + A],
    ["one file that the body of a loop prints again", loop(`cat "$f"; cat ${K}`), A + C + B + C],
    ["one of two files printed two times", `cat ${P}; cat ${P}; cat ${G}`, A + A + B],
    ["a file with no name printed two times", `cat ${P}; cat ${P}`, "---\ndescription: Invented.\n---\n".repeat(2)],
    ["a second file with another name", both, A + file("other")],
    ["a last line that names the next file, which is taken off as a header", both, file("paint", `Next, read ${G}`) + B],
    ["two folders of one name and one front matter", `cat ${P} y/paint/SKILL.md`, A],
  ])("is null for every load: %s", (_, command, output) => {
    const hashes = claudeHashes(command, output);
    expect(hashes.length).toBeGreaterThan(0);
    expect(hashes.filter((h) => h !== null)).toEqual([]);
  });

  const cat = literal(both);
  it.each([
    ["two `cmd` strings", `const r = await tools.exec_command({cmd:${cat}, cmd:"true"}); text(r.output);`],
    ["two calls", `${inConst(both)}${inConst("true")}`],
    ["other JavaScript after the call", `${inConst(both)}await tools.other({});`],
    ["other JavaScript before the call", `notify("x");\n${inConst(both)}`],
    ["the output of another variable", `const r = await tools.exec_command({cmd:${cat}}); text(s.output);`],
    ["a call that is no literal", `const r = await tools.exec_command({cmd:${cat}, workdir: dir()}); text(r.output);`],
    // The shell gets `echo "a"; git status; echo "b"`, and a reader of the text alone sees one quoted word.
    ["an escape that is not read", `const r = await tools.exec_command({cmd:'echo "a\\x22; git status; echo \\x22b"; ${both}'}); text(r.output);`],
  ])("is null for the JavaScript of the `exec` tool with %s", (_, js) => {
    const hashes = codexHashes(js, A + B);
    expect(hashes.length).toBeGreaterThan(0);
    expect(hashes.filter((h) => h !== null)).toEqual([]);
  });

  it("is null when Codex cut the output", () => {
    expect(codexHashes({ cmd: both }, `${A}${B}Total output lines: 900\n`)).toEqual([null, null]);
  });

  it.each([
    ["a command", `cat ${P} ${"a".repeat(200_000)}`],
    ["quoted words", `cat ${P} ${'"a" '.repeat(50_000)}; (`],
    ["an object", `const r = await tools.exec_command({cmd:"cat ${P}"${" ".repeat(200_000)}x`],
    ["many keys", `const r = await tools.exec_command({cmd:"cat ${P}", ${"a:1,".repeat(50_000)}x`],
  ])("reads %s of 200,000 characters fast", (_, args) => {
    const from = performance.now();
    expect(codexHashes(args, "a ".repeat(100_000))).toEqual([null]);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe("the end of a skill text at the next skill file", () => {
  const file = (name: string, body = `# ${name}\n- step of ${name}`) => `---\nname: ${name}\ndescription: Invented.\n---\n${body}\n`;
  const [A, B, C] = [file("paint"), file("glaze"), file("kiln")];
  const [P, G] = ["x/paint/SKILL.md", "x/glaze/SKILL.md"];
  const text = (output: string, name: string, names: readonly string[] = [name]) => ownSkillText("Bash", output, { name }, names);
  const two = ["paint", "glaze"];

  it.each([
    ["a program", `cat ${P}; python3 show.py glaze`],
    ["`git show`", `cat ${P}; git show HEAD:${G}`],
    ["`grep -v`", `cat ${P}; grep -v zzz ${G}`],
    ["a variable that is not followed", `cat ${P}; f=$(ls x/glaze/*.md); cat "$f"`],
    ["`head` of a path with a variable", `S=x/glaze; cat ${P}; head -80 $S/SKILL.md`],
  ])("ends the one load before a skill that %s printed", (_, command) => {
    const names = bashLoads(bashCall(command, A + B)).map((l) => l.name);
    expect(names).toEqual(["paint"]);
    expect(text(A + B, "paint", names)).toBe(A);
  });

  it("ends the second load before an unknown skill behind it", () => {
    expect(text(A + B + C, "glaze", two)).toBe(B);
  });

  it.each([
    ["", A + C + B, A],
    [", also with a line that announces it", `${A}===== x/kiln/SKILL.md\n${C}${B}`, A],
    [", also after a file without a line break at its end", A.trimEnd() + C + B, A.trimEnd()],
  ])("ends the first load before an unknown skill between the two%s", (_, output, first) => {
    expect(text(output, "paint", two)).toBe(first);
    expect(text(output, "glaze", two)).toBe(B);
  });

  it.each([["```"], ["~~~"]])("keeps an example of a skill that stands in a %s block", (fence) => {
    const whole = file("paint", `# paint\n${fence}md\n${C}${fence}\n- step after the example`);
    expect(text(whole, "paint")).toBe(whole);
    expect(text(whole + B, "paint", two)).toBe(whole);
  });

  it("keeps an example in a code block that a rule follows", () => {
    const whole = file("paint", "# paint\n```yaml\nname: sample\ndescription: An example.\n```\n\n---\n\n- step after the rule");
    expect(text(whole, "paint")).toBe(whole);
    expect(text(whole + B, "paint", two)).toBe(whole);
  });

  const loose = "name: sample\ndescription: An example.\n\n---\n\n- step after the rule";

  it.each([
    ["directly below the front matter of the skill", loose],
    ["below a rule and a line of text", `# paint\n\n---\nText before them.\n${loose}`],
  ])("keeps loose name and description lines with a rule below them that stand %s", (_, body) => {
    const whole = file("paint", body);
    expect(text(whole, "paint")).toBe(whole);
    expect(text(whole + B, "paint", two)).toBe(whole);
  });

  it.each([["version: 1"], ["description: Invented."]])("ends before a second skill file that begins with `%s`", (first) => {
    const other = `---\n${first}\nname: kiln\n${first.startsWith("version") ? "description: Invented.\n" : ""}---\n- step of kiln\n`;
    expect(text(A + other, "paint")).toBe(A);
  });

  it("keeps a front matter without a description inside its skill", () => {
    const whole = file("paint", "# paint\n\n---\nname: sample\n---\n- step after it");
    expect(text(whole, "paint")).toBe(whole);
  });

  it("keeps a second print of the same skill", () => {
    expect(text(A + A, "paint")).toBe(A + A);
  });

  // The example is outside a code block, so the judge loses the text behind it. The hash is of the file and must not.
  const withExample = file("paint", `# paint\n\n${C}- step after the example`);

  it.each([
    ["one load", `wc -c ${P}; cat ${P}`, `12 ${P}\n${withExample}`, [withExample]],
    ["two loads", `cat ${P} ${G}`, withExample + B, [withExample, B]],
  ])("keeps the hash of the whole file for %s, also with an example outside a code block", (_, command, output, files) => {
    expect(bashLoads(bashCall(command, output)).map((l) => l.sha256)).toEqual(files.map(skillTextSha));
    expect(text(output, "paint", files.length > 1 ? two : ["paint"])).not.toContain("step after the example");
  });
});
