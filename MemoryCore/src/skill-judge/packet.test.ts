import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TimelineItem } from "../device-capture/timeline.js";
import { packet } from "./packet.js";
import { parseAnswer } from "./parse.js";
import { ACTIVE_PROMPT } from "./prompt.js";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const names = readdirSync(fixtures).filter((f) => f.endsWith(".input.json")).map((f) => f.slice(0, -".input.json".length));
const read = (name: string, file: string) => readFileSync(`${fixtures}${name}.${file}`, "utf8");

describe("the packet of a use", () => {
  it.each(names)("has the stored bytes for %s", (name) => {
    const { id, ...use } = JSON.parse(read(name, "input.json"));
    const { text, meta } = packet(use);
    expect(text).toBe(read(name, "packet.txt"));
    expect(`${JSON.stringify({ id, ...meta }, null, 2)}\n`).toBe(read(name, "packet.meta.json"));
  });

  it("has the fixtures of all cases", () => {
    expect(names).toHaveLength(10);
  });

  it("refuses a use whose load has no history line", () => {
    const { id: _, ...use } = JSON.parse(read("short-task.release-notes", "input.json"));
    expect(() => packet({ ...use, load: "s99.0" })).toThrow("the load of a skill has no history line");
  });
});

describe("a message of another agent", () => {
  const say = (i: number, type: "user_message" | "assistant_message", text: string): TimelineItem => ({ id: `s${i}.0`, ts: 0, type, text });
  const note = 'Stop, that is wrong.\n<paseo-message kind="agent-message" message-id="m1" source-agent-id="a1" length="3"/>';
  const load: TimelineItem = { id: "s9.0", ts: 0, type: "tool_call", call_id: "c9", name: "Skill", args: { skill: "tidy" }, status: "ok" };
  const answer = (correction: string) => JSON.stringify({ goal: "no", follow: "full", note: "n", correction, evidence: [correction] });

  it("is never a correction of the user", () => {
    const items = [say(1, "user_message", "Tidy the notes."), load, say(10, "assistant_message", "Done."), say(11, "user_message", note)];
    const { meta } = packet({ skill: "tidy", text: "1. sort", items, load: "s9.0" });
    expect(meta.bodies).toEqual(["s11.0"]);
    expect(parseAnswer(answer("t4"), { ...meta, id: "x" })).toMatchObject({ answer: { correctionDropped: true } });
    expect(parseAnswer(answer("t1"), { ...meta, id: "x" })).toMatchObject({ answer: { correction: "s1.0" } });
  });

  it("is the request of a task that no user line starts", () => {
    const long = Array.from({ length: 60 }, (_, i) => say(20 + i, "assistant_message", "word ".repeat(400)));
    const { meta } = packet({ skill: "tidy", text: "1. sort", items: [say(1, "user_message", note), ...long.slice(0, 5), load, ...long.slice(5)], load: "s9.0" });
    expect(meta.lines.t1).toBe("s1.0");
    expect(Object.keys(meta.lines).length).toBeLessThan(60);
  });
});

describe("the active prompt", () => {
  it("is version 3.3, named by the sha256 of its text and of the form of the packet", () => {
    expect(ACTIVE_PROMPT.version).toBe("c50234a9b32b");
    expect(readFileSync(ACTIVE_PROMPT.file, "utf8")).toContain("broken");
  });
});
