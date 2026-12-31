/** What a save of a step asks its model, what it accepts as an answer, and what a good save does to a stopped source. */
import { describe, expect, it } from "vitest";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { ask, type Model, type Provider } from "../skill-suggestions/model.js";
import { cleanups, running, scripted, splitByQuestion } from "../skill-suggestions/run-test-support.js";
import { sourceRunner } from "../skill-suggestions/source-runner.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import { DEFAULT_LLM_CALL_LOG_CONFIG } from "../core/report/llm-call-recorder.js";
import type { SkillModelName } from "../metadata/types.js";
import { groupProblem, startSkillGroup, type SkillGroupDeps } from "./group-problem.js";
import { levelFor, SKILL_MODEL_STEPS } from "./model-steps.js";
import { RUNTIME, failed, judgement, judging, oneName, oneUse, reply, skillCall } from "./test-support.js";

/** An answer of the model that writes suggestions, for the skill of its test call. */
const authorChange = (old: string, next: string) =>
  JSON.stringify({ result: "change", kind: "outdated_command", reason: "Lệnh đã đổi.", uses: ["U1", "U2", "U3"], edits: [{ old, new: next }] });

describe("the level of a test call", () => {
  it("is the level of the step when the source has it, else none", () => {
    expect(levelFor(["default", "low", "medium"], "medium")).toBe("medium");
    expect(levelFor(["default", "low"], "medium")).toBe("default");
    expect(levelFor([], "medium")).toBe("default");
  });
});

describe("the test of a step", () => {
  const task = (ids: string[]) => ({ label: "a", segments: ids, parent_task: "", status: "done", pattern: "execution", work_kind: "too short" });

  it("sends the real system text and an invented input", () => {
    const judge = SKILL_MODEL_STEPS.skill_judge.test();
    expect(judge.system).toContain('"follow"');
    expect(judge.user).toContain('<skill name="tidy-notes">');
    expect(judge.user).toContain("[S2]");
    const split = SKILL_MODEL_STEPS.skill_split.test();
    expect(split.system).toContain("Return only JSON.");
    expect(split.user).toContain("<history>");
    expect(split.user).toContain("[t6]");
    const pair = SKILL_MODEL_STEPS.skill_pair.test();
    expect(pair.system).toContain('"rather yes"');
    expect(JSON.parse(pair.user)).toEqual({
      state: { pairs: [{ index: 0, task_a: { short: expect.any(String), detail: expect.any(String) }, task_b: { short: expect.any(String), detail: expect.any(String) } }] },
      questions: [{ id: "pair_0", instructions: expect.stringContaining("pair 0") }],
    });
    const group = SKILL_MODEL_STEPS.skill_group.test();
    expect(group.system).toContain('{"same": "new"}');
    expect(group.user).toMatch(/^New problem:\nStep: .+\nProblem: .+\n\nKnown problems:\n1\. Step: .+\n   Problem: .+$/);
    const author = SKILL_MODEL_STEPS.skill_author.test();
    expect(author.user).toContain("<skill>\n---\nname: tidy-notes");
    expect(author.user.match(/^U\d:$/gm)).toEqual(["U1:", "U2:", "U3:"]);
  });

  it.each([
    ["skill_judge", judgement(), true],
    ["skill_judge", judgement({ follow: "broken", problem: { step: "S1", text: "no" } }), true],
    ["skill_judge", "OK", false],
    ["skill_judge", "{}", false],
    ["skill_split", JSON.stringify({ tasks: [task(["t1-t6"])] }), true],
    ["skill_split", "```json\n" + JSON.stringify({ tasks: [task(["t1-t3"]), task(["t4-t6"])] }) + "\n```", true],
    ["skill_split", "OK", false],
    ["skill_split", "{}", false],
    ["skill_split", JSON.stringify({ tasks: [] }), false],
    ["skill_split", JSON.stringify({ tasks: [task([])] }), false],
    ["skill_split", JSON.stringify({ tasks: [task(["t99"])] }), false],
    ["skill_pair", '{"pair_0": "rather yes"}', true],
    ["skill_pair", '```json\n{"pair_0": "clearly no"}\n```', true],
    ["skill_pair", '{"pair_0": "yes"}', false],
    ["skill_pair", '{"pair_1": "rather yes"}', false],
    ["skill_pair", "OK", false],
    ["skill_pair", "{}", false],
    ["skill_group", '{"same": "new"}', true],
    ["skill_group", '{"same": 1}', true],
    ["skill_group", '{"same": 2}', false],
    ["skill_group", "OK", false],
    ["skill_group", "{}", false],
    ["skill_author", authorChange("`sort-notes`", "`sort`"), true],
    ["skill_author", '{"result": "none", "reason": "Không có nguyên nhân chung."}', true],
    ["skill_author", authorChange("`sort-files`", "`sort`"), false],
    ["skill_author", "OK", false],
    ["skill_author", "{}", false],
  ] as const)("of %s reads %s as %s", (name, text, right) => {
    expect(SKILL_MODEL_STEPS[name].test().isRight(text)).toBe(right);
  });
});

