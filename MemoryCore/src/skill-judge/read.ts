/**
 * What the read routes give of the judgements: the answer of one use, and the counts over the uses that a caller may count.
 * Of the source of a judgement only its name goes out. Its tokens and its digest are on no read route.
 */

import type { CitedItem, ReadRow } from "./store.js";

/** A score needs this many uses with a judged `follow`. */
const MIN_SCORED = 5;
const WEEK_MS = 7 * 24 * 60 * 60_000;
const WEEKS = 5;

export interface JudgedUse {
  /** The time of the load. */
  ts: number;
  /** The version of the skill that was loaded, or "unknown". */
  version: number | string;
  row: ReadRow;
}

/** The answer of one use. `messageId` finds the message that shows a cited item. */
export function judgementOf(row: ReadRow, messageId: (item: CitedItem) => string | null) {
  return {
    status: row.status,
    // The code only: a reason can hold a place in our own code.
    reason: row.reason.split(" ")[0] || null,
    task_label: row.taskLabel,
    goal: row.goal,
    follow: row.follow,
    note: row.note,
    problem: row.problemStep ? { step: JSON.parse(row.problemStep) as { id: string; line: string }, text: row.problemText } : null,
    correction: row.correction,
    evidence: (JSON.parse(row.evidence ?? "[]") as CitedItem[]).map((item) => ({ item_key: item.key, message_id: messageId(item) })),
    // A waiting row holds the source and the model of its last try, which answered nothing.
    source_name: row.status === "waiting" ? null : row.sourceName || null,
    model: row.status === "waiting" ? null : row.model,
    thinking: row.status === "waiting" ? null : row.thinking,
    prompt_version: row.status === "waiting" ? null : row.promptVersion,
    judged_at: row.judgedAt === null ? null : new Date(row.judgedAt).toISOString(),
  };
}

function tally(uses: readonly JudgedUse[]) {
  const count = (field: "goal" | "follow", value: string) => uses.filter((u) => u.row[field] === value).length;
  const [full, broken, notUsed] = [count("follow", "full"), count("follow", "broken"), count("follow", "not_used")];
  const [yes, no] = [count("goal", "yes"), count("goal", "no")];
  const scored = full + broken + notUsed;
  return {
    full, broken, not_used: notUsed, follow_unknown: count("follow", "unknown"),
    goal_yes: yes, goal_no: no, goal_unknown: count("goal", "unknown"),
    score: scored >= MIN_SCORED ? (full / scored) * 100 : null,
    goal_share: yes + no ? yes / (yes + no) : null,
    models: [...new Set(uses.flatMap((u) => u.row.model ?? []))].sort(),
  };
}

/** The counts of these uses: all of them, those of each known version, and those of each of the last five weeks. */
export function scoreOf(uses: readonly JudgedUse[], now: number) {
  const judged = uses.filter((u) => u.row.status === "judged");
  const versions = [...new Set(judged.map((u) => u.version).filter((v) => v !== "unknown"))];
  return {
    ...tally(judged),
    versions: versions
      .sort((a, b) => String(a).localeCompare(String(b), "en", { numeric: true }))
      .map((version) => ({ version, ...tally(judged.filter((u) => u.version === version)) })),
    weeks: Array.from({ length: WEEKS }, (_, i) => {
      const [from, to] = [now - (WEEKS - i) * WEEK_MS, now - (WEEKS - i - 1) * WEEK_MS];
      return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...tally(judged.filter((u) => u.ts >= from && u.ts < to)) };
    }),
  };
}
