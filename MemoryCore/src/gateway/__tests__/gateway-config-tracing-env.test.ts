import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initOTelSDK, shutdownOTelSDK } from "../../core/report/otel-sdk-init.js";
import { loadGatewayConfig } from "../config.js";

describe("the removed LANGFUSE_* environment variables with OpenTelemetry off", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gateway-tracing-env-"));
    const file = path.join(dir, "gw.json");
    writeFileSync(file, JSON.stringify({ observability: { otel: { enabled: false } } }));
    vi.stubEnv("TDAI_GATEWAY_CONFIG", file);
    vi.stubEnv("TDAI_OTEL_ENABLED", "false");
    vi.stubEnv("LANGFUSE_ENABLED", "true");
    vi.stubEnv("LANGFUSE_HOST", "http://langfuse.invalid");
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-dummy");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-dummy");
  });

  afterEach(async () => {
    await shutdownOTelSDK();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("add nothing to the gateway config and do not start the SDK", async () => {
    expect(loadGatewayConfig().observability).not.toHaveProperty("langfuse");
    expect(await initOTelSDK({})).toBe(false);
  });
});
