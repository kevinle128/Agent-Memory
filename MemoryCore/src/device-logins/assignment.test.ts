import { describe, expect, it } from "vitest";
import { AccountAssigner } from "./assignment.js";
import { DeviceLoginStore } from "./store.js";
import { agyBlob, claudeBlob, codexBlob, testConfig } from "./test-fixtures.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const OWNER = "owner-1";
const OTHER = "owner-2";

function setup() {
  const store = new DeviceLoginStore(":memory:", testConfig().keyring);
  store.init();
  let now = NOW;
  const assigner = new AccountAssigner(store, () => now);
  const add = (id: string, over: { owner?: string; provider?: "claude" | "codex" | "agy"; email?: string } = {}) => {
    const provider = over.provider ?? "claude";
    const blob = provider === "claude" ? claudeBlob(NOW + 8 * HOUR, id) : provider === "codex" ? codexBlob(NOW + 8 * HOUR) : agyBlob(NOW + 8 * HOUR);
    const r = store.putLogin({
      accountId: id, ownerUserId: over.owner ?? OWNER, baseVersion: 0, blob, provider, email: over.email ?? id.split(":")[1],
      deviceId: "seed", nowMs: NOW, refreshLeadMs: 600_000,
    });
    if (!r.ok) throw new Error(r.reason);
  };
  const device = (id: string, owner = OWNER) => store.upsertDevice(id, owner, "darwin", NOW);
  const using = (deviceId: string, tool: "claude" | "codex" | "agy", account: string) => store.setAssignment(deviceId, tool, account, NOW);
  return { store, assigner, add, device, using, advance: (ms: number) => { now += ms; }, now: () => now };
}

const accountOf = (r: ReturnType<AccountAssigner["assign"]>) => (r.kind === "use" ? r.account.id : r.kind);

describe("assign order", () => {
  it("keeps the device's current account while it has quota, even if others are unused", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:b@x.com");
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("prefers an account another device of the owner already uses over an unused one", () => {
    const t = setup();
    t.add("claude:a@x.com"); // unused, first alphabetically
    t.add("claude:b@x.com"); // used by m1
    t.device("m1");
    t.device("m2");
    t.using("m1", "claude", "claude:b@x.com");
    expect(accountOf(t.assigner.assign("m2", OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("falls back to any other enabled account of the owner, and persists the choice", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.device("m1");
    const r = t.assigner.assign("m1", OWNER, "claude");
    expect(accountOf(r)).toBe("claude:a@x.com");
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ tool: "claude", accountId: "claude:a@x.com", manual: false }]);
    // The account is "used" only when the device confirms it, not when it is chosen.
    expect(t.store.getAssignments("m1")).toEqual([]);
  });

  it("picks the account most devices use when several are used by others", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    for (const d of ["m1", "m2", "m3"]) t.device(d);
    t.using("m1", "claude", "claude:a@x.com");
    t.using("m2", "claude", "claude:b@x.com");
    t.using("m3", "claude", "claude:b@x.com");
    t.device("m4");
    expect(accountOf(t.assigner.assign("m4", OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("assigns per tool: a Claude device account never answers a Codex request", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("codex:c@x.com", { provider: "codex" });
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", OWNER, "codex"))).toBe("codex:c@x.com");
  });
});

describe("skip rules", () => {
  it("skips disabled, needs_login, exhausted and other owners' accounts", () => {
    const t = setup();
    t.add("claude:disabled@x.com");
    t.add("claude:login@x.com");
    t.add("claude:tired@x.com");
    t.add("claude:theirs@x.com", { owner: OTHER });
    t.add("claude:ok@x.com");
    t.store.setEnabled("claude:disabled@x.com", false, "owner");
    t.store.setState("claude:login@x.com", "needs_login");
    t.store.setExhausted("claude:tired@x.com", NOW + HOUR);
    t.device("m1");
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:ok@x.com");
  });

  it("does not stay on a current account that became exhausted, disabled or needs_login", () => {
    for (const break_ of [
      (t: ReturnType<typeof setup>) => t.store.setExhausted("claude:a@x.com", NOW + HOUR),
      (t: ReturnType<typeof setup>) => t.store.setEnabled("claude:a@x.com", false, "owner"),
      (t: ReturnType<typeof setup>) => t.store.setState("claude:a@x.com", "needs_login"),
    ]) {
      const t = setup();
      t.add("claude:a@x.com");
      t.add("claude:b@x.com");
      t.device("m1");
      t.using("m1", "claude", "claude:a@x.com");
      break_(t);
      expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com");
    }
  });

  it("counts an account as exhausted only until its reset time", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.device("m1");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR);
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("none");
    t.advance(HOUR + 1);
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:a@x.com");
  });

  it("ignores the use of an account by a revoked device or a device of another owner", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("gone");
    t.device("stranger", OTHER);
    t.device("m1");
    t.using("gone", "claude", "claude:b@x.com");
    t.using("stranger", "claude", "claude:b@x.com");
    t.store.revokeDevice("gone", NOW);
    // Neither counts as "used by another device of the owner": the first account in order is taken.
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:a@x.com");
  });
});

describe("none available", () => {
  it("answers none with the earliest reset time and does not move the device", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + 3 * HOUR);
    t.store.setExhausted("claude:b@x.com", NOW + 2 * HOUR);
    const r = t.assigner.assign("m1", OWNER, "claude");
    expect(r).toEqual({ kind: "none", earliestResetAt: NOW + 2 * HOUR });
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:a@x.com" }]); // used, unchanged
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("does not flap: after resets the device stays on the account it moved to", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + 2 * HOUR);
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com"); // moved off the tired one
    t.advance(3 * HOUR); // a is usable again
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com"); // no switch back
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com");
  });

  it("answers none without a reset time when the owner has no account for the tool", () => {
    const t = setup();
    t.device("m1");
    expect(t.assigner.assign("m1", OWNER, "agy")).toEqual({ kind: "none", earliestResetAt: null });
  });

  it("ignores accounts that are disabled or need a login when it reports the earliest reset", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.store.setExhausted("claude:a@x.com", NOW + 5 * HOUR);
    t.store.setExhausted("claude:b@x.com", NOW + HOUR);
    t.store.setEnabled("claude:b@x.com", false, "owner");
    expect(t.assigner.assign("m1", OWNER, "claude")).toEqual({ kind: "none", earliestResetAt: NOW + 5 * HOUR });
  });
});

