#!/usr/bin/env bash
# Copy accounts, users and teams from the old Core metadata.db into the metadata.db
# of the new Core on K3s. Memory, skills, the team catalog and traces are not copied.
#
# Usage (as root on the node, with the K3s memory-core scaled to 0):
#   migrate-accounts.sh [--allow-conflicts] [--replace-fresh-admin] <source metadata.db copy> <new metadata.db on the PVC> [<source vectors.db> <new vectors.db>]
#
# Tables and where their schema is defined (MemoryCore/src):
#   meta_instance_upstream_config      metadata/store/sqlite-adapter.ts:210 (instanceUpstreamTableDdl)
#       pool group of an account; only the groups that an account references are copied
#   meta_upstream_subscription_account metadata/store/sqlite-adapter.ts:210 (subscriptionAccountTableDdl);
#       group_id references meta_instance_upstream_config(group_id) (sqlite-adapter.ts:237)
#   meta_users, meta_user_keys, meta_teams, meta_team_members   metadata/store/sqlite-adapter.ts:292-343
#   entity_users, entity_teams         core/store/sqlite/memory-store.ts:832-857. They live in
#       vectors.db, not in metadata.db, so they are copied only when the two optional vectors.db
#       paths are given.
#
# Every row is written with INSERT OR IGNORE, so the script never changes or deletes a row that
# exists in the destination. Before it writes, it looks for source rows that collide with a
# destination row on the primary key or on any unique index (a partial index counts only for the
# rows it covers) but have different values. It prints them as conflicts, with the table, the
# index and one identifying column (never a secret column), and exits 1 before it writes
# anything. With --allow-conflicts it writes the other rows and leaves the conflicting
# destination rows as they are. An identical row is not a conflict, so a rerun is safe.
# --replace-fresh-admin keeps the OLD system admin and its user key. A new Core creates its own
# system admin at first start, and only one system admin may exist (ux_meta_users_system_admin).
# With the flag, a destination that holds no user other than that admin and no pool account is
# called fresh, and the script deletes the new admin and everything that points at it, in the
# same transaction and before the copy. The set is derived from the DDL in
# metadata/store/sqlite-adapter.ts:292-500: the admin user; the teams it owns; the agents, tasks
# and assets that belong to those teams or users; and every row that references one of these ids
# (meta_user_keys, meta_team_members, meta_agents, meta_tasks, meta_task_agents,
# meta_participation_logs, meta_assets, meta_agent_fixed_assets, meta_asset_acl,
# meta_config_params, meta_user_session_defaults, meta_device_setups and the pool groups of the
# deleted teams). Children are deleted first. Most of these tables have no foreign key, so the
# script then checks that no column that holds a user, team, agent, task or asset id in any
# meta_* table still has a deleted id, and rolls back if one does.
# A destination that is not fresh makes the script exit 1 and write nothing.
# It copies the columns that exist in both files, so a source from an older build works.
# The id column of meta_instance_upstream_config is left out so that it never collides with
# a group that the new Core created on its own.
# Before it writes, the script saves each destination file next to itself as
# <file>.pre-migrate.<time>. After it writes, it checks per table that every source row except
# the allowed conflicts is in the destination with the same values and that the foreign keys
# hold; any difference exits 1.
set -euo pipefail

command -v sqlite3 >/dev/null || { echo "sqlite3 is not installed (apt install sqlite3)" >&2; exit 2; }
echo "sqlite3 $(sqlite3 --version | cut -d' ' -f1-2)"

ALLOW=0
REPLACE_ADMIN=0
ARGS=()
for a in "$@"; do
  case "$a" in
    --allow-conflicts) ALLOW=1 ;;
    --replace-fresh-admin) REPLACE_ADMIN=1 ;;
    *) ARGS+=("$a") ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

if [ "$#" -ne 2 ] && [ "$#" -ne 4 ]; then
  echo "usage: $0 [--allow-conflicts] [--replace-fresh-admin] <source metadata.db copy> <new metadata.db> [<source vectors.db> <new vectors.db>]" >&2
  exit 2
