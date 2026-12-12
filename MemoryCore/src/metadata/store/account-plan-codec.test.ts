import { describe, expect, it } from "vitest";
import { planLabelMigration, splitAutoLabel, type LabelMigrationRow } from "./account-plan-codec.js";

const row = (over: Partial<LabelMigrationRow>): LabelMigrationRow => ({
  account_id: "a1", group_id: "g1", provider: "codex", display_name: "a@x.com plus", account_label: "a@x.com plus", plan: null, ...over,
});

describe("splitAutoLabel", () => {
  it("splits the label of Claude and Codex, and the label of Antigravity", () => {
    expect(splitAutoLabel("codex", "a@x.com plus")).toEqual({ email: "a@x.com", plan: "plus" });
    expect(splitAutoLabel("claude", "a@x.com claude_max")).toEqual({ email: "a@x.com", plan: "claude_max" });
    expect(splitAutoLabel("antigravity", "a@x.com (Ultra)")).toEqual({ email: "a@x.com", plan: "Ultra" });
  });

  it("gives null for an e-mail only label, a typed name and the other provider's form", () => {
    expect(splitAutoLabel("codex", "a@x.com")).toBeNull();
    expect(splitAutoLabel("codex", "Team Bot")).toBeNull();
    expect(splitAutoLabel("codex", "Team Bot plus")).toBeNull();
    expect(splitAutoLabel("codex", "a@x.com (Ultra)")).toBeNull();
    expect(splitAutoLabel("antigravity", "a@x.com ultra")).toBeNull();
  });
});

describe("planLabelMigration", () => {
  it("strips label and name, and fills the empty plan from the suffix", () => {
    expect(planLabelMigration([row({})])).toEqual([
      { account_id: "a1", account_label: "a@x.com", display_name: "a@x.com", plan: { type: "plus", rate_limit_tier: null } },
    ]);
  });

  it("does not fill the plan of an Antigravity row from its display label", () => {
    expect(planLabelMigration([row({ provider: "antigravity", display_name: "a@x.com (Ultra)", account_label: "a@x.com (Ultra)" })])).toEqual([
      { account_id: "a1", account_label: "a@x.com", display_name: "a@x.com" },
    ]);
  });

  it("keeps a stored plan and a typed name", () => {
    const plan = { type: "claude_max", rate_limit_tier: "default_claude_max_20x" };
    expect(planLabelMigration([row({ provider: "claude", display_name: "Team Bot", account_label: "a@x.com claude_max", plan })])).toEqual([
      { account_id: "a1", account_label: "a@x.com" },
    ]);
  });

  it("keeps a name that another account of the group already has, and ignores other groups", () => {
    const changes = planLabelMigration([
      row({ account_id: "a1" }),
      row({ account_id: "a2", display_name: "a@x.com team", account_label: "a@x.com team" }),
      row({ account_id: "a3", group_id: "g2" }),
      row({ account_id: "a4", display_name: "z@x.com", account_label: "z@x.com" }),
    ]);
    expect(changes.map((c) => [c.account_id, c.display_name])).toEqual([["a1", "a@x.com"], ["a2", undefined], ["a3", "a@x.com"]]);
  });

  it("changes nothing on a second run", () => {
    expect(planLabelMigration([row({ display_name: "a@x.com", account_label: "a@x.com", plan: { type: "plus", rate_limit_tier: null } })])).toEqual([]);
  });
});
