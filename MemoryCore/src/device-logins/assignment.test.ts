import { afterEach, describe, expect, it } from "vitest";
import { AccountAssigner } from "./assignment.js";
import { rejectedMarker } from "../subscription-pool/usage-check.js";
import { runCleanup, setup } from "./test-gateway.js";

const HOUR = 3_600_000;

afterEach(runCleanup);

type Tool = "claude" | "codex" | "agy";
const win = (usedPct: number, over: Record<string, unknown> = {}) => [{ used_pct: usedPct, resets_at: null, observed_at: 1, source: "t", ...over }];

/** A pool of the first team over a real database. The clock is the test's own. */
async function build() {
  const g = await setup();
  const clock = { now: Date.now() };
  const assigner = new AccountAssigner(g.store, () => clock.now);
  const OWNER = g.userA; // an admin of the team
  const add = async (id: string, over: { tool?: Tool; windows?: unknown[]; threshold?: number; enabled?: boolean; status?: string; owner?: string } = {}) =>
    g.seedLogin("a", id, over.tool ?? "claude", { windows: over.windows, thresholdPct: over.threshold, enabled: over.enabled, status: over.status, ownerUserId: over.owner });
  const device = (id: string, userId = OWNER) => g.store.upsertDevice({ deviceId: id, userId, installId: `i-${id}`, keyId: `k-${id}` }, clock.now);
  const using = (deviceId: string, tool: Tool, account: string) => g.store.setAssignment(deviceId, tool, account, clock.now);
  const exhaust = (id: string, untilMs: number) => g.setAccount(id, { status: "exhausted", exhausted_until: untilMs });
  const disable = (id: string) => g.setAccount(id, { enabled: 0 });
  const needLogin = (id: string) => g.setAccount(id, { status: "auth_error" });
  return { ...g, assigner, add, device, using, exhaust, disable, needLogin, OWNER, clock, advance: (ms: number) => { clock.now += ms; } };
}

const accountOf = (r: ReturnType<AccountAssigner["assign"]>) => (r.kind === "use" ? r.account.id : r.kind);

describe("assign order", () => {
  it("keeps the device's current account while it has quota, even if another has a lower usage", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: win(1) });
    await t.add("claude:b@x.com", { windows: win(80) });
    t.device("m1");
    t.using("m1", "claude", "claude:b@x.com");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("keeps a bound device on an account at its threshold: the threshold only keeps a new binding off a full account", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: win(97), threshold: 95 });
    await t.add("claude:b@x.com", { windows: win(5) });
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:a@x.com");
  });

  it("gives a new binding the account with the lowest usage, not the one other devices use", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: win(40) });
    await t.add("claude:b@x.com", { windows: win(10) });
    t.device("m1");
    t.device("m2");
    t.using("m1", "claude", "claude:a@x.com");
    expect(accountOf(t.assigner.assign("m2", t.OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("uses the highest percentage over the windows, and counts a window past its reset as empty", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: [...win(20), ...win(90, { resets_at: t.clock.now - 1 })] }); // the 90 % window has reset
    await t.add("claude:b@x.com", { windows: [...win(10), ...win(30)] });
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:a@x.com");
  });

  it("puts accounts at their threshold last, and still serves one when all are full", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: win(96), threshold: 95 });
    await t.add("claude:b@x.com", { windows: win(50), threshold: 95 });
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
    t.setAccount("claude:b@x.com", { usage_json: JSON.stringify({ windows: win(99) }) });
    t.device("m2");
    expect(accountOf(t.assigner.assign("m2", t.OWNER, "claude"))).toBe("claude:a@x.com"); // 96 is lower than 99
  });

  it("breaks a tie by the fewest bound devices, then by id", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.device("m2");
    t.device("m3");
    t.using("m1", "claude", "claude:a@x.com");
    expect(accountOf(t.assigner.assign("m2", t.OWNER, "claude"))).toBe("claude:b@x.com");
    t.using("m2", "claude", "claude:b@x.com");
    expect(accountOf(t.assigner.assign("m3", t.OWNER, "claude"))).toBe("claude:a@x.com"); // equal counts: the id
  });

  it("persists the choice as a pending move; the account is used only when the device confirms it", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    const r = t.assigner.assign("m1", t.OWNER, "claude");
    expect(accountOf(r)).toBe("claude:a@x.com");
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ tool: "claude", accountId: "claude:a@x.com", manual: false }]);
    expect(t.store.getAssignments("m1")).toEqual([]);
  });

  it("assigns per tool: a Claude account never answers a Codex request", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("codex:c@x.com", { tool: "codex" });
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "codex"))).toBe("codex:c@x.com");
  });

  it("serves a Member from the pool of the Member's own team only", async () => {
    const t = await build();
    await t.seedLogin("b", "claude:theirs@x.com");
    await t.add("claude:ok@x.com");
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:ok@x.com");
    t.device("mb", t.userB);
    expect(accountOf(t.assigner.assign("mb", t.userB, "claude"))).toBe("claude:theirs@x.com");
  });
});

