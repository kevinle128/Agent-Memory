import { describe, expect, it } from "vitest";
import { buildLoginBlob, type PoolLoginSource } from "./login-blob.js";

const NOW = 1_800_000_000_000;

const jwt = (payload: Record<string, unknown>): string =>
  `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
const claimsOf = (token: string): Record<string, any> => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));

const claudeSource = (plan: PoolLoginSource["plan"]): PoolLoginSource => ({
  tool: "claude", accessToken: "at", expiresAtMs: NOW, providerAccountId: "p", projectId: null, email: "a@x.com", plan,
});
const oauthOf = (src: PoolLoginSource): Record<string, unknown> => (buildLoginBlob(src, NOW) as any).claudeAiOauth;

describe("the Claude login blob", () => {
  it("names the plan and the rate limit tier and holds the scopes of a real Claude Code login", () => {
    const oauth = oauthOf(claudeSource({ type: "claude_max", rate_limit_tier: "default_claude_max_20x" }));
    expect(oauth).toMatchObject({
      accessToken: "at", refreshToken: "", expiresAt: NOW, subscriptionType: "max", rateLimitTier: "default_claude_max_20x",
    });
    expect(oauth.scopes).toEqual(expect.arrayContaining([
      "user:inference", "user:profile", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload",
    ]));
  });

  it.each([
    ["claude_pro", "pro"], ["claude_team", "team"], ["claude_enterprise", "enterprise"], ["claude_max", "max"],
  ])("maps %s to %s", (type, expected) => {
    expect(oauthOf(claudeSource({ type, rate_limit_tier: null })).subscriptionType).toBe(expected);
  });

  it("leaves the plan fields out when the plan is unknown, instead of inventing them", () => {
    for (const plan of [null, { type: null, rate_limit_tier: null }, { type: "claude_free", rate_limit_tier: null }]) {
      const oauth = oauthOf(claudeSource(plan));
      expect(oauth).not.toHaveProperty("subscriptionType");
      expect(oauth).not.toHaveProperty("rateLimitTier");
      expect(oauth.refreshToken).toBe("");
    }
  });

  it("names the tier alone when only the tier is known", () => {
    const oauth = oauthOf(claudeSource({ type: null, rate_limit_tier: "default_claude_max_5x" }));
    expect(oauth).toMatchObject({ rateLimitTier: "default_claude_max_5x" });
    expect(oauth).not.toHaveProperty("subscriptionType");
  });
});

describe("the Codex login blob", () => {
  const source = (accessToken: string, providerAccountId: string): PoolLoginSource => ({
    tool: "codex", accessToken, expiresAtMs: NOW, providerAccountId, projectId: null, email: "a@x.com", plan: null,
  });

  it("keeps the plan and user claims of the access token", () => {
    const auth = { chatgpt_plan_type: "pro", chatgpt_user_id: "u-1", chatgpt_account_id: "acc-token" };
    const blob = buildLoginBlob(source(jwt({ exp: 2_000_000_000, "https://api.openai.com/auth": auth }), "acc-row"), NOW) as any;
    expect(claimsOf(blob.tokens.id_token)["https://api.openai.com/auth"]).toEqual(auth);
    expect(blob.tokens).toMatchObject({ refresh_token: "", account_id: "acc-row" });
  });

  it("fills the workspace from the pool account id only when the token has none, and never invents a plan", () => {
    const blob = buildLoginBlob(source(jwt({ exp: 2_000_000_000 }), "acc-row"), NOW) as any;
    expect(claimsOf(blob.tokens.id_token)["https://api.openai.com/auth"]).toEqual({ chatgpt_account_id: "acc-row" });
  });
});

describe("the Antigravity login blob", () => {
  const source = (plan: PoolLoginSource["plan"]): PoolLoginSource => ({
    tool: "agy", accessToken: "ya29.x", expiresAtMs: NOW + 3_600_000, providerAccountId: "a@x.com", projectId: "proj-1", email: "a@x.com", plan,
  });

  it("never carries a user tier, whether or not the plan has a type", () => {
    const withType = buildLoginBlob(source({ type: "g1-ultra-tier", rate_limit_tier: null }), NOW);
    expect(withType).toMatchObject({ auth_method: "consumer", id_token_email: "a@x.com", project: "proj-1" });
    expect(withType).not.toHaveProperty("user_tier");
    const none = buildLoginBlob(source(null), NOW);
    expect(none).not.toHaveProperty("user_tier");
    expect((none as any).token.refresh_token).toBe("");
  });
});
