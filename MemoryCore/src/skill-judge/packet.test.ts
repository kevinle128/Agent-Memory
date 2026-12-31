import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { packet } from "./packet.js";
import { ACTIVE_PROMPT } from "./prompt.js";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const names = readdirSync(fixtures).filter((f) => f.endsWith(".input.json")).map((f) => f.slice(0, -".input.json".length));
const read = (name: string, file: string) => readFileSync(`${fixtures}${name}.${file}`, "utf8");

describe("the packet of a use", () => {
  it.each(names)("has the stored bytes for %s", (name) => {
    const { id, ...use } = JSON.parse(read(name, "input.json"));
    const { text, meta } = packet(use);
    expect(text).toBe(read(name, "packet.txt"));
    expect(`${JSON.stringify({ id, ...meta }, null, 2)}\n`).toBe(read(name, "packet.meta.json"));
  });

  it("has the fixtures of all cases", () => {
    expect(names).toHaveLength(10);
  });

  it("refuses a use whose load has no history line", () => {
    const { id: _, ...use } = JSON.parse(read("short-task.release-notes", "input.json"));
    expect(() => packet({ ...use, load: "s99.0" })).toThrow("the load of a skill has no history line");
  });
});

describe("the active prompt", () => {
  it("is version 3.3, named by the sha256 of its text and of the form of the packet", () => {
    expect(ACTIVE_PROMPT.version).toBe("c50234a9b32b");
    expect(readFileSync(ACTIVE_PROMPT.file, "utf8")).toContain("broken");
  });
});
