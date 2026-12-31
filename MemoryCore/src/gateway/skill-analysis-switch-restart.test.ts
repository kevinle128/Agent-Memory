/**
 * The task analysis switch on a started Core: only the sessions of the persons who are on reach a model, also after a stop
 * and a new start.
 */
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { nameAnswer, splitByQuestion, words } from "../skill-suggestions/run-test-support.js";
import { batch, claudeCall, mark, userText } from "../skill-suggestions/test-support.js";
import { bodyText, judgement, skillCall } from "../skill-judge/test-support.js";
import { API_KEY, inside, portOf, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { TdaiGateway } from "./server.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import { deviceIdOf } from "../device-logins/identity.js";

const TEAM = "team-a";
const OTHER_TEAM = "team-b";
const HOUR = 60 * 60_000;
const PUBLIC = "https://models.example.test";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** One server for all six models; the model name of a request says which one is asked. */
async function modelServer() {
  const bodies: string[] = [];
  /** What a test can change: the problem that the judge names, and the answer of the grouping. */
  const answers = { problem: undefined as string | undefined, group: '{"same": "new"}' };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      bodies.push(raw);
      const body = JSON.parse(raw) as { model: string; input?: string[]; messages?: { content: unknown }[] };
      res.writeHead(200, { "content-type": "application/json" });
      if (body.input) return res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
      const content = body.messages!.at(-1)!.content;
      const prompt = typeof content === "string" ? content : (content as { text: string }[]).map((c) => c.text).join("");
      let text = "OK";
      if (body.model === "judge-model" && prompt !== "answer OK") text = judgement({ follow: "broken", problem: { step: "S2", text: answers.problem ?? `The step fails ${bodies.length}.` } });
      else if (body.model === "group-model") text = answers.group;
      else if (body.model === "author-model" && prompt !== "answer OK") {
        text = JSON.stringify({ result: "change", kind: "outdated_command", reason: "Bước đã đổi.", uses: ["U1", "U2", "U3"], edits: [{ old: "- one", new: "- two" }] });
      }
      else if (body.model === "pair-model" && prompt !== "answer OK") text = await words("rather yes")({ prompt } as never, 1);
      else if (prompt.includes("<history>")) text = splitByQuestion(prompt);
      else if (prompt.includes("<catalog>")) text = nameAnswer("notes");
      else if (prompt.startsWith("{")) {
        const asked = JSON.parse(prompt) as { sentences?: { n: number }[] };
        text = JSON.stringify(asked.sentences ? { sentences: asked.sentences.map(({ n }) => ({ n, work_kind: "work" })) } : { summary: "Write the notes of a release." });
      } else text = JSON.stringify({ summary: "Write the notes of a release." });
      res.end(JSON.stringify({
        id: "reply", object: "chat.completion", created: 0, model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  // A source cannot have an internal address, so its public one leads to this server.
  const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const real = fetch;
  vi.stubGlobal("fetch", ((url: string | URL, init?: RequestInit) => real(String(url).replace(PUBLIC, local), init)) as typeof fetch);
  return { bodies, answers, baseUrl: `${PUBLIC}/v1` };
}

async function prepare() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "skill-analysis-switch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  stubGatewayEnv(dir);
  vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
  await writeFile(path.join(dir, "gateway.json"), JSON.stringify({ skill: { enabled: true }, memory: { skillSuggestions: { enabled: true }, skillLoads: { enabled: true } } }));
  const model = await modelServer();
  const metadataDir = path.join(dir, "metadata", "tdai_metadata_default");
  await mkdir(metadataDir, { recursive: true });
  const seed = new SqliteMetadataStore(path.join(metadataDir, "metadata.db"));
  await seed.init();
  const user = (name: string, user_type: "system_admin" | "normal" = "normal") =>
    seed.createUser({ user_id: name, username: name, external_id: name, auth_provider: "local", user_type });
  const owner = await user("owner", "system_admin");
  for (const name of ["admin", "user-a", "user-b", "user-c"]) await user(name);
  for (const team_id of [TEAM, OTHER_TEAM]) await seed.createTeam({ team_id, name: team_id, owner_user_id: owner.user_id });
  await seed.addTeamMember({ team_id: TEAM, user_id: "admin", role: "admin" });
  await seed.addTeamMember({ team_id: TEAM, user_id: "user-a", role: "member" });
  await seed.addTeamMember({ team_id: TEAM, user_id: "user-b", role: "member" });
  await seed.addTeamMember({ team_id: OTHER_TEAM, user_id: "user-c", role: "member" });

  // The history of a turn is written under an agent of its person.
  for (const [name, team_id] of [["user-a", TEAM], ["user-b", TEAM], ["user-c", OTHER_TEAM]] as const) {
    await seed.createAgent({ team_id, owner_user_id: name, name: `agent of ${name}` });
  }

  const seen = "2026-01-01T00:00:00.000Z";
  const models = ["split-model", "pair-model", "judge-model", "group-model", "author-model"];
  const source = await seed.createInstanceUpstreamGroup({
    group_type: "custom", name: "api-a", mode: "custom_unified", base_url: model.baseUrl, api_key: "test-key", enabled: true,
    source_name: "api-a", source_provider: "other", source_formats: ["openai-chat"], source_agents: [], source_enabled: true,
    source_models: models.map((id) => ({ id, display_name: id, enabled: true, available: true, first_seen_at: seen, last_seen_at: seen })),
  } as never);
  for (const [module, name] of [["skill_split", "split-model"], ["skill_pair", "pair-model"], ["skill_judge", "judge-model"], ["skill_group", "group-model"], ["skill_author", "author-model"]] as const) {
    await seed.upsertConfigParam({
      scope: "global", user_id: null, module, param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: source.group_id, model: name, thinking: "medium" }),
    });
  }
  await seed.createInstanceUpstreamGroup({
    group_type: "embedding", name: "Embedding provider", agents: [], enabled: true, mode: "custom_unified",
    base_url: model.baseUrl, api_key: "test-key", model_id: "embedding-model", embedding_dimensions: 2, source_provider: "openai",
  });
  const adminKey = (await seed.getDefaultUserKey("admin"))!.key_value;
  const userKey = (await seed.getDefaultUserKey("user-a"))!.key_value;
  await seed.close();
  return { dir, model, adminKey, userKey };
}

type Setup = Awaited<ReturnType<typeof prepare>>;

/** The workers of the gateway, so that the test starts their passes itself. */
interface Workers {
  skillSuggestions: { runDue(): Promise<void> };
  skillJudge: { runDue(): Promise<void> };
  skillGroup: { runDue(): Promise<void> };
  skillAuthor: { runDue(): Promise<void> };
}

async function start(t: Setup) {
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: t.dir },
    llm: { baseUrl: t.model.baseUrl, apiKey: "test-key", model: "server-model" },
  });
  cleanups.push(() => gateway.stop());
  await gateway.start();

  const save = async (mode: "off" | "some" | "all", user_ids: string[] = [], teamId = TEAM) => {
    const response = await fetch(`http://127.0.0.1:${portOf(gateway)}/v3/meta/team-skill-analysis/save`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": t.adminKey },
      body: JSON.stringify({ team_id: teamId, mode, user_ids }),
    });
    expect(response.status).toBe(200);
    // A period holds its start: what is captured next begins after the save.
    vi.setSystemTime(Date.now() + 1000);
  };

  /** A request with the key of `user-a`. */
  const post = async (route: string, body: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${portOf(gateway)}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", "x-tdai-service-id": "default" },
      body: JSON.stringify({ user_key: t.userKey, ...body }),
    });
    return (await response.json()) as { code: number; data?: any };
  };

  /** One session of one person with one skill use, captured now. `word` is in this session only. `from`: the machine and the folder. */
  const capture = async (userId: string, word: string, from: { deviceId?: string; folder?: string } = {}) => {
    const call = skillCall(`call-${word}`, "notes");
    const body = from.folder ? bodyText("notes").replace(/^.*\n/, `Base directory for this skill: ${from.folder}\n`) : bodyText("notes");
    const question = userText(`${word} work`);
    const rows = [
      ...claudeCall(1, word, [question], { tool: { id: call.id, name: call.name, input: call.input } }, {}, Date.now()),
      ...claudeCall(4, word, [
        question,
        { role: "assistant", content: [{ type: "tool_use", id: call.id, name: call.name, input: call.input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "ok" }, { type: "text", text: body }] },
      ], { text: "Done." }, {}, Date.now()),
    ];
    const { deviceCapture } = inside(gateway);
    await deviceCapture.ingest({ deviceId: from.deviceId ?? `device-${word}`, userId }, batch(`batch-${word}`, 1, 6, rows, [mark(`turn-${word}`, word, 6, { ended_at: Date.now() })], `stream-${word}`));
    await deviceCapture.settle();
    vi.setSystemTime(Date.now() + 1000);
  };

  /** Moves past the idle time and takes all that is due in the four queues. */
  const pass = async () => {
    vi.setSystemTime(Date.now() + 4 * HOUR);
    const workers = gateway as unknown as Workers;
    await workers.skillSuggestions.runDue();
    await workers.skillJudge.runDue();
    await workers.skillGroup.runDue();
    await workers.skillAuthor.runDue();
  };
  return { gateway, post, save, capture, pass };
}