describe("skip rules", () => {
  it("skips disabled, needs_login and exhausted accounts", async () => {
    const t = await build();
    for (const id of ["claude:disabled@x.com", "claude:login@x.com", "claude:tired@x.com", "claude:ok@x.com"]) await t.add(id);
    t.disable("claude:disabled@x.com");
    t.needLogin("claude:login@x.com");
    t.exhaust("claude:tired@x.com", t.clock.now + HOUR);
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:ok@x.com");
  });

  it("does not stay on a current account that became exhausted, disabled or needs_login", async () => {
    for (const breakIt of ["exhaust", "disable", "needLogin"] as const) {
      const t = await build();
      await t.add("claude:a@x.com");
      await t.add("claude:b@x.com");
      t.device("m1");
      t.using("m1", "claude", "claude:a@x.com");
      if (breakIt === "exhaust") t.exhaust("claude:a@x.com", t.clock.now + HOUR);
      else t[breakIt]("claude:a@x.com");
      expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
      await runCleanup();
    }
  });

  it("counts an account as exhausted only until its reset time", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("none");
    t.advance(HOUR + 1);
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:a@x.com");
  });

  it("does not count the binding of a revoked device", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("gone");
    t.device("m1");
    t.using("gone", "claude", "claude:a@x.com");
    t.store.revokeDevice("gone", t.clock.now);
    // With the revoked binding ignored both accounts have no devices: the id decides.
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:a@x.com");
    t.using("m1", "claude", "claude:a@x.com");
    t.device("m2");
    expect(accountOf(t.assigner.assign("m2", t.OWNER, "claude"))).toBe("claude:b@x.com");
  });
});

describe("none available", () => {
  it("answers none with the earliest reset time and does not move the device", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + 3 * HOUR);
    t.exhaust("claude:b@x.com", t.clock.now + 2 * HOUR);
    const r = t.assigner.assign("m1", t.OWNER, "claude");
    expect(r).toEqual({ kind: "none", earliestResetAt: t.clock.now + 2 * HOUR, reason: "exhausted" });
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:a@x.com" }]);
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("does not flap: after resets the device stays on the account it moved to", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + 2 * HOUR);
    const moved = t.assigner.assign("m1", t.OWNER, "claude");
    expect(accountOf(moved)).toBe("claude:b@x.com");
    t.store.confirmMove("m1", moved.kind === "use" ? moved.deliveryId! : "");
    t.advance(3 * HOUR);
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("answers none without a reset time when the pool has no account for the tool", async () => {
    const t = await build();
    t.device("m1");
    expect(t.assigner.assign("m1", t.OWNER, "agy")).toEqual({ kind: "none", earliestResetAt: null, reason: "none_usable" });
  });

  it("answers exhausted without a reset time when the only account is Exhausted with no known reset", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    t.setAccount("claude:a@x.com", { status: "exhausted", exhausted_until: null });
    expect(t.assigner.assign("m1", t.OWNER, "claude")).toEqual({ kind: "none", earliestResetAt: null, reason: "exhausted" });
  });

  it("ignores accounts that are disabled or need a login when it reports the earliest reset", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.exhaust("claude:a@x.com", t.clock.now + 5 * HOUR);
    t.exhaust("claude:b@x.com", t.clock.now + HOUR);
    t.disable("claude:b@x.com");
    expect(t.assigner.assign("m1", t.OWNER, "claude")).toEqual({ kind: "none", earliestResetAt: t.clock.now + 5 * HOUR, reason: "exhausted" });
  });
});

