/**
 * The result page: one self-contained file in Vietnamese with the choice among the GPT models, each model and run, jev
 * outside the choice, and the limits. It holds counts, model names and case names only, no text of a case.
 */

import { writeFileSync } from "node:fs";
import { cascadeOf, filtersOf } from "./combine.js";
import { SafeError } from "./inventory.js";
import { QUESTIONS, type KeyRow } from "./key.js";
import { LABELS } from "./page.js";
import { FOLLOWS, GOALS } from "./parse.js";
import type { RunFile } from "./run.js";
import { againstGraders, checkRuns, fromFpt, GATE, nameOf, scoreRuns, wilson, withoutCache, WINDOW, type ExpectedRun, type ModelRow, type Price } from "./score.js";

export interface SelectionCost {
  name: string;
  model: string;
  calls: number;
  tokens: number;
  costUSD: number;
}

export interface CaseInfo {
  case: string;
  id: string;
  source: string;
  signal?: { interrupted: boolean; correction: boolean; unmatchedSteps: number; steps: number };
}

const SOURCES: Record<string, string> = { team: "team", own: "phiên riêng" };
const QUESTION_NAMES = { goal: "câu 1 (việc có xong)", follow: "câu 2 (làm theo skill)" };

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const table = (rows: string[][]) => `<table>${rows.map((r, i) => `<tr>${r.map((c, j) => (i === 0 || j === 0 ? `<th>${escape(c)}</th>` : `<td>${escape(c)}</td>`)).join("")}</tr>`).join("")}</table>`;
const percent = (x: number) => `${Math.round(x * 100)}%`;
const points = Math.round(WINDOW * 100);
const share = (x: number) => `${(x * 100).toFixed(1)}%`;
const rate = ({ right, n }: { right: number; n: number }) => (n ? `${right}/${n} ${percent(right / n)}` : "không có");
const usd = (x: number | null, digits = 4) => (x === null ? "không có giá niêm yết" : x.toFixed(digits));
const yes = (x: boolean) => (x ? "có" : "không");

