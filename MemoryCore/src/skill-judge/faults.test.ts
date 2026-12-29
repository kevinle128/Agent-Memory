/** What a fault of a call does: the source stops, or the use gets a try, and no fault loses a use. */
import { describe, expect, it, vi } from "vitest";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { startSkillJudge, SkillJudgeWorker } from "./worker.js";
import { failed, judgement, judging, noNetwork, oneUse, read, reply, skillCall, timedOut, type SourceRequest } from "./test-support.js";

const MINUTE = 60_000;
const answerWith = (out: () => Response | Error) => (r: SourceRequest) => (r.test ? reply(r, "OK") : out());

/** A fault that stops the source and costs the use nothing. */
const STOPS: [name: string, out: () => Response | Error, reason: string][] = [
  ["a refused key", () => failed(401), "auth status=401"],
  ["a key without the right", () => failed(403), "auth status=403"],
  ["a payment that is needed", () => failed(402), "quota_exhausted status=402"],
  ["a rate limit", () => failed(429), "rate_limit status=429"],
  ["an address or model that is not there", () => failed(404), "bad_request status=404"],
  ["a used-up credit with a 400", () => failed(400, "Your credit balance is too low"), "quota_exhausted status=400"],
  ["a refused level", () => failed(400, "Unsupported value: reasoning_effort"), "level_refused status=400"],
  ...[503, 529].flatMap((status): [string, () => Response, string][] => [
    [`a ${status} with a quota text`, () => failed(status, "insufficient_quota"), `quota_exhausted status=${status}`],
    [`a ${status} with a credit text`, () => failed(status, "Your credit balance is too low"), `quota_exhausted status=${status}`],
    [`a ${status} with a key text`, () => failed(status, "invalid x-api-key"), `auth status=${status}`],
  ]),
];

/** A fault that stops the source, and becomes a try once the source gives a good answer after it. */
const DOWNS: [name: string, out: () => Response | Error, reason: string][] = [
  ["a time limit", timedOut, "timeout"],
  ["a server error", () => failed(500), "server_error status=500"],
  ["a 503", () => failed(503), "overloaded status=503"],
  ["a 529", () => failed(529), "overloaded status=529"],
  ["no network", noNetwork, "network"],
];

/** A fault of this use: one try. */
const TRIES: [name: string, out: (r: SourceRequest) => Response, reason: string][] = [
  ["another 400", () => failed(400, "bad input"), "bad_request status=400"],
  ["a 422", () => failed(422, "bad input"), "bad_request status=422"],
  ["a text that is too long", () => failed(400, "context_length_exceeded"), "context_too_long status=400"],
  ["a cut answer", (r) => reply(r, "{", { stop: "cut" }), "cut status=200"],
  ["a refusal", (r) => reply(r, "no", { stop: "refusal" }), "refusal status=200"],
  ["an empty answer", (r) => reply(r, " "), "empty_reply status=200"],
  ["a text that is no answer", (r) => reply(r, "I think it went well."), "unparseable"],
  ["an answer with a wrong field", (r) => reply(r, judgement({ follow: "mostly" })), "bad_field"],
];

