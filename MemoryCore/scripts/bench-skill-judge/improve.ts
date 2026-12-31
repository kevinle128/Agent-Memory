/** Gives the cases of the author step to one model of a gateway, with its input, prompt and checks, under a limit in USD. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { callSource, SourceCallError, type SourceTokens } from "../../src/skill-judge/source-call.js";
import { IMPROVE_PROMPT, improveInput, readImproveAnswer, type ImproveFacts, type Improvement } from "../../src/skill-judge/improve.js";
import { SafeError } from "./inventory.js";
import { maskEmails } from "./mask.js";
import { costOf, type Price } from "./score.js";

/** Output of one call, thinking included. */
const MAX_TOKENS = 16_000;
/** What a gateway adds to a prompt, in the estimate of a call. */
const OVERHEAD = 2_500;

export interface ImproveCase {
  id: string;
  facts: ImproveFacts;
  /** The text of each stored version of the skill, when a case has older ones. */
  versions?: string[];
}

export interface ImproveResult {
  raw: string | null;
  /** The result of the checks; null without an answer. */
  check: Improvement | "skill_too_long" | null;
  error: string | null;
  tokens: SourceTokens | null;
  /** The list price of the call; without tokens 0 when the source refused it, else the most that it can cost. */
  costUSD: number;
  wallMs: number;
}

export async function runImprove(o: { cases: ImproveCase[]; model: string; baseUrl: string; limitUSD: number; effort?: string; out?: string }) {
  const apiKey = process.env.NINEROUTER_API_KEY;
  if (!apiKey) throw new SafeError("set NINEROUTER_API_KEY");
  const prices = JSON.parse(readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "prices.json"), "utf8")) as Record<string, Price>;
  // A gateway can take a model with the name of its provider in front.
  const price = prices[o.model] ?? prices[o.model.slice(o.model.indexOf("/") + 1)];
  if (!price) throw new SafeError(`prices.json has no price for ${o.model}, so no limit can hold`);
  // A case must not pass through the recorder of a seat.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
  const system = readFileSync(IMPROVE_PROMPT.file, "utf8");
  const source = { base_url: o.baseUrl, api_key: apiKey, source_provider: "other", source_formats: ["anthropic-messages"] };
  const made = { model: o.model, promptVersion: IMPROVE_PROMPT.version, limitUSD: o.limitUSD, costUSD: 0, stopped: false, cases: {} as Record<string, ImproveResult> };
  const save = () => {
    if (o.out) writeFileSync(o.out, `${JSON.stringify(made, null, 2)}\n`);
  };

  let faults = 0;

  for (const { id, facts, versions } of o.cases) {
    const input = improveInput(facts);
    if (input === "skill_too_long") {
      made.cases[id] = { raw: null, check: input, error: null, tokens: null, costUSD: 0, wallMs: 0 };
      continue;
    }
    // A text never has more tokens than bytes. Before the call: that many at the highest input price, and the whole output limit.
    const prompt = Buffer.byteLength(system) + Buffer.byteLength(input.user) + OVERHEAD;
    const most = costOf({ prompt, completion: MAX_TOKENS, cacheRead: 0, cacheCreation: prompt }, price)!;
    if (made.costUSD + most > o.limitUSD) {
      made.stopped = true;
      break;
    }
    const started = performance.now();
    /** The status of the reply itself: a fault inside a stream that began names another one. */
    let status = 0;
    let text: string | null = null;
    let tokens: SourceTokens | null = null;
    let error: string | null = null;
    try {
      const answer = await callSource({ source, model: o.model, level: o.effort ?? "medium", system, user: input.user, maxOutputTokens: MAX_TOKENS }, async (url, init) => {
        const response = await fetch(url, init);
        status = response.status;
        return response;
      });
      ({ text, tokens } = answer);
    } catch (e) {
      if (!(e instanceof SourceCallError)) throw e;
      tokens = e.tokens ?? null;
      error = `${e.kind}${e.status ? ` status=${e.status}` : ""}`;
    }
    const counted = tokens?.in !== undefined && tokens.out !== undefined;
    // Without the counts: a refused call costs nothing, and any other one counts the most that it can cost.
    const cost = counted ? costOf({ prompt: tokens!.in!, completion: tokens!.out!, cacheRead: 0 }, price)! : status >= 400 ? 0 : most;
    made.costUSD += cost;
    const raw = text === null ? null : maskEmails(text);
    made.cases[id] = {
      raw,
      check: raw === null ? null : readImproveAnswer(raw, input, { present: facts.skill, versions: versions ?? [] }),
      error,
      tokens,
      costUSD: cost,
      wallMs: Math.round(performance.now() - started),
    };
    // After each call: a paid answer is not lost when a later one stops the process.
    save();
    // Two faults one after the other: the source is down or refuses, and more calls say nothing new.
    faults = error ? faults + 1 : 0;
    if (faults === 2) {
      made.stopped = true;
      break;
    }
  }
  save();
  return made;
}
