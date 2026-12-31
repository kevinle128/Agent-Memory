import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuplicateUserKeyError } from "./interface.js";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

const require = createRequire(import.meta.url);

const TEAM = "team-keys";

describe("SQLite keys, memberships and rights of a user", () => {
  let dir: string;
  let dbPath: string;
  let store: SqliteMetadataStore;

  const create = (userId: string, key = `${userId}-key`) =>
    store.createUser({ user_id: userId, username: userId, auth_provider: "local", external_id: userId, default_key_value: key, user_type: "normal" });

  /** One more key, a team membership and a right on an asset under this id. */
  function give(userId: string, isDefault = false): void {
    store.createUserKey({ user_id: userId, key_value: `${userId}-other-key`, is_default: isDefault });
    store.addTeamMember({ team_id: TEAM, user_id: userId });
    store.grantAcl({ asset_id: "ast-1", subject_type: "user", subject_id: userId, permission: "read", granted_by: "usr-owner" });
  }

  const rowsOf = (userId: string) => ({
    keys: store.listUserKeys(userId).items.map((k) => k.key_value).sort(),
    membership: store.getTeamMember(TEAM, userId)?.role ?? null,
    rights: store.listAclBySubject("user", userId).items.map((a) => a.permission),
  });
  const all = { membership: "member", rights: ["read"] };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "meta-user-delete-"));
    dbPath = path.join(dir, "metadata.db");
    store = new SqliteMetadataStore(dbPath);
    store.init();
    create("usr-owner");
    store.createTeam({ team_id: TEAM, name: "team keys", owner_user_id: "usr-owner" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["meta_user_keys", "meta_team_members", "meta_asset_acl"])(
    "a removal that fails on %s leaves each user with keys, memberships and rights",
    (table) => {
      const ids = ["usr-a", "usr-b"];
      for (const id of ids) {
        create(id);
        give(id);
      }
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const other = new DatabaseSync(dbPath);
      other.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'forced failure'); END`);
      other.close();

      expect(() => store.deleteUsers(ids)).toThrow(/forced failure/);

      for (const id of ids) {
        expect(store.getUserById(id)).not.toBeNull();
        expect(store.getUserByKey(`${id}-key`)?.user_id).toBe(id);
        expect(store.getUserByKey(`${id}-other-key`)?.user_id).toBe(id);
        expect(rowsOf(id)).toEqual({ keys: [`${id}-key`, `${id}-other-key`], ...all });
      }
    },
  );

  it("a new user with a chosen id has the key of this creation only, and no membership or right", () => {
    give("usr-chosen", true);
    create("usr-chosen-2");
    give("usr-chosen-2");

    create("usr-chosen", "new-key");

    expect(store.getUserByKey("usr-chosen-other-key")).toBeNull();
    expect(store.getUserByKey("new-key")?.user_id).toBe("usr-chosen");
    expect(store.getDefaultUserKey("usr-chosen")?.key_value).toBe("new-key");
    expect(rowsOf("usr-chosen")).toEqual({ keys: ["new-key"], membership: null, rights: [] });
    expect(rowsOf("usr-chosen-2")).toEqual({ keys: ["usr-chosen-2-key", "usr-chosen-2-other-key"], ...all });
  });

  it("a creation with the id of an existing user fails and leaves this user with each key, the membership and the right", () => {
    create("usr-a");
    give("usr-a");

    expect(() =>
      store.createUser({ user_id: "usr-a", username: "other", auth_provider: "local", external_id: "other", default_key_value: "new-key" }),
    ).toThrow(/meta_users\.user_id/);

    expect(store.getUserById("usr-a")?.username).toBe("usr-a");
    expect(store.getUserByKey("usr-a-key")?.user_id).toBe("usr-a");
    expect(store.getUserByKey("usr-a-other-key")?.user_id).toBe("usr-a");
    expect(rowsOf("usr-a")).toEqual({ keys: ["usr-a-key", "usr-a-other-key"], ...all });
  });

  it("a creation that fails leaves each key, membership and right as it was", () => {
    give("usr-chosen", true);

    expect(() => create("usr-chosen", "usr-owner-key")).toThrow(DuplicateUserKeyError);

    expect(store.getUserById("usr-chosen")).toBeNull();
    expect(rowsOf("usr-chosen")).toEqual({ keys: ["usr-chosen-other-key"], ...all });
  });
});
