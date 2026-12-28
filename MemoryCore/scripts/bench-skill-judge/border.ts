/**
 * The task borders that a model finds in the masked windows of team cases, against their labels: Core `splitHistory`
 * unchanged, on the `claude` route of the runner. It writes ids, counts and verdicts, never a line of a window.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { historyLines, splitHistory } from "../../src/skill-suggestions/split.js";
import type { SessionItem } from "../../src/skill-suggestions/worker.js";
import { callClaude, onePass } from "./run.js";

export interface BorderOptions {
  /** The folder of a search that wrote team windows. */
  out: string;
  claudeBin: string;
  model: string;
  /** Every call of the phase for task borders, so that the cap holds over all runs. */
  ledger: string;
  cap: number;
}

interface Expected {
  case: string;
  id: string;
  after: number;
  /** The item of the load. */
  load: string;
  endInWindow: boolean;
  /** The window reaches the end of its session, so a task on its last line has ended there. */
  sessionEnd: boolean;
  taskStart: string;
  taskEnd: string | null;
}

interface Call {
  purpose: string;
  case?: string;
  after?: number;
  tokens?: number | null;
  costUSD?: number | null;
  onePass?: boolean;
  /** Why a call was not one pass shows in these. */
  turns?: number;
  iterationTypes?: string[];
  models?: string[];
  output?: number | null;
  error?: string | null;
}

type Verdict = "equal" | "different" | "not found" | "no answer" | "not run";

interface Row {
  case: string;
  after: number;
  endInWindow: boolean;
  verdict: Verdict;
  correct: boolean;
  startEqual: boolean | null;
  checkErrors: number | null;
  calls: number;
  tokens: number;
  costUSD: number;
}

export async function checkBorders(o: BorderOptions) {
  const expected = JSON.parse(readFileSync(join(o.out, "team-border.json"), "utf8")) as Expected[];
  const ledger = existsSync(o.ledger) ? (JSON.parse(readFileSync(o.ledger, "utf8")) as { calls: Call[] }) : { calls: [] as Call[] };
  const rows: Row[] = [];

  for (const row of expected) {
    const items = readFileSync(join(o.out, "team-windows", `after-${row.after}`, `${row.id}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string });
    const lines = historyLines(items.map((i) => ({ ...i, call: "", key: i.id }) as unknown as SessionItem));
    const made: Call[] = [];
    let capped = false;
    const llm = {
      run: async ({ systemPrompt, prompt, timeoutMs }: { systemPrompt?: string; prompt: string; timeoutMs?: number }) => {
        if (ledger.calls.length >= o.cap) {
          capped = true;
          throw new Error("the call cap is reached");
        }
        const reply = await callClaude({ claudeBin: o.claudeBin, model: o.model, limitOutput: false } as Parameters<typeof callClaude>[0], systemPrompt ?? "", prompt, timeoutMs ?? 900_000);
        const clean = !reply.error && onePass(o.model, reply);
        const cost = (reply.usageByModel as Record<string, { costUSD?: number }> | undefined)?.[o.model]?.costUSD;
        const call: Call = { purpose: "border", case: row.case, after: row.after, tokens: reply.tokens?.total ?? null, costUSD: cost ?? null, onePass: clean, turns: reply.turns, iterationTypes: reply.iterationTypes, models: Object.keys((reply.usageByModel ?? {}) as object), output: reply.tokens?.completion ?? null, error: reply.error };
        made.push(call);
        ledger.calls.push(call);
        // Written after each call, so that a stopped run still counts against the cap.
        writeFileSync(o.ledger, `${JSON.stringify(ledger, null, 2)}\n`);
        if (!clean) throw new Error("the call did not give one pass of the model");
        return reply.raw ?? "";
      },
    };

    let verdict: Verdict = "no answer";
    let startEqual: boolean | null = null;
    let checkErrors: number | null = null;
    try {
      const split = await splitHistory({ llm, provider: "claude-code" } as never, lines, () => true);
      checkErrors = split!.errors.length;
      const loadLine = lines.find((l) => l.item.id === row.load)?.id;
      const task = split!.tasks.find((t) => loadLine !== undefined && t.ids.includes(loadLine));
      if (task) {
        const places = task.ids.map((id) => lines.findIndex((l) => l.id === id));
        const last = Math.max(...places);
        // A task that runs to the edge of the window may go on: its end is not in the window.
        const found = last < lines.length - 1 || row.sessionEnd;
        verdict = !found ? "not found" : row.endInWindow && lines[last]!.item.id === row.taskEnd ? "equal" : "different";
        startEqual = lines[Math.min(...places)]!.item.id === row.taskStart;
      }
    } catch {
      if (capped) verdict = "not run";
    }
    rows.push({
      case: row.case,
      after: row.after,
      endInWindow: row.endInWindow,
      verdict,
      correct: row.endInWindow ? verdict === "equal" : verdict === "not found",
      startEqual,
      checkErrors,
      calls: made.length,
      tokens: made.reduce((n, c) => n + (c.tokens ?? 0), 0),
      costUSD: made.reduce((n, c) => n + (c.costUSD ?? 0), 0),
    });
  }

  const sizes = [...new Set(expected.map((r) => r.after))];
  const correct = Object.fromEntries(sizes.map((size) => [String(size), `${rows.filter((r) => r.after === size && r.correct).length} of ${rows.filter((r) => r.after === size).length}`]));
  const result = { model: o.model, rows, correct, callsUsed: ledger.calls.length, cap: o.cap };
  writeFileSync(join(o.out, "border-results.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
