/** The skill-copy nudge and the online state, over real device sockets. */

import { afterEach, describe, expect, it } from "vitest";

import { installOf, runCleanup, setup, sleep } from "./test-gateway.js";

afterEach(runCleanup);

describe("skill copy nudge", () => {
  it("reaches only the install it names, and follows the socket for online", async () => {
    const t = await setup();
    const { service, keys, userA, userB, connect } = t;
    const laptop = installOf(keys.a1.key_value);

    expect(service.isInstallOnline(userA, laptop)).toBe(false);
    // Nothing is connected: a nudge is dropped without an error.
    service.nudgeSkillCopies(userA, laptop);

    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const b1 = await connect(keys.b1.key_value);
    expect(service.isInstallOnline(userA, laptop)).toBe(true);
    // The same install id of another member is another device.
    expect(service.isInstallOnline(userB, laptop)).toBe(false);

    service.nudgeSkillCopies(userA, laptop);
    expect(await a1.waitFor("skill-copies")).toEqual({ type: "skill-copies" });
    await sleep(100);
    expect([...a2.frames, ...b1.frames].filter((f) => f.type === "skill-copies")).toEqual([]);

    a1.ws.close();
    await a1.closed;
    await sleep(100);
    expect(service.isInstallOnline(userA, laptop)).toBe(false);
  });
});
