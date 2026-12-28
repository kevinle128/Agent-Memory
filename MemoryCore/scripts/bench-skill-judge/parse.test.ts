import { describe, expect, it } from "vitest";
import type { PacketMeta } from "./packet.js";
import { parseAnswer } from "./parse.js";

const meta: PacketMeta = {
  id: "c1",
  lines: { t1: "s1.0", t2: "s2.0", t3: "s3.0" },
  items: { "s1.0": "user_message", "s2.0": "tool_call", "s3.0": "assistant_message" },
  bodies: [],
  steps: ["S1", "S2"],
  masked: 0,
};
const good = { goal: "yes", follow: "broken", note: "Bỏ bước S2.", problem: { step: "S2", text: "bỏ qua" }, correction: "t1", evidence: ["t2", "t3"] };
const parse = (value: unknown, m: PacketMeta = meta) => parseAnswer(typeof value === "string" ? value : JSON.stringify(value), m);

describe("answer parser", () => {
  it("stores both answers and item keys", () => {
    expect(parse(good)).toEqual({
      answer: { goal: "yes", follow: "broken", note: "Bỏ bước S2.", problem: { step: "S2", text: "bỏ qua" }, correction: "s1.0", correctionDropped: false, evidence: ["s2.0", "s3.0"], evidenceCited: 2 },
    });
  });

  it("takes each value of the two questions, in any combination", () => {
    for (const goal of ["yes", "no", "unknown"]) for (const follow of ["full", "broken", "not_used", "unknown"]) expect(parse({ ...good, goal, follow })).toMatchObject({ answer: { goal, follow } });
  });

  it("finds the object in a fence or between other words", () => {
    for (const raw of [`\`\`\`json\n${JSON.stringify(good)}\n\`\`\``, `Here is my answer: ${JSON.stringify(good)} Done.`]) expect(parse(raw)).toMatchObject({ answer: { follow: "broken" } });
  });

  it("names broken or missing JSON unparseable and never throws", () => {
    for (const raw of ["", "no object", '{"goal": "yes"', "[1,2]", "null", "{} {}"]) expect(parse(raw)).toEqual({ error: "unparseable" });
  });

  it("names a wrong field or value bad_field", () => {
    for (const change of [{ goal: "done" }, { goal: undefined }, { follow: "not_applied" }, { follow: undefined }, { note: 3 }, { note: "" }, { correction: 4 }, { evidence: "t1" }])
      expect(parse({ ...good, ...change })).toEqual({ error: "bad_field" });
  });

  it("requires the broken step when follow is broken, and takes no step otherwise", () => {
    for (const problem of [undefined, null, "S1", { step: "S9", text: "x" }, { step: "S1" }]) expect(parse({ ...good, problem })).toEqual({ error: "bad_field" });
    for (const follow of ["full", "not_used", "unknown"]) {
      const result = parse({ ...good, follow, problem: { step: "S9", text: "x" } });
      expect(result).toMatchObject({ answer: { follow } });
      expect("answer" in result && result.answer.problem).toBeUndefined();
    }
  });

  it("drops evidence outside the task, and turns an answer without a valid key into unknown on both questions", () => {
    expect(parse({ ...good, evidence: ["t2", "t9"] })).toMatchObject({ answer: { follow: "broken", evidence: ["s2.0"], evidenceCited: 2 } });
    for (const evidence of [["t9"], [], undefined]) {
      const result = parse({ ...good, evidence });
      expect(result).toMatchObject({ answer: { goal: "unknown", follow: "unknown", noEvidence: true, evidence: [] } });
      expect("answer" in result && result.answer.problem).toBeUndefined();
    }
  });

  it("drops a correction that is not a user message of the task, and counts it", () => {
    for (const correction of ["t2", "t9"]) {
      const result = parse({ ...good, correction });
      expect(result).toMatchObject({ answer: { correctionDropped: true } });
      expect("answer" in result && result.answer.correction).toBeUndefined();
    }
  });

  it("reads ids that the model wrote in brackets", () => {
    expect(parse({ ...good, problem: { step: "[S1]", text: "x" }, evidence: ["[t2]"] })).toMatchObject({ answer: { problem: { step: "S1" }, evidence: ["s2.0"] } });
  });
});