export function buildResult(o: {
  key: Record<string, KeyRow>;
  cases: string;
  caseList: CaseInfo[];
  runs: RunFile[];
  graders: [RunFile, RunFile];
  expected: ExpectedRun[];
  prices: Record<string, Price>;
  selection: SelectionCost[];
  /** The calls of the check on the dev cases: outside the token ledger of the models under test. */
  dev?: SelectionCost[];
  /** The filters to show: the first model of each, and the model that reads what the first one does not clear. */
  filters?: [string, string][];
  /** The model that each model of another provider is set against, row by row. */
  differenceTo?: string;
  out: string;
}) {
  const check = checkRuns(o.runs, o.expected, Object.keys(o.key).length);
  if (check.refusal) throw new SafeError(check.refusal);
  const runs = check.compared;
  const score = scoreRuns({ key: o.key, runs, graders: o.graders, cases: o.cases, prices: o.prices });
  const { winner, passing } = score.choice;
  type Run = (typeof score.runs)[number];
  // With two reasoning settings on the page, each model row says its setting in words.
  const setups = o.runs.filter((r) => r.settings.route !== "jev").map((r) => r.settings);
  const two = setups.some((s) => s.effort);
  const WORDS: Record<string, string> = { high: "suy nghĩ kỹ", medium: "suy nghĩ vừa", none: "không suy nghĩ thêm" };
  // The reasoning tokens that the runs of a model report: the gateway gives them for some providers only.
  const reasoned = (name: string) => o.runs.filter((r) => nameOf(r.settings) === name).flatMap((r) => Object.values(r.cases)).reduce((n, c) => n + (c.tokens?.reasoning ?? 0), 0);
  const label = (name: string) => {
    const s = two ? setups.find((x) => nameOf(x) === name) : undefined;
    // "No extra reasoning" says that no parameter was sent; a model of another provider can reason all the same.
    const words = s && (!s.effort && fromFpt(s.model) && reasoned(name) ? "mặc định, có suy nghĩ" : WORDS[s.effort ?? "none"]);
    return words ? `${s.model} — ${words}` : name;
  };
  const column = (r: Run) => `${label(nameOf(r))} run ${r.run}`;
  const row = (label: string, cell: (r: Run, i: number) => string) => [label, ...score.runs.map(cell)];

  /** The mean over the runs of a model of the share of broken steps that it named. */
  const stepOf = (name: string) => {
    const own = score.runs.filter((r) => nameOf(r) === name);
    return own.length && own.every((r) => r.step.n) ? own.reduce((n, r) => n + r.step.right / r.step.n, 0) / own.length : null;
  };
  const winnerStep = winner ? stepOf(winner) : null;
  const betterOnStep = winnerStep === null ? [] : passing.filter((name) => name !== winner && (stepOf(name) ?? 0) > winnerStep + WINDOW + 1e-9);

  // The cascade, and the agreement of jev with its GPT model.
  const made = cascadeOf({ key: o.key, cases: o.cases, runs, prices: o.prices }, score.choice);
  const cascade = made?.row;
  const combined = made?.combined;

  // Claude as a contestant: its rows stand with the GPT rows, but the choice above is among the GPT models only.
  const claudeRuns = runs.filter((r) => r.settings.route === "claude-code");
  const claude = score.models.filter((m) => m.route === "claude-code");
  const claudeModels = [...new Set(claudeRuns.map((r) => r.settings.model))].join(", ");
  const filtersAt = (prices: Record<string, Price>) => filtersOf({ key: o.key, cases: o.cases, runs, prices }, o.filters ?? [], score.choice.best);
  const againstAt = (prices: Record<string, Price>) => againstGraders({ key: o.key, runs, graders: o.graders, cases: o.cases, prices });
  const filters = filtersAt(o.prices);
  const against = againstAt(o.prices);
  // Each cost of a Claude model stands next to what a caller without a cache write would pay.
  const plainPrices = withoutCache(o.prices);
  const dry = { score: scoreRuns({ key: o.key, runs, cases: o.cases, prices: plainPrices }), filters: filtersAt(plainPrices), against: againstAt(plainPrices) };
  const costs = (cost: number | null, without: number | null | undefined, digits: number) =>
    without === undefined ? usd(cost, digits) : `${usd(cost, digits)} (không ghi cache ${usd(without, digits)})`;
  const perCase = (m: ModelRow) => {
    const rows = m.route === "claude-code" ? dry.score.models : m.route === "filter" ? dry.filters.map((f) => f.row) : [];
    return costs(m.costPerCase, rows.find((d) => d.name === m.name)?.costPerCase, 5);
  };

  const costTable = (rows: SelectionCost[]) =>
    table([["Việc", "Model", "Số lần gọi", "Token", "USD (giá niêm yết)"], ...rows.map((s) => [s.name, s.model, String(s.calls), String(s.tokens), s.costUSD.toFixed(2)])]);
  const devPart = o.dev?.length ? `\n<h2>Các lần gọi kiểm tra trên case dev (ngoài sổ 6,5 M token)</h2>\n${costTable(o.dev)}` : "";

  /** The calls of jev that failed for good, with what they said. */
  const failedOfJev = (name: string) => {
    const rows = runs.filter((r) => r.settings.route === "jev" && r.settings.model === name).flatMap((r) => Object.values(r.cases));
    const failed = rows.filter((r) => r.error);
    return failed.length ? ` (${failed.length}/${rows.length} case lỗi có tên: ${[...new Set(failed.map((r) => r.message ?? r.error!))].join("; ")})` : "";
  };

  /** What a row of the model table says about itself, for a row that joins two models. */
  const joinedRow = (m: ModelRow) => {
    if (m.route === "cascade") return { name: `JEV trước, ${label(combined!.cascade.best)} khi JEV thấy lỗi hoặc không chắc`, step: null, sent: `${combined!.cascade.sent.n}/${combined!.cascade.sent.of}` };
    const filter = filters.find((f) => f.row === m);
    return filter && { name: `${label(filter.first)} trước, rồi ${label(filter.then)}`, step: filter.step.n ? filter.step.right / filter.step.n : null, sent: `${filter.sent.n}/${filter.sent.of}` };
  };
  const counted = ({ right, n }: { right: number; n: number }) => `${right}/${n}`;
  const modelTable = (rows: ModelRow[], sentTo = "GPT") =>
    table([
      ["Model", "Số lần chạy", "Đúng cả hai (trung bình)", "Thấp nhất – cao nhất", "Lần chạy 1", "Đúng câu 1", "Đúng câu 2", "Đúng bước sai", `Bắt được dùng sai (trên ${score.keyFollows.broken})`, `Dùng đúng bị gọi là sai (trên ${score.keyFollows.full})`, `Qua cổng ${percent(GATE)}`, `Kém GPT tốt nhất không quá ${points} điểm`, "Tiền mỗi case (USD)", "Giây mỗi case", `Số case gửi sang ${sentTo}`],
      ...rows.map((m) => {
        const own = joinedRow(m);
        const step = own ? own.step : stepOf(m.name);
        const name = own ? own.name : `${label(m.name)}${failedOfJev(m.name)}`;
        return [name, String(m.runs), share(m.both), `${share(m.low)} – ${share(m.high)}`, share(m.first), share(m.goal), share(m.follow), step === null ? "không có" : share(step), counted(m.caught), counted(m.alarm), yes(m.passes), yes(m.close), perCase(m), m.secondsPerCase.toFixed(1), own?.sent ?? "không có"];
      }),
    ]);

  const correct = (id: string, said: { goal: string; follow: string }) => said.goal === o.key[id]!.goal && said.follow === o.key[id]!.follow;
  // A run whose output limit was raised: what it gave at the lower limit, or which cases that limit made.
  const raisedLine = (run: RunFile) => {
    const rows = Object.entries(run.cases);
    const kept = rows.filter(([, r]) => r.maxTokens);
    const again = rows.filter(([, r]) => r.replaced);
    const low = kept[0]?.[1].maxTokens ?? again[0]?.[1].replaced!.maxTokens;
    if (!low) return "";
    const number = (n: number) => n.toLocaleString("vi-VN");
    const name = label(nameOf(run.settings));
    const limit = number(run.settings.maxTokens);
    if (!again.length) return `${name}: ${kept.length} case chạy trước với giới hạn output ${number(low)} token và được giữ; các case còn lại chạy với giới hạn ${limit} token.`;
    const right = (some: typeof rows) => some.filter(([id, r]) => r.parsed && !r.error && correct(id, r.parsed)).length;
    const gpt = runs.some((r) => r.settings.route === "gateway" && r.settings.effort === "high" && r.settings.maxTokens === run.settings.maxTokens);
    return `${name}: ${right(kept)}/${score.n} với giới hạn output ${number(low)}; ${right(rows)}/${score.n} sau khi gọi lại. ${again.length} case gọi lại với giới hạn ${limit} token${gpt ? ", như các model GPT ở mức suy nghĩ kỹ" : ""}.`;
  };
  const passed = claude.filter((m) => m.passes).map((m) => label(m.name));
  const claudePart = against
    ? [
        ...claudeRuns.map(raisedLine).filter(Boolean).map((line) => `<p>${escape(line)}</p>`),
        `<p>${escape(claudeModels)} không nằm trong phép chọn tự động ở trên: bạn quyết định. ${passed.length ? `${escape(passed.join(", "))} đạt cổng ${percent(GATE)}.` : `Không mức nào đạt cổng ${percent(GATE)}.`}</p>`,
        table([
          ["Model", "Tiền mỗi case (USD, giá niêm yết)", `Cùng câu trả lời với ${against.opus} ở cả hai câu`],
          ...claudeRuns.map((r) => [`${r.settings.model} (effort ${r.settings.effort ?? "mặc định"})`, perCase(claude.find((m) => m.name === nameOf(r.settings))!), counted(against.agreement[nameOf(r.settings)]!)]),
          ...against.graders.map((g, i) => [`${g.model} (model chấm, effort ${g.effort ?? "mặc định"})`, costs(g.costPerCase, dry.against!.graders[i]!.costPerCase, 5), "-"]),
        ]),
      ].join("")
    : "";
  // Each model of another provider next to one named model; the cost of a Claude model is the one without a cache.
  const beside = score.models.find((m) => m.name === o.differenceTo);
  if (o.differenceTo && !beside) throw new SafeError(`${o.differenceTo} is not a model of the table`);
  const signed = (d: number, digits: number) => `${d < 0 && Number(d.toFixed(digits)) !== 0 ? "" : "+"}${Math.abs(Number(d.toFixed(digits))) === 0 ? (0).toFixed(digits) : d.toFixed(digits)}`;
  const besideCost = beside && (beside.route === "claude-code" ? dry.score.models.find((m) => m.name === beside.name)!.costPerCase : beside.costPerCase);
  const besidePart = beside
    ? score.models
        .filter((m) => fromFpt(m.name))
        .map((m) => {
          const rate = (name: string, of: (x: ModelRow) => number | null) => [name, ...[of(m), of(beside)].map((x) => (x === null ? "không có" : share(x))), of(m) === null || of(beside) === null ? "-" : `${signed((of(m)! - of(beside)!) * 100, 1)} điểm`];
          const cases = (name: string, of: (x: ModelRow) => { right: number; n: number }) => [name, counted(of(m)), counted(of(beside)), `${signed(of(m).right - of(beside).right, 0)} case`];
          const number = (name: string, a: number | null, b: number | null, digits: number) => [name, usd(a, digits), usd(b, digits), a === null || b === null ? "-" : signed(a - b, digits)];
          return [
            `<h2>So với ${escape(label(beside.name))}</h2>`,
            table([
              ["Chỉ số", label(m.name), label(beside.name), "Chênh lệch"],
              rate("Đúng cả hai", (x) => x.both),
              rate("Đúng câu 1", (x) => x.goal),
              rate("Đúng câu 2", (x) => x.follow),
              rate("Đúng bước sai", (x) => stepOf(x.name)),
              cases(`Bắt được dùng sai (trên ${score.keyFollows.broken})`, (x) => x.caught),
              cases(`Dùng đúng bị gọi là sai (trên ${score.keyFollows.full})`, (x) => x.alarm),
              number("Giây mỗi case", m.secondsPerCase, beside.secondsPerCase, 1),
              number("Tiền mỗi case (USD; Claude: không cache)", m.costPerCase, besideCost!, 5),
            ]),
          ].join("");
        })
        .join("")
    : "";

  const filterPart = filters.length
    ? [
        "<h2>Lọc: một model đọc trước, model sau chỉ đọc phần còn lại</h2>",
        "<p>Giữ câu trả lời của model trước khi nó nói việc đã xong (yes) và làm đúng skill (full); mọi case khác, kể cả case lỗi, hỏi model sau. Tính từ câu trả lời đã lưu, không gọi thêm model. Tiền và thời gian gồm cả hai lần gọi.</p>",
        modelTable(filters.map((f) => f.row), "model sau"),
      ].join("")
    : "";

  const bySource = [...new Set(o.caseList.map((c) => c.source))].map((source) => {
    const ids = new Set(o.caseList.filter((c) => c.source === source).map((c) => c.id));
    const part = scoreRuns({ key: Object.fromEntries(Object.entries(o.key).filter(([id]) => ids.has(id))), runs, cases: o.cases, prices: o.prices });
    return row(`Đúng cả hai, nguồn ${SOURCES[source] ?? source} (${ids.size} case)`, (_, i) => rate(part.runs[i]!.both));
  });

  const summary = [
    row("", column),
    row(`Đúng cả hai (cổng ${percent(GATE)}) [khoảng 95%]`, (r) => `${rate(r.both)} [${wilson(r.both.right, r.both.n).map((x) => Math.round(x * 100)).join("–")}]`),
    row("Đúng câu 1 (việc có xong)", (r) => rate(r.goal)),
    ...GOALS.map((g) => row(`— ${g}: ${LABELS.goal[g]} (${score.keyGoals[g]})`, (r) => rate(r.byGoal[g]))),
    row("Đúng câu 2 (làm theo skill)", (r) => rate(r.follow)),
    ...FOLLOWS.map((f) => row(`— ${f}: ${LABELS.follow[f]} (${score.keyFollows[f]})`, (r) => rate(r.byFollow[f]))),
    row("Đúng bước sai, khi đáp án là broken", (r) => rate(r.step)),
    row("Bằng chứng hợp lệ", (r) => (r.evidence.n ? `${r.evidence.right}/${r.evidence.n}` : "không có")),
    row("Câu trả lời lỗi", (r) => Object.entries(r.failures).map(([name, n]) => `${name} ${n}`).join(", ") || "không"),
    row("Ổn định giữa các lần", (r) => {
      const s = score.stability[nameOf(r)];
      return s ? `${s.same}/${s.n}` : "một lần chạy";
    }),
    row("Thời gian giữa / chậm nhất (giây)", (r) => (r.wallMs ? `${(r.wallMs.median / 1000).toFixed(1)} / ${(r.wallMs.max / 1000).toFixed(1)}` : "không có")),
    row("Token vào / ra / suy luận", (r) => `${r.tokens.prompt} / ${r.tokens.completion} / ${r.tokens.reasoning ?? "không có"}`),
    row("Tiền một lần chạy (USD)", (r) => costs(r.cost, r.route === "claude-code" ? dry.score.runs[score.runs.indexOf(r)]!.cost : undefined, 4)),
    row("Mức suy luận", (r) => r.effort ?? (r.route === "jev" ? "không có" : "mặc định của gateway")),
  ];

  const gave = score.runs.map((r) => {
    const wrong = QUESTIONS.flatMap((q) => Object.entries(q === "goal" ? r.goalGave : r.followGave).map(([instead, n]) => `${QUESTION_NAMES[q]} ${instead}: ${n}`));
    return [column(r), wrong.join("; ") || "không sai case nào"];
  });
  const own = o.caseList.filter((c) => c.signal);
  const signal = (s: NonNullable<CaseInfo["signal"]>) => [s.interrupted && "người dùng ngắt agent", s.correction && "người dùng sửa ngay sau đó", `${s.unmatchedSteps}/${s.steps} bước skill không có hành động khớp`].filter(Boolean).join("; ");

  const graders = score.graders!;
  // A grader case whose answer did not fit the output limit of the other calls.
  const unlimited = o.graders.flatMap((run) =>
    o.caseList.filter((c) => run.cases[c.id]?.limitOutput === false && !run.cases[c.id]!.error).map((c) => `${c.case}: ${run.settings.model} trả lời khi không có giới hạn output 4.096 token.`),
  );
  const decided = Object.values(o.key).flatMap((k) => QUESTIONS.filter((q) => k.source[q] === "Human")).length;
  const limits = [
    `${score.n} case là ít: với 40 case, khoảng tin cậy 95 % của một tỷ lệ 80 % là khoảng 65–90 %. Cửa sổ ${points} điểm không chứng minh hai model khác nhau.`,
    "Đáp án do hai model chấm cùng một hãng (Anthropic) và người duyệt; lỗi chung của hai model vẫn còn sau khi chúng đồng ý.",
    `Trong đáp án, người duyệt quyết định ${decided} câu; các câu còn lại là chỗ hai model chấm đồng ý.`,
    "Định nghĩa được đổi sau khi đã thấy câu trả lời đầu tiên của JEV và Luna: bốn loại cũ gộp hai việc vào một nhãn (việc có xong không, và agent có làm theo skill không), nên được tách thành hai câu hỏi. Câu trả lời cũ không được chấm.",
    "Prompt được sửa một lần sau khi xem câu trả lời của 5 case dev (không thuộc 40 case thi), trước khi chốt đáp án.",
    `Mỗi lần gọi qua Claude Code (model chấm${claude.length ? " và model Claude dự thi" : ""}), Claude Code tự thêm vài khối ngữ cảnh: dòng thanh toán, dòng giới thiệu agent, lời nhắc có email tài khoản và khối mô tả môi trường máy.`,
    "Hai nguồn case khác nhau: case team lấy từ bản ghi của proxy, task do nhãn chia task; case phiên riêng lấy từ file trên máy, task là cả cửa sổ (tối đa 3 yêu cầu trước và 10 sau khi nạp skill). Kết quả tool bị cắt theo luật của bản export team.",
    "Không đo được judge trên phiên khác hẳn (team khác, provider khác) hay với phiên bản prompt khác.",
    "Bộ đọc lấy đối tượng JSON trong câu trả lời; văn bản trước nó (kể cả khối <think>) bị bỏ qua, cho mọi model.",
    `Giá là giá niêm yết; ${claude.length ? "phí ghi cache chỉ tính cho model Claude" : "không tính phí ghi cache"}. Thời gian đo qua gateway dùng chung, mỗi lần một lần gọi; thời gian nghỉ giữa các lần gọi không tính.`,
    "Luật của JEV được chốt trước khi chạy và không chỉnh trên 40 case. Giá JEV dùng ở đây là 0,042 USD/triệu token; giá giới thiệu 0,021 đến 31/12/2026. JEV không đưa bằng chứng hay lý do.",
  ];

  /** What happened to the runs, and what the Human may look at: each line is from the run files and the key. */
  const notes: string[] = [];
  for (const partial of o.runs.filter((r) => !runs.includes(r))) {
    const answered = Object.entries(partial.cases).filter(([, r]) => r.parsed && !r.error);
    notes.push(`${label(nameOf(partial.settings))} chạy dở, không nằm trong bảng: chỉ ${answered.length} trong ${score.n} case có câu trả lời, trong đó ${answered.filter(([id, r]) => correct(id, r.parsed!)).length} case đúng cả hai câu.`);
  }
  if (!passing.length && score.runs.every((r) => r.route !== "gateway" || r.run === 1)) {
    notes.push(`Vòng 2 (chạy lại hai model tốt nhất) không chạy: chưa model ${claude.length ? "GPT " : ""}nào đạt ${percent(GATE)}, và chạy thêm tốn tiền và thời gian.`);
  }
  const high = runs.find((r) => r.settings.route === "gateway" && r.settings.effort === "high")?.settings;
  if (high) {
    notes.push("Mức 'suy nghĩ kỹ' được thêm sau khi đã thấy điểm đầu tiên của mức không suy nghĩ thêm.");
    notes.push(`'Suy nghĩ kỹ' là reasoning_effort high, giới hạn output ${high.maxTokens.toLocaleString("vi-VN")} token, timeout ${high.timeoutMs / 1000} giây. 'Không suy nghĩ thêm' là cách server hiện gọi: không gửi tham số suy luận, giới hạn output 4.096 token. Gateway không báo số token suy luận của model GPT.`);
  }
  // Where the models without more reasoning say the same and the key says otherwise, the key can be the wrong one.
  const plain = runs.filter((r) => r.settings.route === "gateway" && !fromFpt(r.settings.model) && !r.settings.effort && r.settings.run === 1);
  if (plain.length > 1) {
    const all = o.caseList.filter((c) => plain.every((r) => r.cases[c.id]?.parsed && !r.cases[c.id]!.error));
    const differ = all.filter((c) => {
      const [first, ...rest] = plain.map((r) => r.cases[c.id]!.parsed!);
      return rest.every((a) => a.goal === first!.goal && a.follow === first!.follow) && !correct(c.id, first!);
    });
    const who = plain.map((r) => r.settings.model).join(" và ");
    notes.push(`Ở ${differ.length} trong ${all.length} case, ${who} (không suy nghĩ thêm) trả lời giống nhau cả hai câu nhưng khác đáp án${differ.length ? `: ${differ.map((c) => c.case).join(", ")}. Bạn có thể xem lại các case này: đáp án cũng có thể sai ở đó. Đáp án chưa đổi.` : "."}`);
  }
  const others = runs.filter((r) => fromFpt(r.settings.model));
  if (others.length) {
    notes.push(`${[...new Set(others.map((r) => r.settings.model))].join(", ")} là model của hãng khác với hai model chấm (Anthropic), như các model GPT.`);
    notes.push(`${[...new Set(others.map((r) => r.settings.model))].join(", ")} không nằm trong phép chọn tự động${claude.length ? ", như các model Claude" : ""}: phép chọn chỉ xét model GPT. Dấu ở cột "Kém GPT tốt nhất không quá ${points} điểm" trên dòng đó chỉ để tham khảo.`);
    for (const run of others) {
      const { model, effort, maxTokens, timeoutMs } = run.settings;
      const thinking = reasoned(nameOf(run.settings));
      const setting = effort ? `reasoning_effort ${effort}` : `không gửi tham số suy luận${thinking ? `; mặc định của model có suy nghĩ (${thinking.toLocaleString("vi-VN")} token suy luận trên ${Object.keys(run.cases).length} case)` : ""}`;
      notes.push(`${model} chạy qua gateway với giới hạn output ${maxTokens.toLocaleString("vi-VN")} token, timeout ${timeoutMs / 1000} giây, ${setting}.`);
      const price = o.prices[model];
      if (price) notes.push(`Giá niêm yết của ${model}: ${price.input} / ${price.output} USD cho một triệu token vào / ra; nguồn ${price.source}, ngày ${price.date}.`);
    }
  }
  if (claude.length) {
    const graderModels = o.graders.map((g) => g.settings.model).join(", ");
    const efforts = [...new Set(claudeRuns.map((r) => r.settings.effort ?? "mặc định"))].join(" và ");
    notes.push(`${claudeModels} cùng một hãng (Anthropic) với hai model chấm (${graderModels}), nên có lợi thế khi so với đáp án này.`);
    notes.push("Chi phí ghi cache tính theo giá cache 1 giờ (bằng chi phí Claude Code ghi lại). Một server gọi API không ghi cache sẽ trả gần cột giá input.");
    // Another run on the same cases wrote this cache: a first run would pay the input price, or the price of a write.
    const total = (run: RunFile, field: "prompt" | "cacheRead") => Object.values(run.cases).reduce((n, r) => n + (r.tokens?.[field] ?? 0), 0);
    const cached = claudeRuns.filter((r) => total(r, "cacheRead") > total(r, "prompt") / 2).map((r) => label(nameOf(r.settings)));
    if (cached.length) notes.push(`${cached.join(", ")}: phần lớn prompt được đọc lại từ cache mà lần chạy trước trên cùng các case đã ghi, nên số tiền đầu (có cache) thấp hơn một lần chạy mới. Khi so tiền giữa các model và các mức, dùng số 'không ghi cache' (mọi token đầu vào tính theo giá input).`);
    if (claudeModels.includes("sonnet")) notes.push("Sonnet cũng đã sắp xếp sơ bộ các case phiên riêng và viết ghi chú cho trang duyệt đầu tiên (không phải một phần của đáp án mới).");
    if (claudeModels.includes("claude-haiku-5-5")) notes.push("Haiku 5.5 cũng đã chia ranh giới task của các case team.");
    const limits = [...new Set(claudeRuns.map((r) => `${r.settings.model} ${r.settings.maxTokens.toLocaleString("vi-VN")} token`))].join(", ");
    notes.push(`${claudeModels} chạy qua Claude Code, cùng cách gọi như model chấm (không qua proxy, không tool, advisor tắt), ở effort ${efforts}; giới hạn output: ${limits}. Giá tính trên token mà Claude Code báo, gồm cả khối ngữ cảnh nó tự thêm; phần đọc cache tính giá cache. Thời gian gồm cả lúc khởi động chương trình, nên không so trực tiếp với model GPT qua gateway.`);
  }
  const notePart = notes.length ? `\n<h2>Cần biết khi đọc bảng</h2>\n<ul>${notes.map((n) => `<li>${escape(n)}</li>`).join("")}</ul>` : "";

  // A run that was resumed with a later commit of the tool names both.
  const commits = runs.map((r) => [`${r.settings.model} run ${r.settings.run}`, (r.settings as { commit?: string }).commit]).filter((c) => c[1]);
  const code = commits.length ? `<p>Phiên bản code của các lần chạy: ${escape(commits.map(([name, c]) => `${name}: ${c}`).join("; "))}.</p>` : "";
  const verdict = winner
    ? `<p class="pick">Chọn: <b>${escape(label(winner))}</b> — rẻ nhất trong các model GPT đạt từ ${percent(GATE)} đúng cả hai câu và kém model GPT tốt nhất không quá ${points} điểm.</p>`
    : `<p class="pick">Không model GPT nào đạt ${percent(GATE)} đúng cả hai câu.</p>`;
  const stepNote = betterOnStep.length ? `<p><b>Lưu ý:</b> ${escape(betterOnStep.map(label).join(", "))} cũng đạt cổng và chỉ đúng bước sai cao hơn model được chọn hơn ${points} điểm.</p>` : "";

  const outside = [...score.models.filter((m) => m.route === "jev"), ...(cascade ? [cascade] : [])];
  const jevPart = outside.length
    ? [
        "<h2>Ngoài việc chọn: JEV (chỉ để tham khảo)</h2>",
        "<p>Trang này không chọn hay loại JEV: bạn quyết định. Kết hợp được tính từ câu trả lời đã lưu, không gọi thêm model, với lần chạy 1 của GPT.</p>",
        modelTable(outside),
        combined
          ? table([
              [`JEV với ${label(combined.cascade.best)}`, "Khi giống nhau: số case / đúng", "Khi khác nhau: số case / JEV đúng / GPT đúng"],
              ...QUESTIONS.map((q) => {
                const a = combined.agreement[q];
                return [QUESTION_NAMES[q], `${a.agree.n} / ${a.agree.right}`, `${a.differ.n} / ${a.differ.jevRight} / ${a.differ.gptRight}`];
              }),
            ])
          : "",
      ].join("")
    : "";

  const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kết quả chọn model skill judge</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1200px;margin:0 auto;padding:16px}table{border-collapse:collapse;display:block;overflow-x:auto;margin:8px 0}td,th{border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top}.pick{font-size:18px;background:#f0f6ee;padding:10px;border-radius:6px}</style></head>
<body>
<h1>Kết quả chọn model cho skill judge</h1>
<p>Một case là đúng khi đúng cả hai câu: câu 1 (việc được giao đã xong chưa) và câu 2 (agent có làm theo skill không).</p>
${verdict}${stepNote}
${modelTable(score.models.filter((m) => m.route !== "jev"))}${claudePart}${besidePart}${notePart}
<p>Hai model chấm đáp án giống nhau (mức trần): câu 1 ${rate(graders.goal)}, câu 2 ${rate(graders.follow)}, cả hai ${rate(graders.both)}.</p>
${unlimited.map((line) => `<p>${escape(line)}</p>`).join("")}
${filterPart}
${jevPart}
<h2>Từng lần chạy (N = ${score.n} case, 1 case = ${(100 / score.n).toFixed(1)} điểm)</h2>
${table(summary)}
${code}
<h2>Model đã đưa gì thay cho đáp án (đáp án → model đưa: số case)</h2>
${table([["Lần chạy", "Sai ở đâu"], ...gave])}
<h2>Theo nguồn case</h2>
${table([row("", column), ...bySource])}
<p>Case phiên riêng được chọn theo tín hiệu và nhãn sơ bộ:</p>
${table([["Case", "Tín hiệu"], ...own.map((c) => [c.case, signal(c.signal!)])])}
<h2>Chi phí chọn case ở giai đoạn 1 (tính riêng, không nằm trong tiền của model thi)</h2>
${costTable(o.selection)}${devPart}
<h2>Những điều chưa chứng minh được</h2>
<ul>${limits.map((l) => `<li>${escape(l)}</li>`).join("")}</ul>
</body></html>
`;
  writeFileSync(o.out, html);
  return { winner, passing, betterOnStep, best: combined?.cascade.best ?? null, columns: score.runs.length, bytes: Buffer.byteLength(html) };
}
