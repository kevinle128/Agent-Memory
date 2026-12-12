/**
 * Contract tests for the subscription account methods of IMetadataStore.
 * The same cases run on SQLite and on MongoDB.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { IMetadataStore } from "./interface.js";
import {
  SubscriptionAccountWriteConflictError,
  type SubscriptionAccountUsage,
  type SubscriptionResetCredits,
  type UpsertSubscriptionAccountInput,
} from "../types.js";

let groupSeq = 0;

async function createPoolGroup(store: IMetadataStore, agents: string[]): Promise<string> {
  groupSeq += 1;
  const group = await store.createInstanceUpstreamGroup({
    group_type: "custom",
    name: `pool-${groupSeq}`,
    agents,
    mode: "subscription_pool",
    // A pool group needs a team. The store does not check that the team exists.
    team_id: "team-pool-test",
  });
  return group.group_id;
}

function accountInput(
  groupId: string,
  over: Partial<UpsertSubscriptionAccountInput> = {},
): UpsertSubscriptionAccountInput {
  return {
    group_id: groupId,
    provider: "claude",
    provider_account_id: "provider-acct-1",
    display_name: "Max 1",
    account_label: "one@example.test (max_20x)",
    access_token: "access-token-1",
    refresh_token: "refresh-token-1",
    token_expires_at: 1_900_000_000_000,
    ...over,
  };
}

async function expectConflict(
  action: () => unknown,
  reason: SubscriptionAccountWriteConflictError["reason"],
): Promise<void> {
  let caught: unknown;
  try {
    await action();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(SubscriptionAccountWriteConflictError);
  expect((caught as SubscriptionAccountWriteConflictError).reason).toBe(reason);
}

export function runSubscriptionAccountContract(
  name: string,
  makeStore: () => Promise<IMetadataStore>,
  teardown: (store: IMetadataStore) => Promise<void>,
): void {
  describe(`subscription accounts: ${name}`, () => {
    let store: IMetadataStore;
    let groupId: string;

    beforeEach(async () => {
      store = await makeStore();
      await store.init();
      groupId = await createPoolGroup(store, ["claude-code"]);
    });

    afterEach(async () => {
      await teardown(store);
    });

    it("creates an account with default state and lists it by group", async () => {
      const { account, created } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(created).toBe(true);
      expect(account.account_id).toMatch(/^sacc-/);
      expect(account).toMatchObject({
        group_id: groupId,
        provider: "claude",
        display_name: "Max 1",
        account_label: "one@example.test (max_20x)",
        enabled: true,
        status: "active",
        access_token: "access-token-1",
        refresh_token: "refresh-token-1",
        token_expires_at: 1_900_000_000_000,
        provider_account_id: "provider-acct-1",
        usage: { windows: [] },
        reset_credits: null,
        usage_updated_at: null,
        exhausted_until: null,
        usage_fail_count: 0,
        refresh_fail_count: 0,
        last_error: null,
        version: 1,
      });

      expect(await store.getSubscriptionAccount(account.account_id)).toEqual(account);
      expect(await store.listSubscriptionAccounts(groupId)).toEqual([account]);
      expect(await store.listSubscriptionAccounts()).toEqual([account]);
      expect(await store.getSubscriptionAccount("sacc-missing")).toBeNull();
    });

    it("replaces the tokens of the same provider account and keeps its name and state", async () => {
      const first = (await store.upsertSubscriptionAccountByProviderId(accountInput(groupId))).account;
      const usage: SubscriptionAccountUsage = {
        windows: [
          { name: "five_hour", used_pct: 40, resets_at: 1_800_000_000_000, observed_at: 1_700_000_000_000, source: "usage_api" },
        ],
      };
      await store.updateSubscriptionAccount(first.account_id, {
        enabled: false,
        status: "auth_error",
        usage,
        usage_updated_at: 1_700_000_000_000,
        refresh_fail_count: 2,
        last_error: "invalid_grant",
      });

      const result = await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, {
          display_name: "ignored name",
          account_label: "one@example.test (max_20x, renewed)",
          access_token: "access-token-2",
          refresh_token: "refresh-token-2",
          token_expires_at: 1_950_000_000_000,
        }),
      );

      expect(result.created).toBe(false);
      expect(result.account.account_id).toBe(first.account_id);
      expect(result.account).toMatchObject({
        display_name: "Max 1",
        account_label: "one@example.test (max_20x, renewed)",
        enabled: false,
        // New tokens end the auth error. The admin switch is still off.
        status: "disabled",
        access_token: "access-token-2",
        refresh_token: "refresh-token-2",
        token_expires_at: 1_950_000_000_000,
        usage,
        refresh_fail_count: 0,
        last_error: null,
        version: first.version + 2,
      });
      expect(await store.listSubscriptionAccounts(groupId)).toHaveLength(1);
    });

    it("moves an account out of auth_error to active when the account is enabled", async () => {
      const first = (await store.upsertSubscriptionAccountByProviderId(accountInput(groupId))).account;
      await store.updateSubscriptionAccount(first.account_id, { status: "auth_error" });
      const again = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(again.account.status).toBe("active");
    });

    it("keeps an exhausted account exhausted when its tokens are replaced", async () => {
      const first = (await store.upsertSubscriptionAccountByProviderId(accountInput(groupId))).account;
      await store.updateSubscriptionAccount(first.account_id, {
        status: "exhausted",
        exhausted_until: 1_800_000_000_000,
      });
      const again = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(again.account.status).toBe("exhausted");
      expect(again.account.exhausted_until).toBe(1_800_000_000_000);
    });

    it("stores plan_error on a disabled account when re-logged in with a non-Ultra plan and clears it to disabled once valid", async () => {
      const first = (await store.upsertSubscriptionAccountByProviderId(accountInput(groupId))).account;
      await store.updateSubscriptionAccount(first.account_id, { enabled: false, status: "disabled" });

      const invalid = await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { plan_error: "Ultra subscription required (Free)" }),
      );
      expect(invalid.account).toMatchObject({
        enabled: false,
        status: "plan_error",
        last_error: "Ultra subscription required (Free)",
      });

      const valid = await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { plan_error: null }),
      );
      expect(valid.account).toMatchObject({
        enabled: false,
        status: "disabled",
        last_error: null,
      });
    });

    it("rejects a new account whose display name is used in the group", async () => {
      await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      await expectConflict(
        () => store.upsertSubscriptionAccountByProviderId(
          accountInput(groupId, { provider_account_id: "provider-acct-2" }),
        ),
        "name_duplicate",
      );
      expect(await store.listSubscriptionAccounts(groupId)).toHaveLength(1);
    });

    it("rejects an account for a group that does not exist", async () => {
      await expectConflict(
        () => store.upsertSubscriptionAccountByProviderId(accountInput("grp-missing")),
        "group_not_found",
      );
    });

    it("allows the same provider account and name in two groups", async () => {
      const otherGroup = await createPoolGroup(store, ["codex"]);
      const a = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      const b = await store.upsertSubscriptionAccountByProviderId(accountInput(otherGroup));
      expect(a.created).toBe(true);
      expect(b.created).toBe(true);
      expect(a.account.account_id).not.toBe(b.account.account_id);
      expect(await store.listSubscriptionAccounts(otherGroup)).toEqual([b.account]);
    });

    it("applies a patch, stores per-model windows and clears nullable fields with null", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      const usage: SubscriptionAccountUsage = {
        windows: [
          { name: "five_hour", used_pct: 12.5, resets_at: 1_800_000_000_000, observed_at: 1_700_000_000_000, source: "header" },
          { name: "seven_day", used_pct: 80, resets_at: 1_800_500_000_000, observed_at: 1_700_000_000_000, source: "usage_api" },
          { name: "seven_day_opus", model_scope: "opus", used_pct: 100, resets_at: null, observed_at: 1_700_000_000_000, source: "rate_limit_429" },
        ],
      };

      const updated = await store.updateSubscriptionAccount(account.account_id, {
        display_name: "Max 1 renamed",
        enabled: false,
        status: "exhausted",
        usage,
        usage_updated_at: 1_700_000_000_000,
        exhausted_until: 1_800_000_000_000,
        usage_fail_count: 3,
        last_error: "usage check failed",
      });
      expect(updated).toMatchObject({
        display_name: "Max 1 renamed",
        enabled: false,
        status: "exhausted",
        usage,
        usage_updated_at: 1_700_000_000_000,
        exhausted_until: 1_800_000_000_000,
        usage_fail_count: 3,
        last_error: "usage check failed",
        // Fields that the patch does not name keep their value.
        access_token: "access-token-1",
        refresh_token: "refresh-token-1",
        version: account.version + 1,
      });
      expect(await store.getSubscriptionAccount(account.account_id)).toEqual(updated);

      const cleared = await store.updateSubscriptionAccount(account.account_id, {
        exhausted_until: null,
        last_error: null,
        token_expires_at: null,
      });
      expect(cleared.exhausted_until).toBeNull();
      expect(cleared.last_error).toBeNull();
      expect(cleared.token_expires_at).toBeNull();
      expect(cleared.usage).toEqual(usage);
      expect(cleared.version).toBe(updated.version + 1);
    });

    it("stores, keeps and clears reset credits", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      const resetCredits: SubscriptionResetCredits = {
        available: 1,
        usable_now: 1,
        note: null,
        observed_at: 1_700_000_000_000,
        credits: [{
          id: "grant-1",
          label: "launch reset",
          remaining: 1,
          total: 1,
          expires_at: 1_800_000_000_000,
          usable_now: true,
          unavailable_reason: null,
        }],
      };
      const stored = await store.updateSubscriptionAccount(account.account_id, { reset_credits: resetCredits });
      expect(stored.reset_credits).toEqual(resetCredits);

      // A patch without the field, such as a usage report, keeps the credits.
      const kept = await store.updateSubscriptionAccount(account.account_id, { usage: { windows: [] } });
      expect(kept.reset_credits).toEqual(resetCredits);
      expect((await store.getSubscriptionAccount(account.account_id))?.reset_credits).toEqual(resetCredits);

      const cleared = await store.updateSubscriptionAccount(account.account_id, { reset_credits: null });
      expect(cleared.reset_credits).toBeNull();
    });

    it("stores the plan and keeps it through a patch without one", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(account.plan).toBeNull();
      const plan = { type: "claude_pro", rate_limit_tier: "default_claude_pro" };
      expect((await store.updateSubscriptionAccount(account.account_id, { plan })).plan).toEqual(plan);
      expect((await store.updateSubscriptionAccount(account.account_id, { usage: { windows: [] } })).plan).toEqual(plan);
      expect((await store.getSubscriptionAccount(account.account_id))?.plan).toEqual(plan);
    });

    it("throws version_mismatch when the expected version is stale", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      await store.updateSubscriptionAccount(account.account_id, { usage_fail_count: 1 }, account.version);
      await expectConflict(
        () => store.updateSubscriptionAccount(account.account_id, { usage_fail_count: 2 }, account.version),
        "version_mismatch",
      );
      const current = await store.getSubscriptionAccount(account.account_id);
      expect(current?.usage_fail_count).toBe(1);
      expect(current?.version).toBe(account.version + 1);
    });

    it("throws account_not_found when it updates an account that does not exist", async () => {
      await expectConflict(
        () => store.updateSubscriptionAccount("sacc-missing", { enabled: false }),
        "account_not_found",
      );
    });

    it("rejects a rename to a name that another account of the group uses", async () => {
      await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      const second = (await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { provider_account_id: "provider-acct-2", display_name: "Max 2" }),
      )).account;
      await expectConflict(
        () => store.updateSubscriptionAccount(second.account_id, { display_name: "Max 1" }),
        "name_duplicate",
      );
      // The same name on the same account is not a clash.
      const same = await store.updateSubscriptionAccount(second.account_id, { display_name: "Max 2" });
      expect(same.display_name).toBe("Max 2");
    });

    it("deletes one account and reports false for a missing account", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(await store.deleteSubscriptionAccount(account.account_id)).toBe(true);
      expect(await store.getSubscriptionAccount(account.account_id)).toBeNull();
      expect(await store.deleteSubscriptionAccount(account.account_id)).toBe(false);
    });

    it("deletes the accounts of a group when the group is deleted", async () => {
      const otherGroup = await createPoolGroup(store, ["codex"]);
      await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { provider_account_id: "provider-acct-2", display_name: "Max 2" }),
      );
      const kept = (await store.upsertSubscriptionAccountByProviderId(accountInput(otherGroup))).account;

      expect(await store.deleteInstanceUpstreamGroup({ group_id: groupId })).toBe(true);

      expect(await store.listSubscriptionAccounts(groupId)).toEqual([]);
      expect(await store.listSubscriptionAccounts()).toEqual([kept]);
    });

    it("uses 95 as the threshold of a new account when the input gives none", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(account.threshold_pct).toBe(95);
      expect((await store.getSubscriptionAccount(account.account_id))!.threshold_pct).toBe(95);
    });

    it("keeps the threshold of an account through a re-login and changes it through an update", async () => {
      const created = (await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { threshold_pct: 80 }),
      )).account;
      expect(created.threshold_pct).toBe(80);

      const relogin = await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { access_token: "access-token-2", threshold_pct: 60 }),
      );
      expect(relogin.created).toBe(false);
      expect(relogin.account).toMatchObject({ access_token: "access-token-2", threshold_pct: 80 });

      const updated = await store.updateSubscriptionAccount(created.account_id, { threshold_pct: 70 });
      expect(updated.threshold_pct).toBe(70);
      // A patch without the field keeps the value.
      const other = await store.updateSubscriptionAccount(created.account_id, { display_name: "Renamed" });
      expect(other.threshold_pct).toBe(70);
      expect((await store.listSubscriptionAccounts(groupId))[0]!.threshold_pct).toBe(70);
    });

    it("gives a new account a user limit of 100, keeps it through a re-login and changes it through an update", async () => {
      const { account } = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId));
      expect(account.user_limit_pct).toBe(100);

      const updated = await store.updateSubscriptionAccount(account.account_id, { user_limit_pct: 80 });
      expect(updated.user_limit_pct).toBe(80);
      const relogin = await store.upsertSubscriptionAccountByProviderId(accountInput(groupId, { access_token: "access-token-2" }));
      expect(relogin.account.user_limit_pct).toBe(80);
      // A patch without the field keeps the value, and the threshold stays apart from it.
      const other = await store.updateSubscriptionAccount(account.account_id, { threshold_pct: 70 });
      expect(other).toMatchObject({ user_limit_pct: 80, threshold_pct: 70 });
      expect((await store.listSubscriptionAccounts(groupId))[0]!.user_limit_pct).toBe(80);
    });

    it("has no owner by default, keeps the owner of a new account through a re-login, and changes it through an update", async () => {
      const shared = (await store.upsertSubscriptionAccountByProviderId(accountInput(groupId))).account;
      expect(shared.owner_user_id).toBeNull();

      const owned = (await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { provider_account_id: "provider-owned", display_name: "Owned", owner_user_id: "usr-owner" }),
      )).account;
      expect(owned.owner_user_id).toBe("usr-owner");

      // A new login never changes the owner, whatever the input says.
      const relogin = await store.upsertSubscriptionAccountByProviderId(
        accountInput(groupId, { provider_account_id: "provider-owned", display_name: "Owned", access_token: "access-token-2", owner_user_id: "usr-other" }),
      );
      expect(relogin.created).toBe(false);
      expect(relogin.account.owner_user_id).toBe("usr-owner");

      const other = await store.updateSubscriptionAccount(owned.account_id, { display_name: "Renamed" });
      expect(other.owner_user_id).toBe("usr-owner");
      const shared2 = await store.updateSubscriptionAccount(owned.account_id, { owner_user_id: null });
      expect(shared2.owner_user_id).toBeNull();
      const owned2 = await store.updateSubscriptionAccount(shared.account_id, { owner_user_id: "usr-owner" });
      expect(owned2.owner_user_id).toBe("usr-owner");
      expect((await store.getSubscriptionAccount(shared.account_id))!.owner_user_id).toBe("usr-owner");
    });
  });
}