describe("move by email", () => {
  it("moves to an enabled account of the same pool and tool, case-insensitively", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const r = t.assigner.move("m1", t.OWNER, "claude", "B@X.com");
    expect(r).toMatchObject({ ok: true, account: { id: "claude:b@x.com" } });
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:b@x.com", manual: true }]);
  });

  it("rejects an unknown email, another team's account and an account of another tool", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.seedLogin("b", "claude:theirs@x.com");
    await t.add("codex:c@x.com", { tool: "codex" });
    t.device("m1");
    expect(t.assigner.move("m1", t.OWNER, "claude", "nobody@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.assigner.move("m1", t.OWNER, "claude", "theirs@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.assigner.move("m1", t.OWNER, "claude", "c@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.store.getAssignments("m1")).toEqual([]);
  });

  it("rejects a disabled account and an account that needs a login", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.disable("claude:a@x.com");
    t.needLogin("claude:b@x.com");
    // A disabled pool row is not served at all, so it is not found; the other needs a login.
    expect(t.assigner.move("m1", t.OWNER, "claude", "a@x.com")).toMatchObject({ ok: false });
    expect(t.assigner.move("m1", t.OWNER, "claude", "b@x.com")).toEqual({ ok: false, reason: "account_needs_login" });
  });

  it("lets an admin move onto an exhausted account: the provider's reply decides, not the record", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    expect(t.assigner.move("m1", t.OWNER, "claude", "a@x.com")).toMatchObject({ ok: true });
  });
});

describe("the Account Switch permission", () => {
  it("is given to an admin of the account's team and to a system admin", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    expect(t.assigner.move("m1", t.userA, "claude", "a@x.com")).toMatchObject({ ok: true });
    const admin = t.store.resolveDeviceKey(t.keys.adminDevice.key_value, Date.now())!.userId;
    // A system admin who is not in the team has no pool to read, so the email is not found: the permission is the team's.
    expect(t.assigner.move("m1", admin, "claude", "a@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.store.pool.canSwitchAccounts(admin, t.teams.a)).toBe(true);
  });

  it("is refused to a plain member of the team with no_permission, and nothing moves", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("mc", t.userC);
    expect(t.assigner.move("mc", t.userC, "claude", "a@x.com")).toEqual({ ok: false, reason: "no_permission" });
    expect(t.store.getPendingMoves("mc")).toEqual([]);
  });

  it("does not stop an automatic assignment for a plain member", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("mc", t.userC);
    expect(accountOf(t.assigner.assign("mc", t.userC, "claude"))).toBe("claude:a@x.com");
  });
});

