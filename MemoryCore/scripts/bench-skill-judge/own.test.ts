import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildInventory } from "./inventory.js";
import { finalChecks, maskItems, measureCut, searchOwn, seededOrder, signalsOf, userClass, windowOf, type OwnOptions } from "./own.js";
import { buildPackets } from "./packet.js";
import { examples, temp } from "./test-support.js";
import { convertTranscript } from "./transcript.js";

const id = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const fixture = (n: number, folder = "-home-dev-app") => join(examples, "transcripts", folder, `${id(n)}.jsonl`);
const main = () => convertTranscript(readFileSync(fixture(1), "utf8"));
const REAL_GITLEAKS = "/opt/homebrew/bin/gitleaks";

/** A scanner that reports a finding for `SCANME` and fails for `SCANFAIL`, as the flags of the search ask for it. */
function fakeGitleaks() {
  const path = join(temp(), "gitleaks");
  writeFileSync(
    path,
    `#!${process.execPath}
const input = require("node:fs").readFileSync(0, "utf8");
if (!process.argv.includes("--redact=100")) process.exit(9);
if (input.includes("SCANFAIL")) process.exit(2);
process.stdout.write(JSON.stringify(input.includes("SCANME") ? [{ RuleID: "invented-rule", Secret: "REDACTED" }] : []));
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** The invented transcripts, with the text of the main session changed. */
function transcripts(change: (text: string) => string = (t) => t) {
  const dir = temp();
  cpSync(join(examples, "transcripts"), dir, { recursive: true });
  const file = join(dir, "-home-dev-app", `${id(1)}.jsonl`);
  writeFileSync(file, change(readFileSync(file, "utf8")));
  return dir;
}

const options = (more: Partial<OwnOptions> = {}): OwnOptions => ({
  transcripts: transcripts(),
  team: join(examples, "team"),
  out: temp(),
  excludeIds: [id(2)],
  excludeCwds: ["/home/dev/bench"],
  gitleaks: fakeGitleaks(),
  ...more,
});

const written = (out: string) => (existsSync(join(out, "windows")) ? readdirSync(join(out, "windows")).sort() : []);
const everything = (out: string) =>
  readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => readFileSync(join(f.parentPath, f.name), "utf8"))
    .join("\n");

describe("converter of a local transcript", () => {
  it("gives the items of the export form, without the text that the program added", () => {
    const { items, badLines } = main();
    expect(items.map((i) => (i.type === "tool_call" ? `tool:${i.name}:${i.status}` : `${i.type}:${i.text!.split("\n")[0]}`))).toEqual([
      "user_message:Add a changelog line for the new export button.",
      "tool:Skill:completed",
      "user_message:Base directory for this skill: /home/dev/skills/add-changelog-entry",
      "tool:Read:failed",
      "user_message:stop, wrong file",
      "assistant_message:Understood.",
      "user_message:[Request interrupted by user]",
      "user_message:Use the release notes instead.",
      "tool:advisor:completed",
      "assistant_message:Done: the line is in the release notes.",
    ]);
    expect(badLines).toBe(1);
    // A queued message is part of the turn that runs; a new prompt starts a turn.
    expect(items.map((i) => i.turn)).toEqual([1, 1, 1, 1, 1, 1, 1, 2, 2, 2]);
    expect(items[3]).toMatchObject({ error: "No such file or directory", args: { file_path: "/home/dev/app/CHANGES.md" }, call_id: "toolu_inv_02" });
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it("gives a window that the inventory reads unchanged", () => {
    const o = options();
    const report = searchOwn(o);
    expect(report.passed).toBe(1);
    const name = written(o.out)[0]!.replace(".jsonl", "");
    const tasks = temp();
    const lines = buildInventory(join(o.out, "windows"), tasks).counts;
    expect(lines.loads).toBe(1);
    // With a label that puts every history line into one task, the load is a candidate with the full skill text.
    const count = readFileSync(join(o.out, "windows", `${name}.jsonl`), "utf8").split("\n").filter(Boolean).length;
    const items = Array.from({ length: count }, (_, i) => `t${i + 1}`);
    writeFileSync(join(tasks, `${name}.tasks.json`), JSON.stringify({ items: count, tasks: [{ status: "done", items, skill_events: [] }] }));
    const { rows } = buildInventory(join(o.out, "windows"), tasks);
    expect(rows).toEqual([expect.objectContaining({ skill: "add-changelog-entry", how: "body", textFound: true })]);
  });
});

describe("sessions that are left out", () => {
  it("leaves out a seat, a folder of the benchmark, a team session and a copy of one, and counts each", () => {
    const report = searchOwn(options());
    expect(report.excluded).toEqual({ seatId: 1, benchmarkFolder: 1, teamSessionId: 1, teamToolCall: 1 });
    expect([report.files.read, report.kept, report.keptWithTeamSessionId, report.files.subagentNotRead, report.files.subagentOfLeftOut]).toEqual([5, 1, 0, 1, 1]);
  });

  it("counts a kept session that names a folder of the benchmark in a tool call", () => {
    const named = transcripts((t) => t.replace("/home/dev/app/CHANGES.md", "/home/dev/bench/notes.md"));
    expect(searchOwn(options({ transcripts: named })).keptNamingBenchmarkFolder).toBe(1);
    expect(searchOwn(options()).keptNamingBenchmarkFolder).toBe(0);
  });
});

const say = (type: string, text: string, n: number) => ({ id: `i${n}`, turn: 1, type, ts: new Date(Date.UTC(2030, 0, 1, 0, 0, n)).toISOString(), text });
const tool = (name: string, args: object, n: number) => ({ id: `i${n}`, turn: 1, type: "tool_call", ts: say("", "", n).ts, name, args, status: "completed", call_id: `c${n}` });
/** `requests` turns of one request and one answer each. */
const turns = (requests: number) => Array.from({ length: requests }, (_, i) => [say("user_message", `request ${i}`, i * 2), say("assistant_message", `answer ${i}`, i * 2 + 1)]).flat();

describe("window of a load", () => {
  it("runs from at most 3 requests before the load to at most 10 requests after it", () => {
    const items = turns(20) as never[];
    // The load is in the answer of request 6.
    expect(windowOf(items, 13)).toEqual({ start: 8, end: 34, requestsBefore: 3, requestsAfter: 10, wholeSession: false });
    expect(windowOf(items, 13, 5)).toEqual({ start: 8, end: 24, requestsBefore: 3, requestsAfter: 5, wholeSession: false });
  });

  it("names a window that holds the whole session", () => {
    const items = turns(2) as never[];
    expect(windowOf(items, 3)).toEqual({ start: 0, end: 4, requestsBefore: 2, requestsAfter: 0, wholeSession: true });
  });

  it("does not count a skill body, an interrupt or a text of the program as a request", () => {
    expect(["Do it.", "<command-message>x</command-message>", "Base directory for this skill: /s", "[Request interrupted by user]", "This session is being continued from", "<task-notification>"].map(userClass)).toEqual([
      "request",
      "command",
      "skillBody",
      "interrupt",
      "summary",
      "harness",
    ]);
  });
});

describe("signals of a load", () => {
  const skill = "- Run `npm test`\n- Read `notes.md` with `Read`\n- Think about it";

  it("sees an interrupt and a short correction, counts the calls and the steps with no matching action", () => {
    const items = [say("user_message", "Do it.", 0), tool("Skill", { skill: "x" }, 1), tool("Read", { file_path: "a" }, 2), say("user_message", "[Request interrupted by user]", 3), say("user_message", "no, the other file", 9)] as never[];
    expect(signalsOf(items, 1, items.length, skill)).toEqual({ interrupted: true, correction: true, toolCalls: 1, itemsToNextRequest: 3, secondsToNextRequest: 8, nextRequestChars: 18, steps: 3, unmatchedSteps: 1 });
  });

  it("finds no user signal when the next request is long, or when there is none", () => {
    const items = [say("user_message", "Do it.", 0), tool("Skill", { skill: "x" }, 1), tool("Bash", { command: "npm test" }, 2), say("assistant_message", "Done.", 3), say("user_message", "Now ".repeat(80), 4)] as never[];
    expect(signalsOf(items, 1, items.length, skill)).toMatchObject({ interrupted: false, correction: false, toolCalls: 1, unmatchedSteps: 1 });
    expect(signalsOf(items.slice(0, 4) as never[], 1, 4, skill)).toMatchObject({ correction: false, itemsToNextRequest: null, secondsToNextRequest: null, nextRequestChars: null });
  });
});

describe("cut of the team export", () => {
  it("is measured from the values that end in the marker, and is applied to a new value", () => {
    const rule = measureCut(join(examples, "team"));
    expect(rule.limits).toEqual({ "tool_call.args": 40, "tool_call.result": 30 });
    expect(rule.stats["tool_call.result"]).toEqual({ cut: 2, atLimit: 2, markerInside: 0 });
    const [command, result] = ["x ".repeat(30), "yy ".repeat(15)];
    const long = { ...tool("Bash", { command }, 1), result };
    const [out] = maskItems([long as never], rule.limits).items as { args: string; result: string }[];
    expect(out!.result).toBe(`${result.slice(0, 30)}… [cut 15 chars]`);
    expect(out!.args).toBe(`${JSON.stringify({ command }).slice(0, 40)}… [cut 34 chars]`);
  });
});

describe("masks of a window", () => {
  // Built at run time, so that no text of a key form is in a file.
  const token = `ghp_${"a1B2".repeat(9)}`;

  it("masks a secret that lies across the cut point, before the cut can split it", () => {
    const value = `${"output ".repeat(3)}${token} end`;
    const [out] = maskItems([{ ...tool("Bash", { command: "env" }, 1), result: value } as never], { "tool_call.result": 30 }).items as { result: string }[];
    expect(out!.result.startsWith(`${"output ".repeat(3)}[redacted]`.slice(0, 30))).toBe(true);
    expect(out!.result).not.toContain("ghp_");
  });

  it("masks secrets in texts and in argument values, leaves addresses, and counts the masks", () => {
    const { items, replaced } = maskItems([say("user_message", `Use ${token} for some.one@example.invalid`, 0) as never, tool("Skill", { skill: "x", password: "hunter22222" }, 1) as never], {});
    expect((items[0] as { text: string }).text).toBe("Use [redacted] for some.one@example.invalid");
    expect((items[1] as { args: string }).args).not.toContain("hunter22222");
    expect(replaced).toBe(2);
  });

  it.each([
    ["privateKey", ["-----BEGIN PGP PRIVATE", "KEY BLOCK-----"].join(" ")],
    ["authorization", `Authorization: Token ${"q1w2".repeat(5)}`],
    ["dotenvSecret", "DB_CREDENTIAL=abcd1234efgh"],
    ["urlPassword", "redis://:s3cretpass@localhost"],
    ["dotenvSecret", "cd app && export STORE_PASSPHRASE='abcd1234efgh' && ./run"],
    // A JSON text inside a string: the masks do not see through the escapes.
    ["escapedForm", String.raw`{"body":"{\\"password\\":\\"hunter2abcd\\"}"}`],
  ])("has a final check for what no mask would know: %s", (check, survivor) => {
    expect(finalChecks(survivor)).toContain(check);
  });

  it.each([
    "mysql --password Invented9pass -u root",
    "mysql -u root -pInvented9pass",
    "sshpass -p Invented9pass ssh host.invalid",
    ["curl -u", "admin:Invented9pass https://host.invalid"].join(" "),
    "docker login -u me -p Invented9pass",
    "redis-cli -h host.invalid -a Invented9pass",
    "ALTER USER app IDENTIFIED BY 'Invented9pass'",
    "machine host.invalid login me password Invented9pass",
    "the password is Invented9pass",
    "mật khẩu là Invented9pass",
    "<password>Invented9pass</password>",
    "Cookie: session=Invented9pass0123",
    "Set-Cookie: sid=Invented9pass0123; HttpOnly",
    "https://host.invalid/file?sig=Invented9pass0123",
  ])("leaves out a password or a key that no mask knows: %s", (text) => {
    const [out] = maskItems([say("user_message", text, 0) as never], {}).items as { text: string }[];
    expect(out!.text.includes("Invented9pass") ? finalChecks(out!.text) : ["masked"]).not.toEqual([]);
  });

  it.each(["Set the password field of the form.", "Run it with --password-stdin and a pipe.", "ssh -p 2222 host.invalid", "Read the cookie: the header is not set."])("does not take a plain text for a password: %s", (text) => {
    expect(finalChecks(text)).toEqual([]);
  });

  it("masks a private key of many lines and a base64 authorization value in a tool input", () => {
    const edge = (word: string) => ["-----", word, " RSA ", "PRIVATE", " KEY", "-----"].join("");
    const key = [edge("BEGIN"), "MIIEpAIBAAKCAQEAabcd", "efghijklmnop", edge("END")].join("\n");
    const basic = Buffer.from("user:password").toString("base64");
    const command = `printf '%s' '${key}' | curl -H 'Authorization: ${["Basic", basic].join(" ")}' https://host.invalid`;
    const [out] = maskItems([tool("Bash", { command }, 1) as never], {}).items as { args: string }[];
    expect(out!.args).not.toMatch(/MIIEpAIB|efghijkl/);
    expect(out!.args).not.toContain(basic);
    expect(finalChecks(out!.args)).toEqual([]);
  });

  it("leaves a text out when the masks of its case would still change it once its escapes are resolved", () => {
    const nested = String.raw`{"body":"{\\"note\\":\\"see\\\\ncorp.example.net\\"}"}`;
    expect(finalChecks(nested)).toEqual([]);
    expect(finalChecks(nested, (t) => t.replace(/corp\.example\.net/g, "[host-1]"))).toEqual(["escapedForm"]);
  });

  it("finds nothing in masked text", () => {
    expect(finalChecks("password=[redacted] Authorization: Bearer [redacted] https://user:[redacted]@host.invalid [email]")).toEqual([]);
  });
});

