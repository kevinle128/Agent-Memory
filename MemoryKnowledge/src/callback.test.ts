import { afterEach, expect, test, vi } from "vitest";
import { callbackTMC } from "./callback.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const payload = {
  knowledge_id: "wiki-1",
  type: "wiki" as const,
  status: "ready" as const,
  summary: "s",
  sync_error: null,
  timestamp: "2026-12-11T00:00:00Z",
};

test("callback carries the service key as a Bearer token", async () => {
  vi.stubEnv("KNOWLEDGE_SERVICE_KEY", "ks-key-not-real");
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await callbackTMC(payload, { tmcCallbackUrl: "http://panel.test/" });
  const init = fetchMock.mock.calls[0]![1] as unknown as { headers: Record<string, string> };
  expect(init.headers.Authorization).toBe("Bearer ks-key-not-real");
});

test("callback sends no Authorization header when no service key is set", async () => {
  vi.stubEnv("KNOWLEDGE_SERVICE_KEY", "");
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await callbackTMC(payload, { tmcCallbackUrl: "http://panel.test" });
  const init = fetchMock.mock.calls[0]![1] as unknown as { headers: Record<string, string> };
  expect(init.headers.Authorization).toBeUndefined();
});
