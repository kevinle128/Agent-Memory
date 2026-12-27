/** A stop of Core while a skill task is extracted: the task stays on disk, and the next message of the agent takes it up once. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { LocalSkillAgentTaskQueue } from "../core/skill/conversation-add/agent-task-queue.js";
import { SkillBufferStorage } from "../core/skill/conversation-add/buffer-storage.js";
import { SkillConversationExtractWorker } from "../core/skill/conversation-add/extract-worker.js";
import { SkillTriggerService } from "../core/skill/conversation-add/trigger-service.js";

const session = { instance_id: "i1", space_id: "sp", user_id: "u", team_id: "t", agent_id: "a", session_id: "s1" };
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Starts the skill side on the folder; the queue of a start is empty, as it is in memory. */
function startCore(extract: (content: string) => Promise<void>) {
  const storage = new StorageAdapter(new LocalStorageBackend(dir));
  const buffer = new SkillBufferStorage({ storage });
  const queue = new LocalSkillAgentTaskQueue();
  const trigger = new SkillTriggerService({ buffer, queue });
  const worker = new SkillConversationExtractWorker({
    workerId: "w1",
    buffer,
    queue,
    extractor: {
      extract: async (input) => {
        await extract(JSON.stringify(input));
        return { candidates: [] };
      },
    },
    sink: { applyCandidates: async () => {} },
    logger,
    extractLockRenewIntervalMs: 0,
    failureRequeueSleepMs: 0,
    brpopBlockMs: 100,
  });
  const message = (text: string) => trigger.archive({ session, bufferAtTrigger: { messages: [{ role: "user", content: text }] } });
  return { storage, worker, message };
}

describe("a stop while a skill task is extracted", () => {
  it("extracts the task one time after the next message of the agent", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "skill-stop-"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (entered = r));
    const first = startCore(() => (entered(), gate));
    await first.message("first task");
    const cutRun = first.worker.runOnce();
    await reached;
    // What a stop does to a worker that it cuts: its writes are refused from here on.
    first.storage.refuseWrites();
    release();
    await cutRun.catch(() => undefined);

    const extracted: string[] = [];
    const next = startCore(async (content) => void extracted.push(content));
    await next.message("second task");
    await next.worker.runOnce();
    await next.worker.runOnce();
    expect(extracted.filter((c) => c.includes("first task"))).toHaveLength(1);
    expect(extracted.filter((c) => c.includes("second task"))).toHaveLength(1);
  });
});
