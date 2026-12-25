/** `machine_name` on the folders of `sync/list`, on a running gateway with real device rows. */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { skillMd } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { deviceIdOf } from "../device-logins/identity.js";
import type { DeviceLoginService } from "../device-logins/service.js";
import { DeviceLoginStore } from "../device-logins/store.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { resolveSqliteDbPath } from "../metadata/store/db-name.js";
import { loadGatewayConfig } from "./config.js";
import { TdaiGateway } from "./server.js";

const CONTENT = skillMd("deploy", "Deploy it.");
const FILES = [{ path: "SKILL.md", content: CONTENT, encoding: "utf-8" }];
const FOLDER_HASH = teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(CONTENT), is_executable: false }]);

interface Person { user_id: string; user_key: string }

let dir: string;
let gateway: TdaiGateway;
let meta: MetadataService;
/** `lead` owns the team and is its admin, `an` and `binh` are members, `dung` is the admin of another team. */
let lead: Person;
let an: Person;
let binh: Person;
let dung: Person;
let teamId: string;

const metadataOf = (instanceId: string): Promise<MetadataService> =>
  (gateway as unknown as { ensureMetadataService(id: string): Promise<MetadataService> }).ensureMetadataService(instanceId);

async function boot(deviceLogins = true) {
  dir = mkdtempSync(path.join(tmpdir(), "gateway-sync-names-"));
  writeFileSync(path.join(dir, "gateway.yaml"), "skill:\n  enabled: true\n");
  vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(dir, "gateway.yaml"));
  vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", path.join(dir, "metadata"));
  vi.stubEnv("DEVICE_LOGINS_ENABLED", deviceLogins ? "true" : "false");
  vi.stubEnv("DEVICE_LOGIN_KEYS", `k1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("DEVICE_LOGIN_REDIS_URL", "");
  gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1" },
    data: { baseDir: dir },
    memory: loadGatewayConfig().memory,
  });
  await gateway.start();
  meta = await metadataOf("default");
  const person = async (username: string): Promise<Person> => {
    const user = await meta.createNormalUser({ username });
    return { user_id: user.user_id, user_key: user.default_user_key };
  };
  [lead, an, binh, dung] = [await person("lead"), await person("an"), await person("binh"), await person("dung")];
  teamId = (await meta.createTeam({ name: "core", owner_user_id: lead.user_id })).team_id;
  for (const p of [an, binh]) await meta.addTeamMember({ team_id: teamId, user_id: p.user_id, role: "member" });
  await meta.createTeam({ name: "other", owner_user_id: dung.user_id });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await gateway.stop();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function post(route: string, caller: Person, body: Record<string, unknown>, serviceId = "default") {
  const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": serviceId },
    body: JSON.stringify({ user_key: caller.user_key, ...body }),
  });
  const text = await res.text();
  return { ...(JSON.parse(text) as { code: number; data?: Record<string, any> }), text };
}

/** A synced folder of the person on one machine. */
async function sync(person: Person, machine_id = "machine-a") {
  const res = await post("/v3/skill/sync/send", person, {
    team_id: teamId, machine_id, harness: "cursor", root_kind: "cursor_user", relative_path: "deploy/SKILL.md",
    folder_hash: FOLDER_HASH, files: FILES,
  });
  expect(res.code).toBe(0);
}

const devices = () => (gateway as unknown as { deviceLogins: DeviceLoginService }).deviceLogins.store;

function device(userId: string, installId: string, name: string) {
  devices().upsertDevice({ deviceId: deviceIdOf(userId, installId), userId, installId, keyId: "key-1", name }, Date.now());
}

/** The answer of `sync/list`, with the name of each folder. */
async function list(caller: Person, owner: Person, serviceId = "default") {
  const res = await post("/v3/skill/sync/list", caller, { team_id: teamId, owner_user_id: owner.user_id }, serviceId);
  const folders = ((res.data?.items ?? []) as Array<{ folders: Array<Record<string, unknown>> }>).flatMap((i) => i.folders);
  return { code: res.code, text: res.text, names: folders.map((f) => f.machine_name) };
}

describe("who gets the machine names", () => {
  it("gives the owner the names of their own machines", async () => {
    await boot();
    await sync(an);
    await sync(an, "machine-b");
    device(an.user_id, "machine-a", "laptop");
    device(an.user_id, "machine-b", "desktop");

    expect(await list(an, an)).toMatchObject({ code: 0, names: ["laptop", "desktop"] });
  }, 60_000);

  it("gives a current admin the name of a machine of a current member", async () => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");

    expect(await list(lead, an)).toMatchObject({ code: 0, names: ["laptop"] });
  }, 60_000);

  it.each([
    ["a plain member of the team", () => binh],
    ["an admin of another team", () => dung],
  ])("does not give the list to %s", async (_label, caller) => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");

    const res = await list(caller(), an);

    expect(res.code).toBe(40301);
    expect(res.text).not.toContain("laptop");
  }, 60_000);

  it("gives an admin no name once the owner has left the team", async () => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");
    expect((await list(lead, an)).names).toEqual(["laptop"]);

    await meta.removeTeamMember(teamId, an.user_id);
    const res = await list(lead, an);

    expect(res).toMatchObject({ code: 0, names: [null] });
    expect(res.text).not.toContain("laptop");
  }, 60_000);

  it("refuses the own call of an owner who has left the team, with no name in the answer", async () => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");
    expect((await list(an, an)).names).toEqual(["laptop"]);

    await meta.removeTeamMember(teamId, an.user_id);
    const res = await list(an, an);

    expect(res.code).toBe(40301);
    expect(res.text).toContain("SKILL_SYNC_READ_REFUSED");
    expect(res.text).not.toContain("laptop");
  }, 60_000);

  it("never takes the name of a machine of another user with the same install id", async () => {
    await boot();
    await sync(an);
    await sync(binh);
    device(an.user_id, "machine-a", "an-laptop");
    device(binh.user_id, "machine-a", "binh-laptop");

    expect((await list(an, an)).names).toEqual(["an-laptop"]);
    expect((await list(binh, binh)).names).toEqual(["binh-laptop"]);
    expect((await list(lead, an)).names).toEqual(["an-laptop"]);
    expect((await list(lead, binh)).names).toEqual(["binh-laptop"]);
  }, 60_000);

  // The second instance holds the same users, keys and team. The device rows belong to the first one only.
  it("gives no name to a request of another instance", async () => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");
    const base = path.join(dir, "metadata");
    const source = resolveSqliteDbPath(base, "default");
    const target = resolveSqliteDbPath(base, "second");
    expect(existsSync(source)).toBe(true);
    mkdirSync(path.dirname(target), { recursive: true });
    const db = new DatabaseSync(source);
    db.exec(`VACUUM INTO '${target}'`);
    db.close();

    const res = await list(an, an, "second");

    expect(res).toMatchObject({ code: 0, names: [null] });
    expect((await list(an, an)).names).toEqual(["laptop"]);
  }, 60_000);
});

describe("a name that is not known", () => {
  it("is null in the answer for a machine with no device row, with no name, or with a revoked device", async () => {
    await boot();
    for (const machine of ["machine-a", "machine-b", "machine-c"]) await sync(an, machine);
    device(an.user_id, "machine-b", "");
    device(an.user_id, "machine-c", "old-laptop");
    devices().revokeDevice(deviceIdOf(an.user_id, "machine-c"), Date.now());

    const res = await list(an, an);

    expect(res).toMatchObject({ code: 0, names: [null, null, null] });
    expect(res.text.match(/"machine_name":null/g)).toHaveLength(3);
  }, 60_000);

  it("is null when the names cannot be read, and the list still answers", async () => {
    await boot();
    await sync(an);
    device(an.user_id, "machine-a", "laptop");
    const read = vi.spyOn(DeviceLoginStore.prototype, "listDevicesOf").mockImplementation(() => {
      throw new Error("database is locked");
    });

    const res = await list(an, an);

    expect(res).toMatchObject({ code: 0, names: [null] });
    expect(read).toHaveBeenCalled();
  }, 60_000);

  it("is null with device logins off, and the answer keeps the keys of the fields with no value", async () => {
    await boot(false);
    await sync(an);
    await post("/v3/skill/sync/send", an, {
      team_id: teamId, machine_id: "machine-a", harness: "cursor", root_kind: "cursor_user", relative_path: "other/SKILL.md",
      reason: "too_large",
    });

    const res = await list(an, an);

    expect(res).toMatchObject({ code: 0, names: [null, null] });
    expect(res.text.match(/"machine_name":null/g)).toHaveLength(2);
    expect(res.text.match(/"synced_at_ms":null/g)).toHaveLength(1);
  }, 60_000);
});
