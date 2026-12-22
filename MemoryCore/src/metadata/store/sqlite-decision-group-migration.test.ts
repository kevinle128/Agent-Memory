/**
 * The group table of an older build has a group_type CHECK without `decision`. The store rebuilds
 * it on open and must keep every row, every column (also a column no current definition knows),
 * and the old table when the rebuild fails.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const dir = mkdtempSync(path.join(tmpdir(), "meta-decision-group-migration-"));
let seq = 0;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Copied on purpose: the old shape must not follow later changes of the current definition.
const OLD_TABLE_DDL = (extraColumns: string) => `
  CREATE TABLE meta_instance_upstream_config (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    group_type TEXT NOT NULL CHECK (group_type IN ('default','custom','extraction')),
    team_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    agents TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    mode TEXT NOT NULL DEFAULT 'official' CHECK (mode IN ('official','custom_unified','custom_passthrough','subscription_pool')),
    base_url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    embedding_dimensions INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    supported_agents_snapshot TEXT NOT NULL DEFAULT '[]',
    source_name TEXT NOT NULL DEFAULT '',
    source_provider TEXT NOT NULL DEFAULT '',
    source_formats TEXT NOT NULL DEFAULT '[]',
    source_agents TEXT NOT NULL DEFAULT '[]',
    source_enabled INTEGER NOT NULL DEFAULT 0,
    source_models TEXT NOT NULL DEFAULT '[]',
    source_models_fetched_at TEXT,
    source_models_error TEXT,
    ${extraColumns}
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(group_id)
  );
  CREATE UNIQUE INDEX ux_iuc_singleton_group_type
    ON meta_instance_upstream_config(group_type)
    WHERE group_type IN ('default','extraction');
  CREATE UNIQUE INDEX ux_iuc_team_source_name
    ON meta_instance_upstream_config(team_id, source_name)
    WHERE source_name != '';
`;

const T = "2026-01-01T00:00:00.000Z";

function seedOld(extraColumns = "", extraNames = "", extraValues: unknown[] = []): string {
  seq += 1;
  const file = path.join(dir, `old-${seq}.db`);
  const raw = new DatabaseSync(file);
  try {
    raw.exec(OLD_TABLE_DDL(extraColumns));
    const insert = raw.prepare(
      `INSERT INTO meta_instance_upstream_config
        (id, group_id, group_type, team_id, name, agents, enabled, mode, base_url, api_key, model_id, description, version,
         embedding_dimensions, supported_agents_snapshot, source_name, source_provider, source_formats, source_agents, source_enabled,
         source_models, source_models_fetched_at, source_models_error ${extraNames}, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${extraValues.map(() => ", ?").join("")}, ?, ?)`,
    );
    const row = (id: number, gid: string, type: string, team: string, mode: string, source: string, ...extra: unknown[]) =>
      insert.run(
        id, gid, type, team, `name-${gid}`, '["claude-code"]', 1, mode, "https://up.example.test", `key-${gid}`, "model-x", `desc ${gid}`, 4, 0,
        '["claude-code"]', source, source ? "claude" : "", '["anthropic"]', '["claude-code"]', source ? 1 : 0,
        '[{"id":"m1"}]', source ? T : null, null, ...extra, T, T,
      );
    row(1, "dflt-1", "default", "", "official", "", ...extraValues);
    row(2, "grp-team", "custom", "team-1", "subscription_pool", "sub-claude", ...extraValues);
    row(3, "grp-plain", "custom", "", "custom_unified", "api-x", ...extraValues);
    row(5, "ext-1", "extraction", "", "custom_unified", "", ...extraValues);
  } finally {
    raw.close();
  }
  return file;
}

function readRows(file: string): Record<string, unknown>[] {
  const raw = new DatabaseSync(file);
  try {
    return raw.prepare("SELECT * FROM meta_instance_upstream_config ORDER BY id").all() as Record<string, unknown>[];
  } finally {
    raw.close();
  }
}

function tableInfo(file: string) {
  const raw = new DatabaseSync(file);
  try {
    return {
      sql: (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'meta_instance_upstream_config'").get() as { sql: string }).sql,
      rootpage: (raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'meta_instance_upstream_config'").get() as { rootpage: number }).rootpage,
      tables: (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'meta_instance_upstream_config%'").all() as { name: string }[]).map((r) => r.name),
    };
  } finally {
    raw.close();
  }
}

async function open(file: string): Promise<SqliteMetadataStore> {
  const store = new SqliteMetadataStore(file);
  await store.init();
  return store;
}

const insertDecision = (file: string, id: string) => {
  const raw = new DatabaseSync(file);
  try {
    raw.prepare(
      `INSERT INTO meta_instance_upstream_config (group_id, group_type, name, mode, created_at, updated_at)
       VALUES (?, 'decision', 'jev', 'custom_unified', ?, ?)`,
    ).run(id, T, T);
  } finally {
    raw.close();
  }
};

describe("decision group type migration", () => {
  it("keeps every row and value, then accepts one decision row", async () => {
    const file = seedOld();
    const before = readRows(file);
    const store = await open(file);
    await store.close();

    expect(readRows(file)).toEqual(before);
    expect(tableInfo(file).sql).toContain("'decision'");
    insertDecision(file, "dec-grp-1");
    expect(() => insertDecision(file, "dec-grp-2")).toThrow(/UNIQUE/);
  });

  it("recreates the source name index and the singleton index", async () => {
    const file = seedOld();
    await (await open(file)).close();
    const raw = new DatabaseSync(file);
    try {
      const idx = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'meta_instance_upstream_config'").all() as { name: string; sql: string | null }[];
      const byName = new Map(idx.map((i) => [i.name, i.sql ?? ""]));
      expect(byName.get("ux_iuc_singleton_group_type")).toContain("'decision'");
      expect(byName.has("ux_iuc_team_source_name")).toBe(true);
    } finally {
      raw.close();
    }
  });

  it("does not rebuild again on a second open", async () => {
    const file = seedOld();
    await (await open(file)).close();
    const first = tableInfo(file);
    await (await open(file)).close();
    expect(tableInfo(file)).toEqual(first);
  });

  it("keeps a column that no current definition knows, and its values", async () => {
    const file = seedOld("legacy_note TEXT,", ", legacy_note", ["keep me"]);
    const before = readRows(file);
    expect(before[0]).toHaveProperty("legacy_note", "keep me");
    await (await open(file)).close();
    const after = readRows(file);
    expect(after).toEqual(before);
  });

  it("quotes column names that need it, and keeps their values", async () => {
    const odd = 'odd"col; DROP TABLE x';
    const quoted = `"${odd.replace(/"/g, '""')}"`;
    const file = seedOld(`${quoted} TEXT,`, `, ${quoted}`, ["v1"]);
    const before = readRows(file);
    await (await open(file)).close();
    expect(readRows(file)).toEqual(before);
    expect(Object.keys(readRows(file)[0])).toContain(odd);
  });

  it("keeps values of columns with a numeric or multi-word declared type", async () => {
    const file = seedOld("legacy_score NUMERIC(10, 2),\n    legacy_len VARCHAR(20),\n    legacy_ratio DOUBLE PRECISION,", ", legacy_score, legacy_len, legacy_ratio", [1.5, "abc", 0.25]);
    const before = readRows(file);
    await (await open(file)).close();
    expect(readRows(file)).toEqual(before);
  });

  it("copies a column whose declared type is not a plain type name, without that type", async () => {
    const file = seedOld(`legacy_x "bad type; DROP TABLE meta_instance_upstream_config",`, ", legacy_x", ["still here"]);
    const before = readRows(file);
    await (await open(file)).close();
    expect(readRows(file)).toEqual(before);
    expect(tableInfo(file).tables).toEqual(["meta_instance_upstream_config"]);
  });

  it("leaves the old table and its rows unchanged when the copy fails", async () => {
    // The old table has no CHECK on mode, so a row can hold a mode the new table refuses.
    seq += 1;
    const file = path.join(dir, `old-failing-${seq}.db`);
    const raw = new DatabaseSync(file);
    raw.exec(OLD_TABLE_DDL("").replace(/ CHECK \(mode IN \([^)]*\)\)/, ""));
    raw.exec(
      `INSERT INTO meta_instance_upstream_config (group_id, group_type, name, mode, created_at, updated_at)
       VALUES ('x', 'custom', 'n', 'weird-mode', '${T}', '${T}')`,
    );
    raw.close();
    const before = readRows(file);
    const sqlBefore = tableInfo(file).sql;

    const store = new SqliteMetadataStore(file);
    await expect((async () => store.init())()).rejects.toThrow(/CHECK constraint/);
    try { await store.close(); } catch { /* the failed init may have closed it */ }

    expect(readRows(file)).toEqual(before);
    const info = tableInfo(file);
    expect(info.sql).toBe(sqlBefore);
    expect(info.tables).toEqual(["meta_instance_upstream_config"]);
  });

  it("gives a new database the new CHECK without a rebuild and accepts a decision row", async () => {
    seq += 1;
    const file = path.join(dir, `fresh-${seq}.db`);
    await (await open(file)).close();
    const first = tableInfo(file);
    expect(first.sql).toContain("'decision'");
    insertDecision(file, "dec-fresh");
    await (await open(file)).close();
    expect(tableInfo(file)).toEqual(first);
  });
  it("keeps the child rows of a pool group and leaves foreign keys on", async () => {
    // The account table cascades on delete of its group. Dropping the old group table with foreign
    // keys on would delete every account, so the rebuild must run with them off.
    const file = seedOld();
    const raw = new DatabaseSync(file);
    try {
      raw.exec(`
        CREATE TABLE meta_upstream_subscription_account (
          account_id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('claude','codex','antigravity')),
          display_name TEXT NOT NULL,
          account_label TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','exhausted','auth_error','plan_error','disabled')),
          access_token TEXT NOT NULL DEFAULT '',
          refresh_token TEXT NOT NULL DEFAULT '',
          token_expires_at INTEGER,
          provider_account_id TEXT NOT NULL,
          project_id TEXT,
          usage_json TEXT NOT NULL DEFAULT '{"windows":[]}',
          usage_updated_at INTEGER,
          exhausted_until INTEGER,
          usage_fail_count INTEGER NOT NULL DEFAULT 0,
          refresh_fail_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (group_id) REFERENCES meta_instance_upstream_config(group_id) ON DELETE CASCADE,
          UNIQUE(group_id, provider_account_id),
          UNIQUE(group_id, display_name)
        );
      `);
      raw.prepare(
        `INSERT INTO meta_upstream_subscription_account
          (account_id, group_id, provider, display_name, access_token, refresh_token, provider_account_id, created_at, updated_at)
         VALUES ('acc-1', 'grp-team', 'claude', 'Account one', 'fake-access', 'fake-refresh', 'prov-1', ?, ?)`,
      ).run(T, T);
    } finally {
      raw.close();
    }
    const groupsBefore = readRows(file);

    const store = await open(file);
    const fkState = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db.prepare("PRAGMA foreign_keys").get();
    await store.close();
    expect(fkState).toEqual({ foreign_keys: 1 });

    expect(readRows(file)).toEqual(groupsBefore);
    const check = new DatabaseSync(file);
    try {
      const account = check.prepare("SELECT * FROM meta_upstream_subscription_account WHERE account_id = 'acc-1'").get();
      expect(account).toMatchObject({
        account_id: "acc-1", group_id: "grp-team", provider: "claude", display_name: "Account one",
        access_token: "fake-access", refresh_token: "fake-refresh", provider_account_id: "prov-1",
      });
      expect(check.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      check.close();
    }
  });
});
