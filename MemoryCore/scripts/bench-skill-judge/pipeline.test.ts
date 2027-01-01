import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectOwn, type Choice } from "./final.js";
import { buildOwnPackets } from "./own-packets.js";
import { shortlist, type OwnCandidate } from "./shortlist.js";
import { firstSort } from "./sort.js";
import { temp } from "./test-support.js";

const say = (type: string, text: string, n: number) => ({ id: `i${n}`, turn: 1, type, ts: "2030-01-01T00:00:00Z", text });
const skillBody = "Base directory for this skill: /home/dev/skills/review\n\n# Review\n- Read the change\n- Report the result";

/** The output of a search with one window of `filler` answers after the load. */
function ownFolder(outside = { before: 0, after: 0 }, filler = 2) {
  const own = temp();
  mkdirSync(join(own, "windows"));
  const items = [
    say("user_message", "Review it.", 0),
    { id: "i1", turn: 1, type: "tool_call", ts: "2030-01-01T00:00:00Z", name: "Skill", args: '{"skill":"review"}', status: "completed", call_id: "c1" },
    say("user_message", skillBody, 2),
    ...Array.from({ length: filler }, (_, i) => say("assistant_message", `answer ${i} ${"word ".repeat(250)}`, i + 3)),
  ];
  writeFileSync(join(own, "windows", "o1.jsonl"), items.map((i) => `${JSON.stringify(i)}\n`).join(""));
  writeFileSync(join(own, "windows", "o1.meta.json"), JSON.stringify({ provider: "claude", session_id: "s", source: "own", skill: { item: "i1", text: "# Review\n- Read the change\n- Report the result" }, outside }));
  return own;
}

describe("packets of own windows", () => {
  const packet = (own: string) => {
    const out = temp();
    const [row] = buildOwnPackets({ own, ids: ["o1"], out });
    return { row: row!, text: readFileSync(join(out, row!.id, "packet.txt"), "utf8"), meta: JSON.parse(readFileSync(join(out, row!.id, "packet.meta.json"), "utf8")) };
  };

  it("takes the whole window as the task and names the judged skill", () => {
    const { row, text, meta } = packet(ownFolder());
    expect(row).toMatchObject({ window: "o1", skill: "review", item: "i1" });
    expect(text).toContain('<skill name="review">');
    expect(Object.keys(meta.lines)).toHaveLength(5);
    expect(text).not.toContain("items left out)");
  });

  it("says at each end how many items of the session the window does not hold, without ids", () => {
    const { text, meta } = packet(ownFolder({ before: 7, after: 9 }));
    expect(text).toMatch(/\(7 items left out\)\n\[t1\] USER/);
    expect(text).toContain("(9 items left out)\n</history>");
    expect(Object.keys(meta.lines)).toHaveLength(5);
  });

  it("adds those counts to the markers of the cut of a long task", () => {
    const { text, meta } = packet(ownFolder({ before: 7, after: 9 }, 120));
    const markers = [...text.matchAll(/\((\d+) items left out\)/g)].map((m) => Number(m[1]));
    expect(markers.reduce((a, b) => a + b, 0)).toBe(16 + 123 - Object.keys(meta.lines).length);
    expect(text.slice(text.indexOf("<history>")).length).toBeLessThanOrEqual(96_000);
  });
});

describe("shortlist of own candidates", () => {
  const make = (id: string, skill: string, signal: boolean, unmatched = 0, session = id): OwnCandidate => ({ id, skill, session, signals: { interrupted: false, correction: signal, unmatchedSteps: unmatched, steps: 10 } });
  const many = (n: number, skill: string, from = 0) => Array.from({ length: n }, (_, i) => make(`${skill}${String(i + from).padStart(2, "0")}`, skill, false, i % 10));

  it("takes every user signal and every rare skill, at least 10 weak ones, and fills up to the limit across skills", () => {
    const candidates = [...many(30, "big"), ...many(20, "mid"), make("s1", "big", true), make("s2", "mid", true), make("r1", "rare", false), make("r2", "rare", false)];
    const { picks, rule } = shortlist(candidates, 40);
    const why = (reason: string) => picks.filter((p) => p.why === reason).map((p) => p.id);
    expect(picks).toHaveLength(40);
    expect(why("user signal").sort()).toEqual(["s1", "s2"]);
    expect(why("rare skill").sort()).toEqual(["r1", "r2"]);
    expect(picks.filter((p) => !p.id.startsWith("s")).length).toBeGreaterThanOrEqual(10);
    // The fill takes the skills in turn, so both large skills get a like share.
    const filled = why("fill");
    expect(Math.abs(filled.filter((i) => i.startsWith("big")).length - filled.filter((i) => i.startsWith("mid")).length)).toBeLessThanOrEqual(1);
    expect(rule).toContain("at most 3 candidates");
  });

  it("takes all candidates when there are no more than the limit, and refuses more forced picks than the limit", () => {
    expect(shortlist(many(5, "x"), 40).picks).toHaveLength(5);
    expect(() => shortlist(Array.from({ length: 41 }, (_, i) => make(`c${i}`, "x", true)), 40)).toThrow("41");
  });
});

