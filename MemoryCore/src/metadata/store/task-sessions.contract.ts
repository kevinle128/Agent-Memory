/**
 * Contract tests for Plane tasks, the workspace mapping and the session records of IMetadataStore.
 * The same cases run on SQLite and on MongoDB.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { IMetadataStore } from "./interface.js";
import type { TaskEntity, TaskSessionEntity, UpsertTaskInput, UpsertTaskResult } from "../types.js";
import { DEFAULT_PAGINATION } from "../pagination.js";

let seq = 0;
const next = () => ++seq;

export const PLANE_HOST = "https://plane.local";

export async function makeUser(store: IMetadataStore, extra: { email?: string; display_name?: string } = {}) {
  const n = next();
  return store.createUser({
    auth_provider: "local",
    external_id: `ts-ext-${n}`,
    username: `ts-user-${n}`,
    ...extra,
  });
}

export async function makeTeam(store: IMetadataStore, ownerId: string, name?: string) {
  return store.createTeam({ name: name ?? `ts-team-${next()}`, owner_user_id: ownerId });
}

/** A team with its owner, a second member, and the workspace `ws` mapped to it. */
export async function makeMappedTeam(store: IMetadataStore, slug = `ws-${next()}`) {
  const owner = await makeUser(store);
  const member = await makeUser(store);
  const team = await makeTeam(store, owner.user_id);
  await store.addTeamMember({ team_id: team.team_id, user_id: member.user_id, role: "member" });
  const registered = await store.upsertWebhook({
    team_id: team.team_id,
    plane_host: PLANE_HOST,
    workspace_slug: slug,
    url: "http://127.0.0.1:1/hook",
    secret: "s".repeat(32),
    created_by_user_id: owner.user_id,
  });
  if ("conflict" in registered) throw new Error("unexpected webhook conflict in setup");
  return { owner, member, team, slug, webhook: registered.webhook };
}

export function upsertInput(
  ctx: { team: { team_id: string }; slug: string },
  userId: string,
  over: Partial<UpsertTaskInput> = {},
): UpsertTaskInput {
  return {
    task_id: crypto.randomUUID(),
    team_id: ctx.team.team_id,
    plane_host: PLANE_HOST,
    workspace_slug: ctx.slug,
    creator_user_id: userId,
    source_type: "plane",
    source_key: "NT-1",
    source_url: "https://plane.local/vtc/browse/NT-1",
    title: "First title",
    ...over,
  };
}

export function expectTask(result: UpsertTaskResult): TaskEntity {
  if (!("task" in result)) throw new Error(`expected a task, got ${JSON.stringify(result)}`);
  return result.task;
}