describe("stages of the scan of a candidate", () => {
  const planted = (value: string) => transcripts((t) => t.replace("Understood.", value));

  it("writes a candidate that passes, with its secrets masked", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const o = options({ transcripts: planted(`Token ${token} of some.one@example.invalid`) });
    const report = searchOwn(o);
    expect([report.passed, report.masking.out]).toEqual([1, 0]);
    expect(report.masking.replaced).toBeGreaterThanOrEqual(1);
    expect(written(o.out)).toHaveLength(2);
    expect(everything(o.out)).not.toMatch(/ghp_/);
    expect(report.masking.out).toBe(0);
  });

  it.each([
    ["gitleaks", "SCANME", { gitleaks: 1, checks: 0, scanner: 0 }],
    ["final check", ["--pass", "word Invented9pass"].join(""), { gitleaks: 0, checks: 1, scanner: 0 }],
    ["scanner failure", "SCANFAIL", { gitleaks: 0, checks: 0, scanner: 1 }],
  ])("leaves a candidate out on a %s hit, and writes no text of it", (_, value, stages) => {
    const o = options({ transcripts: planted(value) });
    const report = searchOwn(o);
    expect([report.passed, report.masking.out]).toEqual([0, 1]);
    expect(report.masking.byStage).toEqual(stages);
    expect(written(o.out)).toEqual([]);
    expect(everything(o.out)).not.toContain(value);
  });

  it("leaves a candidate out when the scanner cannot run", () => {
    const report = searchOwn(options({ gitleaks: join(temp(), "absent") }));
    expect([report.passed, report.masking.byStage.scanner]).toEqual([0, 1]);
  });

  it.skipIf(!existsSync(REAL_GITLEAKS))("runs the installed gitleaks on the masked window", () => {
    const report = searchOwn(options({ gitleaks: REAL_GITLEAKS }));
    expect([report.passed, report.masking.byStage.scanner]).toEqual([1, 0]);
  });
});

