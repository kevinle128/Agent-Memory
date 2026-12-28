import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { KeyRow } from "./key.js";
import { buildResult } from "./result.js";
import type { RunFile } from "./run.js";
import { exampleCases, temp } from "./test-support.js";

const names = ["completed", "abandoned", "not-applied", "task-cut"] as const;
type Said = [goal: string, follow: string];
const RIGHT: Said[] = [["yes", "full"], ["no", "broken"], ["yes", "broken"], ["unknown", "unknown"]];
const ALL_FULL: Said[] = [["yes", "full"], ["yes", "full"], ["yes", "full"], ["yes", "full"]];

/** The four example cases with a key, two grader runs, and stored runs of two GPT models and of JEV. */
function stored() {
  const { out: cases, ids, meta } = exampleCases();
  const caseSet = JSON.parse(readFileSync(join(cases, "manifest.json"), "utf8")).caseSet as string;
  const row = (name: string, i: number, goal: KeyRow["goal"], follow: KeyRow["follow"]) => {
    const step = follow === "broken" ? "S2" : "none";
    return [ids[names[i]!], { case: name, goal, follow, problem: [step], source: { goal: "both agreed", follow: i === 1 ? "Human" : "both agreed" } } satisfies KeyRow] as [string, KeyRow];
  };
  const key: Record<string, KeyRow> = Object.fromEntries(RIGHT.map(([goal, follow], i) => row(`case-0${i + 1}`, i, goal as KeyRow["goal"], follow as KeyRow["follow"])));
  const caseList = names.map((name, i) => ({ case: `case-0${i + 1}`, id: ids[name], source: i < 3 ? "team" : "own", ...(i === 3 && { signal: { interrupted: false, correction: true, unmatchedSteps: 1, steps: 3 } }) }));
  const settings = (model: string, route: "gateway" | "jev" | "claude-code", run: number) => ({ model, route, run, effort: null, maxTokens: 4096, date: "2030-01-01", toolVersion: "1", timeoutMs: 1, request: {} });
  const stored = (raw: string, cost: number, parsed: unknown = null) => ({ done: true, reserved: 0, carried: 0, wallMs: 3000, raw, parsed: parsed as never, error: null, costUSD: cost, tokens: { prompt: 1000, completion: 100, reasoning: 5, cacheRead: 0, cacheCreation: 0, total: 1100 } });
  const file = (model: string, route: "gateway" | "jev" | "claude-code", run: number, rows: ReturnType<typeof stored>[]): RunFile => ({
    settings: settings(model, route, run),
    promptSha256: "p",
    caseSetSha256: caseSet,
    stop: null,
    cases: Object.fromEntries(rows.map((r, i) => [ids[names[i]!], r])),
  });
  const answered = (model: string, run: number, said: Said[], route: "gateway" | "claude-code" = "gateway") =>
    file(
      model,
      route,
      run,
      said.map(([goal, follow], i) => {
        const answer = { goal, follow, note: "SECRET-NOTE", ...(follow === "broken" && { problem: { step: "S2", text: "p" } }), evidence: [Object.keys(meta(ids[names[i]!]).lines)[0]] };
        return stored(JSON.stringify(answer), 0, answer);
      }),
    );
  // JEV: right on all but the follow of the first case.
  const jev = file(
    "jev-1.16.0",
    "jev",
    1,
    names.map((name, i) => {
      const skipped = i < 3;
      const answers: Record<string, { noul: number }> = { t: { noul: i === 1 ? 0.1 : 0.9 }, r: { noul: 0.1 }, c: { noul: i === 3 ? 0.9 : 0.1 }, f: { noul: 0.1 } };
      for (const step of meta(ids[name]).steps) Object.assign(answers, { [`q_${step.slice(1)}`]: { noul: 0.9 }, [`d_${step.slice(1)}`]: { noul: skipped && step === "S2" ? 0.1 : 0.9 } });
      return stored(JSON.stringify(answers), 0.000042);
    }),
  );
  const runs = [answered("cx/small", 1, RIGHT), answered("cx/small", 2, RIGHT), answered("cx/small", 3, RIGHT), answered("cx/big", 1, ALL_FULL), jev];
  const graders: [RunFile, RunFile] = [answered("grader-a", 1, RIGHT, "claude-code"), answered("grader-b", 1, ALL_FULL, "claude-code")];
  const expected = runs.map((r) => ({ model: r.settings.model, run: r.settings.run }));
  const prices = { "cx/small": { input: 1, output: 5, source: "x", date: "2030-01-01" }, "cx/big": { input: 8, output: 40, source: "x", date: "2030-01-01" }, "jev-1.16.0": { input: 0.042, output: 0, source: "x", date: "2030-01-01" } };
  return { cases, key, caseList, runs, graders, expected, prices, out: join(temp(), "result.html") };
}

