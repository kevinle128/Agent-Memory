/** Which paths a text of the search may name: one inside a project or a route may pass, one of a machine may not. */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as names from "./names.js";

const table = JSON.parse(readFileSync(new URL("./__fixtures__/private-paths.json", import.meta.url), "utf8")) as {
  machine: string[];
  lostImport: string[];
  lostGlob: string[];
  lostAlias: string[];
  unclear: string[];
  out: string[];
};
const whys = (text: string) => [...new Set(names.privatePaths(text).map((p) => p.why))];

describe("a path in a text of the search", () => {
  it.each(table.machine)("of a machine is named: %s", (text) => {
    expect(names.internalNames(text)).not.toEqual([]);
    expect(whys(text)).toContain("machine");
  });

  // The text is the same as that of a path that climbs to a home folder, so the import is given up.
  it.each(table.lostImport)("that imports from a folder named users or home, straight above, is named too: %s", (text) => {
    expect(whys(text)).toEqual(["machine"]);
  });

  // The same marks make a path of a machine bold or a line of a diff, so these two globs are given up.
  it.each(table.lostGlob)("that is a glob from any folder to a folder named users or home is named too: %s", (text) => {
    expect(whys(text)).toEqual(["machine"]);
  });

  // "@" before a root path names a file of a machine in a prompt. An import alias with such a first folder reads the same.
  it.each(table.lostAlias)("that is an import alias with the name of a root folder is named too: %s", (text) => {
    expect(whys(text)).toEqual(["machine"]);
  });

  it.each(table.unclear)("that cannot be told from a machine path is named: %s", (text) => {
    expect(names.internalNames(text)).not.toEqual([]);
    expect(whys(text)).toEqual(["unclear"]);
  });

  it.each(table.out)("inside a project, a route or no path at all passes: %s", (text) => {
    expect(names.internalNames(text)).toEqual([]);
    expect(whys(text)).toEqual([]);
  });

  it("is named where it stands among the other private words", () => {
    expect(names.internalNames("ask a.b@c.io about /etc/hosts and ZZ-42 at 10.0.0.1")).toEqual(["a.b@c.io", "/etc/", "ZZ-42", "10.0.0.1"]);
  });

  it("of a web address counts as the address, not as a second path", () => {
    expect(names.internalNames("see https://build.example.test/run/logs now")).toEqual(["https://"]);
  });
});

describe("the time of the check", () => {
  // A model answer has no limit of length, and the check runs on the thread of the server.
  it.each([
    ["\\", 10_000],
    ["a-", 10_000],
    ["a.", 10_000],
    ["/a", 10_000],
    ["%25", 10_000],
    ["\\n/", 10_000],
    // A path of a machine and a slash path beside it, many times. Square time shows only in a longer text here.
    ["~/ /a/b ", 80_000],
  ] as const)("grows with the length of the text, not with its square: %j", (unit, length) => {
    const time = (chars: number) => {
      const text = unit.repeat(Math.ceil(chars / unit.length));
      return Math.min(
        ...[1, 2, 3].map(() => {
          const start = performance.now();
          names.internalNames(text);
          return performance.now() - start;
        }),
      );
    };
    // For eight times the text, linear time is about eight times as long and square time about sixty times.
    const short = Math.max(time(length), 2);
    expect(time(8 * length)).toBeLessThan(20 * short);
  }, 60_000);
});