describe("what the search writes", () => {
  it("writes ids, counts and signals for a candidate, and no text of the session", () => {
    const o = options();
    const report = searchOwn(o);
    const candidates = JSON.parse(readFileSync(join(o.out, "candidates.json"), "utf8"));
    // The queued message "stop, wrong file" is the next request, so the later interrupt is not of this load.
    expect(candidates).toEqual([
      expect.objectContaining({ session: id(1), how: "body", wholeSession: true, signals: expect.objectContaining({ interrupted: false, correction: true, toolCalls: 1 }) }),
    ]);
    expect(candidates[0].skill).toMatch(/^[0-9a-f]{8}$/);
    const meta = `${readFileSync(join(o.out, "candidates.json"), "utf8")}${readFileSync(join(o.out, "report.json"), "utf8")}`;
    expect(meta).not.toMatch(/changelog|release notes|\/home\//);
    expect(report.loads).toMatchObject({ total: 1, byHow: { body: 1 }, noText: 0, edited: 0, repeatInWindow: 0 });
    expect(report.signals).toMatchObject({ interrupted: 0, correction: 1, weakOrNone: 0 });
  });

  it("gives the packet the whole skill text when the cut shortens it in the history", () => {
    const team = temp();
    copyFileSync(join(examples, "team", "t1.meta.json"), join(team, "t1.meta.json"));
    const shortened = readFileSync(join(examples, "team", "t1.jsonl"), "utf8") + `${JSON.stringify(say("user_message", `${"z ".repeat(50)}… [cut 9 chars]`, 9))}\n`;
    writeFileSync(join(team, "t1.jsonl"), shortened);
    const o = options({ team });
    const report = searchOwn(o);
    expect([report.passed, report.loads.wholeText]).toEqual([1, 1]);
    const windows = join(o.out, "windows");
    const name = written(o.out)[0]!.replace(".jsonl", "");
    const items = readFileSync(join(windows, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
    expect(items.join("\n")).toContain("[cut ");
    const tasks = temp();
    const lines = Array.from({ length: items.length }, (_, i) => `t${i + 1}`);
    writeFileSync(join(tasks, `${name}.tasks.json`), JSON.stringify({ items: items.length, tasks: [{ status: "done", items: lines, skill_events: [] }] }));
    const { rows, counts } = buildInventory(windows, tasks);
    expect(counts.textCut).toBe(0);
    const packets = temp();
    buildPackets({ data: windows, tasks, rows, out: packets });
    const packet = readFileSync(join(packets, rows[0]!.id, "packet.txt"), "utf8");
    // The end of the skill text is past the cut of the history.
    expect(packet).toContain("Write the entry");
  });

  it("leaves out a shell call that prints several skill files: its text is not the text of one skill", () => {
    const call = (callId: string, command: string) => [
      { type: "assistant", sessionId: id(1), cwd: "/home/dev/app", timestamp: "2030-01-01T00:02:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command } }] } },
      { type: "user", sessionId: id(1), cwd: "/home/dev/app", timestamp: "2030-01-01T00:02:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "---\nname: invented\n---\n- Do it" }] } },
    ];
    const added = call("toolu_inv_90", "cat /home/dev/skills/first-one/SKILL.md /home/dev/skills/second-one/SKILL.md")
      .map((r) => `${JSON.stringify(r)}\n`)
      .join("");
    const o = options({ transcripts: transcripts((t) => t + added) });
    const report = searchOwn(o);
    expect([report.loads.total, report.loads.severalSkillsInCall, report.passed]).toEqual([3, 2, 1]);
    expect(written(o.out)).toHaveLength(2);
  });

  it("removes the windows of an earlier run", () => {
    const o = options();
    mkdirSync(join(o.out, "windows"), { recursive: true });
    writeFileSync(join(o.out, "windows", "stale.jsonl"), "old\n");
    searchOwn(o);
    expect(written(o.out)).not.toContain("stale.jsonl");
  });
});

describe("draw of team cases", () => {
  it("gives the same order for one seed, and uses every case once", () => {
    const all = Array.from({ length: 28 }, (_, i) => i);
    const order = seededOrder(all, 20261226);
    expect(order).toEqual(seededOrder(all, 20261226));
    expect([...order].sort((a, b) => a - b)).toEqual(all);
    expect(order).not.toEqual(seededOrder(all, 1));
  });
});

describe("windows of team cases for the border check", () => {
  /** A team export of `n` sessions with one skill use each, its labels and its case list. */
  function teamCases(n: number, taskEndsInside: (i: number) => boolean) {
    const [team, tasks] = [temp(), temp()];
    const skillText = "Base directory for this skill: /home/dev/skills/review\n\n# Review\n- Read the change";
    const sessions = Array.from({ length: n }, (_, i) => {
      // Ten later requests: a task that runs to the last of them ends after the window.
      const items = [say("user_message", "Review it.", 0), { ...tool("Skill", { skill: "review" }, 1), args: '{"skill":"review"}' }, say("user_message", skillText, 2), ...turns(10).map((t, j) => ({ ...t, id: `later${j}` }))];
      writeFileSync(join(team, `s${i}.jsonl`), items.map((x) => JSON.stringify(x)).join("\n"));
      writeFileSync(join(team, `s${i}.meta.json`), JSON.stringify({ provider: "claude", session_id: `team-${i}` }));
      const last = taskEndsInside(i) ? 3 : items.length;
      const lines = Array.from({ length: items.length }, (_, k) => `t${k + 1}`);
      writeFileSync(join(tasks, `s${i}.tasks.json`), JSON.stringify({ items: items.length, tasks: [{ status: "done", items: lines.slice(0, last), skill_events: [] }] }));
      return items;
    });
    const { rows } = buildInventory(team, tasks);
    const cases = join(temp(), "cases.json");
    writeFileSync(cases, JSON.stringify(rows.map((r) => ({ id: r.id, case: `case-${String(Number(r.session.slice(1, -6)) + 1).padStart(2, "0")}` }))));
    return { team, tasks, cases, sessions };
  }

  it("draws 5 cases by seed from all of them, and writes a window of each size", () => {
    const { team, tasks, cases } = teamCases(9, (i) => i !== 1);
    const o = options({ team, tasks, cases, after: 5 });
    const report = searchOwn(o);
    const names = Array.from({ length: 9 }, (_, i) => `case-0${i + 1}`);
    const drawn = seededOrder(names, 20261226).slice(0, 5);
    expect(report.border).toEqual({ seed: 20261226, sizes: [5, 10], chosen: drawn, leftByMasking: [] });
    const expected = JSON.parse(readFileSync(join(o.out, "team-border.json"), "utf8"));
    expect(expected).toHaveLength(10);
    for (const row of expected) {
      expect(existsSync(join(o.out, "team-windows", `after-${row.after}`, `${row.id}.jsonl`))).toBe(true);
      // Case 2 runs to the end of its session, past both windows.
      expect(row.endInWindow).toBe(row.case !== "case-02");
      expect([row.taskStart, row.taskEnd]).toEqual(["i0", row.case === "case-02" ? null : "i2"]);
    }
  });
});