describe("result page", () => {
  it("chooses among the GPT models, shows jev outside the choice, and holds no text of a case", () => {
    const o = stored();
    (o.runs[0]!.settings as { commit?: string }).commit = "aaaa111, bbbb222";
    o.graders[0].cases[o.caseList[0]!.id]!.limitOutput = false;
    const made = buildResult({ ...o, selection: [{ name: "first sort", model: "claude-sonnet", calls: 40, tokens: 1234, costUSD: 3.37 }] });
    expect(made).toMatchObject({ winner: "cx/small", passing: ["cx/small"], betterOnStep: [] });
    const html = readFileSync(o.out, "utf8");
    expect(html).toContain('lang="vi"');
    expect(html).not.toContain("SECRET-NOTE");
    expect(html).not.toContain("<history>");
    expect(html).not.toMatch(/<(?:script|link|img|iframe)/);
    for (const text of ["cx/small run 1", "cx/small run 3", "cx/big run 1", "jev-1.16.0 run 1", "JEV trước, cx/small khi JEV thấy lỗi hoặc không chắc"]) expect(html).toContain(text);
    // JEV comes after the statement that it is outside the choice.
    const outside = html.indexOf("bạn quyết định");
    expect(outside).toBeGreaterThan(0);
    expect(html.indexOf("JEV trước")).toBeGreaterThan(outside);
    // The graders agree on goal in 2 of 4, on follow and on both in 1.
    expect(html).toContain("2/4 50%");
    // What a model gave instead of the key, the two sources, and the signal of the own case.
    expect(html).toContain("broken → full: 2");
    expect(html).toContain("nguồn team");
    expect(html).toContain("nguồn phiên riêng");
    expect(html).toContain("người dùng sửa ngay sau đó");
    // A run that used two versions of the code is named.
    expect(html).toContain("cx/small run 1: aaaa111, bbbb222");
    // A grader answer that was made without the output limit is named.
    expect(html).toContain("case-01: grader-a trả lời khi không có giới hạn output 4.096 token");
    expect(html).toContain("first sort");
    expect(html).toContain("3.37");
    for (const limit of ["Bộ đọc lấy đối tượng JSON trong câu trả lời; văn bản trước nó (kể cả khối &#60;think&#62;) bị bỏ qua, cho mọi model.", "cùng một hãng", "0,021", "Claude Code", "không chỉnh", "Định nghĩa được đổi sau khi đã thấy câu trả lời đầu tiên của JEV và Luna", "sửa một lần", "người duyệt quyết định 1 câu"]) expect(html).toContain(limit);
  });

  it("names a failed call of jev in its row, and keeps the price of the cascade", () => {
    const o = stored();
    const jev = o.runs.find((r) => r.settings.route === "jev")!;
    Object.assign(Object.values(jev.cases)[0]!, { error: "call_error", detail: "TypeError", message: "fetch failed", raw: null, parsed: null, tokens: null, costUSD: undefined });
    buildResult({ ...o, selection: [] });
    const html = readFileSync(o.out, "utf8");
    expect(html).toContain("jev-1.16.0 (1/4 case lỗi có tên: fetch failed)");
    expect(html).not.toContain("không có giá niêm yết");
    // The contestants ran one call at a time.
    expect(html).toContain("mỗi lần một lần gọi");
    expect(html).not.toContain("có lúc 2 lần gọi song song");
  });

  const asHigh = (run: RunFile): RunFile => ({ ...run, settings: { ...run.settings, effort: "high", maxTokens: 16_000, timeoutMs: 300_000 } });
  const expectedOf = (runs: RunFile[]) => runs.map((r) => ({ model: r.settings.effort ? `${r.settings.model} (${r.settings.effort})` : r.settings.model, run: r.settings.run }));
  const small = (o: ReturnType<typeof stored>) => o.runs[0]!;
  const big = (o: ReturnType<typeof stored>) => o.runs.find((r) => r.settings.model === "cx/big")!;

  it("shows each reasoning setting as its own row, and says why round 2 did not run", () => {
    const o = stored();
    const runs = [big(o), asHigh(big(o))];
    buildResult({ ...o, runs, expected: expectedOf(runs), selection: [] });
    const html = readFileSync(o.out, "utf8");
    expect(html).toContain("cx/big — không suy nghĩ thêm");
    expect(html).toContain("cx/big — suy nghĩ kỹ");
    expect(html).toContain("Vòng 2 (chạy lại hai model tốt nhất) không chạy: chưa model nào đạt 80%, và chạy thêm tốn tiền và thời gian.");
    expect(html).toContain("được thêm sau khi đã thấy điểm đầu tiên");
    expect(html).toContain("giới hạn output 16.000 token, timeout 300 giây");
  });

  it("names a run that is not complete, over the cases that have an answer", () => {
    const o = stored();
    const whole = big(o);
    const slow: RunFile = { ...whole, stop: "rate_limit", settings: { ...whole.settings, model: "cx/slow" }, cases: Object.fromEntries(Object.entries(whole.cases).slice(0, 2)) };
    buildResult({ ...o, runs: [whole, slow], expected: expectedOf([whole]), selection: [] });
    // The first two cases: all-full is right on the first only.
    expect(readFileSync(o.out, "utf8")).toContain("cx/slow chạy dở, không nằm trong bảng: chỉ 2 trong 4 case có câu trả lời, trong đó 1 case đúng cả hai câu.");
  });

  it("lists the cases where the models without more reasoning agree and differ from the key", () => {
    const o = stored();
    const second: RunFile = { ...big(o), settings: { ...big(o).settings, model: "cx/big-2" } };
    // A run with more reasoning is no part of the list.
    const runs = [big(o), second, asHigh(small(o))];
    buildResult({ ...o, runs, expected: expectedOf(runs), prices: { ...o.prices, "cx/big-2": o.prices["cx/big"]! }, selection: [] });
    const html = readFileSync(o.out, "utf8");
    expect(html).toContain("Ở 3 trong 4 case, cx/big và cx/big-2 (không suy nghĩ thêm) trả lời giống nhau cả hai câu nhưng khác đáp án: case-02, case-03, case-04.");
    expect(html).toContain("đáp án cũng có thể sai");
  });

  it("reads the runs of two folders from the command line", async () => {
    const o = stored();
    const folder = temp();
    const put = (name: string, value: unknown) => {
      writeFileSync(join(folder, name), JSON.stringify(value));
      return join(folder, name);
    };
    mkdirSync(join(folder, "low"));
    mkdirSync(join(folder, "high"));
    put(join("low", "big.json"), big(o));
    put(join("high", "big.json"), asHigh(big(o)));
    const args = ["result", "--cases", o.cases, "--key", put("key.json", o.key), "--case-file", put("cases.json", o.caseList), "--runs", [join(folder, "low"), join(folder, "high")].join(","), "--a", put("a.json", o.graders[0]), "--b", put("b.json", o.graders[1]), "--expect", "cx/big:1,cx/big (high):1", "--out", o.out];
    const here = fileURLToPath(new URL(".", import.meta.url));
    const code = await new Promise((done) => execFile(process.execPath, ["--import", "tsx", "cli.ts", ...args], { cwd: here }, (error) => done(error?.code ?? 0)));
    expect(code).toBe(0);
    expect(readFileSync(o.out, "utf8")).toContain("cx/big — suy nghĩ kỹ");
  });

  it("says that no model passes the gate", () => {
    const o = stored();
    const runs = o.runs.filter((r) => r.settings.model === "cx/big");
    buildResult({ ...o, runs, expected: runs.map((r) => ({ model: r.settings.model, run: r.settings.run })), selection: [] });
    expect(readFileSync(o.out, "utf8")).toContain("Không model GPT nào đạt 80% đúng cả hai câu.");
  });

  const DEV = [{ name: "dev check", model: "invented-dev-model", calls: 10, tokens: 4321, costUSD: 1.23 }];

  it("names the dev-check calls in their own table, outside the ledger", () => {
    const o = stored();
    buildResult({ ...o, selection: [{ name: "first sort", model: "claude-sonnet", calls: 40, tokens: 1234, costUSD: 3.37 }], dev: DEV });
    const html = readFileSync(o.out, "utf8");
    const own = html.slice(html.indexOf("ngoài sổ 6,5 M"));
    for (const text of ["invented-dev-model", "4321", "1.23"]) expect(own).toContain(text);
    // The case selection keeps its table.
    expect(own).not.toContain("first sort");
    expect(html).toContain("first sort");
  });

  it("takes the dev-check calls from --dev on the command line", async () => {
    const o = stored();
    const folder = temp();
    const put = (name: string, value: unknown) => {
      writeFileSync(join(folder, name), JSON.stringify(value));
      return join(folder, name);
    };
    mkdirSync(join(folder, "runs"));
    o.runs.forEach((run, i) => put(join("runs", `${i}.json`), run));
    const args = ["result", "--cases", o.cases, "--key", put("key.json", o.key), "--case-file", put("cases.json", o.caseList), "--runs", join(folder, "runs"), "--a", put("a.json", o.graders[0]), "--b", put("b.json", o.graders[1]), "--expect", o.expected.map((e) => `${e.model}:${e.run}`).join(","), "--out", o.out, "--dev", put("dev.json", DEV)];
    const here = fileURLToPath(new URL(".", import.meta.url));
    const code = await new Promise((done) => execFile(process.execPath, ["--import", "tsx", "cli.ts", ...args], { cwd: here }, (error) => done(error?.code ?? 0)));
    expect(code).toBe(0);
    expect(readFileSync(o.out, "utf8")).toContain("invented-dev-model");
  });

  it("refuses runs that are not complete or not on equal sets", () => {
    const o = stored();
    expect(() => buildResult({ ...o, runs: o.runs.filter((r) => !(r.settings.model === "cx/small" && r.settings.run === 3)), selection: [] })).toThrow("cx/small run 3");
  });

  /** Claude as a contestant: two settings that answer the same, and the two graders under their model names. */
  const SONNET: Said[] = [["yes", "broken"], ["no", "broken"], ["yes", "full"], ["unknown", "unknown"]];
  const withSonnet = (said: Said[] = SONNET) => {
    const o = stored();
    const one = (effort: string): RunFile => {
      const base = o.graders[0];
      const cases = Object.fromEntries(
        Object.entries(base.cases).map(([id, row], i) => {
          const answer = { ...JSON.parse(row.raw!), goal: said[i]![0], follow: said[i]![1] };
          if (answer.follow === "broken") answer.problem = { step: "S2", text: "p" };
          else delete answer.problem;
          return [id, { ...row, raw: JSON.stringify(answer), parsed: answer }];
        }),
      );
      return { ...base, settings: { ...base.settings, model: "claude-sonnet-5-6", effort }, cases };
    };
    o.graders[0].settings.model = "claude-fable-5-2";
    o.graders[1].settings.model = "claude-opus-5-6";
    const price = (input: number, output: number) => ({ input, output, source: "x", date: "2030-01-01" });
    const prices = { ...o.prices, "claude-sonnet-5-6": price(2, 10), "claude-opus-5-6": price(4, 20), "claude-fable-5-2": price(8, 40) };
    const runs = [...o.runs.filter((r) => r.settings.run === 1), one("high"), one("medium")];
    return { ...o, prices, runs, expected: expectedOf(runs), selection: [] };
  };
  /** The cells of the first row that starts with this cell, under the header of its table. */
  const cellsOf = (html: string, first: string) => {
    for (const table of html.split("<table>").slice(1)) {
      const rows = [...table.split("</table>")[0]!.matchAll(/<tr>(.*?)<\/tr>/g)].map((r) => [...r[1]!.matchAll(/<t[hd]>(.*?)<\/t[hd]>/g)].map((c) => c[1]!));
      const row = rows.slice(1).find((r) => r[0] === first);
      if (row) return Object.fromEntries(rows[0]!.map((name, i) => [name, row[i]!]));
    }
    throw new Error(`no row ${first}`);
  };

  const SONNET_HIGH = "claude-sonnet-5-6 (high)";
  /** The first model of each filter, in front of Claude at each setting. */
  const fromSmall: [string, string][] = [["cx/small", SONNET_HIGH], ["cx/small", "claude-sonnet-5-6 (medium)"]];

  it("gives a Claude model its own rows with the columns of the GPT models, and does not choose it", () => {
    const o = withSonnet(RIGHT);
    const runs = o.runs.filter((r) => r.settings.model !== "cx/small");
    const made = buildResult({ ...o, runs, expected: expectedOf(runs) });
    expect(made.winner).toBeNull();
    const html = readFileSync(o.out, "utf8");
    const row = cellsOf(html, "claude-sonnet-5-6 — suy nghĩ kỹ");
    expect(row["Đúng cả hai (trung bình)"]).toBe("100.0%");
    expect(row["Tiền mỗi case (USD)"]).toBe("0.00300 (không ghi cache 0.00300)");
    // Above the part for JEV, with the statement that the Human chooses.
    expect(html.indexOf("claude-sonnet-5-6 — suy nghĩ kỹ")).toBeLessThan(html.indexOf("Ngoài việc chọn: JEV"));
    expect(html).toContain("claude-sonnet-5-6 — suy nghĩ vừa");
    expect(html).toContain("không nằm trong phép chọn tự động");
    expect(html).toContain("claude-sonnet-5-6 — suy nghĩ kỹ, claude-sonnet-5-6 — suy nghĩ vừa đạt cổng 80%");
    expect(html).toContain("Không model GPT nào đạt 80%");
    // JEV is still followed by the best GPT model, although Claude is better.
    expect(html).toContain("JEV trước, cx/big");
    expect(html).not.toContain("JEV trước, claude");
    // One maker with the graders, and its earlier work on this set.
    expect(html).toContain("cùng một hãng (Anthropic) với hai model chấm");
    expect(html).toContain("sắp xếp sơ bộ các case phiên riêng");
  });

  it("counts broken uses caught and good uses called broken in each row", () => {
    const o = withSonnet();
    buildResult(o);
    const html = readFileSync(o.out, "utf8");
    const sonnet = cellsOf(html, "claude-sonnet-5-6 — suy nghĩ kỹ");
    expect([sonnet["Bắt được dùng sai (trên 2)"], sonnet["Dùng đúng bị gọi là sai (trên 1)"]]).toEqual(["1/2", "1/1"]);
    const all = cellsOf(html, "cx/big — không suy nghĩ thêm");
    expect([all["Bắt được dùng sai (trên 2)"], all["Dùng đúng bị gọi là sai (trên 1)"]]).toEqual(["0/2", "0/1"]);
    // JEV calls the one good use broken.
    expect(cellsOf(html, "jev-1.16.0")["Dùng đúng bị gọi là sai (trên 1)"]).toBe("1/1");
  });

  it("puts the list price of the graders next to Claude, and how often it answers as Opus does", () => {
    const o = withSonnet();
    buildResult(o);
    const html = readFileSync(o.out, "utf8");
    const sonnet = cellsOf(html, "claude-sonnet-5-6 (effort high)");
    expect([sonnet["Tiền mỗi case (USD, giá niêm yết)"], sonnet["Cùng câu trả lời với claude-opus-5-6 ở cả hai câu"]]).toEqual(["0.00300 (không ghi cache 0.00300)", "1/4"]);
    expect(cellsOf(html, "claude-opus-5-6 (model chấm, effort mặc định)")["Tiền mỗi case (USD, giá niêm yết)"]).toBe("0.00600 (không ghi cache 0.00600)");
    expect(cellsOf(html, "claude-fable-5-2 (model chấm, effort mặc định)")["Tiền mỗi case (USD, giá niêm yết)"]).toBe("0.01200 (không ghi cache 0.01200)");
  });

  it("asks Claude only where the first model does not say done and done as the skill says", () => {
    const o = withSonnet();
    buildResult({ ...o, filters: fromSmall });
    const row = cellsOf(readFileSync(o.out, "utf8"), "cx/small — không suy nghĩ thêm trước, rồi claude-sonnet-5-6 — suy nghĩ kỹ");
    // The first model says yes and full on the first case only, and that one is right. Claude is wrong on the third.
    expect([row["Đúng cả hai (trung bình)"], row["Số case gửi sang model sau"], row["Tiền mỗi case (USD)"], row["Giây mỗi case"]]).toEqual(["75.0%", "3/4", "0.00375 (không ghi cache 0.00375)", "5.3"]);
    expect([row["Bắt được dùng sai (trên 2)"], row["Dùng đúng bị gọi là sai (trên 1)"]]).toEqual(["1/2", "0/1"]);
    expect(readFileSync(o.out, "utf8")).toContain("cx/small — không suy nghĩ thêm trước, rồi claude-sonnet-5-6 — suy nghĩ vừa");
  });

  it("prices the tokens that Claude writes to the cache at the write price, in its rows and in those of the graders", () => {
    const o = withSonnet();
    const wrote = (run: RunFile) => {
      for (const row of Object.values(run.cases)) Object.assign(row.tokens!, { cacheCreation: 400, cacheRead: 400 });
    };
    wrote(o.graders[1]);
    o.runs.filter((r) => r.settings.route === "claude-code").forEach(wrote);
    const prices = { ...o.prices, "claude-sonnet-5-6": { ...o.prices["claude-sonnet-5-6"], cacheWrite: 2.5, cachedInput: 0.1 }, "claude-opus-5-6": { ...o.prices["claude-opus-5-6"], cacheWrite: 5, cachedInput: 0.2 } };
    buildResult({ ...o, prices, filters: fromSmall });
    const html = readFileSync(o.out, "utf8");
    // Of 1,000 input tokens, 200 at the input price, 400 at the write price and 400 at the cached price; without a cache, all at the input price.
    expect(cellsOf(html, "claude-sonnet-5-6 — suy nghĩ kỹ")["Tiền mỗi case (USD)"]).toBe("0.00244 (không ghi cache 0.00300)");
    expect(cellsOf(html, "claude-opus-5-6 (model chấm, effort mặc định)")["Tiền mỗi case (USD, giá niêm yết)"]).toBe("0.00488 (không ghi cache 0.00600)");
    expect(cellsOf(html, "cx/small — không suy nghĩ thêm trước, rồi claude-sonnet-5-6 — suy nghĩ kỹ")["Tiền mỗi case (USD)"]).toBe("0.00333 (không ghi cache 0.00375)");
    expect(cellsOf(html, "cx/small — không suy nghĩ thêm")["Tiền mỗi case (USD)"]).toBe("0.00150");
    expect(html).toContain("Chi phí ghi cache tính theo giá cache 1 giờ (bằng chi phí Claude Code ghi lại). Một server gọi API không ghi cache sẽ trả gần cột giá input.");
    expect(html).not.toContain("không tính phí ghi cache");
    // The cost of one run, in the table of the runs.
    expect(html).toContain("<td>0.0098 (không ghi cache 0.0120)</td>");
  });

  it("sends a failed case of the first model on to Claude", () => {
    const o = withSonnet();
    Object.assign(Object.values(big(o).cases)[0]!, { error: "timeout", raw: null, parsed: null, tokens: null });
    buildResult({ ...o, filters: [["cx/big", SONNET_HIGH]] });
    expect(cellsOf(readFileSync(o.out, "utf8"), "cx/big — không suy nghĩ thêm trước, rồi claude-sonnet-5-6 — suy nghĩ kỹ")["Số case gửi sang model sau"]).toBe("1/4");
  });

  it("puts a small Claude model in front of another one, and only for the pairs that are named", () => {
    const o = withSonnet();
    const haiku = o.runs.find((r) => r.settings.effort === "high" && r.settings.route === "claude-code")!;
    const runs = [...o.runs, { ...haiku, settings: { ...haiku.settings, model: "claude-haiku-5-5" } }];
    const prices = { ...o.prices, "claude-haiku-5-5": { input: 1, output: 1, source: "x", date: "2030-01-01" } };
    buildResult({ ...o, runs, prices, expected: expectedOf(runs), filters: [["claude-haiku-5-5 (high)", SONNET_HIGH]] });
    const html = readFileSync(o.out, "utf8");
    // The small one says yes and full on the third case only, so three cases go on. Each call costs 0.0011 and 0.003.
    const row = cellsOf(html, "claude-haiku-5-5 — suy nghĩ kỹ trước, rồi claude-sonnet-5-6 — suy nghĩ kỹ");
    expect([row["Số case gửi sang model sau"], row["Tiền mỗi case (USD)"]]).toEqual(["3/4", "0.00335 (không ghi cache 0.00335)"]);
    expect(html).not.toContain("cx/small — không suy nghĩ thêm trước, rồi");
    // One effort is named once, and the earlier work of the small model is named.
    expect(html).toContain("ở effort high và medium;");
    expect(html).toContain("cũng đã chia ranh giới task của các case team");
  });

  const limited = (o: ReturnType<typeof withSonnet>, change: (rows: RunFile["cases"][string][]) => void) => {
    const sonnet = o.runs.find((r) => r.settings.effort === "high" && r.settings.route === "claude-code")!;
    const haiku: RunFile = structuredClone({ ...sonnet, settings: { ...sonnet.settings, model: "claude-haiku-5-5", maxTokens: 16_000 } });
    change(Object.values(haiku.cases));
    // A GPT run at the reasoning level with the 16,000 limit.
    const runs = [...o.runs, haiku, asHigh(big(o))];
    const prices = { ...o.prices, "claude-haiku-5-5": { input: 1, output: 1, source: "x", date: "2030-01-01" } };
    buildResult({ ...o, runs, prices, expected: expectedOf(runs) });
    return readFileSync(o.out, "utf8");
  };
  const replaced = { error: "extra_iteration", maxTokens: 4096 };

  it("shows the result at the lower limit next to the one after the failed cases were called again", () => {
    const html = limited(withSonnet(RIGHT), (rows) => {
      rows[0]!.maxTokens = 4096;
      rows[1]!.maxTokens = 4096;
      rows[1]!.parsed = { ...rows[1]!.parsed!, goal: "yes" };
      rows[2]!.replaced = replaced;
      rows[3]!.replaced = replaced;
    });
    // The second case is wrong, so one of the two kept rows is right; the two replaced ones count as wrong before.
    expect(html).toContain("claude-haiku-5-5 — suy nghĩ kỹ: 1/4 với giới hạn output 4.096; 3/4 sau khi gọi lại. 2 case gọi lại với giới hạn 16.000 token, như các model GPT ở mức suy nghĩ kỹ.");
    expect(html).toContain("giới hạn output: claude-sonnet-5-6 4.096 token, claude-haiku-5-5 16.000 token");
  });

  it("names the cases that a lower limit made and that stay, when none was called again", () => {
    const html = limited(withSonnet(RIGHT), (rows) => {
      rows[0]!.maxTokens = 4096;
    });
    expect(html).toContain("claude-haiku-5-5 — suy nghĩ kỹ: 1 case chạy trước với giới hạn output 4.096 token và được giữ; các case còn lại chạy với giới hạn 16.000 token.");
    expect(html).not.toContain("sau khi gọi lại");
  });

  it("names a run that read most of its prompt from the cache", () => {
    const o = withSonnet();
    const medium = o.runs.find((r) => r.settings.effort === "medium" && r.settings.route === "claude-code")!;
    for (const row of Object.values(medium.cases)) row.tokens!.cacheRead = 600;
    buildResult(o);
    const html = readFileSync(o.out, "utf8");
    expect(html).toContain("claude-sonnet-5-6 — suy nghĩ vừa: phần lớn prompt được đọc lại từ cache");
    expect(html).not.toContain("claude-sonnet-5-6 — suy nghĩ kỹ: phần lớn prompt");
  });

  /** A model of another provider that reasons by default, right in every case and cheaper than each GPT model. */
  const withOther = () => {
    const o = withSonnet(RIGHT);
    const other: RunFile = structuredClone({ ...big(o), settings: { ...big(o).settings, model: "fpt/other", maxTokens: 16_000, timeoutMs: 300_000 } });
    Object.values(other.cases).forEach((row, i) => {
      const right = Object.values(small(o).cases)[i]!;
      Object.assign(row, { raw: right.raw, parsed: right.parsed, tokens: { ...row.tokens!, reasoning: 50 } });
    });
    const runs = [...o.runs, other];
    const prices = { ...o.prices, "fpt/other": { input: 0.001, output: 0.001, source: "https://prices.invalid/list", date: "2030-01-02" } };
    return { ...o, runs, prices, expected: expectedOf(runs) };
  };

  it("shows a model of another provider outside the choice, with its settings, its price and the difference to a named model", () => {
    const o = withOther();
    const made = buildResult({ ...o, differenceTo: SONNET_HIGH });
    expect(made.winner).toBe("cx/small");
    expect(made.passing).not.toContain("fpt/other");
    const html = readFileSync(o.out, "utf8");
    expect(cellsOf(html, "fpt/other — mặc định, có suy nghĩ")["Đúng cả hai (trung bình)"]).toBe("100.0%");
    // Still the GPT model after JEV, and only GPT models in the line about the same answers.
    expect(html).not.toContain("JEV trước, fpt");
    expect(html).not.toContain("cx/big và fpt/other");
    expect(html).toContain("<h2>So với claude-sonnet-5-6 — suy nghĩ kỹ</h2>");
    expect(cellsOf(html, "Đúng cả hai")).toMatchObject({ "fpt/other — mặc định, có suy nghĩ": "100.0%", "claude-sonnet-5-6 — suy nghĩ kỹ": "100.0%", "Chênh lệch": "+0.0 điểm" });
    expect(cellsOf(html, "Bắt được dùng sai (trên 2)")["Chênh lệch"]).toBe("+0 case");
    expect(cellsOf(html, "Tiền mỗi case (USD; Claude: không cache)")["claude-sonnet-5-6 — suy nghĩ kỹ"]).toBe("0.00300");
    expect(html).toContain("fpt/other là model của hãng khác với hai model chấm (Anthropic), như các model GPT.");
    expect(html).toContain("fpt/other không nằm trong phép chọn tự động, như các model Claude: phép chọn chỉ xét model GPT. Dấu ở cột &#34;Kém GPT tốt nhất không quá 5 điểm&#34; trên dòng đó chỉ để tham khảo.");
    expect(html).toContain("fpt/other chạy qua gateway với giới hạn output 16.000 token, timeout 300 giây, không gửi tham số suy luận; mặc định của model có suy nghĩ (200 token suy luận trên 4 case).");
    expect(html).toContain("Giá niêm yết của fpt/other: 0.001 / 0.001 USD cho một triệu token vào / ra; nguồn https://prices.invalid/list, ngày 2030-01-02.");
  });

  it("refuses a difference to a model that is not in the table", () => {
    expect(() => buildResult({ ...withOther(), differenceTo: "claude-none (high)" })).toThrow("claude-none (high)");
  });

  it("refuses a filter of a run that is not a model of the table", () => {
    const o = withSonnet();
    expect(() => buildResult({ ...o, filters: [["cx/none", SONNET_HIGH]] })).toThrow("cx/none");
    expect(() => buildResult({ ...o, filters: [["cx/small", "claude-none (high)"]] })).toThrow("claude-none (high)");
    expect(() => buildResult({ ...o, filters: [["jev-1.16.0", SONNET_HIGH]] })).toThrow("jev-1.16.0");
  });

  it("prints the same parts in the table of the command line", async () => {
    const o = withSonnet();
    const folder = temp();
    const put = (name: string, value: unknown) => {
      writeFileSync(join(folder, name), JSON.stringify(value));
      return join(folder, name);
    };
    mkdirSync(join(folder, "runs"));
    // The command reads the price file of the tool, so the models here have real names.
    const renamed: Record<string, string> = { "cx/small": "cx/gpt-6-luna", "cx/big": "cx/gpt-6.1-terra" };
    const runs = o.runs.map((r) => ({ ...r, settings: { ...r.settings, model: renamed[r.settings.model] ?? r.settings.model } }));
    runs.forEach((run, i) => put(join("runs", `${i}.json`), run));
    const args = ["table", "--cases", o.cases, "--key", put("key.json", o.key), "--runs", join(folder, "runs"), "--a", put("a.json", o.graders[0]), "--b", put("b.json", o.graders[1]), "--expect", expectedOf(runs).map((e) => `${e.model}:${e.run}`).join(","), "--filter", `cx/gpt-6-luna>${SONNET_HIGH},cx/gpt-6.1-terra>${SONNET_HIGH}`];
    const here = fileURLToPath(new URL(".", import.meta.url));
    const out = await new Promise<string>((done) => execFile(process.execPath, ["--import", "tsx", "cli.ts", ...args], { cwd: here }, (_, stdout) => done(stdout)));
    for (const text of ["broken caught", "good called broken", "Claude (contestant, not in the automatic choice)", "cx/gpt-6-luna first, then claude-sonnet-5-6 (high)", "cx/gpt-6.1-terra first, then claude-sonnet-5-6 (high)", "75%", "same as claude-opus-5-6 on both questions", "claude-sonnet-5-6 (high): 1/4", "claude-opus-5-6", "(no cache write "]) expect(out).toContain(text);
  });
});
