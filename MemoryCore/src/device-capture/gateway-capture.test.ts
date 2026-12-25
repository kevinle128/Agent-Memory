import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { BEARER, INSTANCE, installOf, runCleanup, setup } from "../device-logins/test-gateway.js";
import type { CaptureBatch } from "./service.js";
import { claudeExchangeRows } from "./test-support.js";

afterEach(runCleanup);

const T = Date.parse("2026-12-09T04:00:00Z");
const batch = (id: string, rows = claudeExchangeRows(1, "ag1", "route question", "route answer", T), marks = true): CaptureBatch => ({
  batch_id: id, stream_id: "s1", from_seq: 1, to_seq: 3, rows,
  turns: marks ? [{ turn_id: "t1", session_id: "sess-1", tool: "claude", key: { agent: "ag1" }, end_seq: 3, ended_at: T + 1000, injected: null }] : [],
});

describe("history routes", () => {
  it("a device key cannot read history, and a user key needs the gateway token", async () => {
    const h = await setup();
    await h.capture.ingest({ deviceId: h.devices.a1, userId: h.userA }, batch("b1"));
    for (const route of ["history", "history-sessions", "history-session"]) {
      expect((await h.api(h.keys.a1.key_value, `/v1/devices/${route}`, { limit: 10, session_id: "sess-1" })).status, route).toBe(403);
      expect((await h.api(h.keys.aDefault.key_value, `/v1/devices/${route}`, { session_id: "sess-1" }, { authorization: "" })).status, route).toBe(401);
    }
  });

  it("tells the oldest stored turn of the owner", async () => {
    const h = await setup();
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: null });
    await h.capture.ingest({ deviceId: h.devices.a1, userId: h.userA }, batch("b1"));
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: T + 1000 });
  });
});

describe("the retired HTTP capture routes", () => {
  /** Posts a 5 MB body that claims to be gzip (it is not, so any parse of it would fail with 400). */
  const post = (port: number, path: string, headers: Record<string, string>) => new Promise<{ status: number; body: { code?: number; message?: string } }>((resolve, reject) => {
    const payload = randomBytes(5 * 1024 * 1024);
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-encoding": "gzip", "content-length": payload.length, ...headers } }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
    });
    req.on("error", reject);
    req.end(payload);
  });

  it.each(["/v1/devices/capture", "/v1/devices/capture/part"])("an old-style gzip POST of 5 MB to %s gets 404 before the body is read or the key is checked", async (path) => {
    const h = await setup();
    const key = h.keys.a1.key_value;
    const withKey = await post(h.port, path, { authorization: BEARER, "x-tdai-service-id": INSTANCE, "x-tdai-user-key": key, "x-tdai-install-id": installOf(key) });
    const noKey = await post(h.port, path, {});
    for (const r of [withKey, noKey]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ code: 404, message: "not_found: capture moved to the device channel" });
    }
    expect(h.captureStore.counts()).toMatchObject({ batches: 0 });
  });
});

