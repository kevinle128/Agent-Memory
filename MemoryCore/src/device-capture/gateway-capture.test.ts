import { createHash } from "node:crypto";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { BEARER, INSTANCE, installOf, runCleanup, setup } from "../device-logins/test-gateway.js";
import { claudeExchangeRows } from "./test-support.js";

afterEach(runCleanup);

const T = Date.parse("2026-12-09T04:00:00Z");
const batch = (id: string, rows = claudeExchangeRows(1, "ag1", "route question", "route answer", T), marks = true) => ({
  batch_id: id, stream_id: "s1", from_seq: 1, to_seq: 3, rows,
  turns: marks ? [{ turn_id: "t1", session_id: "sess-1", tool: "claude", key: { agent: "ag1" }, end_seq: 3, ended_at: T + 1000, injected: null }] : [],
});

describe("capture routes", () => {
  it("a device key uploads a batch for itself: acked, L0 written, and a repeat is acked as a duplicate", async () => {
    const h = await setup();
    const first = await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ ack: true, batch_id: "b1", duplicate: false, stored: 3, turns_completed: 1 });
    await h.capture.settle();
    expect([...h.l0.values()].map((r) => `${r.role}:${r.messageText}`).sort()).toEqual(["assistant:route answer", "user:route question"]);
    expect([...h.l0.values()][0]).toMatchObject({ userId: h.userA });
    const again = await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect(again.body.data).toMatchObject({ ack: true, duplicate: true, stored: 0 });
    expect(h.l0.size).toBe(2);
  });

  it("a gap is a 409 with the number the stream stands at, and a bad body is a 400", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1", claudeExchangeRows(1, "ag1", "q", "a", T), false));
    const gap = await h.api(h.keys.a1.key_value, "/v1/devices/capture", { ...batch("b2", claudeExchangeRows(10, "ag1", "q", "a", T), false), from_seq: 10, to_seq: 12 });
    expect(gap.status).toBe(409);
    expect(gap.body.data).toMatchObject({ through: 3 });
    const bad = await h.api(h.keys.a1.key_value, "/v1/devices/capture", { batch_id: "", rows: "x" });
    expect(bad.status).toBe(400);
  });

  it("a device key cannot read history, and a user key needs the gateway token", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect((await h.api(h.keys.a1.key_value, "/v1/devices/history", { limit: 10 })).status).toBe(403);
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history", {}, { authorization: "" })).status).toBe(401);
  });

  it("tells the oldest stored turn of the owner", async () => {
    const h = await setup();
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: null });
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: T + 1000 });
  });

  it("a device key of one user cannot write into another user's history", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    await h.api(h.keys.b1.key_value, "/v1/devices/capture", batch("b1", claudeExchangeRows(1, "ag1", "bob question", "bob answer", T)));
    await h.capture.settle();
    const bobs = await h.api(h.keys.bDefault.key_value, "/v1/devices/history", { limit: 10 });
    expect(JSON.stringify(bobs.body.data)).not.toContain("route question");
    expect([...h.l0.values()].filter((r) => r.userId === h.userB).length).toBe(2);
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
    expect((await h.api(h.keys[who].key_value, "/v1/devices/capture", { batch_id: `b-${id}`, stream_id: `s-${id}`, from_seq: 1, to_seq: 3, rows, turns: [mark] })).status).toBe(200);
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

describe("capture part route", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const part = (text: string, over: Record<string, unknown> = {}) => ({ stream_id: "s1", seq: 1, upload_id: "u1", sha256: sha(text), total: 1, index: 0, data: text, ...over });
  const rowText = (seq: number) => JSON.stringify({ seq, t: T, kind: "open", ex: "e1", tool: "claude", agent: "ag1" });
  const ref = (text: string) => ({ upload_id: "u1", sha256: sha(text), size: Buffer.byteLength(text), total: 1 });
  const refBatch = (id: string, text: string) => ({ batch_id: id, stream_id: "s1", from_seq: 1, to_seq: 1, rows: [{ seq: 1, parts: ref(text) }], turns: [] });

  it("a device key posts a gzip part and gets an ack, and the batch that points to it is stored", async () => {
    const h = await setup();
    const text = rowText(1);
    const gz = gzipSync(JSON.stringify(part(text)));
    const sent = await new Promise<{ status: number; body: { data?: unknown } }>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: h.port, path: "/v1/devices/capture/part", method: "POST", headers: { authorization: BEARER, "x-tdai-service-id": INSTANCE, "x-tdai-user-key": h.keys.a1.key_value, "x-tdai-install-id": installOf(h.keys.a1.key_value), "content-encoding": "gzip", "content-length": gz.length } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.end(gz);
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toEqual({ ack: true });
    const stored = await h.api(h.keys.a1.key_value, "/v1/devices/capture", refBatch("b1", text));
    expect(stored.body.data).toMatchObject({ ack: true, stored: 1, through: 1 });
  });
  it("a missing part is a 409 parts_missing, and a batch with a reference above 1 MiB is a 413 too_large", async () => {
    const h = await setup();
    const text = rowText(1);
    const missing = await h.api(h.keys.a1.key_value, "/v1/devices/capture", refBatch("b1", text));
    expect(missing.status).toBe(409);
    expect(missing.body.message).toMatch(/^parts_missing: /);
    await h.api(h.keys.a1.key_value, "/v1/devices/capture/part", part(text));
    const padded = { ...refBatch("b3", text), turns: [{ turn_id: "t1", session_id: "s", tool: "claude", key: { agent: "ag1" }, end_seq: 1, ended_at: T, git_remote: "g".repeat(2048), git_toplevel: "t".repeat(2048) }], pad: "p".repeat(1_100_000) };
    const tooLarge = await h.api(h.keys.a1.key_value, "/v1/devices/capture", padded);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.message).toMatch(/^too_large: /);
    expect((await h.api(h.keys.a1.key_value, "/v1/devices/capture", refBatch("b4", text))).body.data).toMatchObject({ stored: 1 });
  });

  it("a user key without the gateway token gets 401 and a revoked device gets 403", async () => {
    const h = await setup();
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/capture/part", part("x"), { authorization: "" })).status).toBe(401);
    // A revoke whose Core key could not be removed still blocks the device.
    const client = await h.connect(h.keys.a1.key_value);
    h.meta.revokeUserKey = async () => { throw new Error("core down"); };
    expect((await h.revoke(h.keys.aDefault.key_value, h.devices.a1)).status).toBe(502);
    await client.closed;
    const after = await h.api(h.keys.a1.key_value, "/v1/devices/capture/part", part("x"));
    expect(after.body.message).toMatch(/^device_revoked/);
    expect(after.status).toBe(403);
  });
});