/** The models that got a request with the word. */
const askedFor = (t: Setup, word: string) =>
  [...new Set(t.model.bodies.filter((b) => b.includes(word)).map((b) => (JSON.parse(b) as { model: string }).model))].sort();
const groupRequests = (t: Setup) => t.model.bodies.filter((b) => (JSON.parse(b) as { model: string }).model === "group-model").length;

describe("the task analysis switch per person", () => {
  it("sends a model only the sessions of the persons who are on, from the time they were on, also after a restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await prepare();
    const first = await start(t);
    await first.capture("user-a", "oldword");
    await first.pass();
    expect(t.model.bodies).toEqual([]);

    await first.save("some", ["user-a"]);
    await first.capture("user-a", "alphaword");
    await first.capture("user-a", "deltaword");
    await first.capture("user-b", "bravoword");
    await first.capture("user-c", "charlieword");
    await first.pass();
    await first.pass();
    expect(askedFor(t, "alphaword")).toEqual(expect.arrayContaining(["judge-model", "split-model"]));
    expect(groupRequests(t)).toBeGreaterThan(0);
    for (const word of ["bravoword", "charlieword", "oldword"]) expect(askedFor(t, word), word).toEqual([]);

    // Work of B waits when B is taken out; C was never on.
    await first.save("some", ["user-a", "user-b"]);
    await first.capture("user-b", "echoword");
    await first.save("some", ["user-a"]);
    await first.gateway.stop();
    const second = await start(t);
    const before = t.model.bodies.length;
    await second.pass();
    await second.pass();
    expect(t.model.bodies).toHaveLength(before);

    // A out and in again: what waited goes on, and what began in between stays out.
    await second.capture("user-a", "foxword");
    await second.save("off");
    await second.capture("user-a", "golfword");
    const atOff = t.model.bodies.length;
    await second.pass();
    expect(t.model.bodies).toHaveLength(atOff);
    await second.save("some", ["user-a"]);
    await second.pass();
    await second.pass();
    expect(askedFor(t, "foxword")).toContain("split-model");
    for (const word of ["golfword", "echoword", "bravoword"]) expect(askedFor(t, word), word).toEqual([]);

    await second.save("all");
    await second.capture("user-b", "hotelword");
    await second.pass();
    await second.pass();
    expect(askedFor(t, "hotelword")).toContain("split-model");
    // What waited for B since B was taken out goes on too.
    expect(askedFor(t, "echoword")).toContain("split-model");
    expect(askedFor(t, "charlieword")).toEqual([]);
    await second.gateway.stop();
  }, 120_000);
});

