import type { SubscriptionAccountPlan } from "../types.js";

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Reads a stored plan. A value of an unknown shape or with no field gives null. */
export function parseStoredPlan(value: unknown): SubscriptionAccountPlan | null {
  if (!value || typeof value !== "object") return null;
  const stored = value as Partial<Record<keyof SubscriptionAccountPlan, unknown>>;
  const plan = { type: text(stored.type), rate_limit_tier: text(stored.rate_limit_tier) };
  return plan.type || plan.rate_limit_tier ? plan : null;
}

/** Auto-built labels of earlier builds: Claude and Codex "<email> <plan>", Antigravity "<email> (<plan label>)". */
const SPACE_PLAN_LABEL = /^(\S+@\S+) ([^\s()]+)$/;
const PAREN_PLAN_LABEL = /^(\S+@\S+) \(([^()]+)\)$/;

/**
 * Splits an auto-built label of an earlier build into the e-mail and the plan suffix.
 * Null when the label is not in that form, for example a label that is the e-mail only.
 */
export function splitAutoLabel(provider: string, label: string): { email: string; plan: string } | null {
  const match = (provider === "antigravity" ? PAREN_PLAN_LABEL : SPACE_PLAN_LABEL).exec(label.trim());
  return match ? { email: match[1]!, plan: match[2]!.trim() } : null;
}

export interface LabelMigrationRow {
  account_id: string;
  group_id: string;
  provider: string;
  display_name: string;
  account_label: string;
  /** Plan stored for the row, already parsed. Null when none. */
  plan: SubscriptionAccountPlan | null;
}

export interface LabelMigrationChange {
  account_id: string;
  account_label: string;
  /** Set only when the name changes. */
  display_name?: string;
  /** Set only when the row has no plan yet. */
  plan?: SubscriptionAccountPlan;
}

/**
 * Rows that still carry a plan suffix in the label, with the change for each (idempotent: a changed
 * row no longer matches). The label loses the suffix. The name loses it only when it equals the
 * auto-built label, so a name that an admin typed stays. A name that would equal the name of another
 * account of the same group also stays, because names are unique inside a group. A Claude or Codex
 * row without a plan gets the removed suffix as its plan. An Antigravity row does not: its suffix is a
 * display label, while its stored plan is the raw tier id that Devices receive, so the next usage
 * check writes that value.
 */
export function planLabelMigration(rows: readonly LabelMigrationRow[]): LabelMigrationChange[] {
  const taken = new Set(rows.map((row) => `${row.group_id}\0${row.display_name}`));
  const changes: LabelMigrationChange[] = [];
  for (const row of rows) {
    const split = splitAutoLabel(row.provider, row.account_label);
    if (!split) continue;
    const change: LabelMigrationChange = { account_id: row.account_id, account_label: split.email };
    if (row.display_name === row.account_label && !taken.has(`${row.group_id}\0${split.email}`)) {
      change.display_name = split.email;
      taken.delete(`${row.group_id}\0${row.display_name}`);
      taken.add(`${row.group_id}\0${split.email}`);
    }
    if (!row.plan && row.provider !== "antigravity") change.plan = { type: split.plan, rate_limit_tier: null };
    changes.push(change);
  }
  return changes;
}
