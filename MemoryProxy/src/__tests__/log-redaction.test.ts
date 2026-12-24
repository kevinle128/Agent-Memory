/** Proxy logs hold no key or token, and no part of one. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inspectAndRecord } from "../identity.js";
import { MetadataClient } from "../meta/client.js";
import { initLogger } from "../report/log.js";
import { redactLogAttrs, redactLogText } from "../report/redact-log-text.js";
import { checkAclOrDeny, type TdaiClient } from "../tdai/client.js";

// The characters do not occur in ids, times or fixed log text.
const LONG = "Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp";
const SHORT = "Qv7zWm2X";
const TINY = "~^|";

/** No part of 4 or more characters of the value is in the text (the whole value when it is shorter). */
function expectAbsent(text: string, value: string): void {
  if (value.length < 4) {
    expect(text).not.toContain(value);
    return;
  }
  for (let i = 0; i + 4 <= value.length; i++) expect(text).not.toContain(value.slice(i, i + 4));
}

initLogger({ level: "info", backend: "console", filePath: "" } as never);
let out: string[];

beforeEach(() => {
  out = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(" ")); });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  }
});
afterEach(() => vi.restoreAllMocks());

describe.each([LONG, SHORT, TINY])("a key or token of %s", (secret) => {
  it("is not logged when a metadata request fails", async () => {
    const client = new MetadataClient(
      { endpoint: "http://core.test", serviceToken: "svc", timeoutMs: 1000 },
      "default",
      secret,
      async () => new Response("no", { status: 401 }),
    );
    await expect(client.listTeams("usr-1")).rejects.toThrow("HTTP 401");
    expect(out.join("\n")).toContain("/v3/meta/team/list");
    expectAbsent(out.join("\n"), secret);
  });

  it("is not in the error thrown when a metadata request fails", async () => {
    const client = new MetadataClient(
      { endpoint: "http://core.test", serviceToken: "svc", timeoutMs: 1000 },
      "default",
      "uk",
      async () => new Response(`{"error":"Incorrect API key provided","detail":"Bearer ${secret}","token":"${secret}"}`, { status: 401 }),
    );
    const err = await client.listTeams("usr-1").then(() => null, (e: Error) => e);
    expect(err?.message).toContain("HTTP 401");
    expect(err?.message).toContain("Incorrect API key provided");
    expectAbsent(err?.message ?? "", secret);
  });

  it("is not in nested metadata attributes", () => {
    const cyclic: Record<string, unknown> = { note: `Bearer ${secret}` };
    cyclic.self = cyclic;
    const shared = { url: `https://bot:${secret}@git.example.com/r.git` };
    const attrs = redactLogAttrs({
      stage: "upstream",
      count: 3,
      body_metadata: { user_id: "usr-1", deep: { header: `Bearer ${secret}` } },
      route: ["route-a", `Bearer ${secret}`],
      list: [[`Basic ${secret}`], shared, shared],
      cyclic,
    });
    expect(attrs.stage).toBe("upstream");
    expect(attrs.count).toBe(3);
    expect(attrs.body_metadata.user_id).toBe("usr-1");
    expect(attrs.route[0]).toBe("route-a");
    expect(attrs.list[2]).toEqual({ url: "https://git.example.com/r.git" });
    expect((attrs.cyclic as Record<string, unknown>).self).toBe("[circular]");
    expectAbsent(JSON.stringify(attrs), secret);
  });

  it("is not in the login of an FTP address", () => {
    const text = redactLogText(`fetch failed: ftp://bot:${secret}@files.example.com/r`);
    expect(text).toBe("fetch failed: ftp://files.example.com/r");
  });

  it("is not logged when the access check fails", async () => {
    const client = { checkAcl: async () => { throw new Error("core down"); } } as unknown as TdaiClient;
    const result = await checkAclOrDeny(client, { user_key: secret, asset_id: "asset-1", action: "read" } as never);
    expect(result.allowed).toBe(false);
    expect(out.join("\n")).toContain("asset-1");
    expectAbsent(out.join("\n"), secret);
  });

  it("is not logged when a request with a user token is inspected", () => {
    inspectAndRecord("POST", "/v1/messages", { "x-tdai-user-token": secret }, { messages: [] });
    expect(out.join("\n")).toContain("proxyToken=set");
    expectAbsent(out.join("\n"), secret);
  });
});
