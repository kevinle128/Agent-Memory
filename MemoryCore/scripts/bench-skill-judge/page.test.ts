import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pageCases, writeNotes } from "./notes.js";
import { buildPage, copyLine } from "./page.js";
import { temp } from "./test-support.js";

/** A packet folder of one case with two lines, and a text that would break a page that did not escape it. */
function packets() {
  const folder = temp();
  mkdirSync(join(folder, "c1"));
  writeFileSync(join(folder, "c1", "packet.txt"), '<skill name="review">\n[S1] - Read the change\n</skill>\n\n<mode>plain</mode>\n<history>\n## Recent items\n[t1] USER: Review </script><img src=x>\n[t2] TOOL: Read(a)\n</history>');
  writeFileSync(join(folder, "c1", "packet.meta.json"), JSON.stringify({ lines: { t1: "i1", t2: "i2" }, steps: ["S1"] }));
  return folder;
}

function fakeClaude(answer: object) {
  const path = join(temp(), "claude");
  writeFileSync(
    path,
    `#!${process.execPath}
require("node:fs").readFileSync(0, "utf8");
const model = process.argv[process.argv.indexOf("--model") + 1];
process.stdout.write(JSON.stringify({ is_error: false, result: ${JSON.stringify(JSON.stringify(answer))}, num_turns: 1, usage: { iterations: [] }, modelUsage: { [model]: { inputTokens: 30, outputTokens: 10, costUSD: 0.01 } } }));
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe("cases of the review page", () => {
  it("takes every differing case and at most 10 agreed ones by the seed", () => {
    const cases = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${String(i).padStart(2, "0")}`, { agreed: i >= 4 }]));
    const chosen = pageCases({ cases }, 20261226);
    expect(chosen.differing).toEqual(["c00", "c01", "c02", "c03"]);
    expect(chosen.agreed).toHaveLength(10);
    expect(pageCases({ cases }, 20261226).agreed).toEqual(chosen.agreed);
  });
});

describe("notes of a case", () => {
  it("drops a statement that names a missing item or gives a verdict, and makes no call past the cap", async () => {
    const answer = {
      task: "Xem lại thay đổi.",
      skill: "Đọc thay đổi (S1).",
      happened: [
        { text: "Agent đọc file a.", items: ["t2"] },
        { text: "Có người yêu cầu.", items: ["t9"] },
        { text: "Công việc thất bại.", items: ["t1"] },
      ],
    };
    const out = join(temp(), "notes.json");
    const folder = packets();
    mkdirSync(join(folder, "c2"));
    writeFileSync(join(folder, "c2", "packet.txt"), "a second case");
    const result = await writeNotes({ packets: folder, ids: ["c1", "c2"], claudeBin: fakeClaude(answer), model: "claude-sonnet-5-6", out, cap: 1 });
    expect(result.notes.c1!.happened).toEqual([{ text: "Agent đọc file a.", items: ["t2"] }]);
    expect(result.dropped).toEqual({ unknownItem: 1, verdictWord: 1 });
    expect([result.calls, result.errors.c2]).toEqual([1, "not run"]);
  });
});

describe("an earlier notes file", () => {
  it("is not reused for another model or other packets, and no call is made", async () => {
    const out = join(temp(), "notes.json");
    const o = { packets: packets(), ids: ["c1"], claudeBin: fakeClaude({ task: "a", skill: "b", happened: [] }), model: "claude-sonnet-5-6", out, cap: 2 };
    await writeNotes(o);
    const stored = readFileSync(out, "utf8");
    await expect(writeNotes({ ...o, model: "claude-opus-5-6" })).rejects.toThrow("another model");
    writeFileSync(join(o.packets, "c1", "packet.txt"), "changed");
    await expect(writeNotes(o)).rejects.toThrow("other packets");
    expect(readFileSync(out, "utf8")).toBe(stored);
  });
});