describe("move by email", () => {
  it("moves to an enabled account of the same owner and tool, case-insensitively", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const r = t.assigner.move("m1", OWNER, "claude", "B@X.com");
    expect(r).toMatchObject({ ok: true, account: { id: "claude:b@x.com" } });
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:b@x.com", manual: true }]);
  });

  it("rejects an unknown email, another owner's account and an account of another tool", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:theirs@x.com", { owner: OTHER });
    t.add("codex:c@x.com", { provider: "codex" });
    t.device("m1");
    expect(t.assigner.move("m1", OWNER, "claude", "nobody@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.assigner.move("m1", OWNER, "claude", "theirs@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.assigner.move("m1", OWNER, "claude", "c@x.com")).toEqual({ ok: false, reason: "account_not_found" });
    expect(t.store.getAssignments("m1")).toEqual([]);
  });

  it("rejects a disabled account and an account that needs a login", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.store.setEnabled("claude:a@x.com", false, "owner");
    t.store.setState("claude:b@x.com", "needs_login");
    expect(t.assigner.move("m1", OWNER, "claude", "a@x.com")).toEqual({ ok: false, reason: "account_disabled" });
    expect(t.assigner.move("m1", OWNER, "claude", "b@x.com")).toEqual({ ok: false, reason: "account_needs_login" });
  });

  it("lets the owner move onto an exhausted account: the provider's reply decides, not the record", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.device("m1");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR);
    expect(t.assigner.move("m1", OWNER, "claude", "a@x.com")).toMatchObject({ ok: true });
  });
});

describe("pending moves and delivery ids", () => {
  it("opens a move with a delivery id, keeps the id for the same account and issues a new one for another", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    const first = t.assigner.assign("m1", OWNER, "claude");
    const again = t.assigner.assign("m1", OWNER, "claude");
    expect(first.kind === "use" && first.deliveryId).toBeTruthy();
    expect(again.kind === "use" && again.deliveryId).toBe(first.kind === "use" ? first.deliveryId : "");
    const moved = t.assigner.move("m1", OWNER, "claude", "b@x.com");
    expect(moved.ok && moved.deliveryId).toBeTruthy();
    expect(moved.ok && moved.deliveryId).not.toBe(first.kind === "use" ? first.deliveryId : "");
  });

  it("opens no move for the account the device already uses when nothing is pending", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const r = t.assigner.assign("m1", OWNER, "claude");
    expect(r.kind === "use" && r.deliveryId).toBeUndefined();
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("makes a move back to the recorded account its own delivery while another move is pending", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const toB = t.assigner.move("m1", OWNER, "claude", "b@x.com"); // the device may already have applied this
    const back = t.assigner.move("m1", OWNER, "claude", "a@x.com"); // back to what is recorded
    expect(back.ok && back.deliveryId).toBeTruthy();
    expect(back.ok && back.deliveryId).not.toBe(toB.ok ? toB.deliveryId : "");
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:a@x.com", deliveryId: back.ok ? back.deliveryId : "" }]);
  });

  it("an automatic choice that falls back to the recorded account is also a delivery while a move is pending", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.assigner.move("m1", OWNER, "claude", "b@x.com");
    t.store.setEnabled("claude:b@x.com", false, "owner"); // the pending target is gone; a is still usable
    const r = t.assigner.assign("m1", OWNER, "claude");
    expect(accountOf(r)).toBe("claude:a@x.com");
    expect(r.kind === "use" && r.deliveryId).toBeTruthy();
  });

  it("confirms a move only with its own delivery id: a stale id changes nothing", () => {
    const t = setup();
    for (const x of ["a", "b", "c"]) t.add(`claude:${x}@x.com`);
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const d1 = t.assigner.move("m1", OWNER, "claude", "b@x.com");
    t.assigner.move("m1", OWNER, "claude", "c@x.com");
    const d3 = t.assigner.move("m1", OWNER, "claude", "b@x.com"); // b again, with a new id
    const id1 = d1.ok ? d1.deliveryId! : "";
    const id3 = d3.ok ? d3.deliveryId! : "";
    expect(id3).not.toBe(id1);
    expect(t.store.confirmMove("m1", id1)).toBeNull(); // the first delivery of b is stale
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:a@x.com" }]);
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:b@x.com", deliveryId: id3 }]);
    expect(t.store.confirmMove("m1", id3)).toMatchObject({ accountId: "claude:b@x.com" });
    expect(t.store.getAssignments("m1")).toMatchObject([{ accountId: "claude:b@x.com" }]);
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("answers with the pending target while it is still usable, and chooses again when it is not", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR); // the device must leave a
    const first = t.assigner.assign("m1", OWNER, "claude");
    expect(accountOf(first)).toBe("claude:b@x.com");
    expect(accountOf(t.assigner.assign("m1", OWNER, "claude"))).toBe("claude:b@x.com");
    t.store.setEnabled("claude:b@x.com", false, "owner");
    expect(t.assigner.assign("m1", OWNER, "claude")).toMatchObject({ kind: "none" });
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("prefers an account other devices use, not one that is only pending for them", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.device("m2");
    t.using("m1", "claude", "claude:b@x.com"); // in use
    t.store.setPendingMove("m1", "claude", "claude:a@x.com", false, NOW); // a is only waiting for m1
    expect(accountOf(t.assigner.assign("m2", OWNER, "claude"))).toBe("claude:b@x.com");
  });
});

