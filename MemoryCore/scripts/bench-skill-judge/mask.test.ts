import { describe, expect, it } from "vitest";
import { maskSecrets } from "./mask.js";

// Built at run time, so that no text of a key form is in a file.
const hex = ["9f8e7d6c", "5b4a3928"].join("");
const base = ["Zq8vN3kP", "7wR2abcd", "EF01"].join("");

describe("masks of a value after a name of a secret", () => {
  it.each(["passphrase=ab1", "DB_PASS=x9z", "auth: k3y4", "SERVICE_CREDENTIAL='q7'", "my_token = a1b", "access_key: zz9zz", "STRIPE_KEY=ab9", "export ADMIN_PASS=q1"])("masks even a short value: %s", (text) => {
    expect(maskSecrets(text)).toContain("[redacted]");
  });

  it("leaves types, literals, counts and authors of code", () => {
    const text = "passphrase: string; credential: null, auth: true, maxTokens: 4096, credential = undefined, author: someone";
    expect(maskSecrets(text)).toBe(text);
  });
});

describe("masks of long values on a line that names a secret", () => {
  it("masks them, and leaves them on other lines", () => {
    const text = [`salt key ${hex}`, `the token is ${base}==`, `commit ${hex}`, "tokens used: 1234567890123456789"].join("\n");
    expect(maskSecrets(text)).toBe(["salt key [redacted]", "the token is [redacted]", `commit ${hex}`, "tokens used: 1234567890123456789"].join("\n"));
  });
});

describe("text that holds JSON escapes", () => {
  it.each(["password:\nabcdef12", "token =\r\nabcdef12 and passphrase=\tq1w2e3", "secret: abcdef12\nnext line"])("leaves no raw line break and no broken escape where a mask meets an escape: %j", (command) => {
    const out = maskSecrets(JSON.stringify({ command }));
    expect(out).not.toMatch(/[\u0000-\u001f]|\\(?!["\\/bfnrtu])/);
    expect(out).not.toContain("abcdef12");
  });

  it("masks what follows an escape, and leaves each escape whole", () => {
    const json = JSON.stringify({ command: `run\nDB_PASS=x9z\nkey ${base}\n${"a1".repeat(30)}\r\u001b[31m` });
    const out = maskSecrets(json);
    expect(out).not.toMatch(/x9z|a1a1a1|Zq8vN3kP/);
    expect((JSON.parse(out) as { command: string }).command.split("\n")).toHaveLength(4);
  });
});

describe("what the masks of an own window keep", () => {
  it("leaves names, hosts, addresses, numbers and paths", () => {
    const text = "some.one@corp.example ran https://git.example/zedowner/zedrepo on 10.0.0.1 from /home/zedoe/x, call 0987654321";
    expect(maskSecrets(text)).toBe(text);
  });
});
