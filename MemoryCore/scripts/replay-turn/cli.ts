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
 * `--acting-user <user_id>` reads the history of that user (system admin keys only).
 * Exit code: 0 hashes match, 1 hashes differ, 2 refused, failed or interrupted by SIGINT/SIGTERM (the folder is left empty).
 */
import { parseArgs } from "node:util";
import { currentSignal, ReplayError } from "./git.js";
import { replayTurn } from "./replay.js";
import { sourceOf, type HistoryApi } from "./source.js";

function httpApi(o: { url: string; userKey: string; token?: string; serviceId: string; acting?: string }): HistoryApi {
  const post = async (route: string, body: Record<string, unknown>) => {
    const res = await fetch(`${o.url.replace(/\/+$/, "")}/v1/devices/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tdai-service-id": o.serviceId,
        "x-tdai-user-key": o.userKey,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      },
      signal: currentSignal(),
      body: JSON.stringify({ ...body, ...(o.acting ? { acting_user_id: o.acting } : {}) }),
    });
    const json = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: unknown } | null;
    if (!res.ok || !json || json.code !== 0) throw new ReplayError(`${route}: ${json?.message ?? `HTTP ${res.status}`}`);
    return json.data as never;
  };
  return { history: (q) => post("history", q), blob: (q) => post("history-git-blob", q) };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { turn: { type: "string" }, into: { type: "string" }, "acting-user": { type: "string" }, quiet: { type: "boolean" } } });
  const url = process.env.AM_URL;
  const userKey = process.env.AM_USER_KEY;
  if (!values.turn || !values.into || !url || !userKey) {
    console.error("usage: AM_URL=… AM_USER_KEY=… [AM_GATEWAY_TOKEN=…] replay-turn --turn <turn_id> --into <empty folder> [--acting-user <id>]");
    return 2;
  }
  const source = sourceOf(httpApi({ url, userKey, token: process.env.AM_GATEWAY_TOKEN, serviceId: process.env.AM_SERVICE_ID ?? "default", acting: values["acting-user"] }));
  // A signal stops the git calls and requests; the replay then empties the folder like after any failure.
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
  try {
    const r = await replayTurn({ source, turnId: values.turn, into: values.into, signal: stop.signal, log: values.quiet ? undefined : (m) => console.error(m) });
    for (const w of r.warnings) console.error(`warning: ${w}`);
    console.log(`${r.match === false ? "mismatch" : r.match ? "match" : "no recorded hash"}  turn=${values.turn}  into=${r.into}`);
    console.log(`  rebuilt  ${r.treeHash}`);
    console.log(`  recorded ${r.expected ?? "-"}`);
    return r.match === false ? 1 : 0;
  } catch (e) {
    console.error(`replay-turn: ${stop.signal.aborted ? "interrupted, the folder was emptied" : e instanceof ReplayError ? e.message : (e as Error).stack ?? e}`);
    return 2;
  }
}

process.exitCode = await main();