fi

SRC_META=$1
DST_META=$2
SRC_VEC=${3:-}
DST_VEC=${4:-}
STAMP=$(date +%Y%m%d-%H%M%S)

for f in "$SRC_META" "$DST_META" ${SRC_VEC:+"$SRC_VEC" "$DST_VEC"}; do
  [ -f "$f" ] || { echo "file not found: $f" >&2; exit 2; }
done
[ "$(realpath "$SRC_META")" != "$(realpath "$DST_META")" ] || { echo "source and destination are the same file" >&2; exit 2; }

fail=0
PRE_SQL=""

# Table spec: table|where clause on the source|omitted columns|identifying column to print.
SPECS_META=(
  "meta_instance_upstream_config|group_id IN (SELECT group_id FROM src.meta_upstream_subscription_account)|id|group_id"
  "meta_upstream_subscription_account|||account_id"
  "meta_users|||user_id"
  "meta_user_keys|||key_id"
  "meta_teams|||team_id"
  "meta_team_members|||id"
)
SPECS_VEC=(
  "entity_users|||user_id"
  "entity_teams|||team_id"
)

# Checks run inside the transaction as rows of _chk. FAIL_GATE prints every row with a non-zero bad
# count, then inserts into _abort, whose trigger raises; sqlite3 -bail exits with the transaction
# open, which SQLite rolls back. The message of RAISE must be a literal (SQLite before 3.48 rejects
# an expression there), so the failing labels come from the SELECT, not from the error text.
PRELUDE="CREATE TEMP TABLE _chk(label TEXT, bad INTEGER);
CREATE TEMP TABLE _abort(x);
CREATE TEMP TRIGGER _abort_fail AFTER INSERT ON _abort
BEGIN SELECT RAISE(ABORT, 'migration check failed'); END;"
FAIL_GATE="SELECT 'CHECK FAILED: ' || label || ' (' || bad || ')' FROM _chk WHERE bad != 0;
INSERT INTO _abort SELECT 1 WHERE EXISTS (SELECT 1 FROM _chk WHERE bad != 0);"