/** A stand-in for `claude` that answers the first sort, and fails for a packet that says `NOSORT`. */
function fakeClaude() {
  const path = join(temp(), "claude");
  writeFileSync(
    path,
    `#!${process.execPath}
const input = require("node:fs").readFileSync(0, "utf8");
const model = process.argv[process.argv.indexOf("--model") + 1];
const answer = input.includes("NOSORT") ? "no" : JSON.stringify({ kind: "abandoned", hard: true, reason: "ask a@b.example about it", step: "S2" });
process.stdout.write(JSON.stringify({ is_error: false, result: answer, num_turns: 1, usage: { iterations: [] }, modelUsage: { [model]: { inputTokens: 30, outputTokens: 10, costUSD: 0.01 } } }));
`,
  );
  chmodSync(path, 0o755);
  return path;
}

function packets(texts: string[]) {
  const folder = temp();
  texts.forEach((text, i) => {
    mkdirSync(join(folder, `c${i}`));
    writeFileSync(join(folder, `c${i}`, "packet.txt"), text);
    writeFileSync(join(folder, `c${i}`, "packet.meta.json"), JSON.stringify({ steps: ["S1", "S2"] }));
  });
  return folder;
}

describe("first sort", () => {
  const options = (folder: string, ids: string[], more: object = {}) => ({ packets: folder, ids, claudeBin: fakeClaude(), model: "claude-sonnet-5-6", out: join(temp(), "sort.json"), cap: 40, ...more });

  it("stores kind, hard, step and reason of each packet, without an address, and makes no call for a stored label", async () => {
    const o = options(packets(["one", "NOSORT"]), ["c0", "c1"]);
    const first = await firstSort(o);
    expect(first.labels.c0).toEqual({ kind: "abandoned", hard: true, step: "S2", reason: "ask [email] about it" });
    expect(first.errors).toEqual({ c1: "unparseable" });
    expect([first.calls, first.tokens, first.costUSD]).toEqual([2, 80, 0.02]);
    const again = await firstSort(o);
    // The labelled packet is not sent again; the failed one is.
    expect(again.calls).toBe(3);
    expect(readFileSync(o.out, "utf8")).not.toContain("a@b.example");
  });

  it("does not reuse the file of another model or of other packets, and makes no call", async () => {
    const folder = packets(["one", "two"]);
    const o = options(folder, ["c0", "c1"]);
    await firstSort(o);
    const stored = readFileSync(o.out, "utf8");
    await expect(firstSort({ ...o, model: "claude-opus-5-6" })).rejects.toThrow("another model");
    await expect(firstSort({ ...o, ids: ["c0"] })).rejects.toThrow("other packets");
    writeFileSync(join(folder, "c1", "packet.txt"), "changed");
    await expect(firstSort(o)).rejects.toThrow("other packets");
    expect(readFileSync(o.out, "utf8")).toBe(stored);
  });

  it("makes no call past the cap", async () => {
    const result = await firstSort(options(packets(["one", "two", "three"]), ["c0", "c1", "c2"], { cap: 2 }));
    expect(result.calls).toBe(2);
    expect(Object.keys(result.labels)).toEqual(["c0", "c1"]);
    expect(result.errors).toEqual({ c2: "not run" });
  });
});

describe("choice of own cases", () => {
  const team = [
    ...Array.from({ length: 6 }, (_, i) => ({ skill: "review", session: `team-${i}`, likely_kind: "completed" as const })),
    { skill: "plan", session: "team-9", likely_kind: "abandoned" as const },
  ];
  const own = (id: string, kind: Choice["kind"], skill = id, hard = false, session = id): Choice => ({ id, kind, skill, hard, session });

  it("takes the rare kinds first, hard cases first, up to the size of the set", () => {
    const picks = selectOwn(team, [own("c1", "completed"), own("n1", "not_applied"), own("a2", "abandoned"), own("a1", "abandoned", "a1", true), own("u1", "unknown")], 11);
    expect(picks.map((p) => p.id)).toEqual(["a1", "a2", "n1", "u1"]);
  });

  it("keeps 3 of one skill and of one session, and takes a fourth only for a rare kind, and names it", () => {
    const choices = [...[1, 2, 3, 4].map((n) => own(`a${n}`, "abandoned", "deploy")), ...[1, 2, 3, 4].map((n) => own(`c${n}`, "completed", "build")), own("c9", "completed", "review")];
    const picks = selectOwn(team, choices, 40);
    expect(picks.filter((p) => p.id.startsWith("a"))).toEqual([{ id: "a1", overLimit: false }, { id: "a2", overLimit: false }, { id: "a3", overLimit: false }, { id: "a4", overLimit: true }]);
    // The team set already holds 6 of the skill "review".
    expect(picks.filter((p) => p.id.startsWith("c")).map((p) => p.id)).toEqual(["c1", "c2", "c3"]);
  });
});