describe("the problem that a stop of a step shows", () => {
  it.each([
    ["auth status=401 provider=x step=split", null],
    ["provider_quota status=429 provider=x step=split", "quota"],
    ["provider_quota kind=rate_limit status=429 provider=x step=split", "rate_limit"],
    ["provider_quota kind=paused provider=x step=split", "unreachable"],
    ["model_timeout provider=x step=split", "unreachable"],
    ["test_timeout provider=test step=split", "unreachable"],
    ["model_call_failed status=401 provider=x step=split", "auth"],
    ["model_call_failed status=403 provider=x step=summary", "auth"],
    ["model_call_failed status=404 provider=x step=split", "not_found"],
    ["model_call_failed status=503 provider=x step=split", "unreachable"],
    ["model_call_failed provider=x step=name", "unreachable"],
    ["model_not_configured provider=model step=split", null],
  ])("of the split for %s is %s", (reason, problem) => {
    expect(SKILL_MODEL_STEPS.skill_split.problem(reason)).toBe(problem);
  });

  it.each([
    ["provider_missing status=401 provider=jev step=judge", "auth"],
    ["provider_missing status=403 provider=embedding step=embed", "auth"],
    ["provider_missing provider=embedding step=embed", null],
    ["provider_missing provider=jev step=judge", null],
    ["http_404 provider=jev step=judge", "not_found"],
    ["embedding_failed status=404 provider=embedding step=embed", "not_found"],
    ["http_500 provider=jev step=judge", "unreachable"],
    ["http_503 provider=jev step=judge", "unreachable"],
    ["fetch_failed provider=jev step=judge", "unreachable"],
    ["embedding_timeout provider=embedding step=embed", "unreachable"],
    ["embedding_failed status=500 provider=embedding step=embed", "unreachable"],
    ["embedding_failed provider=embedding step=embed", "unreachable"],
    ["provider_quota status=402 provider=jev step=judge", "quota"],
    ["provider_quota status=402 provider=embedding step=embed", "quota"],
    // The decision and embedding providers do not say which of the two a 429 is.
    ["provider_quota status=429 provider=jev step=judge", "limited"],
    ["provider_quota status=429 provider=embedding step=embed", "limited"],
    ["judge_failed provider=jev step=judge", null],
  ])("of the decision or embedding provider for %s is %s", (reason, problem) => {
    expect(SKILL_MODEL_STEPS.skill_split.problem(reason)).toBe(problem);
  });
});

describe("the step that groups problems", () => {
  it("has the level, the stop and the words of a call of a model source", () => {
    const { level, stop, problem } = SKILL_MODEL_STEPS.skill_group;
    expect([level, stop]).toEqual(["medium", "group"]);
    expect([problem("auth status=401"), problem("timeout"), problem("cut")]).toEqual(["auth", "unreachable", null]);
  });
});

describe("from a failed call of the split to the word on the card", () => {
  const word = async (llm: Model["llm"]) => {
    const message = await ask({ llm, provider: "x" }, "split", { systemPrompt: "s", prompt: "u" }).then(() => "", (e: Error) => e.message);
    return [message, SKILL_MODEL_STEPS.skill_split.problem(message)];
  };
  const answering = (status: number, body = "") => sourceRunner(
    { source: { base_url: "https://source.example.test", api_key: "sk-test-key", source_provider: "other", source_formats: ["anthropic-messages"] }, model: "model-a", level: "medium" },
    { info: () => {} },
    { config: DEFAULT_LLM_CALL_LOG_CONFIG, getStore: () => undefined, getInstanceId: () => "default" },
    1_000,
    async () => new Response(body, { status }),
  );
  const paused = { run: async () => { throw Object.assign(new Error("paused"), { name: "ProviderPausedError", retryAfterMs: 2_000 }); } };

  it.each([
    ["a rate limit", 429, "", "provider_quota kind=rate_limit status=429", "rate_limit"],
    ["a used-up quota with a 429", 429, "Your credit balance is too low", "provider_quota status=429", "quota"],
    ["a payment that is needed", 402, "", "provider_quota status=402", "quota"],
  ])("says what %s is, and after it a pause says only that the provider gives no answer", async (_name, status, body, reason, shown) => {
    expect(await word(answering(status, body))).toEqual([`${reason} provider=x step=split`, shown]);
    expect(await word(paused)).toEqual(["provider_quota kind=paused provider=x step=split", "unreachable"]);
  });
});