# SQL that deletes the system admin of a fresh destination with all rows that point at it.
admin_delete_sql() {
  local dst=$1 t c
  cat <<'SQL'
CREATE TEMP TABLE _del_users AS SELECT user_id AS id FROM main.meta_users WHERE user_type = 'system_admin';
CREATE TEMP TABLE _del_teams AS SELECT team_id AS id FROM main.meta_teams WHERE owner_user_id IN (SELECT id FROM _del_users);
CREATE TEMP TABLE _del_agents AS SELECT agent_id AS id FROM main.meta_agents
  WHERE team_id IN (SELECT id FROM _del_teams) OR owner_user_id IN (SELECT id FROM _del_users);
CREATE TEMP TABLE _del_tasks AS SELECT task_id AS id FROM main.meta_tasks
  WHERE team_id IN (SELECT id FROM _del_teams) OR creator_user_id IN (SELECT id FROM _del_users);
CREATE TEMP TABLE _del_assets AS SELECT asset_id AS id FROM main.meta_assets
  WHERE team_id IN (SELECT id FROM _del_teams) OR owner_user_id IN (SELECT id FROM _del_users);
CREATE TEMP TABLE _del_ids AS SELECT id FROM _del_users UNION SELECT id FROM _del_teams
  UNION SELECT id FROM _del_agents UNION SELECT id FROM _del_tasks UNION SELECT id FROM _del_assets;
DELETE FROM main.meta_asset_acl WHERE asset_id IN (SELECT id FROM _del_assets)
  OR granted_by IN (SELECT id FROM _del_ids) OR subject_id IN (SELECT id FROM _del_ids);
DELETE FROM main.meta_agent_fixed_assets WHERE agent_id IN (SELECT id FROM _del_agents) OR asset_id IN (SELECT id FROM _del_assets);
DELETE FROM main.meta_task_agents WHERE task_id IN (SELECT id FROM _del_tasks) OR agent_id IN (SELECT id FROM _del_agents);
DELETE FROM main.meta_participation_logs WHERE team_id IN (SELECT id FROM _del_teams) OR user_id IN (SELECT id FROM _del_users)
  OR agent_id IN (SELECT id FROM _del_agents) OR task_id IN (SELECT id FROM _del_tasks);
DELETE FROM main.meta_assets WHERE asset_id IN (SELECT id FROM _del_assets);
DELETE FROM main.meta_tasks WHERE task_id IN (SELECT id FROM _del_tasks);
DELETE FROM main.meta_agents WHERE agent_id IN (SELECT id FROM _del_agents);
DELETE FROM main.meta_config_params WHERE user_id IN (SELECT id FROM _del_users);
DELETE FROM main.meta_user_session_defaults WHERE user_id IN (SELECT id FROM _del_users) OR team_id IN (SELECT id FROM _del_teams)
  OR agent_id IN (SELECT id FROM _del_agents) OR task_id IN (SELECT id FROM _del_tasks);
DELETE FROM main.meta_device_setups WHERE user_id IN (SELECT id FROM _del_users);
DELETE FROM main.meta_user_keys WHERE user_id IN (SELECT id FROM _del_users);
DELETE FROM main.meta_team_members WHERE user_id IN (SELECT id FROM _del_users) OR team_id IN (SELECT id FROM _del_teams);
DELETE FROM main.meta_instance_upstream_config WHERE team_id IN (SELECT id FROM _del_teams);
DELETE FROM main.meta_teams WHERE team_id IN (SELECT id FROM _del_teams);
DELETE FROM main.meta_users WHERE user_id IN (SELECT id FROM _del_users);
SQL
  # No column of any meta_* table may still hold a deleted id (most of these tables have no foreign key).
  while IFS='|' read -r t c; do
    echo "INSERT INTO _chk SELECT 'rows of $t still point at a deleted id in $c', count(*) FROM main.$t WHERE $c IN (SELECT id FROM _del_ids);"
  done < <(sqlite3 "$dst" "SELECT m.name, p.name FROM sqlite_master m, pragma_table_info(m.name) p
    WHERE m.type = 'table' AND m.name LIKE 'meta\\_%' ESCAPE '\\'
      AND p.name IN ('user_id','owner_user_id','creator_user_id','granted_by','team_id','agent_id','task_id','asset_id','subject_id');")
}

if [ "$REPLACE_ADMIN" = "1" ]; then
  others=$(sqlite3 "$DST_META" "SELECT count(*) FROM meta_users WHERE user_type != 'system_admin';")
  accounts=$(sqlite3 "$DST_META" "SELECT count(*) FROM meta_upstream_subscription_account;")
  if [ "$others" != "0" ] || [ "$accounts" != "0" ]; then
    echo "--replace-fresh-admin refused: $DST_META is not fresh ($others user(s) besides the system admin, $accounts pool account(s)). Nothing was changed." >&2
    exit 1
  fi
  PRE_SQL=$(admin_delete_sql "$DST_META")
fi

# common_cols <dst> <src> <table> <omitted>: columns present in both files, minus the omitted ones.
common_cols() {
  sqlite3 "$1" "ATTACH '$2' AS src;
    SELECT group_concat(m.name, ',') FROM pragma_table_info('$3','main') m
    JOIN pragma_table_info('$3','src') s ON s.name = m.name
    WHERE ',$4,' NOT LIKE '%,' || m.name || ',%';"
}

# conflict_sql <dst> <table> <cols> <where> <idcol>: one SELECT per unique key of the table. Each
# returns the source row id, the table, the index and the identifying value of source rows whose
# key is in the destination with other values.
conflict_sql() {
  local dst=$1 table=$2 cols=$3 where=$4 idcol=$5 idx partial kcols pred join same sql="" c
  same=""
  for c in ${cols//,/ }; do same+="${same:+ AND }s.$c IS d.$c"; done
  while IFS='|' read -r idx partial; do
    [ -n "$idx" ] || continue
    kcols=$(sqlite3 "$dst" "SELECT group_concat(name, ',') FROM (SELECT name FROM pragma_index_info('$idx','main') ORDER BY seqno);")
    join=""
    for c in ${kcols//,/ }; do join+="${join:+ AND }s.$c = d.$c"; done
    pred=""
    if [ "$partial" = "1" ]; then
      pred=$(sqlite3 "$dst" "SELECT substr(sql, instr(sql, ' WHERE ') + 7) FROM sqlite_master WHERE name = '$idx';")
    fi
    sql+="${sql:+ UNION ALL }SELECT s._rid AS rid, '$table' AS tbl, '$idx' AS idx, s.$idcol AS id
      FROM (SELECT rowid AS _rid, * FROM src.$table WHERE ${where:-1}${pred:+ AND ($pred)}) s
      JOIN (SELECT * FROM main.$table${pred:+ WHERE $pred}) d ON $join
      WHERE NOT ($same)"
  done < <(sqlite3 "$dst" "SELECT name, partial FROM pragma_index_list('$table','main') WHERE \"unique\" = 1;")
  printf '%s' "$sql"
}

# Print the conflicts of one table; set CONFLICTS to the number of distinct source rows.
table_conflicts() {
  local src=$1 dst=$2 table=$3 cols=$4 where=$5 idcol=$6 sql
  CONFLICTS=0
  sql=$(conflict_sql "$dst" "$table" "$cols" "$where" "$idcol")
  [ -n "$sql" ] || return 0
  CONFLICTS=$(sqlite3 "$dst" "ATTACH '$src' AS src; SELECT count(DISTINCT rid) FROM ($sql);")
  [ "$CONFLICTS" = "0" ] && return 0
  sqlite3 -separator ' ' "$dst" "ATTACH '$src' AS src; SELECT DISTINCT 'CONFLICT', tbl, 'index=' || idx, '$idcol=' || id FROM ($sql);" >&2
}

# check_conflicts <src db> <dst db> <spec>...  Fails the run when a conflict exists and is not allowed.
check_conflicts() {
  local src=$1 dst=$2 spec table where omit idcol cols
  shift 2
  for spec in "$@"; do
    IFS='|' read -r table where omit idcol <<<"$spec"
    cols=$(common_cols "$dst" "$src" "$table" "$omit")
    [ -n "$cols" ] || continue
    table_conflicts "$src" "$dst" "$table" "$cols" "$where" "$idcol"
    if [ "$CONFLICTS" != "0" ]; then
      echo "$table: $CONFLICTS conflicting source row(s)" >&2
      [ "$ALLOW" = "1" ] || fail=1
    fi
  done
}

# copy_tables <src db> <dst db> <spec>...
# One sqlite3 session, one transaction: delete the admin (if asked), copy, then run every check
# (rows missing beyond the allowed conflicts, foreign keys). COMMIT is the last statement, so a
# failed check leaves the destination as it was. Returns 1 on any failure.
copy_tables() {
  local src=$1 dst=$2
  shift 2
  local spec table where omit idcol cols conf sql="" checks=""

  for spec in "$@"; do
    IFS='|' read -r table where omit idcol <<<"$spec"
    cols=$(common_cols "$dst" "$src" "$table" "$omit")
    if [ -z "$cols" ]; then
      echo "skip $table: not in both files"
      continue
    fi
    sql+="INSERT OR IGNORE INTO main.$table ($cols) SELECT $cols FROM src.$table ${where:+WHERE $where};"$'\n'
    conf=$(conflict_sql "$dst" "$table" "$cols" "$where" "$idcol")
    conf=${conf:+(SELECT count(DISTINCT rid) FROM ($conf))}
    # Rows that stay missing are only those held back by an allowed conflict.
    checks+="SELECT printf('%-36s source=%d destination=%d', '$table',
      (SELECT count(*) FROM src.$table ${where:+WHERE $where}), (SELECT count(*) FROM main.$table));
INSERT INTO _chk SELECT 'source rows of $table missing from the destination',
  (SELECT count(*) FROM (SELECT $cols FROM src.$table ${where:+WHERE $where} EXCEPT SELECT $cols FROM main.$table)) - ${conf:-0};"$'\n'
  done
  [ -n "$sql" ] || return 0

  if [ -z "${NO_BACKUP:-}" ]; then
    sqlite3 "$dst" ".backup '$dst.pre-migrate.$STAMP'"
    echo "saved $dst.pre-migrate.$STAMP"
  fi

  # Foreign keys stay off: a delete or REPLACE must not cascade into other tables.
  sqlite3 -bail "$dst" "ATTACH '$src' AS src; PRAGMA foreign_keys = OFF;
$PRELUDE
BEGIN IMMEDIATE;
${COPY_PRE:-}
$sql
$checks
INSERT INTO _chk SELECT 'foreign key violations', count(*) FROM pragma_foreign_key_check(NULL, 'main');
$FAIL_GATE
COMMIT;" || return 1
}

# Look for conflicts in every file before anything is written.
CHECK_DST=$DST_META
if [ -n "$PRE_SQL" ]; then
  # Conflicts are judged against the destination as it will be after the admin is deleted.
  CHECK_DST=$(mktemp)
  TMP_CHECK=$CHECK_DST
  sqlite3 "$DST_META" ".backup '$CHECK_DST'"
  sqlite3 -bail "$CHECK_DST" "$PRELUDE
BEGIN;
$PRE_SQL
$FAIL_GATE
COMMIT;" || { echo "the admin delete failed its checks; nothing was written" >&2; exit 1; }
fi
check_conflicts "$SRC_META" "$CHECK_DST" "${SPECS_META[@]}"
[ -z "$SRC_VEC" ] || check_conflicts "$SRC_VEC" "$DST_VEC" "${SPECS_VEC[@]}"
if [ "$fail" -ne 0 ]; then
  echo "conflicts found, nothing was written; fix the destination or use --allow-conflicts" >&2
  exit 1
fi

# SQLite commits two attached databases together only outside WAL mode, and Core may use WAL, so
# each file gets its own checked transaction. The small metadata.db is first copied to a scratch
# file and the whole copy, with every check, runs there; a failure stops the run before any real
# file is touched. Then vectors.db is copied in its own checked transaction (a failure rolls it
# back and leaves both real files unchanged), and last metadata.db, which the scratch run has
# already shown to pass. If that last step still fails (for example the disk is full),
# vectors.db is restored from its .pre-migrate copy.
SCRATCH=$(mktemp)
trap 'rm -f "$SCRATCH" "${TMP_CHECK:-}"' EXIT
sqlite3 "$DST_META" ".backup '$SCRATCH'"
echo "-- trial run on a scratch copy of $DST_META"
if ! NO_BACKUP=1 COPY_PRE=$PRE_SQL copy_tables "$SRC_META" "$SCRATCH" "${SPECS_META[@]}"; then
  echo "migration FAILED the trial run; no file was changed" >&2
  exit 1
fi
echo "-- trial run passed; writing"
if [ -n "$SRC_VEC" ]; then
  copy_tables "$SRC_VEC" "$DST_VEC" "${SPECS_VEC[@]}" || { echo "migration FAILED in $DST_VEC; no file was changed" >&2; exit 1; }
fi
if ! COPY_PRE=$PRE_SQL copy_tables "$SRC_META" "$DST_META" "${SPECS_META[@]}"; then
  if [ -n "$SRC_VEC" ]; then
    sqlite3 "$DST_VEC" ".restore '$DST_VEC.pre-migrate.$STAMP'"
    echo "restored $DST_VEC from $DST_VEC.pre-migrate.$STAMP" >&2
  fi
  echo "migration FAILED in $DST_META; do not start Core" >&2
  exit 1
fi
echo "migration OK"