describe("the suggestions for a skill", () => {
  it("writes one waiting suggestion for a synced copy when a problem of its owner repeats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await prepare();
    t.model.answers.problem = "The step is out of date.";
    t.model.answers.group = '{"same": 1}';
    const app = await start(t);
    await app.save("all");

    // The folder on the machine of the person, as the plugin sends it and lists it.
    const content = "---\nname: notes\ndescription: How to write notes.\n---\n\n# notes\n- one\n";
    const folder = { machine_id: "machine-a", harness: "claude", root_kind: "claude_user", relative_path: "notes/SKILL.md" };
    const sent = await app.post("/v3/skill/sync/send", {
      team_id: TEAM, ...folder, folder_hash: teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]),
      files: [{ path: "SKILL.md", content, encoding: "utf-8" }],
    });
    expect(sent.code).toBe(0);
    const listed = await app.post("/v3/skill/local-inventory/replace", {
      machine_id: folder.machine_id,
      items: [{ harness: "claude", source: "user", name: "notes", root_kind: folder.root_kind, relative_path: folder.relative_path, content_hash: skillTextSha(content) }],
    });
    expect(listed.code).toBe(0);

    for (const word of ["echoword", "foxword", "golfword"]) {
      await app.capture("user-a", word, { deviceId: deviceIdOf("user-a", folder.machine_id), folder: "/home/u/.claude/skills/notes" });
    }
    await app.pass();
    await app.pass();

    expect(t.model.bodies.filter((b) => (JSON.parse(b) as { model: string }).model === "author-model")).toHaveLength(1);
    const { data } = await app.post("/v3/skill/proposals/list", { team_id: TEAM });
    expect(data.items).toMatchObject([{
      status: "pending", base_version: 1, source_session_id: "", change_summary: ["outdated_command"], change_reason: "Bước đã đổi.",
      proposed_content: content.replace("- one", "- two"),
    }]);
  });
});