describe("a repeated choice keeps its delivery", () => {
  it("a repeated assign while a move to y is pending returns the same delivery id, and that id still confirms it", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR); // the device has to leave a
    const first = t.assigner.assign("m1", OWNER, "claude");
    const second = t.assigner.assign("m1", OWNER, "claude");
    const third = t.assigner.assign("m1", OWNER, "claude");
    const d1 = first.kind === "use" ? first.deliveryId : undefined;
    expect(d1).toBeTruthy();
    expect(second.kind === "use" && second.deliveryId).toBe(d1);
    expect(third.kind === "use" && third.deliveryId).toBe(d1);
    expect(t.store.confirmMove("m1", d1!)).toMatchObject({ accountId: "claude:b@x.com" });
    expect(t.store.getPendingMoves("m1")).toEqual([]);
  });

  it("a repeated manual move to the same account keeps its delivery id", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    const one = t.assigner.move("m1", OWNER, "claude", "b@x.com");
    const two = t.assigner.move("m1", OWNER, "claude", "b@x.com");
    expect(one.ok && two.ok && two.deliveryId).toBe(one.ok ? one.deliveryId : "x");
  });

  it("a manual move to the account an automatic move already targets is a new delivery", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.add("claude:b@x.com");
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR);
    const auto = t.assigner.assign("m1", OWNER, "claude"); // automatic, to b
    const manual = t.assigner.move("m1", OWNER, "claude", "b@x.com"); // the owner now asks for b by hand
    const autoId = auto.kind === "use" ? auto.deliveryId : "";
    expect(manual.ok && manual.deliveryId).toBeTruthy();
    expect(manual.ok && manual.deliveryId).not.toBe(autoId);
    expect(t.store.getPendingMoves("m1")).toMatchObject([{ accountId: "claude:b@x.com", manual: true }]);
    expect(t.store.confirmMove("m1", autoId!)).toBeNull(); // the automatic delivery is replaced
  });

  it("a choice that really changes gets a new delivery id", () => {
    const t = setup();
    for (const x of ["a", "b", "c"]) t.add(`claude:${x}@x.com`);
    t.device("m1");
    t.using("m1", "claude", "claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR);
    const toB = t.assigner.assign("m1", OWNER, "claude");
    t.store.setExhausted("claude:b@x.com", NOW + HOUR); // the pending target ran out too
    const toC = t.assigner.assign("m1", OWNER, "claude");
    expect(toB.kind === "use" && toB.account.id).toBe("claude:b@x.com");
    expect(toC.kind === "use" && toC.account.id).toBe("claude:c@x.com");
    expect(toC.kind === "use" && toC.deliveryId).not.toBe(toB.kind === "use" ? toB.deliveryId : "");
  });
});

describe("quota observed time", () => {
  it("keeps the latest observed time and records it with the state", () => {
    const t = setup();
    t.add("claude:a@x.com");
    t.store.setExhausted("claude:a@x.com", NOW + HOUR, NOW);
    expect(t.store.getAccount("claude:a@x.com")).toMatchObject({ exhaustedUntilMs: NOW + HOUR, quotaObservedAtMs: NOW });
  });
});