describe("copy line", () => {
  it("writes the chosen questions only, the step of a broken follow, and the notes at its end", () => {
    const choice = (name: string, goal: string, follow = "", step = "", note = "") => ({ case: name, goal, follow, step, note });
    expect(copyLine([choice("case-05", "no"), choice("case-07", "", "broken", "S3", "xem\nlại  t3"), choice("case-09", "yes", "full", "S2"), choice("case-11", "")])).toBe(
      "SJB2 case-05=goal:no case-07=follow:broken/S3 case-09=goal:yes,follow:full || case-07: xem lại t3",
    );
    // A note with no choice is not lost.
    expect(copyLine([choice("case-21", "", "", "", "chưa rõ")])).toBe("SJB2 || case-21: chưa rõ");
  });
});

describe("review page", () => {
  type Said = [goal: string, follow: string];
  /** Case 1 differs in goal. Case 2 agrees. Case 3 differs in both, and the person has decided its goal. */
  function built() {
    const folder = packets();
    const ids = ["c1", "c2", "c3"];
    for (const id of ids.slice(1)) {
      mkdirSync(join(folder, id));
      for (const file of ["packet.txt", "packet.meta.json"]) writeFileSync(join(folder, id, file), readFileSync(join(folder, "c1", file)));
    }
    writeFileSync(join(folder, "manifest.json"), JSON.stringify({ caseSet: "c", packets: {} }));
    const dir = temp();
    const file = (name: string, value: unknown) => {
      writeFileSync(join(dir, name), JSON.stringify(value));
      return join(dir, name);
    };
    const run = (model: string, said: Said[]) =>
      file(model + ".json", {
        settings: { model },
        promptSha256: "p",
        caseSetSha256: "c",
        cases: Object.fromEntries(
          said.map(([goal, follow], i) => [ids[i], { error: null, raw: JSON.stringify({ goal, follow, note: "lý do <b> " + model + " " + (i + 1), evidence: ["t2"], ...(follow === "broken" && { problem: { step: "S1", text: "bỏ bước đọc" } }) }) }]),
        ),
      });
    const out = join(dir, "review.html");
    const made = buildPage({
      cases: folder,
      caseFile: file("cases.json", ids.map((id, i) => ({ case: "case-0" + (i + 1), id }))),
      a: run("model-a", [["yes", "full"], ["yes", "full"], ["yes", "full"]]),
      b: run("model-b", [["no", "full"], ["yes", "full"], ["no", "broken"]]),
      decisions: file("decisions.json", { "case-03": { goal: "no" } }),
      out,
    });
    return { made, html: readFileSync(out, "utf8") };
  }
  const sectionOf = (html: string, name: string) => html.slice(html.indexOf('data-case="' + name + '"'), html.indexOf("</section>", html.indexOf('data-case="' + name + '"')));

  it("holds only the cases with an open question, and a choice for that question only", () => {
    const { made, html } = built();
    expect(made).toMatchObject({ cases: 2, goal: 1, follow: 1 });
    expect(html).not.toContain('data-case="case-02"');
    expect(sectionOf(html, "case-01")).toContain('name="goal-case-01"');
    expect(sectionOf(html, "case-01")).not.toContain('name="follow-case-01"');
    expect(sectionOf(html, "case-01")).not.toContain('class="step"');
    expect(sectionOf(html, "case-03")).toContain('name="follow-case-03"');
    expect(sectionOf(html, "case-03")).not.toContain('name="goal-case-03"');
    expect(sectionOf(html, "case-03")).toContain("Bạn đã quyết định");
    expect(sectionOf(html, "case-03")).toContain('class="step"');
  });

  it("shows both answers with their reasons and cited lines, escapes the text, and holds a script that runs", () => {
    const { html } = built();
    const first = sectionOf(html, "case-01");
    for (const text of ["model-a 1", "model-b 1", "TOOL: Read(a)"]) expect(first).toContain(text);
    expect(sectionOf(html, "case-03")).toContain("bỏ bước đọc");
    expect(html).not.toContain("<img src=x>");
    expect(html).not.toContain("lý do <b>");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
    // The copy function of the page is the tested one.
    expect(new Function(script.slice(0, script.indexOf("const sections")) + "; return copyLine;")()([{ case: "case-01", goal: "no", follow: "", step: "", note: "" }])).toBe("SJB2 case-01=goal:no");
    expect(html).toContain("localStorage.setItem");
    expect(html).toContain("sjb2-c");
  });
});
