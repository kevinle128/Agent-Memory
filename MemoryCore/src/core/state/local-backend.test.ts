/** LocalStateBackend snapshot: a task counts as pending from its delivery to its ACK. */

import { describe, expect, it } from "vitest";
import { LocalStateBackend } from "./local-backend.js";

describe("LocalStateBackend.getSnapshot", () => {
  it("counts a taken task as pending until its ACK", async () => {
    const backend = new LocalStateBackend();
    await backend.enqueueTask({ id: "t-1", type: "L1", instanceId: "inst-a", sessionId: "s-1", priority: 0, createdAt: 1 });
    expect(backend.getSnapshot()).toMatchObject({ queue: 1, pending: 0 });
    const taken = await backend.consumeTask("worker-a");
    expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 1 });
    await backend.ackTask(taken!._msgId!);
    expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 0 });
    await backend.destroy();
  });
});