describe("pending moves and delivery ids", () => {
  it("opens a move with a delivery id, keeps the id for the same account and issues a new one for another", async () => {
    const t = await build();
    await t.add("claude:a@x.com", { windows: win(1) });
    await t.add("claude:b@x.com", { windows: win(50) });
    t.device("m1");
    const first = t.assigner.assign("m1", t.OWNER, "claude");
    const again = t.assigner.assign("m1", t.OWNER, "claude");
    expect(first.kind === "use" && first.deliveryId).toBeTruthy();
    expect(again.kind === "use" && again.deliveryId).toBe(first.kind === "use" ? first.deliveryId : "");
    const moved = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    expect(moved.ok && moved.deliveryId).toBeTruthy();
    expect(moved.ok && moved.deliveryId).not.toBe(first.kind === "use" ? first.deliveryId : "");
  });

  it("opens no move for the account the device already uses when nothing is pending", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const r = t.assigner.assign("m1", t.OWNER, "claude");
    expect(r.kind === "use" && r.deliveryId).toBeUndefined();
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("makes a move back to the recorded account its own delivery while another move is pending", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const toB = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    const back = t.assigner.move("m1", t.OWNER, "claude", "a@x.com");
    expect(back.ok && back.deliveryId).toBeTruthy();
    expect(back.ok && back.deliveryId).not.toBe(toB.ok ? toB.deliveryId : "");
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:a@x.com", deliveryId: back.ok ? back.deliveryId : "" }]);
  });

  it("an automatic choice that falls back to the recorded account is also a delivery while a move is pending", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    t.disable("claude:b@x.com");
    const r = t.assigner.assign("m1", t.OWNER, "claude");
    expect(accountOf(r)).toBe("claude:a@x.com");
    expect(r.kind === "use" && r.deliveryId).toBeTruthy();
  });

  it("confirms a move only with its own delivery id: a stale id changes nothing", async () => {
    const t = await build();
    for (const x of ["a", "b", "c"]) await t.add(`claude:${x}@x.com`);
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const d1 = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    t.assigner.move("m1", t.OWNER, "claude", "c@x.com");
    const d3 = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    const id1 = d1.ok ? d1.deliveryId! : "";
    const id3 = d3.ok ? d3.deliveryId! : "";
    expect(id3).not.toBe(id1);
    expect(t.store.confirmMove("m1", id1)).toBeNull();
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:a@x.com" }]);
    expect(t.store.confirmMove("m1", id3)).toMatchObject({ accountId: "claude:b@x.com" });
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:b@x.com" }]);
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("answers with the pending target while it is still usable, and chooses again when it is not", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe("claude:b@x.com");
    t.disable("claude:b@x.com");
    expect(t.assigner.assign("m1", t.OWNER, "claude")).toMatchObject({ kind: "none" });
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("counts an account only for the devices that use it, not for the ones where it is only pending", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.device("m2");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setPendingMove("m1", "claude", "claude:b@x.com", false, t.clock.now); // b is only waiting for m1
    expect(accountOf(t.assigner.assign("m2", t.OWNER, "claude"))).toBe("claude:b@x.com"); // a has one device, b none
  });
});

describe("a repeated choice keeps its delivery", () => {
  it("a repeated assign while a move is pending returns the same delivery id, and that id still confirms it", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    const first = t.assigner.assign("m1", t.OWNER, "claude");
    const second = t.assigner.assign("m1", t.OWNER, "claude");
    const d1 = first.kind === "use" ? first.deliveryId : undefined;
    expect(d1).toBeTruthy();
    expect(second.kind === "use" && second.deliveryId).toBe(d1);
    expect(t.store.confirmMove("m1", d1!)).toMatchObject({ accountId: "claude:b@x.com" });
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("a repeated manual move to the same account keeps its delivery id", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const one = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    const two = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    expect(one.ok && two.ok && two.deliveryId).toBe(one.ok ? one.deliveryId : "x");
  });

  it("a manual move to the account an automatic move already targets is a new delivery", async () => {
    const t = await build();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    const auto = t.assigner.assign("m1", t.OWNER, "claude");
    const manual = t.assigner.move("m1", t.OWNER, "claude", "b@x.com");
    const autoId = auto.kind === "use" ? auto.deliveryId : "";
    expect(manual.ok && manual.deliveryId).toBeTruthy();
    expect(manual.ok && manual.deliveryId).not.toBe(autoId);
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:b@x.com", manual: true }]);
    expect(t.store.confirmMove("m1", autoId!)).toBeNull();
  });

  it("a choice that really changes gets a new delivery id", async () => {
    const t = await build();
    for (const x of ["a", "b", "c"]) await t.add(`claude:${x}@x.com`, { windows: win(x === "b" ? 10 : x === "c" ? 20 : 30) });
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    const toB = t.assigner.assign("m1", t.OWNER, "claude");
    t.exhaust("claude:b@x.com", t.clock.now + HOUR);
    const toC = t.assigner.assign("m1", t.OWNER, "claude");
    expect(toB.kind === "use" && toB.account.id).toBe("claude:b@x.com");
    expect(toC.kind === "use" && toC.account.id).toBe("claude:c@x.com");
    expect(toC.kind === "use" && toC.deliveryId).not.toBe(toB.kind === "use" ? toB.deliveryId : "");
  });
});

describe("an Only me account", () => {
  /** The owner is the member of the team; another member and the admin of the team are other users. */
  async function ownedPool(busy: Set<string> = new Set()) {
    const t = await build();
    const own = new AccountAssigner(t.store, () => t.clock.now, (deviceId) => busy.has(deviceId));
    return { ...t, own, ME: t.userC };
  }

  it("is picked before a shared account for a new binding, also above its threshold and with more usage", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com", { windows: win(5) });
    await t.add("claude:mine@x.com", { windows: win(99), threshold: 95, owner: t.ME });
    t.device("m1", t.ME);
    expect(accountOf(t.own.assign("m1", t.ME, "claude"))).toBe("claude:mine@x.com");
  });

  it("gives the shared account when every own account is Exhausted, disabled or needs a login", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com", { windows: win(50) });
    await t.add("claude:exhausted@x.com", { owner: t.ME });
    await t.add("claude:disabled@x.com", { owner: t.ME, enabled: false });
    await t.add("claude:login@x.com", { owner: t.ME, status: "auth_error" });
    t.exhaust("claude:exhausted@x.com", t.clock.now + HOUR);
    t.device("m1", t.ME);
    expect(accountOf(t.own.assign("m1", t.ME, "claude"))).toBe("claude:shared@x.com");
  });

  it("is never given to another member of the team, nor to the admin of the team", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com", { windows: win(80) });
    await t.add("claude:mine@x.com", { windows: win(1), owner: t.ME });
    t.device("m1", t.OWNER);
    expect(accountOf(t.own.assign("m1", t.OWNER, "claude"))).toBe("claude:shared@x.com");
    expect(t.store.listAccountsOf(t.OWNER).map((a) => a.id)).toEqual(["claude:shared@x.com"]);
    expect(t.own.move("m1", t.OWNER, "claude", "mine@x.com")).toEqual({ ok: false, reason: "account_not_found" });
  });

  it("moves an idle Device from a shared account to the own account", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com");
    await t.add("claude:mine@x.com", { owner: t.ME });
    t.device("m1", t.ME);
    t.using("m1", "claude", "claude:shared@x.com");
    const r = t.own.preferOwn("m1", t.ME, "claude");
    expect(r).toMatchObject({ kind: "use", account: { id: "claude:mine@x.com" } });
    expect(t.store.getPendingMove("m1", "claude")).toMatchObject({ accountId: "claude:mine@x.com", manual: false });
  });

  it("never prefers an own account that waits for a refresh after the provider refused its token", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com");
    await t.add("claude:mine@x.com", { owner: t.ME });
    t.setAccount("claude:mine@x.com", { last_error: rejectedMarker("old-token") });
    t.device("m1", t.ME);
    t.using("m1", "claude", "claude:shared@x.com");
    expect(t.own.preferOwn("m1", t.ME, "claude")).toBeNull();
  });

  it("does not move a Device that has a live session; it moves after the session count drops to zero", async () => {
    const busy = new Set(["m1"]);
    const t = await ownedPool(busy);
    await t.add("claude:shared@x.com");
    await t.add("claude:mine@x.com", { owner: t.ME });
    t.device("m1", t.ME);
    t.using("m1", "claude", "claude:shared@x.com");
    expect(t.own.preferOwn("m1", t.ME, "claude")).toBeNull();
    expect(t.store.getPendingMove("m1", "claude")).toBeNull();
    busy.delete("m1");
    expect(t.own.preferOwn("m1", t.ME, "claude")).toMatchObject({ kind: "use", account: { id: "claude:mine@x.com" } });
  });

  it("keeps a manual switch until that account is Exhausted", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com");
    await t.add("claude:other@x.com");
    await t.add("claude:mine@x.com", { owner: t.ME });
    t.device("m1", t.OWNER);
    t.using("m1", "claude", "claude:other@x.com");
    const moved = t.own.move("m1", t.OWNER, "claude", "shared@x.com");
    expect(moved.ok).toBe(true);
    t.store.confirmMove("m1", moved.ok ? moved.deliveryId! : "");
    expect(t.store.getAssignments("m1")[0]).toMatchObject({ accountId: "claude:shared@x.com", manual: true });
    // The mark is on the binding, so the owner's preference leaves a manual choice alone.
    t.device("m2", t.ME);
    t.using("m2", "claude", "claude:other@x.com");
    const manual = t.own.move("m2", t.ME, "claude", "other@x.com");
    expect(manual).toEqual({ ok: false, reason: "no_permission" }); // a plain member has no Account Switch right
    t.store.setAssignment("m2", "claude", "claude:shared@x.com", t.clock.now, true);
    expect(t.own.preferOwn("m2", t.ME, "claude")).toBeNull();
    t.exhaust("claude:shared@x.com", t.clock.now + HOUR);
    const next = t.own.assign("m2", t.ME, "claude");
    expect(accountOf(next)).toBe("claude:mine@x.com");
    t.store.confirmMove("m2", next.kind === "use" ? next.deliveryId! : "");
    expect(t.store.getAssignments("m2")[0]).toMatchObject({ accountId: "claude:mine@x.com", manual: false });
  });

  it("an automatic move clears the manual mark, and an Account Switch to the account in use sets it", async () => {
    const t = await ownedPool();
    await t.add("claude:a@x.com");
    await t.add("claude:b@x.com");
    t.device("m1", t.OWNER);
    t.using("m1", "claude", "claude:a@x.com");
    expect(t.own.move("m1", t.OWNER, "claude", "a@x.com")).toMatchObject({ ok: true });
    expect(t.store.getAssignments("m1")[0]!.manual).toBe(true);
    t.exhaust("claude:a@x.com", t.clock.now + HOUR);
    const next = t.own.assign("m1", t.OWNER, "claude");
    t.store.confirmMove("m1", next.kind === "use" ? next.deliveryId! : "");
    expect(t.store.getAssignments("m1")[0]).toMatchObject({ accountId: "claude:b@x.com", manual: false });
  });

  it("leaves a Device alone when no own account is usable, and when it is on the own account already", async () => {
    const t = await ownedPool();
    await t.add("claude:shared@x.com");
    await t.add("claude:mine@x.com", { owner: t.ME, enabled: false });
    t.device("m1", t.ME);
    t.using("m1", "claude", "claude:shared@x.com");
    expect(t.own.preferOwn("m1", t.ME, "claude")).toBeNull();
    t.setAccount("claude:mine@x.com", { enabled: 1 });
    t.using("m1", "claude", "claude:mine@x.com");
    expect(t.own.preferOwn("m1", t.ME, "claude")).toBeNull();
  });
});