describe("a fault that stops the source", () => {
  it.each(STOPS)("is %s: no try, a test call after the wait, and the use goes on", async (_name, out, reason) => {
    const h = judging();
    h.source.answering = out;
    await oneUse(h);
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 0, fault_at: null, asked_at: null, reason: reason.split(" ")[0] })]);
    expect(h.stop()).toMatchObject({ reason, step: "skill_judge" });
    expect(h.source.requests).toHaveLength(1);
    await h.pass();
    // The test call gets the same fault, so no use is sent.
    expect(h.source.requests).toHaveLength(2);
    expect(h.source.requests[1]!.test).toBe(true);
    h.source.answering = (r) => reply(r, r.test ? "OK" : judgement());
    await h.pass();
    expect(h.stop()).toBeUndefined();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tries: 0 })]);
  });

  it.each(DOWNS)("is %s: a try only after the source gave a good answer", async (_name, out, reason) => {
    const h = judging();
    h.source.answering = () => out();
    await oneUse(h);
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 0, fault_at: h.clock.now, reason: reason.split(" ")[0] })]);
    expect(h.stop()).toMatchObject({ reason });
    await h.pass();
    expect(h.rows()).toEqual([expect.objectContaining({ tries: 0 })]);
    h.source.answering = (r) => reply(r, r.test ? "OK" : judgement());
    await h.pass();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tries: 1, fault_at: null })]);
  });

  it("sends one test call in a period and no use, however many uses wait", async () => {
    const h = judging();
    h.source.answering = () => failed(401);
    await h.turn("write the notes", Array.from({ length: 20 }, (_, i) => skillCall(`c${i}`, `notes-${i}`)));
    await h.due();
    await h.pass(0);
    const period = 10 * MINUTE;
    for (let i = 0; i < 6; i++) {
      await h.pass(period);
      await h.pass(MINUTE);
    }
    expect(h.source.asked()).toHaveLength(1);
    expect(h.source.requests.filter((r) => r.test)).toHaveLength(6);
    expect(h.source.requests.filter((r) => r.test).map((r) => r.body.messages)).toEqual(Array(6).fill([{ role: "system", content: "Reply with OK." }, { role: "user", content: "answer OK" }]));
    expect(h.rows().map((r) => r.tries)).toEqual(Array(20).fill(0));
  });

  it("names the fault of the last test call, and keeps the time of the stop", async () => {
    const h = judging();
    h.source.answering = () => failed(429);
    await oneUse(h);
    await h.pass(0);
    const since = () => h.store.connection().prepare("SELECT since FROM skill_suggestion_providers WHERE provider = 'judge'").get() as { since: number };
    const first = since();
    // What the card of the judge says is read from the stop.
    const metadata = new MetadataService(new SqliteMetadataStore(":memory:"), "default");
    await (metadata as unknown as { store: SqliteMetadataStore }).store.init();
    await (metadata as unknown as { store: SqliteMetadataStore }).store.upsertConfigParam({ scope: "global", user_id: null, module: "skill_judge", param_name: "setting", param_value: JSON.stringify({ enabled: true, source_group_id: "g", model: "m", thinking: "high" }), description: "d" });
    metadata.setSkillAnalysisHooks({ stopOf: () => h.stop() });
    vi.spyOn(metadata as unknown as { skillModelSources(): Promise<unknown> }, "skillModelSources").mockResolvedValue(new Map([["g", { enabled: true, source_enabled: true, source_formats: ["openai-chat"], source_models: [{ id: "m", enabled: true, available: true }] }]]));
    expect((await metadata.getSkillModelSetting("skill_judge")).problem).toBe("rate_limit");
    h.source.answering = () => failed(401);
    await h.pass();
    expect(h.stop()).toMatchObject({ reason: "auth status=401" });
    expect((await metadata.getSkillModelSetting("skill_judge")).problem).toBe("auth");
    expect(since()).toEqual(first);
  });

  it("makes no test call while only a team that is off has a use waiting", async () => {
    const h = judging();
    h.source.answering = () => failed(401);
    await oneUse(h);
    await h.pass(0);
    h.team.on = false;
    await h.pass();
    await h.pass();
    expect(h.source.requests).toHaveLength(1);
    h.team.on = true;
    h.source.answering = (r) => reply(r, r.test ? "OK" : judgement());
    await h.pass();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });

  it("loses no use when the source hangs for 10 hours", async () => {
    const h = judging();
    h.source.answering = () => timedOut();
    await h.turn("write the notes", [skillCall("c1", "notes"), skillCall("c2", "pages"), skillCall("c3", "mail")]);
    await h.due();
    for (let i = 0; i < 60; i++) await h.pass(10 * MINUTE);
    expect(h.rows().map((r) => [r.status, r.tries])).toEqual(Array(3).fill(["waiting", 0]));
    h.source.answering = (r) => reply(r, r.test ? "OK" : judgement());
    for (let i = 0; i < 3; i++) await h.pass(20 * MINUTE);
    expect(h.rows().map((r) => r.status)).toEqual(["judged", "judged", "judged"]);
    expect(Math.max(...h.rows().map((r) => Number(r.tries)))).toBeLessThanOrEqual(1);
  });

  it.each([["a 503", () => failed(503)], ["a time limit", timedOut]])("ends a use that always gets %s after exactly 3 calls of its own, between good uses", async (_name, out) => {
    const h = judging();
    // The uses share one task, so the history of each names all three: the packet is told by the skill that it judges.
    const bad = (r: SourceRequest) => r.user.startsWith('<skill name="bad">');
    h.source.answering = (r) => (!r.test && bad(r) ? out() : reply(r, r.test ? "OK" : judgement()));
    await h.turn("write the notes", [skillCall("c1", "bad"), skillCall("c2", "notes"), skillCall("c3", "pages")]);
    await h.due();
    for (let i = 0; i < 12; i++) await h.pass(20 * MINUTE);
    expect(h.rows().map((r) => [r.status, r.tries])).toEqual([["stopped", 3], ["judged", 0], ["judged", 0]]);
    expect(h.source.asked().filter(bad)).toHaveLength(3);
  });

  it("ends a use that is alone after exactly 3 calls of its own", async () => {
    const h = judging();
    h.source.answering = answerWith(timedOut);
    await oneUse(h);
    for (let i = 0; i < 12; i++) await h.pass(20 * MINUTE);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "stopped", tries: 3, reason: "timeout" })]);
    expect(h.source.asked()).toHaveLength(3);
  });
});

