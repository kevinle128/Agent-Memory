import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { initApiTraceConfig, resetApiTraceConfigForTests } from "../../api-trace/api-log-config.js";
import { setStdoutWriterForTests } from "../../api-trace/api-trace-stdout.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

const HOST = "https://plane.local";
const SECRET = "0123456789abcdef0123456789abcdef";
const RECEIVER = "http://127.0.0.1:18999/hook";

describe("task and webhook routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let admin: { userId: string; key: string };
  let alice: { userId: string; key: string };
  let bob: { userId: string; key: string };
  let carol: { userId: string; key: string };
  let teamId: string;
  let otherTeamId: string;

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType, email: `${username}@example.com` });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(pathname: string, key: string, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      pathname,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  const register = (key: string, over: Record<string, unknown> = {}) =>
    call("/v3/meta/webhook/register", key, { team_id: teamId, url: RECEIVER, secret: SECRET, plane_host: HOST, workspace_slug: "vtc", ...over });
  const upsert = (key: string, over: Record<string, unknown> = {}) =>
    call("/v3/meta/task/upsert", key, { task_id: crypto.randomUUID(), plane_host: HOST, workspace_slug: "vtc", source_type: "plane", source_key: "NT-1", title: "T1", ...over });

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    admin = await makeUser("root", "system_admin");
    alice = await makeUser("alice");
    bob = await makeUser("bob");
    carol = await makeUser("carol");
    const team = await store.createTeam({ name: "t1", owner_user_id: alice.userId });
    teamId = team.team_id;
    await store.addTeamMember({ team_id: teamId, user_id: bob.userId, role: "member" });
    const other = await store.createTeam({ name: "t2", owner_user_id: alice.userId });
    otherTeamId = other.team_id;
  });
  afterEach(async () => { await store.close(); });

  describe("webhook/register and webhook/delete", () => {
    it("lets a System Admin register and delete, and never returns the secret", async () => {
      const r = await register(admin.key);
      expect(r.body.code).toBe(0);
      expect(r.body.data).toMatchObject({ team_id: teamId, plane_host: HOST, workspace_slug: "vtc", url: RECEIVER, secret_changed: true });
      expect(r.body.data.webhook_id).toBeTruthy();
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
      expect(r.body.data).not.toHaveProperty("secret");
      expect(Object.keys(r.body.data).sort()).toEqual(
        ["created_at", "plane_host", "secret_changed", "team_id", "updated_at", "url", "webhook_id", "workspace_slug"],
      );

      const d = await call("/v3/meta/webhook/delete", admin.key, { webhook_id: r.body.data.webhook_id });
      expect(d.body).toMatchObject({ code: 0, data: { ok: true } });
      expect((await call("/v3/meta/webhook/delete", admin.key, { webhook_id: r.body.data.webhook_id })).body.code).toBe(404);
    });

    it("refuses a team admin who is not System Admin, on both routes", async () => {
      expect((await register(alice.key)).body.code).toBe(403);
      const ok = await register(admin.key);
      expect((await call("/v3/meta/webhook/delete", alice.key, { webhook_id: ok.body.data.webhook_id })).body.code).toBe(403);
    });

    it("refuses a malformed plane_host, URL or secret with 400", async () => {
      for (const plane_host of ["plane.local", "https://plane.local/", "https://plane.local/x", "https://PLANE.local/x"]) {
        expect((await register(admin.key, { plane_host })).body.code).toBe(400);
      }
      expect((await register(admin.key, { url: "ftp://x" })).body.code).toBe(400);
      expect((await register(admin.key, { url: "not a url" })).body.code).toBe(400);
      expect((await register(admin.key, { secret: "short" })).body.code).toBe(400);
      expect((await register(admin.key, { team_id: "team-missing" })).body.code).toBe(404);
    });

    it("refuses a second workspace for a team with 409 team_mapped_to_other_workspace", async () => {
      expect((await register(admin.key)).body.code).toBe(0);
      const second = await register(admin.key, { workspace_slug: "other" });
      expect(second.body.code).toBe(409);
      expect(second.body.message).toContain("another Plane workspace");
      expect(await store.findWebhookByWorkspace(HOST, "other")).toBeNull();
    });

    it("keeps the stored secret on an ordinary re-save and replaces it on rotation or a team change", async () => {
      const first = await register(admin.key);
      const again = await register(admin.key, { url: "http://127.0.0.1:18998/hook", secret: "b".repeat(32) });
      expect(again.body.data).toMatchObject({ webhook_id: first.body.data.webhook_id, secret_changed: false, url: "http://127.0.0.1:18998/hook" });
      expect((await store.getWebhook(first.body.data.webhook_id))?.secret).toBe(SECRET);

      const rotated = await register(admin.key, { secret: "c".repeat(32), rotate_secret: true });
      expect(rotated.body.data.secret_changed).toBe(true);
      expect((await store.getWebhook(first.body.data.webhook_id))?.secret).toBe("c".repeat(32));

      const moved = await register(admin.key, { team_id: otherTeamId, secret: "d".repeat(32) });
      expect(moved.body.data).toMatchObject({ webhook_id: first.body.data.webhook_id, team_id: otherTeamId, secret_changed: true });
      expect((await store.getWebhook(first.body.data.webhook_id))?.secret).toBe("d".repeat(32));
    });

    it("refuses registration when the store cannot make a session write and its outbox row atomic", async () => {
      vi.spyOn(store, "supportsAtomicOutbox").mockReturnValue(false);
      const r = await register(admin.key);
      expect(r.body.code).toBe(409);
      expect(r.body.message).toContain("atomic");
      expect(await store.findWebhookByWorkspace(HOST, "vtc")).toBeNull();
    });
  });

  describe("webhook outbox through the routes", () => {
    async function boundPlaneSession(sessionId = "agent-1") {
      expect((await call("/v3/meta/task/upsert", bob.key, { task_id: crypto.randomUUID(), plane_host: HOST, workspace_slug: "vtc", source_type: "plane", source_key: "NT-3", title: "T" })).body.code).toBe(0);
      const taskId = (await store.listTasksByTeam(teamId)).items.find((t) => t.source_type === "plane")!.task_id;
      expect((await call("/v3/meta/session/bind", bob.key, { session_id: sessionId, task_id: taskId })).body.code).toBe(0);
    }

    it("writes an outbox row for each session change of a registered team, and webhook/delete removes the rows", async () => {
      const reg = await register(admin.key);
      await boundPlaneSession();
      await call("/v3/meta/session/update", bob.key, { session_id: "agent-1", state: "idle" });
      const rows = await store.listOutbox(reg.body.data.webhook_id);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.payload).session).toMatchObject({ session_id: "agent-1", state: "idle", task_key: "NT-3" });
      expect((await call("/v3/meta/webhook/delete", admin.key, { webhook_id: reg.body.data.webhook_id })).body.code).toBe(0);
      expect(await store.listOutbox()).toHaveLength(0);
    });

    it("deletes the pending rows when the workspace is registered for another team, and keeps them on a re-save", async () => {
      const reg = await register(admin.key);
      await boundPlaneSession();
      await register(admin.key, { url: "http://127.0.0.1:18998/hook" });
      expect(await store.listOutbox(reg.body.data.webhook_id)).toHaveLength(1);
      await register(admin.key, { team_id: otherTeamId });
      expect(await store.listOutbox(reg.body.data.webhook_id)).toHaveLength(0);
    });

    it("writes no row after the webhook is deleted", async () => {
      const reg = await register(admin.key);
      await boundPlaneSession();
      await call("/v3/meta/webhook/delete", admin.key, { webhook_id: reg.body.data.webhook_id });
      await call("/v3/meta/session/update", bob.key, { session_id: "agent-1", state: "completed" });
      expect(await store.listOutbox()).toHaveLength(0);
    });
  });

  describe("task/upsert", () => {
    beforeEach(async () => {
      expect((await register(admin.key)).body.code).toBe(0);
    });

    it("creates the task in the mapped team for a member, then refreshes key, title and URL", async () => {
      const task_id = crypto.randomUUID();
      const created = await upsert(bob.key, { task_id, source_key: "NT-1", title: "T1" });
      expect(created.body.code).toBe(0);
      expect(created.body.data).toMatchObject({ task_id, team_id: teamId, source_type: "plane", source_key: "NT-1", creator_user_id: bob.userId });
      const again = await upsert(alice.key, { task_id, source_key: "NT-2", title: "T2", source_url: "https://plane.local/vtc/browse/NT-2" });
      expect(again.body.data).toMatchObject({ task_id, source_key: "NT-2", title: "T2", source_url: "https://plane.local/vtc/browse/NT-2", creator_user_id: bob.userId });
    });

    it("answers 409 plane_workspace_not_mapped with a clear message for an unknown workspace", async () => {
      const r = await upsert(alice.key, { workspace_slug: "nope" });
      expect(r.body.code).toBe(409);
      expect(r.body.message).toContain(
        "Plane workspace https://plane.local/nope is not connected to an Agent-Memory team; ask a System Admin to enable the Agent-Memory extension in Plane",
      );
    });

    it("refuses a caller who is not a member of the mapped team with 403", async () => {
      expect((await upsert(carol.key)).body.code).toBe(403);
    });

    it("refuses a malformed plane_host with 400", async () => {
      for (const plane_host of ["plane.local", "https://plane.local/", "https://plane.local/x"]) {
        expect((await upsert(alice.key, { plane_host })).body.code).toBe(400);
      }
      expect((await upsert(alice.key, { source_type: "manual" })).body.code).toBe(400);
    });

    it("answers 409 task_team_mismatch for an id of another team and leaves the task as it was", async () => {
      const task_id = crypto.randomUUID();
      await upsert(alice.key, { task_id });
      // A second workspace for a second team.
      await call("/v3/meta/team-member/add", alice.key, { team_id: otherTeamId, user_id: carol.userId, role: "member" });
      expect((await register(admin.key, { team_id: otherTeamId, workspace_slug: "other" })).body.code).toBe(0);
      const r = await upsert(carol.key, { task_id, workspace_slug: "other", title: "Hijack" });
      expect(r.body.code).toBe(409);
      expect(await store.getTaskById(task_id)).toMatchObject({ team_id: teamId, title: "T1" });
    });

    it("answers 409 task_source_mismatch for an id that belongs to a task that is not a Plane task", async () => {
      const manual = await store.createTask({ team_id: teamId, creator_user_id: alice.userId, title: "Manual" });
      const r = await upsert(alice.key, { task_id: manual.task_id });
      expect(r.body.code).toBe(409);
      expect(r.body.message).toContain("not a Plane task");
      expect(await store.getTaskById(manual.task_id)).toMatchObject({ title: "Manual", source_type: "manual" });
    });

    it("answers plane_workspace_not_mapped after the webhook is deleted", async () => {
      const hook = await store.findWebhookByWorkspace(HOST, "vtc");
      await call("/v3/meta/webhook/delete", admin.key, { webhook_id: hook!.webhook_id });
      expect((await upsert(alice.key)).body.code).toBe(409);
    });

    it("writes nothing when the caller loses membership between the service check and the store call", async () => {
      vi.spyOn(service as any, "requireActiveTeamMember").mockImplementation(async () => {
        await store.removeTeamMember(teamId, bob.userId);
        return { status: "active" };
      });
      const task_id = crypto.randomUUID();
      const r = await upsert(bob.key, { task_id });
      expect(r.body.code).toBe(403);
      expect(await store.getTaskById(task_id)).toBeNull();
    });

    it("writes nothing when the workspace mapping changes between the service lookup and the store call", async () => {
      const stale = await store.findWebhookByWorkspace(HOST, "vtc");
      vi.spyOn(store, "findWebhookByWorkspace").mockImplementation((async () => {
        await store.deleteWebhook(stale!.webhook_id);
        return stale;
      }) as never);
      const task_id = crypto.randomUUID();
      const r = await upsert(alice.key, { task_id });
      expect(r.body.code).toBe(409);
      expect(r.body.message).toContain("not connected");
      expect(await store.getTaskById(task_id)).toBeNull();
    });
  });

  describe("task permissions", () => {
    let taskId: string;
    beforeEach(async () => {
      const created = await call("/v3/meta/task/create", alice.key, { team_id: teamId, creator_user_id: alice.userId, title: "Mine" });
      taskId = created.body.data.task_id;
    });

    it("lets any active member update a task but keeps delete with the creator", async () => {
      expect((await call("/v3/meta/task/update", bob.key, { task_id: taskId, title: "Edited by bob" })).body.code).toBe(0);
      expect((await store.getTaskById(taskId))?.title).toBe("Edited by bob");
      expect((await call("/v3/meta/task/delete", bob.key, { task_ids: [taskId] })).body.code).toBe(403);
      expect(await store.getTaskById(taskId)).not.toBeNull();
      expect((await call("/v3/meta/task/delete", alice.key, { task_ids: [taskId] })).body.code).toBe(0);
    });

    it("lets only the creator complete a task, through task/update as through archive", async () => {
      expect((await call("/v3/meta/task/update", bob.key, { task_id: taskId, status: "completed" })).body.code).toBe(403);
      expect((await store.getTaskById(taskId))?.status).toBe("running");
      expect((await call("/v3/meta/task/update", bob.key, { task_id: taskId, title: "x", status: "running" })).body.code).toBe(0);
      expect((await call("/v3/meta/task/update", alice.key, { task_id: taskId, status: "completed" })).body.code).toBe(0);
      expect((await store.getTaskById(taskId))?.status).toBe("completed");
      // Once completed, a member may still edit other fields.
      expect((await call("/v3/meta/task/update", bob.key, { task_id: taskId, title: "y", status: "completed" })).body.code).toBe(0);
    });

    it("keeps archive with the creator", async () => {
      expect((await call("/v3/meta/task/archive", bob.key, { task_id: taskId })).body.code).toBe(403);
    });

    it("answers a caller who is not a member of the task's team as for an unknown task", async () => {
      expect((await call("/v3/meta/task/update", carol.key, { task_id: taskId, title: "x" })).body.code).toBe(404);
    });

    it("refuses the former creator who left the team", async () => {
      const created = await call("/v3/meta/task/create", bob.key, { team_id: teamId, creator_user_id: bob.userId, title: "Bob's" });
      await store.removeTeamMember(teamId, bob.userId);
      expect((await call("/v3/meta/task/update", bob.key, { task_id: created.body.data.task_id, title: "x" })).body.code).toBe(404);
    });

    it("strips a task_id sent to task/create, refuses source_type plane there, and takes a source_key", async () => {
      const mine = crypto.randomUUID();
      const r = await call("/v3/meta/task/create", alice.key, { team_id: teamId, creator_user_id: alice.userId, title: "Own id", task_id: mine, source_key: "K-1" });
      expect(r.body.code).toBe(0);
      expect(r.body.data.task_id).not.toBe(mine);
      expect(r.body.data.source_key).toBe("K-1");
      expect((await call("/v3/meta/task/create", alice.key, { team_id: teamId, creator_user_id: alice.userId, title: "P", source_type: "plane" })).body.code).toBe(400);
    });

    it("refuses to change source_type to or from plane, and the source_key of a Plane task", async () => {
      await register(admin.key);
      const plane = await upsert(alice.key, { source_key: "NT-5" });
      const planeId = plane.body.data.task_id;
      const toPlane = await call("/v3/meta/task/update", alice.key, { task_id: taskId, source_type: "plane" });
      expect(toPlane.body.code).toBe(400);
      expect((await call("/v3/meta/task/update", alice.key, { task_id: planeId, source_type: "manual" })).body.code).toBe(400);
      expect((await call("/v3/meta/task/update", alice.key, { task_id: planeId, source_key: "NT-6" })).body.code).toBe(400);
      expect((await store.getTaskById(planeId))).toMatchObject({ source_type: "plane", source_key: "NT-5" });
      // Everything else stays editable by a member, and a non-Plane task takes a source_key.
      expect((await call("/v3/meta/task/update", bob.key, { task_id: planeId, title: "New title", status: "running" })).body.code).toBe(0);
      expect((await call("/v3/meta/task/update", alice.key, { task_id: taskId, source_key: "X-1" })).body.data.source_key).toBe("X-1");
    });
  });

  describe("session/bind and session/update", () => {
    let taskId: string;
    beforeEach(async () => {
      const created = await call("/v3/meta/task/create", alice.key, { team_id: teamId, creator_user_id: alice.userId, title: "Mine" });
      taskId = created.body.data.task_id;
    });
    const bindAs = (key: string, session_id: string, task_id = taskId) => call("/v3/meta/session/bind", key, { session_id, task_id });
    const updateAs = (key: string, body: Record<string, unknown>) => call("/v3/meta/session/update", key, body);

    it("lets a member who is not the task creator bind, and returns the record", async () => {
      const r = await bindAs(bob.key, "agent-1");
      expect(r.body.code).toBe(0);
      expect(r.body.data).toMatchObject({ session_id: "agent-1", task_id: taskId, team_id: teamId, user_id: bob.userId, state: "active", turns: 0, ended_at: null });
    });

    it("refuses a non-member with 403 and an unknown task with 404", async () => {
      expect((await bindAs(carol.key, "agent-1")).body.code).toBe(403);
      expect((await bindAs(bob.key, "agent-1", "task-missing")).body.code).toBe(404);
      expect(await store.getSession("agent-1")).toBeNull();
    });

    it("refuses a bind of another user's session with 403", async () => {
      await bindAs(bob.key, "agent-1");
      expect((await bindAs(alice.key, "agent-1")).body.code).toBe(403);
    });

    it("lets the owner of a session update it, including completed then active", async () => {
      await bindAs(bob.key, "agent-1");
      const r = await updateAs(bob.key, { session_id: "agent-1", state: "idle", harness: "Claude Code", repo: "WAL", turns: 3 });
      expect(r.body.data).toMatchObject({ state: "idle", harness: "Claude Code", repo: "WAL", turns: 3 });
      const done = await updateAs(bob.key, { session_id: "agent-1", state: "completed", ended_at: "2026-12-14T10:00:00.000Z" });
      expect(done.body.data).toMatchObject({ state: "completed", ended_at: "2026-12-14T10:00:00.000Z" });
      const back = await updateAs(bob.key, { session_id: "agent-1", state: "active", ended_at: null });
      expect(back.body.data).toMatchObject({ state: "active", ended_at: null });
    });

    it("refuses another member's update with 403 and an unknown session with 404", async () => {
      await bindAs(bob.key, "agent-1");
      expect((await updateAs(alice.key, { session_id: "agent-1", state: "idle" })).body.code).toBe(403);
      expect((await updateAs(bob.key, { session_id: "nope", state: "idle" })).body.code).toBe(404);
      expect((await store.getSession("agent-1"))?.state).toBe("active");
    });

    it("refuses an update from a user who left the team with 403", async () => {
      await bindAs(bob.key, "agent-1");
      await store.removeTeamMember(teamId, bob.userId);
      expect((await updateAs(bob.key, { session_id: "agent-1", state: "idle" })).body.code).toBe(403);
    });

    it("validates the body with 400", async () => {
      await bindAs(bob.key, "agent-1");
      expect((await updateAs(bob.key, { session_id: "agent-1" })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", state: "failed" })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", turns: -1 })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", turns: 1.5 })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", started_at: "yesterday" })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", harness: "" })).body.code).toBe(400);
      expect((await updateAs(bob.key, { session_id: "agent-1", repo: "x".repeat(201) })).body.code).toBe(400);
      expect((await call("/v3/meta/session/bind", bob.key, { session_id: "agent-1" })).body.code).toBe(400);
    });

    it("keeps updated_at strictly increasing across quick writes", async () => {
      const first = (await bindAs(bob.key, "agent-1")).body.data.updated_at as string;
      const second = (await updateAs(bob.key, { session_id: "agent-1", turns: 1 })).body.data.updated_at as string;
      const third = (await updateAs(bob.key, { session_id: "agent-1", turns: 2 })).body.data.updated_at as string;
      expect(second > first).toBe(true);
      expect(third > second).toBe(true);
    });

    it("accepts null for the fields a client has no value for, as the Paseo plugin sends them", async () => {
      await bindAs(bob.key, "agent-1");
      await updateAs(bob.key, { session_id: "agent-1", repo: "WAL", harness: "Claude Code" });
      // A pane without a Git remote: repo is null on every update.
      const r = await updateAs(bob.key, { session_id: "agent-1", state: "idle", harness: "Claude Code", repo: null, turns: 4, started_at: null, ended_at: null });
      expect(r.body.code).toBe(0);
      expect(r.body.data).toMatchObject({ state: "idle", repo: null, harness: "Claude Code", turns: 4, ended_at: null });
      const only = await updateAs(bob.key, { session_id: "agent-1", state: null, repo: null, harness: null });
      expect(only.body.code).toBe(0);
      expect(only.body.data).toMatchObject({ state: "idle", repo: null, harness: null });
      // Nothing but nulls for the optional state, turns and start is an empty update.
      expect((await updateAs(bob.key, { session_id: "agent-1", state: null, turns: null, started_at: null })).body.code).toBe(400);
    });

    it("lets a member bind to a Plane task made by upsert", async () => {
      await register(admin.key);
      const plane = await upsert(bob.key, { source_key: "NT-7" });
      const r = await bindAs(alice.key, "agent-9", plane.body.data.task_id);
      expect(r.body.code).toBe(0);
      expect(r.body.data.task_id).toBe(plane.body.data.task_id);
    });
  });

  describe("webhook secret in trace logs", () => {
    const TRACED_SECRET = "Zq7Kp2Xm9LwEr4TyUi5OpAs8DfGhJk1N";
    const lines: string[] = [];
    beforeEach(() => {
      lines.length = 0;
      setStdoutWriterForTests((line) => { lines.push(line); });
      // The mongodb profile logs request bodies of successful calls, the widest setting.
      initApiTraceConfig("mongodb", { enabled: true });
    });
    afterEach(() => {
      setStdoutWriterForTests(null);
      resetApiTraceConfigForTests();
    });

    it("never writes the secret, or a prefix of it, for an accepted or a refused registration", async () => {
      expect((await register(admin.key, { secret: TRACED_SECRET })).body.code).toBe(0);
      // Refused by validation: the body is logged on the rejected path.
      expect((await register(admin.key, { secret: TRACED_SECRET, plane_host: "plane.local", workspace_slug: "bad" })).body.code).toBe(400);
      // Refused by the business rule: the body reaches the service and the error path.
      expect((await register(alice.key, { secret: TRACED_SECRET })).body.code).toBe(403);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.some((l) => l.includes("api.http.request"))).toBe(true);
      const all = lines.join("");
      expect(all).not.toContain(TRACED_SECRET);
      expect(all).not.toContain(TRACED_SECRET.slice(0, 8));
      expect(all).toContain("[redacte");
    });
  });
});
