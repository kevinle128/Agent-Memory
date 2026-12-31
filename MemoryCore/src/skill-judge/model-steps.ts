/**
 * The steps that call a model of a model source, one for each setting: the reasoning level of the step, the provider whose stop
 * it shows, and the test call of a save. Every input of a test is fixed and invented.
 */

import { readFileSync } from "node:fs";
import type { SkillModelName } from "../metadata/types.js";
import { PAIR_QUESTION, sides } from "../skill-suggestions/compare.js";
import { readWords, wordsInput } from "../skill-suggestions/judge.js";
import { jsonObject } from "../skill-suggestions/model.js";
import { PAIR_PROMPT } from "../skill-suggestions/prompts.js";
import { checkSplit, historyLines, renderHistory, splitWindowPrompt } from "../skill-suggestions/split.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { GROUP_PROMPT, groupInput, readGroupAnswer } from "./group.js";
import { IMPROVE_PROMPT, improveInput, readImproveAnswer, type ImproveInput } from "./improve.js";
import { packet } from "./packet.js";
import { parseAnswer } from "./parse.js";
import { ACTIVE_PROMPT } from "./prompt.js";

export interface SkillModelStep {
  level: string;
  /** The key of the stop of the provider that the step calls. */
  stop: "judge" | "model" | "pair" | "group" | "author";
  /** The word on the card for the reason of a stop, or null when it names no fault. */
  problem: (reason: string) => string | null;
  test: () => { system: string; user: string; isRight: (answer: string) => boolean };
}

/** The level of the step when the source has it, else no level. */
export const levelFor = (levels: string[], wanted: string): string => (levels.includes(wanted) ? wanted : "default");

/** The word on the card for each kind of fault of `callSource`: it names what is really wrong. */
const CALL_PROBLEMS: Record<string, string> = {
  auth: "auth",
  quota_exhausted: "quota",
  rate_limit: "rate_limit",
  timeout: "unreachable",
  server_error: "unreachable",
  overloaded: "unreachable",
  network: "unreachable",
  level_refused: "level_refused",
  // Of this kind, only a 404 stops the source.
  bad_request: "not_found",
};

/** The same words for the codes of the search, which stands for one code of several statuses. */
export function searchProblem(reason: string): string | null {
  const code = reason.split(" ")[0]!;
  const status = /\bstatus=(\d+)\b/.exec(reason)?.[1];
  if (code === "provider_quota") {
    if (/ kind=rate_limit\b/.test(reason)) return "rate_limit";
    if (/ kind=paused\b/.test(reason)) return "unreachable";
    // A model of a source tells a rate limit from a used credit; JEV and the embedding provider do not.
    return status === "429" && / provider=(jev|embedding) /.test(reason) ? "limited" : "quota";
  }
  if (["model_timeout", "test_timeout", "embedding_timeout", "fetch_failed"].includes(code) || /^http_5\d\d$/.test(code)) return "unreachable";
  if (code === "http_404") return "not_found";
  // Without a status it says only that there is no config that can be used.
  if (code === "provider_missing") return status === "401" || status === "403" ? "auth" : null;
  if (code !== "model_call_failed" && code !== "embedding_failed") return null;
  if (status === "401" || status === "403") return "auth";
  return status === "404" ? "not_found" : "unreachable";
}

const item = (id: string, type: "user_message" | "assistant_message", text: string) => ({ id, ts: 0, type, text });
const tool = (id: string, name: string, args: Record<string, unknown>) => ({ id, ts: 0, type: "tool_call" as const, call_id: id, name, args, status: "ok" as const });

function judgeTest() {
  const items = [
    item("s1.0", "user_message", "Tidy the notes of this week."),
    tool("s1.1", "Skill", { skill: "tidy-notes" }),
    tool("s1.2", "Bash", { command: "sort notes.txt" }),
    item("s1.3", "assistant_message", "The notes are sorted, and the empty notes are deleted."),
  ];
  const skill = "1. Sort the notes by date.\n2. Delete the empty notes.";
  const made = packet({ skill: "tidy-notes", text: skill, items, load: "s1.1" });
  return {
    system: readFileSync(ACTIVE_PROMPT.file, "utf8"),
    user: made.text,
    isRight: (answer: string) => "answer" in parseAnswer(answer, { ...made.meta, id: "test" }),
  };
}