describe("a fault of one use", () => {
  it.each(TRIES)("is %s: asked again after 2 and 4 minutes, then stopped with the reason", async (_name, out, reason) => {
    const h = judging();
    h.source.answering = out;
    await oneUse(h);
    await h.pass(0);
    expect(h.stop()).toBeUndefined();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 1, next_at: h.clock.now + 2 * MINUTE, reason: reason.split(" ")[0] })]);
    await h.pass(2 * MINUTE);
    expect(h.rows()).toEqual([expect.objectContaining({ tries: 2, next_at: h.clock.now + 4 * MINUTE })]);
    await h.pass(4 * MINUTE);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "stopped", tries: 3, model: "model-a", source_name: "Test source", thinking: "medium" })]);
    await h.pass();
    expect(h.source.requests).toHaveLength(3);
  });

  it("asks a stopped use again when the model, the level or the source changed, and not before", async () => {
    const h = judging();
    h.source.answering = () => failed(400, "bad input");
    await oneUse(h);
    for (let i = 0; i < 3; i++) await h.pass();
    await h.pass();
    expect(h.source.requests).toHaveLength(3);
    for (const change of [{ level: "high" }, { model: "model-b" }, { source: { ...h.config.runtime!.source, source_name: "Other source" } }]) {
      h.config.runtime = { ...h.config.runtime!, ...change };
      await h.pass(0);
      expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 1 })]);
      for (let i = 0; i < 2; i++) await h.pass();
      expect(h.rows()).toEqual([expect.objectContaining({ status: "stopped", tries: 3 })]);
    }
    expect(h.source.requests).toHaveLength(12);
  });

  it("moves a row whose read of Core always throws, so that the row behind it is judged", async () => {
    const h = judging();
    h.team.ids.add("team-2");
    await h.turn("work for two", [skillCall("c1", "notes")], { task: "team-2/1" });
    await h.turn("another job", [skillCall("c2", "pages")]);
    await h.due();
    h.config.broken.add("team-2");
    const of = (teamId: string) => h.rows().find((r) => r.team_id === teamId);
    await h.pass(0);
    // The failing row stood first: it took one try, and the pass went on.
    expect(of("team-2")).toMatchObject({ status: "waiting", tries: 1, next_at: h.clock.now + 2 * MINUTE });
    expect(of("team-2")!.reason).toMatch(/^internal_error TypeError/);
    expect(of("team-1")).toMatchObject({ status: "judged" });
    for (let i = 0; i < 3; i++) await h.pass();
    // Stopped for good: it holds the model of its last try, so a pass without a change of the setting leaves it.
    expect(of("team-2")).toMatchObject({ status: "stopped", tries: 3, model: "model-a" });
    expect(h.logs).toHaveLength(3);
    expect(h.source.requests).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain("a read that fails");
  });
});

describe("a stop of Core", () => {
  it("is one try for the use that was in a call, which is asked again after the start", async () => {
    const h = judging();
    let release!: (r: Response) => void;
    let asked!: () => void;
    const sent = new Promise<void>((resolve) => (asked = resolve));
    h.source.answering = () => new Promise<Response>((resolve) => ((release = resolve), asked()));
    await oneUse(h);
    const running = h.judge.runDue();
    await sent;
    h.judge.stop();
    release(reply(h.source.requests[0]!, judgement()));
    await running;
    // Nothing is written after the stop.
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 0, asked_at: h.clock.now })]);

    const next = new SkillJudgeWorker(h.options());
    next.recover();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 1, asked_at: null, reason: "core_stopped", next_at: h.clock.now + 2 * MINUTE })]);
    h.source.answering = (r) => reply(r, judgement());
    h.clock.now += 2 * MINUTE;
    await next.runDue();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tries: 1 })]);
    expect(h.source.requests).toHaveLength(2);
  });

  it("starts its timer only with the search", () => {
    const h = judging();
    const worker = startSkillJudge(true, h.options());
    expect(worker).not.toBeNull();
    worker!.stop();
  });
});

it("keeps capture going while a call is slow", async () => {
  const h = judging();
  let release!: () => void;
  let asked!: () => void;
  const sent = new Promise<void>((resolve) => (asked = resolve));
  h.source.answering = (r) => new Promise<Response>((resolve) => ((release = () => resolve(reply(r, judgement()))), asked()));
  await oneUse(h);
  const running = h.judge.runDue();
  await sent;
  await h.turn("more work", [read("c9", "pages")]);
  expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", covered_turn_end: null });
  release();
  await running;
  expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
});