describe("reading history by role", () => {
  type H = Awaited<ReturnType<typeof setup>>;
  const FORBIDDEN = "forbidden: no permission to read this history";

  /** Uploads one turn of a user's device, then stores the checked task and team on it, as the identity step would. */
  async function turn(h: H, who: "a1" | "c1" | "b1", id: string, o: { team: string | null; task?: string | null; recorded?: boolean }) {
    const agent = `ag-${id}`;
    const rows = claudeExchangeRows(1, o.recorded === false ? "other" : agent, `q-${id}`, `a-${id}`, T);
    const mark = { turn_id: id, session_id: `sess-${id}`, tool: "claude", key: { agent }, end_seq: 3, ended_at: T + 1000, injected: null };
    const user = who === "a1" ? h.userA : who === "c1" ? h.userC : h.userB;
    await h.capture.ingest({ deviceId: h.devices[who], userId: user }, { batch_id: `b-${id}`, stream_id: `s-${id}`, from_seq: 1, to_seq: 3, rows, turns: [mark] } as CaptureBatch);
    await h.capture.settle();
    h.captureStore.setTaskAndTeam(h.captureStore.turnsOf(user, 10, 0, { turnId: id })[0]!, o.task ?? null, o.team);
  }
  const read = (h: H, key: string, body: Record<string, unknown>, route = "history") => h.api(key, `/v1/devices/${route}`, body);
  const ids = (r: { body: { data?: { turns: { turn_id: string }[] } } }) => r.body.data!.turns.map((t) => t.turn_id).sort();

  it("the owner reads their own history, and only that", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: h.teams.a });
    await turn(h, "b1", "t2", { team: h.teams.b });
    expect(ids(await read(h, h.keys.cDefault.key_value, {}))).toEqual(["t1"]);
    expect(ids(await read(h, h.keys.bDefault.key_value, {}))).toEqual(["t2"]);
  });

  it("a team admin reads a member's history in that team", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: h.teams.a });
    expect(ids(await read(h, h.keys.aDefault.key_value, { user_id: h.userC }))).toEqual(["t1"]);
  });

  it("an admin of another team gets 403", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: h.teams.a });
    const r = await read(h, h.keys.bDefault.key_value, { user_id: h.userC });
    expect(r.status).toBe(403);
    expect(r.body.message).toBe(FORBIDDEN);
    expect((await read(h, h.keys.bDefault.key_value, { user_id: h.userC }, "export")).status).toBe(403);
    expect((await read(h, h.keys.bDefault.key_value, { user_id: h.userC }, "history-info")).status).toBe(403);
  });

  it("an admin of one team does not read the owner's turns of another team", async () => {
    const h = await setup();
    await turn(h, "c1", "in-a", { team: h.teams.a });
    await turn(h, "c1", "in-b", { team: h.teams.b });
    expect(ids(await read(h, h.keys.aDefault.key_value, { user_id: h.userC }))).toEqual(["in-a"]);
    expect(ids(await read(h, h.keys.bDefault.key_value, { user_id: h.userC }))).toEqual(["in-b"]);
    expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC }, "history-info")).body.data).toEqual({ oldest_turn_at: T + 1000 });
  });

  it("a turn without a team is read only by its owner and a system admin", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: null });
    expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC })).status).toBe(403);
    expect(ids(await read(h, h.keys.cDefault.key_value, {}))).toEqual(["t1"]);
    expect(ids(await read(h, h.keys.admin.key_value, { user_id: h.userC }))).toEqual(["t1"]);
  });

  it("a system admin reads every team's history of an owner", async () => {
    const h = await setup();
    await turn(h, "c1", "in-a", { team: h.teams.a });
    await turn(h, "c1", "in-b", { team: h.teams.b });
    expect(ids(await read(h, h.keys.admin.key_value, { user_id: h.userC }))).toEqual(["in-a", "in-b"]);
  });

  describe("on the same task", () => {
    /** Alice is a plain member here, so only the task joins her to Carol's turns. */
    async function members(task = "task-1") {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await turn(h, "a1", "alice-1", { team: h.teams.a, task });
      await turn(h, "c1", "carol-1", { team: h.teams.a, task });
      await turn(h, "c1", "carol-2", { team: h.teams.a, task: "task-2" });
      await turn(h, "c1", "carol-none", { team: h.teams.a });
      return h;
    }

    it("a member reads another member's turns for a task both have checked turns on, raw rows included, and nothing outside that task", async () => {
      const h = await members();
      expect(ids(await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" }))).toEqual(["carol-1"]);
      const exported = await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" }, "export");
      expect(exported.body.data.lines).toHaveLength(1);
      expect(JSON.parse(exported.body.data.lines[0]).rows).toHaveLength(3);
    });

    it("a member without a shared task gets 403", async () => {
      const h = await members();
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC })).status).toBe(403);
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-9" })).status).toBe(403);
    });

    it("a reader on the task the pane moved to gets only the turns of that task", async () => {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await turn(h, "c1", "before-move", { team: h.teams.a, task: "task-a" });
      await turn(h, "c1", "after-move", { team: h.teams.a, task: "task-b" });
      await turn(h, "a1", "alice-b", { team: h.teams.a, task: "task-b" });
      expect(ids(await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-b" }))).toEqual(["after-move"]);
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-a" })).status).toBe(403);
    });

    it("a mark that named a task without a binding does not make its user a participant", async () => {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await turn(h, "c1", "carol-1", { team: h.teams.a, task: "task-1" });
      // The claim was never checked, so the turn stores no task.
      await turn(h, "a1", "alice-claim", { team: h.teams.a, task: null });
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" })).status).toBe(403);
    });

    it("a turn that is not recorded but has a checked task makes its user a participant", async () => {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await turn(h, "c1", "carol-1", { team: h.teams.a, task: "task-1" });
      await turn(h, "a1", "alice-empty", { team: h.teams.a, task: "task-1", recorded: false });
      expect(ids(await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" }))).toEqual(["carol-1"]);
    });

    it("a member removed from the team loses the task history, and an owner still reads their own turns", async () => {
      const h = await members();
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" })).status).toBe(200);
      await h.removeMember(h.userA);
      expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC, task_id: "task-1" })).status).toBe(403);
      expect(ids(await read(h, h.keys.aDefault.key_value, {}))).toEqual(["alice-1"]);
    });
  });

  it("a removed admin no longer reads the team's history", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: h.teams.a });
    expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC })).status).toBe(200);
    await h.removeMember(h.userA);
    expect((await read(h, h.keys.aDefault.key_value, { user_id: h.userC })).status).toBe(403);
  });

  describe("the Panel's call", () => {
    // The Panel posts with its own system key and the gateway token: `acting_user_id` names the viewer, the rest is the body.
    const panel = (h: H, viewer: string, body: Record<string, unknown>, route = "history") => read(h, h.keys.admin.key_value, { acting_user_id: viewer, ...body }, route);

    it("reads as the viewer it names", async () => {
      const h = await setup();
      await turn(h, "c1", "t1", { team: h.teams.a });
      expect(ids(await panel(h, h.userA, { user_id: h.userC }))).toEqual(["t1"]);
      expect(ids(await panel(h, h.userC, {}))).toEqual(["t1"]);
    });

    it("gets 403 for a viewer without rights, though the Panel key is a system admin", async () => {
      const h = await setup();
      await turn(h, "c1", "t1", { team: h.teams.a });
      expect((await panel(h, h.userB, { user_id: h.userC })).status).toBe(403);
    });

    it("is refused when the key is not a system admin's", async () => {
      const h = await setup();
      await turn(h, "c1", "t1", { team: h.teams.a });
      expect((await read(h, h.keys.aDefault.key_value, { acting_user_id: h.userC })).status).toBe(403);
    });

    it("is refused when the viewer is no active user", async () => {
      const h = await setup();
      await turn(h, "c1", "t1", { team: h.teams.a });
      expect((await panel(h, "usr-missing", { user_id: h.userC })).status).toBe(403);
    });
  });

  it("a git blob is read in slices through the turn that names it, by the owner and a team admin, and by nobody else", async () => {
    const h = await setup();
    const blob = randomBytes(300_000);
    const sha256 = createHash("sha256").update(blob).digest("hex");
    const dev = { deviceId: h.devices.c1, userId: h.userC };
    const total = 2;
    for (let index = 0; index < total; index++) h.capture.ingestPart(dev, { stream_id: "s-t1", seq: 0, upload_id: sha256, sha256, total, index, data: blob.subarray(index * 196_608, (index + 1) * 196_608).toString("base64") });
    const rows = claudeExchangeRows(1, "ag-t1", "q-t1", "a-t1", T);
    const git = { pane: "p", tree_hash: "d".repeat(64), changes: { repos: [{ path: ".", diff: { sha256, size: blob.length, total }, untracked: [] }] } };
    const mark = { turn_id: "t1", session_id: "sess-t1", tool: "claude", key: { agent: "ag-t1" }, end_seq: 3, ended_at: T + 1000, injected: null, git };
    await h.capture.ingest(dev, { batch_id: "b-t1", stream_id: "s-t1", from_seq: 1, to_seq: 3, rows, turns: [mark] } as CaptureBatch);
    await h.capture.settle();
    h.captureStore.setTaskAndTeam(h.captureStore.turnsOf(h.userC, 10, 0, { turnId: "t1" })[0]!, null, h.teams.a);
    const route = (key: string, body: Record<string, unknown>) => h.api(key, "/v1/devices/history-git-blob", { turn_id: "t1", sha256, ...body });

    const own = await route(h.keys.cDefault.key_value, { offset: 196_600, length: 20 });
    expect(own.status).toBe(200);
    expect(own.body.data).toMatchObject({ sha256, size: blob.length, offset: 196_600, length: 20 });
    expect(Buffer.from(own.body.data.data, "base64").equals(blob.subarray(196_600, 196_620))).toBe(true);
    expect((await route(h.keys.aDefault.key_value, { user_id: h.userC, length: 5 })).status).toBe(200);
    expect((await route(h.keys.bDefault.key_value, { user_id: h.userC })).status).toBe(403);
    expect((await route(h.keys.c1.key_value, {})).status).toBe(403);
    // A blob that this turn does not name is not found, whoever asks.
    expect((await route(h.keys.cDefault.key_value, { sha256: "0".repeat(64) })).status).toBe(404);
    expect((await route(h.keys.cDefault.key_value, { turn_id: "other" })).status).toBe(404);
    expect((await route(h.keys.cDefault.key_value, { sha256: "" })).status).toBe(400);
  });

  it("history holds the timeline items, and export adds the raw rows", async () => {
    const h = await setup();
    await turn(h, "c1", "t1", { team: h.teams.a, task: "task-1" });
    const hist = (await read(h, h.keys.cDefault.key_value, {})).body.data.turns[0];
    expect(hist).toMatchObject({ turn_id: "t1", recorded: true, task_id: "task-1", team_id: h.teams.a });
    expect(JSON.stringify(hist.items)).toContain("q-t1");
    expect(hist.rows).toBeUndefined();
    const line = JSON.parse((await read(h, h.keys.cDefault.key_value, {}, "export")).body.data.lines[0]);
    expect(line.items).toEqual(hist.items);
    expect(line.rows).toHaveLength(3);
  });
});