function splitTest() {
  const items = [
    item("s1.0", "user_message", "Sort the notes of this week by date."),
    tool("s1.1", "Bash", { command: "sort notes.txt" }),
    item("s1.2", "assistant_message", "The notes are sorted by date."),
    item("s1.3", "user_message", "Now add a heading to the reading list."),
    tool("s1.4", "Edit", { file_path: "reading-list.md" }),
    item("s1.5", "assistant_message", "The reading list has a heading."),
  ];
  const lines = historyLines(items.map((i): SessionItem => ({ ...i, call: "", key: i.id, turn: "" })));
  return {
    system: splitWindowPrompt(),
    user: renderHistory(lines, "plain"),
    // The faults that `checkSplit` names do not count: the search keeps an answer with such faults too.
    isRight: (answer: string) => {
      try {
        return checkSplit(lines, jsonObject(answer)).tasks.some((t) => t.ids.length > 0);
      } catch {
        return false;
      }
    },
  };
}

function pairTest() {
  const tasks = [
    { workKind: "Sort written notes: read them, order them by date and delete the empty ones; most effort: finding the dates", summary: "Sort the notes of a week by date." },
    { workKind: "Tidy a reading list: read it, group it by subject and add headings; most effort: naming the headings", summary: "Add headings to a reading list." },
  ] as const;
  const ids = ["pair_0"];
  return {
    system: PAIR_PROMPT,
    user: wordsInput({ pairs: [{ index: 0, task_a: sides(tasks[0]), task_b: sides(tasks[1]) }] }, [{ id: ids[0]!, instructions: PAIR_QUESTION(0) }]),
    isRight: (answer: string) => readWords(answer, ids) !== undefined,
  };
}

function groupTest() {
  return {
    system: readFileSync(GROUP_PROMPT.file, "utf8"),
    user: groupInput(
      { step: "## Build the image", text: "The build command is not in the package file." },
      [{ step: "## Build the image", text: "The script that builds the image is missing." }],
    ),
    isRight: (answer: string) => readGroupAnswer(answer, 1) !== undefined,
  };
}

function authorTest() {
  const skill = "---\nname: tidy-notes\ndescription: Tidy the notes of a week.\n---\n\n1. Sort the notes with `sort-notes`.\n2. Delete the empty notes.\n";
  const use = (n: number) => ({
    id: n, at: n, session: `session-${n}`, taskLabel: "Tidy the notes of a week.", step: "1. Sort the notes with `sort-notes`.",
    problem: "The command `sort-notes` does not exist, and `sort` does this work.", note: "The notes were not sorted.", items: ["sort-notes: command not found"],
  });
  const made = improveInput({ skill, bad: [use(1), use(2), use(3)], good: [] }) as ImproveInput;
  return {
    system: readFileSync(IMPROVE_PROMPT.file, "utf8"),
    user: made.user,
    // Right when the answer passes the checks that need no stored data.
    isRight: (answer: string) => !("fault" in readImproveAnswer(answer, made, { present: skill, versions: [] })),
  };
}

export const SKILL_MODEL_STEPS: Record<SkillModelName, SkillModelStep> = {
  skill_judge: { level: "medium", stop: "judge", problem: (reason) => CALL_PROBLEMS[reason.split(" ")[0]!] ?? null, test: judgeTest },
  skill_split: { level: "medium", stop: "model", problem: searchProblem, test: splitTest },
  skill_pair: { level: "medium", stop: "pair", problem: searchProblem, test: pairTest },
  skill_group: { level: "medium", stop: "group", problem: (reason) => CALL_PROBLEMS[reason.split(" ")[0]!] ?? null, test: groupTest },
  skill_author: { level: "medium", stop: "author", problem: (reason) => CALL_PROBLEMS[reason.split(" ")[0]!] ?? null, test: authorTest },
};
