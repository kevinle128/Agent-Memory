/**
 * "Only me" accounts through the real gateway: an owned account goes to its owner's idle Devices only, never
 * moves a running session, and leaves the Devices of other users when an account becomes owned.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "./messages.js";
import { runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const SHARED = "claude:shared@x.com";
const SPARE = "claude:spare@x.com";
const MINE = "claude:mine@x.com";

async function waitFor(c: Client, match: (f: ServerMessage) => boolean, ms = 3000): Promise<ServerMessage> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = c.frames.findIndex(match);
    if (i >= 0) return c.frames.splice(i, 1)[0]!;
    await sleep(25);
  }
  throw new Error("frame did not arrive");
}

const useOf = (c: Client, account: string) => waitFor(c, (f) => f.type === "use" && f.account === account);
const noUse = async (c: Client, account: string, ms = 250) => {
  await sleep(ms);
  expect(c.frames.filter((f) => f.type === "use" && f.account === account)).toEqual([]);
};

/** Carol (a member of team A) sits on a shared account; her own account is added afterwards. */
async function carolOnShared() {
  const g = await setup();
  const carol = await g.connect(g.keys.c1.key_value);
  await g.seedLogin("a", SHARED);
  carol.send({ type: "assign", tool: "claude" });
  const first = await useOf(carol, SHARED);
  if (first.type !== "use") throw new Error("no use");
  carol.send({ type: "ack", tool: "claude", account: SHARED, version: first.version, delivery_id: first.delivery_id });
  await sleep(80);
  return { ...g, carol };
}

describe("Only me account on the device channel", () => {
  it("moves an idle Device of the owner to the account when the owner's sessions are reported", async () => {
    const t = await carolOnShared();
    await t.seedLogin("a", MINE, "claude", { ownerUserId: t.userC });
    await t.service.sweepChannels();
    await noUse(t.carol, MINE); // Core has not seen the session counts since the connect, so it does not move the Device
    t.carol.send({ type: "sessions", counts: { claude: 0 } });
    expect(await useOf(t.carol, MINE)).toMatchObject({ type: "use", tool: "claude" });
  });

  it("leaves a running session on its account, and moves the Device when the session count drops to zero", async () => {
    const t = await carolOnShared();
    t.carol.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(80);
    await t.seedLogin("a", MINE, "claude", { ownerUserId: t.userC });
    await t.service.sweepChannels();
    await noUse(t.carol, MINE);
    t.carol.send({ type: "sessions", counts: { claude: 0 } });
    expect(await useOf(t.carol, MINE)).toMatchObject({ type: "use" });
  });

  it("moves an idle Device on the next pass after the own account is released from Exhausted", async () => {
    const t = await carolOnShared();
    t.carol.send({ type: "sessions", counts: { claude: 0 } });
    await sleep(80);
    await t.seedLogin("a", MINE, "claude", { ownerUserId: t.userC, status: "exhausted", exhaustedUntil: Date.now() + 3_600_000 });
    await t.service.sweepChannels();
    await noUse(t.carol, MINE);
    t.setAccount(MINE, { status: "active", exhausted_until: null });
    await t.service.sweepChannels();
    expect(await useOf(t.carol, MINE)).toMatchObject({ type: "use" });
  });

  it("never gives the account to another member, nor pushes its login to a Device of another user", async () => {
    const t = await carolOnShared();
    const alice = await t.connect(t.keys.a1.key_value);
    await t.seedLogin("a", MINE, "claude", { ownerUserId: t.userC });
    alice.send({ type: "assign", tool: "claude" });
    const got = await waitFor(alice, (f) => f.type === "use");
    expect(got).toMatchObject({ account: SHARED });
    await t.service.sweepChannels();
    await sleep(150);
    expect(alice.frames.filter((f) => (f.type === "use" || f.type === "login") && f.account === MINE)).toEqual([]);
  });

  it("takes an account off the Devices of other users when it becomes Only me", async () => {
    const g = await setup();
    const alice = await g.connect(g.keys.a1.key_value);
    await g.seedLogin("a", SHARED);
    await g.seedLogin("a", SPARE);
    alice.send({ type: "move", tool: "claude", email: "shared@x.com" });
    const moved = await useOf(alice, SHARED);
    if (moved.type !== "use") throw new Error("no use");
    alice.send({ type: "ack", tool: "claude", account: SHARED, version: moved.version, delivery_id: moved.delivery_id });
    await sleep(80);
    g.setAccount(SHARED, { owner_user_id: g.userC });
    await g.service.sweepChannels();
    expect(await useOf(alice, SPARE)).toMatchObject({ type: "use" });
    alice.send({ type: "need-refresh", account: SHARED, tool: "claude" });
    expect(await waitFor(alice, (f) => f.type === "error")).toMatchObject({ reason: "account_not_held" });
  });
});

describe("a stale binding to an Only me account of another user", () => {
  it("is not reported as current and is cleared at the next pass", async () => {
    const g = await setup();
    const alice = await g.connect(g.keys.a1.key_value);
    await g.seedLogin("a", MINE, "claude", { ownerUserId: g.userC });
    g.store.setAssignment(alice.deviceId, "claude", MINE, Date.now());
    expect(g.service.currentOf(alice.deviceId)).toEqual({});
    alice.send({ type: "current", request_id: "r1" });
    const reply = await waitFor(alice, (f) => f.type === "current-result");
    expect(reply).toMatchObject({ accounts: {} });
    await g.service.sweepChannels();
    expect(g.store.getAssignments(alice.deviceId)).toEqual([]);
  });
});

describe("Only me account in the pool view", () => {
  it("is listed and served for its owner only, also for the admin of the team", async () => {
    const g = await setup();
    await g.seedLogin("a", SHARED);
    await g.seedLogin("a", MINE, "claude", { ownerUserId: g.userC });
    const mine = g.store.getAccount(MINE)!;
    expect(mine.ownerUserId).toBe(g.userC);
    expect(g.store.getAccount(SHARED)!.ownerUserId).toBeNull();
    expect(g.store.listAccountsOf(g.userC).map((a) => a.id).sort()).toEqual([MINE, SHARED]);
    expect(g.store.listAccountsOf(g.userA).map((a) => a.id)).toEqual([SHARED]);
    expect(g.store.pool.serves(g.userC, mine)).toBe(true);
    expect(g.store.pool.serves(g.userA, mine)).toBe(false);
    expect(g.store.pool.serves(g.userB, mine)).toBe(false);
    expect(g.store.pool.serves(g.userA, g.store.getAccount(SHARED)!)).toBe(true);
  });

  it("is left out of the overview of another user", async () => {
    const g = await setup();
    await g.seedLogin("a", MINE, "claude", { ownerUserId: g.userC });
    expect(g.service.overview(g.userA).accounts).toEqual([]);
    expect(g.service.overview(g.userC).accounts).toHaveLength(1);
  });

  it("adds the manual column to a binding table from an earlier build", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { createRequire } = await import("node:module");
    const { DeviceLoginStore } = await import("./store.js");
    const dir = mkdtempSync(path.join(tmpdir(), "dl-old-"));
    const file = path.join(dir, "old.db");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE device_login_assignments (device_id TEXT NOT NULL, tool TEXT NOT NULL, account_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, tool));
      INSERT INTO device_login_assignments VALUES ('d1','claude','a1',1);`);
    old.close();
    const store = new DeviceLoginStore(file);
    try {
      store.init();
      expect(store.getAssignments("d1")).toEqual([{ deviceId: "d1", tool: "claude", accountId: "a1", manual: false }]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