export function runTaskSessionsContract(
  name: string,
  makeStore: () => Promise<IMetadataStore>,
  teardown: (store: IMetadataStore) => Promise<void>,
): void {
  describe(`task identity and webhook contract: ${name}`, () => {
    let store: IMetadataStore;

    beforeEach(async () => {
      store = await makeStore();
      await store.init();
    });

    afterEach(async () => {
      await teardown(store);
    });

    describe("task upsert", () => {
      it("creates a Plane task with the given id, source key and the caller as creator", async () => {
        const ctx = await makeMappedTeam(store);
        const input = upsertInput(ctx, ctx.member.user_id);
        const task = expectTask(await store.upsertTask(input));
        expect(task).toMatchObject({
          task_id: input.task_id,
          team_id: ctx.team.team_id,
          creator_user_id: ctx.member.user_id,
          source_type: "plane",
          source_key: "NT-1",
          source_url: input.source_url,
          title: "First title",
          status: "running",
          description: null,
        });
        expect(await store.getTaskById(input.task_id)).toMatchObject({ source_key: "NT-1" });
      });

      it("overwrites only the source key, title and URL on a second call", async () => {
        const ctx = await makeMappedTeam(store);
        const input = upsertInput(ctx, ctx.owner.user_id);
        const created = expectTask(await store.upsertTask(input));
        await store.updateTask(input.task_id, { description: "kept", status: "completed" });

        const again = expectTask(
          await store.upsertTask({ ...input, creator_user_id: ctx.member.user_id, source_key: "NT-2", title: "Second", source_url: "https://plane.local/vtc/browse/NT-2" }),
        );
        expect(again).toMatchObject({
          source_key: "NT-2",
          title: "Second",
          source_url: "https://plane.local/vtc/browse/NT-2",
          description: "kept",
          status: "completed",
          creator_user_id: ctx.owner.user_id,
          created_at: created.created_at,
        });
      });

      it("stores null for a missing source URL", async () => {
        const ctx = await makeMappedTeam(store);
        const input = upsertInput(ctx, ctx.owner.user_id, { source_url: undefined });
        expect(expectTask(await store.upsertTask(input)).source_url).toBeNull();
        const again = expectTask(await store.upsertTask({ ...input, source_url: "https://x.local/a" }));
        expect(again.source_url).toBe("https://x.local/a");
        expect(expectTask(await store.upsertTask({ ...input, source_url: undefined })).source_url).toBeNull();
      });

      it("refuses an id that belongs to a task of another team and leaves the row as it was", async () => {
        const a = await makeMappedTeam(store);
        const b = await makeMappedTeam(store);
        const input = upsertInput(a, a.owner.user_id);
        expectTask(await store.upsertTask(input));

        const clash = await store.upsertTask({ ...upsertInput(b, b.owner.user_id), task_id: input.task_id, title: "Hijack", source_key: "NT-9" });
        expect(clash).toEqual({ conflict: "team" });
        expect(await store.getTaskById(input.task_id)).toMatchObject({ team_id: a.team.team_id, title: "First title", source_key: "NT-1" });
      });

      it("refuses an id that belongs to a task that is not a Plane task, in the same team or another", async () => {
        const a = await makeMappedTeam(store);
        const b = await makeMappedTeam(store);
        const manual = await store.createTask({ team_id: a.team.team_id, creator_user_id: a.owner.user_id, title: "Manual" });
        expect(await store.upsertTask({ ...upsertInput(a, a.owner.user_id), task_id: manual.task_id })).toEqual({ conflict: "source" });
        expect(await store.upsertTask({ ...upsertInput(b, b.owner.user_id), task_id: manual.task_id })).toEqual({ conflict: "source" });
        expect(await store.getTaskById(manual.task_id)).toMatchObject({ title: "Manual", source_type: "manual", team_id: a.team.team_id });
      });

      it("writes nothing when the workspace was moved to another team or removed", async () => {
        const a = await makeMappedTeam(store);
        const other = await makeTeam(store, a.owner.user_id);
        const input = upsertInput(a, a.owner.user_id);
        // The service resolved team a, then the workspace moved to another team.
        const moved = await store.upsertWebhook({ team_id: other.team_id, plane_host: PLANE_HOST, workspace_slug: a.slug, url: "http://127.0.0.1:1/x", secret: "t".repeat(32), created_by_user_id: a.owner.user_id });
        expect("webhook" in moved).toBe(true);
        expect(await store.upsertTask(input)).toEqual({ conflict: "not_mapped" });
        expect(await store.getTaskById(input.task_id)).toBeNull();
        await store.deleteWebhook(a.webhook.webhook_id);
        expect(await store.upsertTask(input)).toEqual({ conflict: "not_mapped" });
        expect(await store.getTaskById(input.task_id)).toBeNull();
      });

      it("writes nothing when the caller is no longer an active member", async () => {
        const ctx = await makeMappedTeam(store);
        await store.removeTeamMember(ctx.team.team_id, ctx.member.user_id);
        const input = upsertInput(ctx, ctx.member.user_id);
        expect(await store.upsertTask(input)).toEqual({ conflict: "not_member" });
        expect(await store.getTaskById(input.task_id)).toBeNull();
      });

      it("gives one row and no error for two concurrent upserts of a new id", async () => {
        const ctx = await makeMappedTeam(store);
        const input = upsertInput(ctx, ctx.owner.user_id);
        const results = await Promise.all([
          store.upsertTask({ ...input, title: "A" }),
          store.upsertTask({ ...input, creator_user_id: ctx.member.user_id, title: "B" }),
        ]);
        for (const r of results) expect("task" in r).toBe(true);
        const listed = (await store.listTasksByTeam(ctx.team.team_id, DEFAULT_PAGINATION)).items;
        expect(listed.filter((t) => t.task_id === input.task_id)).toHaveLength(1);
      });

      it("reads a task made without a source key back with source_key null", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        const task = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "Plain" });
        expect(task.source_key ?? null).toBeNull();
        expect((await store.getTaskById(task.task_id))?.source_key).toBeNull();
        expect((await store.listTasksByTeam(team.team_id, DEFAULT_PAGINATION)).items[0]?.source_key).toBeNull();
        const keyed = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "Keyed", source_key: "ABC-1" });
        expect((await store.getTaskById(keyed.task_id))?.source_key).toBe("ABC-1");
        expect((await store.updateTask(keyed.task_id, { source_key: "ABC-2" }))?.source_key).toBe("ABC-2");
      });

      it("updates a task only while it belongs to the expected team", async () => {
        const a = await makeMappedTeam(store);
        const b = await makeMappedTeam(store);
        const task = expectTask(await store.upsertTask(upsertInput(a, a.owner.user_id)));
        expect(await store.updateTask(task.task_id, { title: "Nope" }, b.team.team_id)).toBeNull();
        expect((await store.getTaskById(task.task_id))?.title).toBe("First title");
        expect((await store.updateTask(task.task_id, { title: "Yes" }, a.team.team_id))?.title).toBe("Yes");
      });
    });

    describe("webhook", () => {
      const hook = (teamId: string, slug: string, userId: string, over: Record<string, unknown> = {}) => ({
        team_id: teamId,
        plane_host: PLANE_HOST,
        workspace_slug: slug,
        url: "http://127.0.0.1:1/hook",
        secret: "a".repeat(32),
        created_by_user_id: userId,
        ...over,
      });

      it("keeps one row and one id when a workspace registers twice, and keeps the secret for the same team", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        const first = await store.upsertWebhook(hook(team.team_id, "vtc", owner.user_id));
        if (!("webhook" in first)) throw new Error("conflict");
        expect(first.secret_changed).toBe(true);

        const second = await store.upsertWebhook(hook(team.team_id, "vtc", owner.user_id, { url: "http://127.0.0.1:2/hook", secret: "b".repeat(32) }));
        if (!("webhook" in second)) throw new Error("conflict");
        expect(second.secret_changed).toBe(false);
        expect(second.webhook.webhook_id).toBe(first.webhook.webhook_id);
        expect(second.webhook.url).toBe("http://127.0.0.1:2/hook");
        expect(second.webhook.secret).toBe("a".repeat(32));
        expect((await store.findWebhookByWorkspace(PLANE_HOST, "vtc"))?.webhook_id).toBe(first.webhook.webhook_id);
        expect(await store.listWebhooksByTeam(team.team_id)).toHaveLength(1);
      });

      it("replaces the secret on rotation and moves the workspace to another team with a new secret", async () => {
        const owner = await makeUser(store);
        const team1 = await makeTeam(store, owner.user_id);
        const team2 = await makeTeam(store, owner.user_id);
        const first = await store.upsertWebhook(hook(team1.team_id, "vtc", owner.user_id));
        if (!("webhook" in first)) throw new Error("conflict");

        const rotated = await store.upsertWebhook(hook(team1.team_id, "vtc", owner.user_id, { secret: "r".repeat(32), rotate_secret: true }));
        if (!("webhook" in rotated)) throw new Error("conflict");
        expect(rotated.secret_changed).toBe(true);
        expect(rotated.webhook.secret).toBe("r".repeat(32));

        const moved = await store.upsertWebhook(hook(team2.team_id, "vtc", owner.user_id, { secret: "m".repeat(32) }));
        if (!("webhook" in moved)) throw new Error("conflict");
        expect(moved.secret_changed).toBe(true);
        expect(moved.webhook).toMatchObject({ webhook_id: first.webhook.webhook_id, team_id: team2.team_id, secret: "m".repeat(32) });
        expect(await store.listWebhooksByTeam(team1.team_id)).toHaveLength(0);
      });

      it("refuses a second workspace for a team and writes nothing", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        await store.upsertWebhook(hook(team.team_id, "one", owner.user_id));
        expect(await store.upsertWebhook(hook(team.team_id, "two", owner.user_id))).toEqual({ conflict: "team" });
        expect(await store.findWebhookByWorkspace(PLANE_HOST, "two")).toBeNull();
        expect(await store.listWebhooksByTeam(team.team_id)).toHaveLength(1);
      });

      it("refuses to move a workspace to a team that has another workspace", async () => {
        const owner = await makeUser(store);
        const team1 = await makeTeam(store, owner.user_id);
        const team2 = await makeTeam(store, owner.user_id);
        await store.upsertWebhook(hook(team1.team_id, "one", owner.user_id));
        await store.upsertWebhook(hook(team2.team_id, "two", owner.user_id));
        expect(await store.upsertWebhook(hook(team2.team_id, "one", owner.user_id))).toEqual({ conflict: "team" });
        expect((await store.findWebhookByWorkspace(PLANE_HOST, "one"))?.team_id).toBe(team1.team_id);
      });

      it("compares plane_host and workspace_slug exactly", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        await store.upsertWebhook(hook(team.team_id, "Vtc", owner.user_id));
        expect(await store.findWebhookByWorkspace(PLANE_HOST, "vtc")).toBeNull();
        expect(await store.findWebhookByWorkspace("http://plane.local", "Vtc")).toBeNull();
        expect(await store.findWebhookByWorkspace(PLANE_HOST, "Vtc")).not.toBeNull();
      });

      it("deletes a webhook and its mapping, and reports an unknown id", async () => {
        const ctx = await makeMappedTeam(store);
        expect(await store.deleteWebhook(ctx.webhook.webhook_id)).toBe(true);
        expect(await store.getWebhook(ctx.webhook.webhook_id)).toBeNull();
        expect(await store.findWebhookByWorkspace(PLANE_HOST, ctx.slug)).toBeNull();
        expect(await store.deleteWebhook(ctx.webhook.webhook_id)).toBe(false);
      });

      it("deletes the webhooks of a deleted team", async () => {
        const ctx = await makeMappedTeam(store);
        await store.deleteTeams([ctx.team.team_id]);
        expect(await store.findWebhookByWorkspace(PLANE_HOST, ctx.slug)).toBeNull();
        expect(await store.listWebhooksByTeam(ctx.team.team_id)).toHaveLength(0);
      });

      it("gives one row for two concurrent first registrations of a workspace", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        const results = await Promise.all([
          store.upsertWebhook(hook(team.team_id, "race", owner.user_id)),
          store.upsertWebhook(hook(team.team_id, "race", owner.user_id)),
        ]);
        for (const r of results) expect("webhook" in r).toBe(true);
        expect(await store.listWebhooksByTeam(team.team_id)).toHaveLength(1);
      });
    });

    describe("task sessions", () => {
      /** A mapped team with a task in it and a second task, owned by the owner; the member is a plain member. */
      async function withTasks() {
        const ctx = await makeMappedTeam(store);
        const task = expectTask(await store.upsertTask(upsertInput(ctx, ctx.owner.user_id)));
        const task2 = expectTask(await store.upsertTask(upsertInput(ctx, ctx.owner.user_id, { source_key: "NT-2" })));
        return { ...ctx, task, task2 };
      }
      const bound = (r: Awaited<ReturnType<IMetadataStore["bindSession"]>>): TaskSessionEntity => {
        if (!("session" in r)) throw new Error(`expected a session, got ${JSON.stringify(r)}`);
        return r.session;
      };
      const updated = (r: Awaited<ReturnType<IMetadataStore["updateSession"]>>): TaskSessionEntity => {
        if (!("session" in r)) throw new Error(`expected a session, got ${JSON.stringify(r)}`);
        return r.session;
      };
      const bind = (c: { team: { team_id: string } }, sessionId: string, taskId: string, userId: string) =>
        store.bindSession({ session_id: sessionId, task_id: taskId, team_id: c.team.team_id, user_id: userId });
      const update = (c: { team: { team_id: string } }, sessionId: string, userId: string, patch: Record<string, unknown>) =>
        store.updateSession({ session_id: sessionId, team_id: c.team.team_id, user_id: userId, patch });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("binds a new session as active with a start time and zero turns", async () => {
        const c = await withTasks();
        const s = bound(await bind(c, "agent-1", c.task.task_id, c.member.user_id));
        expect(s).toMatchObject({
          session_id: "agent-1",
          team_id: c.team.team_id,
          task_id: c.task.task_id,
          user_id: c.member.user_id,
          state: "active",
          harness: null,
          repo: null,
          turns: 0,
          ended_at: null,
        });
        expect(Date.parse(s.started_at)).not.toBeNaN();
        expect(await store.getSession("agent-1")).toEqual(s);
        expect(await store.getSession("missing")).toBeNull();
      });

      it("moves the caller's own session to another task and leaves the other fields", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        await update(c, "agent-1", c.member.user_id, { state: "idle", harness: "Claude Code", repo: "WAL", turns: 4 });
        const before = (await store.getSession("agent-1"))!;
        const moved = bound(await bind(c, "agent-1", c.task2.task_id, c.member.user_id));
        expect(moved).toMatchObject({ task_id: c.task2.task_id, state: "idle", harness: "Claude Code", repo: "WAL", turns: 4, started_at: before.started_at });
        expect(moved.updated_at > before.updated_at).toBe(true);
      });

      it("moves the team too when the new task is in another team", async () => {
        const c = await withTasks();
        const d = await makeMappedTeam(store);
        await store.addTeamMember({ team_id: d.team.team_id, user_id: c.member.user_id, role: "member" });
        const foreign = expectTask(await store.upsertTask(upsertInput(d, d.owner.user_id)));
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        const moved = bound(await bind(d, "agent-1", foreign.task_id, c.member.user_id));
        expect(moved).toMatchObject({ task_id: foreign.task_id, team_id: d.team.team_id });
      });

      describe("binding history", () => {
        const at = (iso: string) => Date.parse(iso);
        const clock = (iso: string) => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(iso));
        };

        it("a first bind opens a binding", async () => {
          const c = await withTasks();
          clock("2026-12-14T08:00:00.000Z");
          await bind(c, "agent-1", c.task.task_id, c.member.user_id);
          expect(await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T08:00:00.000Z"))).toEqual({ task_id: c.task.task_id, team_id: c.team.team_id });
          expect(await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T07:59:59.999Z"))).toBeNull();
          expect(await store.sessionBindingAt("agent-1", c.owner.user_id, at("2026-12-14T09:00:00.000Z"))).toBeNull();
        });

        it("a rebind closes the old binding and opens a new one", async () => {
          const c = await withTasks();
          clock("2026-12-14T08:00:00.000Z");
          await bind(c, "agent-1", c.task.task_id, c.member.user_id);
          clock("2026-12-14T08:10:00.000Z");
          await bind(c, "agent-1", c.task2.task_id, c.member.user_id);
          expect((await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T08:09:59.999Z")))?.task_id).toBe(c.task.task_id);
          expect((await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T08:10:00.000Z")))?.task_id).toBe(c.task2.task_id);
          expect((await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T12:00:00.000Z")))?.task_id).toBe(c.task2.task_id);
        });

        it("a bind to the same task keeps one binding", async () => {
          const c = await withTasks();
          clock("2026-12-14T08:00:00.000Z");
          await bind(c, "agent-1", c.task.task_id, c.member.user_id);
          clock("2026-12-14T08:10:00.000Z");
          await bind(c, "agent-1", c.task.task_id, c.member.user_id);
          expect((await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T08:05:00.000Z")))?.task_id).toBe(c.task.task_id);
          expect((await store.sessionBindingAt("agent-1", c.member.user_id, at("2026-12-14T08:20:00.000Z")))?.task_id).toBe(c.task.task_id);
        });

        it("deleting a task or a team deletes its bindings", async () => {
          const c = await withTasks();
          const d = await withTasks();
          clock("2026-12-14T08:00:00.000Z");
          await bind(c, "agent-1", c.task.task_id, c.member.user_id);
          await bind(d, "agent-2", d.task.task_id, d.member.user_id);
          const later = at("2026-12-14T09:00:00.000Z");
          await store.deleteTasks([c.task.task_id]);
          await store.deleteTeams([d.team.team_id]);
          expect(await store.sessionBindingAt("agent-1", c.member.user_id, later)).toBeNull();
          expect(await store.sessionBindingAt("agent-2", d.member.user_id, later)).toBeNull();
        });
      });

      it("denies a bind of another user's session and changes nothing", async () => {
        const c = await withTasks();
        const before = bound(await bind(c, "agent-1", c.task.task_id, c.member.user_id));
        expect(await bind(c, "agent-1", c.task2.task_id, c.owner.user_id)).toEqual({ denied: true });
        expect(await store.getSession("agent-1")).toEqual(before);
      });

      it("reports a missing task, and a task that is in another team than the one authorized", async () => {
        const c = await withTasks();
        expect(await bind(c, "agent-1", "task-missing", c.member.user_id)).toEqual({ missing: "task" });
        const d = await makeMappedTeam(store);
        expect(await bind(d, "agent-1", c.task.task_id, d.owner.user_id)).toEqual({ missing: "task" });
        expect(await store.getSession("agent-1")).toBeNull();
      });

      it("denies a bind and an update when the caller is no longer an active member", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        const before = (await store.getSession("agent-1"))!;
        await store.removeTeamMember(c.team.team_id, c.member.user_id);
        expect(await bind(c, "agent-2", c.task.task_id, c.member.user_id)).toEqual({ denied: true });
        expect(await update(c, "agent-1", c.member.user_id, { state: "completed" })).toEqual({ denied: true });
        expect(await store.getSession("agent-2")).toBeNull();
        expect(await store.getSession("agent-1")).toEqual(before);
      });

      it("writes only the given fields on update, and null ended_at clears the end time", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        const a = updated(await update(c, "agent-1", c.member.user_id, { harness: "Codex" }));
        expect(a).toMatchObject({ harness: "Codex", repo: null, turns: 0, state: "active" });
        const ended = "2026-12-14T10:00:00.000Z";
        const b = updated(await update(c, "agent-1", c.member.user_id, { state: "completed", ended_at: ended, turns: 7, repo: "WAL", started_at: "2026-12-14T09:00:00.000Z" }));
        expect(b).toMatchObject({ state: "completed", ended_at: ended, turns: 7, repo: "WAL", harness: "Codex", started_at: "2026-12-14T09:00:00.000Z" });
        const cleared = updated(await update(c, "agent-1", c.member.user_id, { state: "active", ended_at: null }));
        expect(cleared).toMatchObject({ state: "active", ended_at: null, turns: 7 });
      });

      it("stores text that starts with a dollar sign as text", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        const s = updated(await update(c, "agent-1", c.member.user_id, { harness: "$updated_at", repo: "$$ROOT" }));
        expect(s).toMatchObject({ harness: "$updated_at", repo: "$$ROOT" });
      });

      it("accepts any state after any state, including completed then active", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        for (const state of ["idle", "completed", "active", "completed", "idle", "active"] as const) {
          expect(updated(await update(c, "agent-1", c.member.user_id, { state })).state).toBe(state);
        }
      });

      it("reports an unknown session, and denies another user's session", async () => {
        const c = await withTasks();
        expect(await update(c, "nope", c.member.user_id, { state: "idle" })).toEqual({ missing: "session" });
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        expect(await update(c, "agent-1", c.owner.user_id, { state: "idle" })).toEqual({ denied: true });
        expect((await store.getSession("agent-1"))?.state).toBe("active");
      });

      it("denies an update when the session moved to another team after the service check", async () => {
        const c = await withTasks();
        const d = await makeMappedTeam(store);
        await store.addTeamMember({ team_id: d.team.team_id, user_id: c.member.user_id, role: "member" });
        const foreign = expectTask(await store.upsertTask(upsertInput(d, d.owner.user_id)));
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        await bind(d, "agent-1", foreign.task_id, c.member.user_id);
        // The service authorized team c; the session is now in team d.
        expect(await update(c, "agent-1", c.member.user_id, { state: "idle" })).toEqual({ denied: true });
        expect((await store.getSession("agent-1"))?.state).toBe("active");
      });

      it("makes updated_at strictly increase when two writes fall in the same millisecond", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-14T08:00:00.000Z"));
        const c = await withTasks();
        const first = bound(await bind(c, "agent-1", c.task.task_id, c.member.user_id));
        const second = updated(await update(c, "agent-1", c.member.user_id, { state: "idle" }));
        const third = updated(await update(c, "agent-1", c.member.user_id, { turns: 1 }));
        expect(first.updated_at).toBe("2026-12-14T08:00:00.000Z");
        expect(second.updated_at).toBe("2026-12-14T08:00:00.001Z");
        expect(third.updated_at).toBe("2026-12-14T08:00:00.002Z");
        // A clock that moved on wins over the previous value plus one millisecond.
        vi.setSystemTime(new Date("2026-12-14T08:00:05.000Z"));
        expect(updated(await update(c, "agent-1", c.member.user_id, { turns: 2 })).updated_at).toBe("2026-12-14T08:00:05.000Z");
      });

      it("gives one row and no error for two concurrent binds of a new session id", async () => {
        const c = await withTasks();
        const results = await Promise.all([
          bind(c, "agent-race", c.task.task_id, c.member.user_id),
          bind(c, "agent-race", c.task2.task_id, c.member.user_id),
        ]);
        for (const r of results) expect("session" in r).toBe(true);
        expect(await store.getSession("agent-race")).not.toBeNull();
      });

      it("removes the sessions of a deleted task and never keeps a session without its task", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        await bind(c, "agent-2", c.task2.task_id, c.member.user_id);
        await store.deleteTasks([c.task.task_id]);
        expect(await store.getSession("agent-1")).toBeNull();
        expect(await store.getSession("agent-2")).not.toBeNull();
        expect(await bind(c, "agent-3", c.task.task_id, c.member.user_id)).toEqual({ missing: "task" });
        expect(await store.getSession("agent-3")).toBeNull();
      });

      it("never leaves a session without its task when a bind and a delete run at the same time", async () => {
        for (let round = 0; round < 5; round++) {
          const c = await withTasks();
          const id = `agent-del-${round}`;
          const [, result] = await Promise.all([
            store.deleteTasks([c.task.task_id]),
            bind(c, id, c.task.task_id, c.member.user_id),
          ]);
          expect("session" in result || "missing" in result).toBe(true);
          expect(await store.getSession(id)).toBeNull();
          expect((await store.listOutbox()).filter((row) => row.session_id === id)).toHaveLength(0);
        }
      });

      it("removes the sessions of a deleted team", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        await store.deleteTeams([c.team.team_id]);
        expect(await store.getSession("agent-1")).toBeNull();
      });

      it("keeps the sessions of a deleted user as history", async () => {
        const c = await withTasks();
        await bind(c, "agent-1", c.task.task_id, c.member.user_id);
        await store.deleteUsers([c.member.user_id]);
        expect(await store.getSession("agent-1")).toMatchObject({ user_id: c.member.user_id });
      });
    });

    describe("webhook outbox", () => {
      async function withSession(slug?: string) {
        const ctx = await makeMappedTeam(store, slug);
        const task = expectTask(await store.upsertTask(upsertInput(ctx, ctx.owner.user_id, { source_key: "NT-42" })));
        const bindIt = async (sessionId: string, taskId = task.task_id, userId = ctx.member.user_id) => {
          const r = await store.bindSession({ session_id: sessionId, task_id: taskId, team_id: ctx.team.team_id, user_id: userId });
          if (!("session" in r)) throw new Error(`bind failed ${JSON.stringify(r)}`);
          return r.session;
        };
        const updateIt = async (sessionId: string, patch: Record<string, unknown>, userId = ctx.member.user_id) => {
          const r = await store.updateSession({ session_id: sessionId, team_id: ctx.team.team_id, user_id: userId, patch });
          if (!("session" in r)) throw new Error(`update failed ${JSON.stringify(r)}`);
          return r.session;
        };
        return { ...ctx, task, bindIt, updateIt };
      }
      const NOW = () => new Date().toISOString();
      const later = (ms: number) => new Date(Date.now() + ms).toISOString();

      it("writes no outbox row for a team without a webhook, and one row for a team with one", async () => {
        const owner = await makeUser(store);
        const bare = await makeTeam(store, owner.user_id);
        const bareTask = await store.createTask({ team_id: bare.team_id, creator_user_id: owner.user_id, title: "T" });
        await store.bindSession({ session_id: "s-bare", task_id: bareTask.task_id, team_id: bare.team_id, user_id: owner.user_id });
        expect(await store.listOutbox()).toHaveLength(0);

        const c = await withSession();
        const s = await c.bindIt("s-1");
        const rows = await store.listOutbox(c.webhook.webhook_id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ webhook_id: c.webhook.webhook_id, session_id: "s-1", status: "pending", attempts: 0, lease_until: null, lease_token: null, last_error: null });
        const body = JSON.parse(rows[0]!.payload);
        expect(body).toMatchObject({
          event: "session.upserted",
          event_id: rows[0]!.event_id,
          team_id: c.team.team_id,
          session: { session_id: "s-1", task_id: c.task.task_id, task_key: "NT-42", state: "active", turns: 0, ended_at: null, updated_at: s.updated_at, purpose: "implement" },
        });
        expect(body.session.user.name).toBeTruthy();
      });

      it("writes an event with a null task key for a session of a task that has no source key", async () => {
        const c = await withSession();
        const manual = await store.createTask({ team_id: c.team.team_id, creator_user_id: c.owner.user_id, title: "Manual" });
        await store.bindSession({ session_id: "s-manual", task_id: manual.task_id, team_id: c.team.team_id, user_id: c.member.user_id });
        const rows = await store.listOutbox(c.webhook.webhook_id);
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.payload).session).toMatchObject({ session_id: "s-manual", task_id: manual.task_id, task_key: null });
      });

      it("writes nothing for a webhook registered after the change", async () => {
        const owner = await makeUser(store);
        const team = await makeTeam(store, owner.user_id);
        const task = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "T" });
        await store.bindSession({ session_id: "s-early", task_id: task.task_id, team_id: team.team_id, user_id: owner.user_id });
        await store.upsertWebhook({ team_id: team.team_id, plane_host: PLANE_HOST, workspace_slug: "late", url: "http://127.0.0.1:1/h", secret: "q".repeat(32), created_by_user_id: owner.user_id });
        expect(await store.listOutbox()).toHaveLength(0);
      });

      it("keeps one row per session holding the last payload and a new event id after three updates", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const first = (await store.listOutbox())[0]!;
        await c.updateIt("s-1", { state: "idle" });
        await c.updateIt("s-1", { turns: 3 });
        const last = await c.updateIt("s-1", { state: "completed", ended_at: "2026-12-14T10:00:00.000Z" });
        const rows = await store.listOutbox();
        expect(rows).toHaveLength(1);
        expect(rows[0]!.event_id).not.toBe(first.event_id);
        expect(JSON.parse(rows[0]!.payload).session).toMatchObject({ state: "completed", turns: 3, ended_at: "2026-12-14T10:00:00.000Z", updated_at: last.updated_at });
        // Two sessions are two rows.
        await c.bindIt("s-2");
        expect(await store.listOutbox()).toHaveLength(2);
      });

      it("rolls the session write back when the enqueue step throws", async () => {
        const c = await withSession();
        const failEnqueue = () =>
          vi.spyOn(store as unknown as { enqueueSessionEvent: () => unknown }, "enqueueSessionEvent").mockImplementation(() => {
            throw new Error("enqueue failed");
          });
        const bindSpy = failEnqueue();
        await expect(c.bindIt("s-1")).rejects.toThrow("enqueue failed");
        expect(await store.getSession("s-1")).toBeNull();
        bindSpy.mockRestore();

        const bound = await c.bindIt("s-1");
        const updateSpy = failEnqueue();
        await expect(c.updateIt("s-1", { state: "idle", turns: 9 })).rejects.toThrow("enqueue failed");
        expect(await store.getSession("s-1")).toEqual(bound);
        updateSpy.mockRestore();
      });

      it("claims the due row with a lease, and a second claim before the lease ends gets nothing", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        expect(await store.claimNextOutbox(later(-60_000), 30_000)).toBeNull();
        const claimed = await store.claimNextOutbox(NOW(), 30_000);
        expect(claimed).toMatchObject({ session_id: "s-1", status: "pending" });
        expect(claimed!.lease_token).toBeTruthy();
        expect(claimed!.lease_until! > NOW()).toBe(true);
        expect(await store.claimNextOutbox(NOW(), 30_000)).toBeNull();
      });

      it("claims the oldest due row first", async () => {
        const c = await withSession();
        await c.bindIt("s-a");
        await new Promise((r) => setTimeout(r, 5));
        await c.bindIt("s-b");
        expect((await store.claimNextOutbox(NOW(), 30_000))!.session_id).toBe("s-a");
        expect((await store.claimNextOutbox(NOW(), 30_000))!.session_id).toBe("s-b");
      });

      it("keeps the lease on a change and makes the newer snapshot due; a late complete keeps the new row", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const claimed = (await store.claimNextOutbox(NOW(), 30_000))!;
        await c.updateIt("s-1", { state: "idle" });
        const during = (await store.listOutbox())[0]!;
        expect(during.lease_token).toBe(claimed.lease_token);
        expect(during.event_id).not.toBe(claimed.event_id);
        // The newer snapshot is not taken while the first send is in flight.
        expect(await store.claimNextOutbox(NOW(), 30_000)).toBeNull();

        await store.completeOutbox(claimed.id, claimed.lease_token, claimed.event_id);
        const after = (await store.listOutbox())[0]!;
        expect(after).toMatchObject({ event_id: during.event_id, lease_token: null, lease_until: null, status: "pending" });
        const next = await store.claimNextOutbox(NOW(), 30_000);
        expect(JSON.parse(next!.payload).session.state).toBe("idle");
        await store.completeOutbox(next!.id, next!.lease_token, next!.event_id);
        expect(await store.listOutbox()).toHaveLength(0);
      });

      it("makes a row in backoff due at once when the session changes", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const claimed = (await store.claimNextOutbox(NOW(), 30_000))!;
        await store.failOutbox(claimed.id, claimed.lease_token, claimed.event_id, "http 500", later(3_600_000), false);
        const failed = (await store.listOutbox())[0]!;
        expect(failed).toMatchObject({ attempts: 1, last_error: "http 500", lease_token: null, status: "pending" });
        expect(await store.claimNextOutbox(NOW(), 30_000)).toBeNull();
        await c.updateIt("s-1", { turns: 1 });
        const changed = (await store.listOutbox())[0]!;
        expect(changed).toMatchObject({ attempts: 0, last_error: null });
        expect((await store.claimNextOutbox(NOW(), 30_000))!.session_id).toBe("s-1");
      });

      it("ignores the late finish of a worker whose lease ran out and another worker claimed again", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const first = (await store.claimNextOutbox(NOW(), 30_000))!;
        // Worker 1's lease ran out: a claim with a later clock takes the row again.
        const second = (await store.claimNextOutbox(later(60_000), 30_000))!;
        expect(second.id).toBe(first.id);
        expect(second.lease_token).not.toBe(first.lease_token);

        await store.completeOutbox(first.id, first.lease_token, first.event_id);
        await store.failOutbox(first.id, first.lease_token, first.event_id, "late", later(1_000), true);
        const kept = (await store.listOutbox())[0]!;
        expect(kept).toMatchObject({ status: "pending", attempts: 0, lease_token: second.lease_token });

        await store.completeOutbox(second.id, second.lease_token, second.event_id);
        expect(await store.listOutbox()).toHaveLength(0);
      });

      it("marks a row dead and makes it pending again on the next change", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const claimed = (await store.claimNextOutbox(NOW(), 30_000))!;
        await store.failOutbox(claimed.id, claimed.lease_token, claimed.event_id, "http 400", later(1_000), true);
        expect((await store.listOutbox())[0]).toMatchObject({ status: "dead", attempts: 1, last_error: "http 400", lease_token: null });
        expect(await store.claimNextOutbox(later(10_000), 30_000)).toBeNull();
        await c.updateIt("s-1", { state: "idle" });
        expect((await store.listOutbox())[0]).toMatchObject({ status: "pending", attempts: 0 });
        expect((await store.claimNextOutbox(NOW(), 30_000))!.session_id).toBe("s-1");
      });

      it("keeps the error text at 500 characters", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        const claimed = (await store.claimNextOutbox(NOW(), 30_000))!;
        await store.failOutbox(claimed.id, claimed.lease_token, claimed.event_id, "e".repeat(900), later(1_000), false);
        expect((await store.listOutbox())[0]!.last_error).toHaveLength(500);
      });

      it("removes the outbox rows with the webhook, the task, the team, and on a move of the workspace to another team", async () => {
        const del = await withSession();
        await del.bindIt("s-hook");
        await store.deleteWebhook(del.webhook.webhook_id);
        expect(await store.listOutbox()).toHaveLength(0);

        const t = await withSession();
        await t.bindIt("s-task");
        await store.deleteTasks([t.task.task_id]);
        expect(await store.listOutbox(t.webhook.webhook_id)).toHaveLength(0);

        const tm = await withSession();
        await tm.bindIt("s-team");
        await store.deleteTeams([tm.team.team_id]);
        expect(await store.listOutbox(tm.webhook.webhook_id)).toHaveLength(0);

        const mv = await withSession();
        await mv.bindIt("s-move");
        const other = await makeTeam(store, mv.owner.user_id);
        const moved = await store.upsertWebhook({ team_id: other.team_id, plane_host: PLANE_HOST, workspace_slug: mv.slug, url: "http://127.0.0.1:1/h", secret: "n".repeat(32), created_by_user_id: mv.owner.user_id });
        expect("webhook" in moved).toBe(true);
        expect(await store.listOutbox(mv.webhook.webhook_id)).toHaveLength(0);
      });

      it("keeps the outbox rows when the same team registers again", async () => {
        const c = await withSession();
        await c.bindIt("s-1");
        await store.upsertWebhook({ team_id: c.team.team_id, plane_host: PLANE_HOST, workspace_slug: c.slug, url: "http://127.0.0.1:2/h", secret: "x".repeat(32), rotate_secret: true, created_by_user_id: c.owner.user_id });
        expect(await store.listOutbox(c.webhook.webhook_id)).toHaveLength(1);
      });
    });
  });
}
