/**
 * The split skill and the rules of the known tasks stand after the split prompt in what is sent, and all three make the version
 * that kept answers belong to.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SPLIT_KNOWN, SPLIT_PROMPT, WORK_KIND_PROMPT } from "./prompts.js";
import { captureTurn, running, scripted, splitByQuestion } from "./run-test-support.js";

/** The text of a test can take the place of the skill; undefined leaves the skill of the code. */
const skill = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock("./prompts.js", async (original) => {
  const real = await original<typeof import("./prompts.js")>();
  return {
    ...real,
    get SPLIT_SKILL() {
      return skill.text ?? real.SPLIT_SKILL;
    },
  };
});
afterEach(() => void (skill.text = undefined));

const ONLY_JSON = "\n\nReturn only JSON. The history may be a window of a longer session. Assign only the item ids shown in this window.\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Seven lines, and a split that the model gives. */
const HISTORY = ["alpha", "looked a1", "looked a2", "bravo", "looked b1", "looked b2", "looked end"];

async function run(model = scripted()) {
  const h = running(model);
  captureTurn(h, "t1", HISTORY);
  await h.due();
  return { h, model };
}

const version = (h: Awaited<ReturnType<typeof run>>["h"]) => h.tasks("team-1", "sess-long")[0]!.steps.get(1)!.promptVersion;

describe("the prompts with the work_kind rules", () => {
  // The version of a split comes from its prompt, so a changed byte pays for the stored windows again.
  it("leave the split prompt as it was", () => {
    expect([Buffer.byteLength(SPLIT_PROMPT), sha(SPLIT_PROMPT)]).toEqual([3451, "7d8a6f61cc1592de5f5b2acb865d3af49089f0d6d713473d80fa42edd9ec639a"]);
  });

  it("make the measured text of the small call", () => {
    expect([Buffer.byteLength(WORK_KIND_PROMPT), sha(WORK_KIND_PROMPT)]).toEqual([1330, "eff61e9112fa8ebac0f473dcd6ce1b4b93c7b7b872ec9cfc3050dec706aa3b65"]);
  });
});

describe("the split skill", () => {
  it("is the measured text", async () => {
    const { SPLIT_SKILL } = await vi.importActual<typeof import("./prompts.js")>("./prompts.js");
    expect([Buffer.byteLength(SPLIT_SKILL), sha(SPLIT_SKILL)]).toEqual([2721, "cc044966698f1915870fea8889c6cb364a33f798669aa807a4c87cb2b762d391"]);
  });

  it("is sent after the split prompt and one line break, and before the rules of the known tasks", async () => {
    const { h, model } = await run();
    const { SPLIT_SKILL } = await vi.importActual<typeof import("./prompts.js")>("./prompts.js");
    expect(model.of("split")[0]!.systemPrompt).toBe(`${SPLIT_PROMPT}\n${SPLIT_SKILL}\n${SPLIT_KNOWN}${ONLY_JSON}`);
    expect(model.of("split")[0]!.timeoutMs).toBe(290_000);
    expect(version(h)).toBe(sha(`${SPLIT_PROMPT}\n${SPLIT_SKILL}\n${SPLIT_KNOWN}`).slice(0, 12));
  });

  it("leaves no empty place in the prompt and the version when it is empty", async () => {
    skill.text = "";
    const { h, model } = await run();
    expect(model.of("split")[0]!.systemPrompt).toBe(`${SPLIT_PROMPT}\n${SPLIT_KNOWN}${ONLY_JSON}`);
    expect(version(h)).toBe(sha(`${SPLIT_PROMPT}\n${SPLIT_KNOWN}`).slice(0, 12));
  });

  it("asks the windows that are not stored yet again after its text changed", async () => {
    skill.text = "# Split rules\n\n- one\n";
    let quota = true;
    const model = scripted({
      split: (p, nth) => {
        if (nth === 2 && quota) throw Object.assign(new Error("refused"), { statusCode: 429 });
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    captureTurn(h, "t1", Array.from({ length: 900 }, (_, i) => (i === 0 ? "alpha job" : i === 800 ? "bravo work" : "looked")));
    await h.due();
    quota = false;
    skill.text = "# Split rules\n\n- two\n";
    await h.due();
    // The second window knows the task of the first one, so only the history line tells the windows apart.
    expect(model.of("split").map((c) => c.prompt.includes("USER: alpha job"))).toEqual([true, false, true, false]);
  });

  it("does not split a stored session again after its text changed", async () => {
    const { h, model } = await run();
    skill.text = "# Split rules\n\n- another\n";
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET status = 'waiting'");
    await h.due();
    expect(model.of("split")).toHaveLength(1);
  });
});
