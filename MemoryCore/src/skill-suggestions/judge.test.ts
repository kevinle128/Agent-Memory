/** The pair question and the group check, answered by a model of a model source in four words. */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { textJudge, type Question } from "./judge.js";
import { CallError, WaitError, type Model } from "./model.js";
import { PAIR_PROMPT } from "./prompts.js";

const questions: Question[] = ["pair_0", "pair_1", "pair_2", "pair_3"].map((id, n) => ({
  id, instructions: `Question ${n}?`, evidence: { task_id: `task-secret-${n}`, group_id: "group-secret" },
}));
const state = { pairs: [{ index: 0, task_a: { short: "Fix a build", detail: "Read the logs." }, task_b: { short: "Add a page", detail: "Wrote it." } }] };

/** A judge whose model gives these replies, one for each call. */
function judged(replies: (string | Error)[], owner?: Model["owner"]) {
  const calls: LLMRunParams[] = [];
  const asked: string[] = [];
  const model: Model = {
    provider: "openai",
    owner,
    llm: {
      modelName: "text-model",
      run: async (params) => {
        calls.push(params);
        const reply = replies[Math.min(calls.length, replies.length) - 1]!;
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
  const run = () => textJudge(model, (name) => void asked.push(name))("skill-suggestion-pair/v1", state, questions);
  return { calls, asked, run };
}

const all = (words: string[]) => JSON.stringify(Object.fromEntries(words.map((w, n) => [`pair_${n}`, w])));
const FOUR = all(["clearly yes", "rather yes", "rather no", "clearly no"]);

describe("the answers of a text model", () => {
  it("gives each word its value, with the model and its guide limit", async () => {
    const j = judged([FOUR]);
    expect(await j.run()).toEqual({ probabilities: [0.8, 0.6, 0.4, 0.1], model: "text-model", guideMin: 0.6 });
    expect(j.asked).toEqual(["text-model"]);
    expect(j.calls).toHaveLength(1);
  });

  it("reads an answer in a code fence", async () => {
    expect((await judged([`\`\`\`json\n${FOUR}\n\`\`\``]).run()).probabilities).toEqual([0.8, 0.6, 0.4, 0.1]);
  });

  it.each([
    ["misses a question", all(["clearly yes", "rather yes", "rather no"])],
    ["has an unknown word", all(["yes", "rather yes", "rather no", "clearly no"])],
    ["has a word that every object has", all(["toString", "rather yes", "rather no", "clearly no"])],
    ["is no JSON", "The answer is yes."],
    ["is empty", ""],
  ])("asks three times and then fails for good when the answer %s", async (_case, reply) => {
    const j = judged([reply]);
    const error = await j.run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CallError);
    expect(error).toMatchObject({ final: true, message: "model_output_invalid provider=openai step=judge" });
    expect(j.calls).toHaveLength(3);
  });

  it("takes a good answer of a later try", async () => {
    const j = judged(["no", FOUR]);
    expect((await j.run()).probabilities).toEqual([0.8, 0.6, 0.4, 0.1]);
    expect(j.calls).toHaveLength(2);
  });

  it("does not ask again when the call waits for the provider", async () => {
    const j = judged([Object.assign(new Error("slow down"), { statusCode: 429 })]);
    await expect(j.run()).rejects.toBeInstanceOf(WaitError);
    await expect(j.run()).rejects.toMatchObject({ message: "provider_quota kind=rate_limit status=429 provider=openai step=judge" });
    expect(j.calls).toHaveLength(2);
  });

  it("sends the state and the questions only, without an id of a task or a group, and with secrets masked", async () => {
    const calls: LLMRunParams[] = [];
    const model: Model = { provider: "openai", llm: { run: async (p) => (calls.push(p), FOUR) } };
    await textJudge(model, () => {})("v", { note: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }, questions);
    expect(JSON.parse(calls[0]!.prompt)).toEqual({
      state: { note: expect.not.stringContaining("abcdefghijklmnop") },
      questions: questions.map(({ id, instructions }) => ({ id, instructions })),
    });
    expect(calls[0]!.prompt).not.toContain("secret-");
    // The body has the form that was measured: one compact JSON object.
    expect(calls[0]!.prompt.startsWith('{"state":{')).toBe(true);
  });

  it("sends the measured prompt, under its own name in the call log, for the owner of the run", async () => {
    const owner = { userId: "user-a", sessionId: "sess-1", llmCall: { teamId: "team-1" } };
    const j = judged([FOUR], owner);
    await j.run();
    expect(j.calls[0]).toMatchObject({ ...owner, taskId: "skill-suggestion-pair", traceName: "skill-suggestion-pair", enableTools: false, systemPrompt: PAIR_PROMPT });
    expect(createHash("sha256").update(PAIR_PROMPT).digest("hex")).toBe("936f019b3269f304d1ee3c631c013952436e43bff8c457f38bd0b2c928400445");
  });
});