/** The service of a save, with a source that offers one model, on the stops of the search `search`. */
async function saving(search: SkillSuggestionStore, answer: () => string) {
  const store = new SqliteMetadataStore(":memory:");
  await store.init();
  const service = new MetadataService(store, "default");
  const seen = "2026-01-01T00:00:00.000Z";
  const source = await store.createInstanceUpstreamGroup({
    group_type: "custom", name: "api-a", mode: "custom_unified", base_url: "https://source.example.test/v1", api_key: "sk-test-key", enabled: true,
    source_name: "api-a", source_provider: "other", source_formats: ["openai-chat"], source_agents: [], source_enabled: true,
    source_models: [{ id: "model-a", display_name: "model-a", enabled: true, available: true, first_seen_at: seen, last_seen_at: seen }],
  });
  service.setSkillAnalysisHooks({ stopOf: (m) => search.stopOf(m as Provider), endStop: (m) => search.endStop(m as Provider) });
  service.setSubscriptionPoolHooks({
    sourceFetch: async () => Response.json({ choices: [{ message: { content: answer() }, finish_reason: "stop" }] }),
  });
  const save = (name: SkillModelName) => service.updateSkillModelSetting(name, { source_group_id: source.group_id, model: "model-a" });
  return { service, save };
}

describe("a good save and a stopped source", () => {
  it("ends the stop of the judge at once, and the use keeps its tries", async () => {
    const h = judging();
    h.source.answering = () => failed(500);
    await oneUse(h);
    await h.pass(0);
    h.source.answering = () => failed(401);
    await h.pass();
    expect(h.stop()).toMatchObject({ reason: "auth status=401" });
    const [waiting] = h.rows();
    expect(waiting).toMatchObject({ status: "waiting", tries: 0, fault_at: expect.any(Number) });
    let answer = "OK";
    const { service, save } = await saving(h.search, () => answer);
    await expect(save("skill_judge")).rejects.toMatchObject({ message: "bad_form" });
    expect(h.stop()).toMatchObject({ reason: "auth status=401" });
    answer = judgement();
    expect((await save("skill_judge")).problem).toBeNull();
    expect(h.stop()).toBeUndefined();
    expect((await service.getSkillModelSetting("skill_judge")).problem).toBeNull();
    h.source.answering = (r) => reply(r, judgement());
    await h.pass();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tries: 0 })]);
  });

  it("ends the stop of the grouping at once, and no waiting link gets a try", async () => {
    const h = judging();
    const problems = ["Lệnh build không còn", "Thiếu quyền ghi"];
    h.source.answering = (r) => reply(r, judgement({ follow: "broken", problem: { step: "S1", text: problems.shift()! } }));
    await h.turn("write the notes", [skillCall("c1", "notes")]);
    await h.turn("explain the release", [skillCall("c2", "notes")]);
    await h.due();
    await h.pass(0);
    const deps: SkillGroupDeps = { capture: h.store, team: async () => ({ on: true, wasOn: () => true }), resolver: async () => oneName(async () => ({ skill: { kind: "core" }, version: 1 })), fetch: h.source.fetch, now: () => h.clock.now, log: { info: () => {}, warn: () => {} } };
    const runtime = { ...RUNTIME, model: "group-model" };
    const worker = startSkillGroup(true, { ...deps, models: async () => ({}), runtime: async () => runtime, judge: groupProblem(deps) })!;
    cleanups.push(() => worker.stop());
    h.source.answering = () => failed(500);
    await worker.runDue();
    h.source.answering = () => failed(401);
    h.clock.now += 60 * 60_000;
    await worker.runDue();
    const waiting = () => h.store.connection().prepare("SELECT status, tries, fault_at FROM skill_problem_links ORDER BY judgement_id").all()[1];
    expect(h.search.stopOf("group")).toMatchObject({ reason: "auth status=401" });
    const { save } = await saving(h.search, () => '{"same": "new"}');
    expect((await save("skill_group")).problem).toBeNull();
    expect(h.search.stopOf("group")).toBeUndefined();
    h.source.answering = (r) => reply(r, '{"same": 1}');
    await worker.runDue();
    expect(waiting()).toMatchObject({ status: "grouped", tries: 0 });
  });

  it("ends the stop of the split at once, and a waiting session gets no try", async () => {
    let down = true;
    const model = scripted({
      split: (p) => {
        if (down) throw Object.assign(new Error("unavailable"), { statusCode: 503 });
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    await h.turns([["write the notes", 1]]);
    await h.due();
    const search = new SkillSuggestionStore(h.store.connection());
    expect(search.stopOf("model")).toBeDefined();
    const work = () => h.rows("work")[0]!;
    expect(work().fault_at).not.toBeNull();
    let answer = "OK";
    const { service, save } = await saving(search, () => answer);
    await expect(save("skill_split")).rejects.toMatchObject({ message: "bad_form" });
    expect(search.stopOf("model")).toBeDefined();
    answer = JSON.stringify({ tasks: [{ segments: ["t1-t6"] }] });
    expect((await save("skill_split")).problem).toBeNull();
    expect(search.stopOf("model")).toBeUndefined();
    expect(search.answeredAt("model")).toBeNull();
    expect((await service.getSkillModelSetting("skill_split")).problem).toBeNull();
    down = false;
    await h.due();
    expect(h.rows("sessions")).toEqual([expect.objectContaining({ tries: 0 })]);
    expect(h.tasks()).toHaveLength(1);
  });
});
