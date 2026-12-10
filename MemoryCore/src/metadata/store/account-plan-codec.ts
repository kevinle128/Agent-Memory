import type { SubscriptionAccountPlan } from "../types.js";

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Reads a stored plan. A value of an unknown shape or with no field gives null. */
export function parseStoredPlan(value: unknown): SubscriptionAccountPlan | null {
  if (!value || typeof value !== "object") return null;
  const stored = value as Partial<Record<keyof SubscriptionAccountPlan, unknown>>;
  const plan = { type: text(stored.type), rate_limit_tier: text(stored.rate_limit_tier) };
  return plan.type || plan.rate_limit_tier ? plan : null;
}