describe("an account whose token the provider refused", () => {
  const MARKED = "claude:marked@x.com";
  const OK = "claude:ok@x.com";

  it("is not usable, so no automatic choice hands it out", async () => {
    const t = await build();
    await t.add(MARKED, { windows: win(1) });
    await t.add(OK, { windows: win(50) });
    t.setAccount(MARKED, { last_error: rejectedMarker("old-token") });
    expect(t.assigner.usable(t.store.getAccount(MARKED)!)).toBe(false);
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe(OK);
  });

  it("stays with a device that is bound to it until the refresh decides", async () => {
    const t = await build();
    await t.add(MARKED, { windows: win(50) });
    await t.add(OK, { windows: win(1) });
    t.setAccount(MARKED, { last_error: rejectedMarker("old-token") });
    t.device("m1");
    t.using("m1", "claude", MARKED);
    expect(accountOf(t.assigner.assign("m1", t.OWNER, "claude"))).toBe(MARKED);
  });

  it("is usable again once the marker is cleared", async () => {
    const t = await build();
    await t.add(MARKED);
    t.setAccount(MARKED, { last_error: rejectedMarker("old-token") });
    t.setAccount(MARKED, { last_error: null });
    expect(t.assigner.usable(t.store.getAccount(MARKED)!)).toBe(true);
  });
});

describe("the exhausted fallback for a device above the User limit", () => {
  const MARKED = "claude:marked@x.com";
  const LATER = "claude:later@x.com";

  it("skips an exhausted account whose token the provider refused, even when it frees up first", async () => {
    const t = await build();
    await t.add(MARKED);
    await t.add(LATER);
    t.exhaust(MARKED, t.clock.now + HOUR);
    t.exhaust(LATER, t.clock.now + 2 * HOUR);
    t.setAccount(MARKED, { last_error: rejectedMarker("old-token") });
    expect(t.assigner.exhaustedFallbackFor(t.OWNER, "claude", "m1")?.id).toBe(LATER);
  });

  it("finds none when the only exhausted account is marked as refused", async () => {
    const t = await build();
    await t.add(MARKED);
    t.exhaust(MARKED, t.clock.now + HOUR);
    t.setAccount(MARKED, { last_error: rejectedMarker("old-token") });
    expect(t.assigner.exhaustedFallbackFor(t.OWNER, "claude", "m1")).toBeNull();
  });
});
