import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildConfig } from "../config.js";

describe("a config file that still has the removed langfuse block", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("loads, and the block is not part of the config", () => {
    dir = mkdtempSync(path.join(tmpdir(), "proxy-config-"));
    const file = path.join(dir, "config.yaml");
    writeFileSync(file, [
      "server:",
      "  port: 8099",
      "langfuse:",
      "  enabled: true",
      "  host: http://langfuse.invalid",
      "  publicKey: pk-dummy",
      "  secretKey: sk-dummy",
      "",
    ].join("\n"));

    const config = buildConfig({ configFile: file });

    expect(config.server.port).toBe(8099);
    expect(config).not.toHaveProperty("langfuse");
  });
});
