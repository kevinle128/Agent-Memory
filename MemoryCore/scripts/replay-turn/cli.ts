#!/usr/bin/env npx tsx
/**
 * Rebuilds the files of one captured turn in an empty folder and checks them against the hash the plugin recorded.
 *
 *   npx tsx scripts/replay-turn/cli.ts --turn <turn_id> --into <empty folder>
 *
 * It only reads from Agent-Memory, through the history routes, with the read scope of the key. Settings come from the environment
 * so that a secret never shows in a process list:
 *   AM_URL            base address of the gateway, for example http://127.0.0.1:8420
 *   AM_USER_KEY       user key (x-tdai-user-key)
 *   AM_GATEWAY_TOKEN  gateway token (Authorization: Bearer), when the gateway has one
 *   AM_SERVICE_ID     memory instance id (default "default")
 * `--reference-root <dir>`  a folder with clones of the same repos (top repo at its root, submodules at their paths); their objects are reused.
 * `--min-free-gb <n>`       stop, and empty the folder, when the drive of --into has less free space (default 20; 0 = no check).
 * `--step-timeout-min <n>`  one git call (a fetch, a checkout) may run this long (default 15; 0 = no limit); then the replay stops and names the repo.
 * `--acting-user <user_id>` reads the history of that user (system admin keys only).
 * Exit code: 0 hashes match, 1 hashes differ, 2 refused, failed or interrupted by SIGINT/SIGTERM (the folder is left empty).
 */
import { parseArgs } from "node:util";
import { ReplayError } from "./git.js";
import { httpApi } from "./http-api.js";
import { replayTurn } from "./replay.js";
import { sourceOf } from "./source.js";

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { turn: { type: "string" }, into: { type: "string" }, "acting-user": { type: "string" }, quiet: { type: "boolean" }, "reference-root": { type: "string" }, "min-free-gb": { type: "string" }, "step-timeout-min": { type: "string" } } });
  const stepMin = values["step-timeout-min"] === undefined ? 15 : Number(values["step-timeout-min"]);
  const minFree = values["min-free-gb"] === undefined ? 20 : Number(values["min-free-gb"]);
  if (!Number.isFinite(minFree) || minFree < 0 || !Number.isFinite(stepMin) || stepMin < 0) {
    console.error("replay-turn: --min-free-gb and --step-timeout-min must be numbers, 0 or more");
    return 2;
  }
  const url = process.env.AM_URL;
  const userKey = process.env.AM_USER_KEY;
  if (!values.turn || !values.into || !url || !userKey) {
    console.error("usage: AM_URL=… AM_USER_KEY=… [AM_GATEWAY_TOKEN=…] replay-turn --turn <turn_id> --into <empty folder> [--acting-user <id>] [--reference-root <dir>] [--min-free-gb <n>] [--step-timeout-min <n>]");
    return 2;
  }
  const source = sourceOf(httpApi({ url, userKey, token: process.env.AM_GATEWAY_TOKEN, serviceId: process.env.AM_SERVICE_ID ?? "default", acting: values["acting-user"] }));
  // A signal stops the git calls and requests; the replay then empties the folder like after any failure.
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
  try {
    const r = await replayTurn({ source, turnId: values.turn, into: values.into, signal: stop.signal, referenceRoot: values["reference-root"], minFreeGb: minFree, stepTimeoutMs: stepMin * 60_000, log: values.quiet ? undefined : (m) => console.error(m) });
    for (const w of r.warnings) console.error(`warning: ${w}`);
    console.log(`${r.match === false ? "mismatch" : r.match ? "match" : "no recorded hash"}  turn=${values.turn}  into=${r.into}`);
    console.log(`  rebuilt  ${r.treeHash ?? "-"}`);
    console.log(`  recorded ${r.expected ?? "-"}`);
    return r.match === false ? 1 : 0;
  } catch (e) {
    console.error(`replay-turn: ${stop.signal.aborted ? "interrupted, the folder was emptied" : e instanceof ReplayError ? e.message : (e as Error).stack ?? e}`);
    return 2;
  }
}

process.exitCode = await main();
