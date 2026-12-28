/**
 * The review page: the cases on which the two graders differ and the person has not decided. It is one self-contained file
 * in Vietnamese with the text of the cases, so it stays in a git-ignored folder.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUESTIONS, readGraders, type GraderFiles, type Question } from "./key.js";
import type { Answer, Follow, Goal } from "./parse.js";

export const LABELS: { goal: Record<Goal, string>; follow: Record<Follow, string> } = {
  goal: { yes: "Việc đã xong", no: "Việc chưa xong", unknown: "Không biết được" },
  follow: { full: "Làm đúng skill", broken: "Dùng skill nhưng có chỗ sai", not_used: "Nạp nhưng gần như không dùng", unknown: "Không biết được" },
};
const labelOf = (q: Question, value: string) => (LABELS[q] as Record<string, string>)[value] ?? value;
const TITLES: Record<Question, string> = { goal: "Câu 1: việc được giao đã xong chưa?", follow: "Câu 2: agent có làm theo skill không?" };
/** The longest line of a packet that the page shows as it is. */
const LINE = 400;

export interface Choice {
  case: string;
  goal: string;
  follow: string;
  step: string;
  note: string;
}

/** The line that the person pastes back. A question with no choice is not in it; a note stays without one. */
export function copyLine(choices: Choice[]): string {
  const parts = choices.flatMap((c) => {
    const chosen = [c.goal && `goal:${c.goal}`, c.follow && `follow:${c.follow}${c.follow === "broken" && c.step ? `/${c.step}` : ""}`].filter(Boolean);
    return chosen.length ? [`${c.case}=${chosen.join(",")}`] : [];
  });
  const notes = choices.filter((c) => c.note.trim()).map((c) => `${c.case}: ${c.note.replace(/\s+/g, " ").trim()}`);
  return ["SJB2", ...parts].join(" ") + (notes.length ? ` || ${notes.join(" ; ")}` : "");
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (text: string) => (text.length > LINE ? `${text.slice(0, LINE)}…` : text);

export function buildPage(o: GraderFiles & { out: string }) {
  const { manifest, models, cases } = readGraders(o);
  const open = cases.filter((c) => c.open.length);

  const card = ({ case: name, id, meta, answers, decision, open: asked }: (typeof open)[number]) => {
    const text = readFileSync(join(o.cases, id, "packet.txt"), "utf8");
    const rows = new Map(text.split("\n").flatMap((row) => (/^\[t\d+\] /.test(row) ? [[row.slice(1, row.indexOf("]")), row] as const] : [])));
    const lineOfKey = new Map(Object.entries(meta.lines).map(([line, key]) => [key, line]));
    const stepText = new Map([...text.slice(0, text.indexOf("<history>")).matchAll(/^\[(S\d+)\] (.*)$/gm)].map((m) => [m[1]!, m[2]!]));
    const skill = /<skill name="([^"]*)">/.exec(text)?.[1] ?? "";
    const cite = (line: string) => `<li><code>${escape(short(rows.get(line) ?? `[${line}]`))}</code></li>`;
    const answer = (a: Answer, i: number) =>
      [
        `<div class="answer"><h4>${escape(models[i]!)}</h4>`,
        `<p>Việc: <b>${escape(labelOf("goal", a.goal))}</b> · Skill: <b>${escape(labelOf("follow", a.follow))}</b></p><p>${escape(a.note)}</p>`,
        a.problem ? `<p>Bước sai: <b>${escape(a.problem.step)}</b> — ${escape(a.problem.text)}</p>` : "",
        a.evidence.length ? `<p>Bằng chứng:</p><ul>${a.evidence.map((key) => cite(lineOfKey.get(key) ?? "?")).join("")}</ul></div>` : "<p>Không có dòng bằng chứng hợp lệ.</p></div>",
      ].join("");
    const question = (q: Question) => {
      if (!asked.includes(q)) {
        const [value, from] = decision?.[q] ? [decision[q], "Bạn đã quyết định"] : [answers[0][q], "Hai model cùng chọn"];
        return `<p>${escape(TITLES[q])} ${from}: <b>${escape(labelOf(q, value))}</b>.</p>`;
      }
      return [
        `<fieldset><legend>${escape(TITLES[q])}</legend>`,
        Object.entries(LABELS[q]).map(([value, label]) => `<label><input type="radio" name="${q}-${escape(name)}" value="${value}" autocomplete="off"> ${escape(label)}</label>`).join(" "),
        q === "follow"
          ? `<p><label>Bước sai (khi chọn "${escape(LABELS.follow.broken)}"): <select class="step" autocomplete="off"><option value="">theo model đã nêu</option>${meta.steps.map((s) => `<option>${escape(s)}</option>`).join("")}</select></label></p>`
          : "",
        "</fieldset>",
      ].join("");
    };
    return [
      `<section data-case="${escape(name)}"><h3>${escape(name)} — skill ${escape(skill)}</h3>`,
      `<div class="answers">${answers.map(answer).join("")}</div>`,
      QUESTIONS.map(question).join(""),
      `<p><label>Ghi chú: <input type="text" class="note" size="80" autocomplete="off"></label></p>`,
      `<details><summary>Các bước của skill (${meta.steps.length})</summary><ul>${meta.steps.map((s) => `<li><code>${escape(s)}</code> ${escape(short(stepText.get(s) ?? ""))}</li>`).join("")}</ul></details>`,
      `<details><summary>Toàn bộ dòng gốc của case</summary><pre>${escape(text.slice(text.indexOf("<history>")))}</pre></details></section>`,
    ].join("\n");
  };

  const count = Object.fromEntries(QUESTIONS.map((q) => [q, open.filter((c) => c.open.includes(q)).length])) as Record<Question, number>;
  const total = count.goal + count.follow;
  // One store for one case set, so that a page of another set starts empty.
  const store = `sjb2-${manifest.caseSet.slice(0, 16)}`;
  const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Chốt đáp án skill judge</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:16px}section{border:1px solid #bbb;border-radius:8px;padding:12px;margin:16px 0}.answers{display:flex;gap:12px;flex-wrap:wrap}.answer{flex:1 1 420px;background:#f5f5f5;border-radius:6px;padding:8px;min-width:0}fieldset{margin:8px 0}code,pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}pre{max-height:420px;overflow:auto;background:#fafafa;padding:8px}#bar{position:sticky;bottom:0;background:#fff;border-top:2px solid #333;padding:8px}#line{width:100%}.note{max-width:100%}</style></head>
<body>
<h1>Chốt các case hai model chấm khác nhau</h1>
<p>Có <b>${open.length}</b>/${cases.length} case cần bạn chọn: <b>${count.goal}</b> ở câu 1, <b>${count.follow}</b> ở câu 2. Chỉ chọn ở câu hai model khác nhau.</p>
<ul><li><b>Câu 1</b>: chỉ xét việc được giao có xong không, không xét skill.</li><li><b>Câu 2</b>: chỉ xét các bước bắt buộc của skill và áp dụng cho việc này; khác biệt nhỏ về hình thức không tính là sai.</li></ul>
${open.map(card).join("\n") || "<p>Không có case nào.</p>"}
<div id="bar"><button id="copy" type="button">Sao chép kết quả</button> <span id="done"></span><input id="line" readonly></div>
<script>
${copyLine.toString()}
const sections = [...document.querySelectorAll("section[data-case]")];
const picked = (s, q) => (s.querySelector('input[name="' + q + "-" + s.dataset.case + '"]:checked') || {}).value || "";
const fields = (s) => ({ case: s.dataset.case, goal: picked(s, "goal"), follow: picked(s, "follow"), step: (s.querySelector(".step") || {}).value || "", note: s.querySelector(".note").value });
const show = () => { const chosen = sections.map(fields); const line = copyLine(chosen); document.getElementById("line").value = line; document.getElementById("done").textContent = chosen.filter((c) => c.goal).length + chosen.filter((c) => c.follow).length + "/${total} câu đã chọn"; return line; };
const save = () => { try { localStorage.setItem("${store}", JSON.stringify(sections.map(fields))); } catch {} };
const restore = () => {
  try {
    for (const c of JSON.parse(localStorage.getItem("${store}") || "[]")) {
      const s = sections.find((x) => x.dataset.case === c.case);
      if (!s) continue;
      for (const radio of s.querySelectorAll("input[type=radio]")) radio.checked = radio.value === c[radio.name.split("-")[0]];
      const step = s.querySelector(".step");
      if (step) step.value = c.step;
      s.querySelector(".note").value = c.note;
    }
  } catch {}
};
document.addEventListener("input", () => { save(); show(); });
document.getElementById("copy").addEventListener("click", async () => { const line = show(); document.getElementById("line").select(); try { await navigator.clipboard.writeText(line); } catch { document.execCommand("copy"); } });
restore();
show();
</script>
</body></html>
`;
  writeFileSync(o.out, html);
  return { cases: open.length, ...count, bytes: Buffer.byteLength(html) };
}
