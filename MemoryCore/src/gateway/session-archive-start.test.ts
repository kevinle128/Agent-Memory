/** A started Core and the object store of quiet sessions: what the start refuses. */

import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newGateway, stubGatewayEnv } from "./server-lifecycle-test-support.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const STORE = { ENDPOINT: "http://127.0.0.1:1", REGION: "region", BUCKET: "bucket", PREFIX: "area", ACCESS_KEY: "key", SECRET_KEY: "secret" };
const setStore = (on: boolean) => {
  for (const [name, value] of Object.entries(STORE)) vi.stubEnv(`CAPTURE_ARCHIVE_${name}`, on ? value : "");
};

describe("the start with sessions in the object store", () => {
  it("is refused without the values of the store, and needs no setting that is on with them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "session-archive-start-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    stubGatewayEnv(dir);
    for (const name of ["CAPTURE_SESSIONS_FILE", "CAPTURE_CONVERSATIONS", "CAPTURE_CONVERSATION_EXPORT", "CAPTURE_SESSION_ARCHIVE"]) vi.stubEnv(name, "on");
    setStore(true);
    const gatewayOf = () => {
      const gateway = newGateway(dir);
      cleanups.push(() => gateway.stop());
      return gateway;
    };
    const first = gatewayOf();
    await first.start();
    await first.stop();

    // What a move leaves behind.
    const file = (readdirSync(dir, { recursive: true }) as string[]).find((f) => path.basename(f) === "sessions.db")!;
    const db = new DatabaseSync(path.join(dir, file));
    db.exec("INSERT INTO device_capture_archived (conversation, path, hash, moved_at, delete_day) VALUES (1, 'area/name', 'hash', 1, 20990101)");
    db.close();

    vi.stubEnv("CAPTURE_SESSION_ARCHIVE", "");
    setStore(false);
    const refused = gatewayOf();
    await expect(refused.start()).rejects.toThrow("CAPTURE_ARCHIVE_ENDPOINT");
    // A refused start keeps the lock of the data until it is stopped.
    await refused.stop();
    setStore(true);
    await expect(gatewayOf().start()).resolves.toBeUndefined();
  });

  it("is refused without the values of the store while the text of a chat that went on is not back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "session-archive-start-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    stubGatewayEnv(dir);
    for (const name of ["CAPTURE_SESSIONS_FILE", "CAPTURE_CONVERSATIONS", "CAPTURE_CONVERSATION_EXPORT", "CAPTURE_SESSION_ARCHIVE"]) vi.stubEnv(name, "on");
    setStore(true);
    const gatewayOf = () => {
      const gateway = newGateway(dir);
      cleanups.push(() => gateway.stop());
      return gateway;
    };
    const first = gatewayOf();
    await first.start();
    await first.stop();

    // A chat ended the schedule of the object, and Core stopped before the text came back: no row of the object is left.
    const file = (readdirSync(dir, { recursive: true }) as string[]).find((f) => path.basename(f) === "sessions.db")!;
    const db = new DatabaseSync(path.join(dir, file));
    db.exec(`INSERT INTO device_capture_conversations (id, user_id, team_id, tool, session_id, subagent_id, started_at, current_cursor, langfuse_cursor, delete_day)
      VALUES (1, 'user', '', 'tool', 'session', '', 1, 3, 3, 20990101)`);
    db.close();

    vi.stubEnv("CAPTURE_SESSION_ARCHIVE", "");
    setStore(false);
    const refused = gatewayOf();
    await expect(refused.start()).rejects.toThrow("CAPTURE_ARCHIVE_ENDPOINT");
    await refused.stop();
    setStore(true);
    await expect(gatewayOf().start()).resolves.toBeUndefined();
  });

  it("needs no values of the store for a session that left Core when it has no object and no chat waits for it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "session-archive-start-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    stubGatewayEnv(dir);
    for (const name of ["CAPTURE_SESSIONS_FILE", "CAPTURE_CONVERSATIONS", "CAPTURE_CONVERSATION_EXPORT", "CAPTURE_SESSION_ARCHIVE"]) vi.stubEnv(name, "on");
    setStore(true);
    const gatewayOf = () => {
      const gateway = newGateway(dir);
      cleanups.push(() => gateway.stop());
      return gateway;
    };
    const first = gatewayOf();
    await first.start();
    await first.stop();

    // The object was deleted for its age or by the user: the text stays away, and no day says that a chat waits for it.
    const file = (readdirSync(dir, { recursive: true }) as string[]).find((f) => path.basename(f) === "sessions.db")!;
    const db = new DatabaseSync(path.join(dir, file));
    db.exec(`INSERT INTO device_capture_conversations (id, user_id, team_id, tool, session_id, subagent_id, started_at, current_cursor, langfuse_cursor, delete_day)
      VALUES (1, 'user', '', 'tool', 'session', '', 1, 3, 3, NULL)`);
    db.close();

    vi.stubEnv("CAPTURE_SESSION_ARCHIVE", "");
    setStore(false);
    await expect(gatewayOf().start()).resolves.toBeUndefined();
  });
});
