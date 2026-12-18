#!/usr/bin/env bash
# Agent-Memory hook installer.
#
# Usage:
#   curl -fsSL <proxy-origin>/setup/hooks.sh | bash -s -- \
#     [--base-url URL] [--client claude-code|codex|omp|antigravity] [--key KEY] [--session SID] [--uninstall]
#
# Install, claude-code (default):
#   1. Download <proxy-origin>/setup/hook.sh to ~/.agent-memory/hook.sh.
#   2. Create ~/.agent-memory/device.json when it is missing.
#   3. Add the hook to the SessionStart and UserPromptSubmit events in
#      ~/.claude/settings.json. A backup of the file is made first.
#   4. With --session SID: send one test report with this session id.
#   5. Write the /sub command to ~/.claude/commands/sub.md (see "Sub shortcut").
# Install, codex:
#   Steps 1 and 2 as above. Then add the hook to the SessionStart and
#   UserPromptSubmit events in $CODEX_HOME/config.toml (default ~/.codex), inside
#   a marked block, after a backup. The blocks sit before the first table of the
#   file, because Codex appends its own tables at the end. An exact copy of each
#   block is kept in ~/.agent-memory/codex-*.block. If a block no longer matches its
#   copy (other lines inside, a marker missing), install and uninstall stop with
#   exit 1 and change nothing. Codex runs a hook only after it is trusted, so
#   the installer asks `codex app-server` (hooks/list) for the key and hash that
#   Codex itself computes and stores them as [hooks.state."<key>"] trusted_hash.
#   Without the codex command, the hooks stay untrusted: run /hooks in Codex.
#   The proxy URL and key come from the active model provider of the Codex config.
#   Write the $sub skill to $CODEX_HOME/skills/sub/SKILL.md (see "Sub shortcut").
# Install, omp (oh-my-pi):
#   Download <proxy-origin>/setup/pi-extension.ts to
#   $PI_CODING_AGENT_DIR/extensions/agent-memory.ts (default ~/.omp/agent), the
#   directory that omp scans. Set compat.supportsPromptCacheKey: true on every
#   provider of models.yml (or models.yaml) whose baseUrl is an Agent-Memory omp
#   route (.../omp/<space>, with an optional /v1), so omp sends its session id to
#   the proxy as prompt_cache_key. A baseUrl on the retired pi route (<origin>/pi/<space>)
#   is first moved to <origin>/omp/<space> (only the shape <origin>/pi/<space>/v1, and only
#   the origin of --base-url, which the gate command always passes; without it
#   nothing moves): the file is copied to
#   <file>.agent-memory-backup-<time>, the copy is checked to be equal to the file,
#   and only the "/pi/" after the origin of a baseUrl line changes. A file without
#   such a line gets no backup and no change. Any other edit of the file is made
#   after the same backup (one backup per run). The provider block is edited as text, because no YAML
#   tool is needed otherwise. A block that cannot be edited safely (an inline
#   compat value) is left as is, with a note. With --session SID: send one report
#   with this session id, using the apiKey of that provider (an environment
#   variable name, or the key itself).
# Install, antigravity (agy CLI):
#   Steps 1 and 2 as above. Then add the hook entry "agent-memory" to
#   ~/.gemini/config/hooks.json (events SessionStart and PreInvocation), after a
#   backup, and keep every other hook. Write the gateway URL
#   <proxy>/antigravity/<space>/<key> to ~/.agent-memory/antigravity.url (mode 600;
#   the hook reads it when agy does not pass the environment on), and write
#   `export AGY_LLM_GATEWAY_URL=...` to the shell profile (~/.zshrc when SHELL is zsh,
#   else ~/.bashrc) inside a marked block that a second run replaces. The URL comes
#   from --base-url (the full gateway URL, or <proxy>/antigravity/<space> with the key
#   in --key or in AGENT_MEMORY_KEY), else from AGY_LLM_GATEWAY_URL, else from the file
#   of an earlier install. When the base is <proxy>/antigravity/<space> and no key is given,
#   the key of an earlier install of the same proxy and space is reused; else the installer
#   asks for it on /dev/tty without echo. A run without a key and without a terminal stops with exit 1.
#   Uninstall removes the entry, the profile block (in ~/.zshrc and ~/.bashrc) and the URL file.
# pi is no longer a supported client: --client pi exits with an error. Only
#   --uninstall --client pi still works, and removes the extension of an earlier pi install.
# Uninstall:
#   Remove only our hook entries (and hook.sh when no other client uses it, or the
#   omp or pi extension). Keep device.json. For omp, the compat flag stays:
#   it may have been set before and is harmless.
#   For claude-code and codex, also remove the sub shortcut file of this installer.
# Sub shortcut (claude-code and codex only):
#   The file tells the model to show or switch the subscription account of the
#   conversation. A file without the marker line SUB_MARKER belongs to the user:
#   install keeps it (with a note) and uninstall does not remove it.
#
# The script is safe to run again: it never adds a second entry.
# Test override: AGENT_MEMORY_JSON_TOOL=jq|python3|node forces one JSON tool.
set -euo pipefail

CLAUDE_DIR="$HOME/.claude"
SETTINGS_FILE="$CLAUDE_DIR/settings.json"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
CODEX_CONFIG="$CODEX_DIR/config.toml"
AGY_HOOKS_FILE="$HOME/.gemini/config/hooks.json"
AGY_HOOK_NAME="agent-memory"
AGY_BEGIN="# >>> agent-memory: antigravity gateway >>>"
AGY_END="# <<< agent-memory: antigravity gateway <<<"
CLAUDE_SUB_FILE="$CLAUDE_DIR/commands/sub.md"
CODEX_SUB_FILE="$CODEX_DIR/skills/sub/SKILL.md"
SUB_MARKER="<!-- agent-memory: account switch shortcut -->"
PI_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PI_EXTENSION_FILE="$PI_DIR/extensions/agent-memory.ts"
OMP_DIR="${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}"
OMP_EXTENSION_FILE="$OMP_DIR/extensions/agent-memory.ts"
AM_DIR="$HOME/.agent-memory"
HOOK_FILE="$AM_DIR/hook.sh"
DEVICE_FILE="$AM_DIR/device.json"
AGY_URL_FILE="$AM_DIR/antigravity.url"
AGY_LAUNCHER="$AM_DIR/hook.cmd"
CODEX_LAUNCHER="$AM_DIR/hook-codex.cmd"
# Seconds Codex lets a hook run. A hook through Git Bash on Windows takes about
# 4 seconds, so 5 would kill it before it reports; main raises this there.
CODEX_HOOK_TIMEOUT=5
TMP_FILE=""
BACKED_UP_FILE=""
LAST_BACKUP=""
# CODEX_UNDO is 1 while a codex install can still be undone. CODEX_CREATED is 1
# when this run created config.toml. CODEX_SNAP is the folder with the copies
# made before the first write.
CODEX_UNDO=0
CODEX_CREATED=0

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/am-install.XXXXXX")"
CODEX_SNAP="$WORK_DIR/codex-snapshot"

# On a failed run, undo a codex install first. Keep the work folder when the
# undo itself fails: it holds the only copy of the old config.toml.
cleanup() {
  local rc=$?
  if [ -n "$TMP_FILE" ]; then rm -f "$TMP_FILE"; fi
  if [ "$rc" != "0" ] && [ "$CODEX_UNDO" = "1" ]; then
    undo_codex_install || {
      echo "agent-memory install: could not put back $CODEX_CONFIG. The old copy is in $CODEX_SNAP" >&2
      return
    }
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT
# A signal ends the script with 128 plus its number, so the EXIT trap runs.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
  echo "agent-memory install: $*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# JSON tool selection: jq, then python3, then node.
# ---------------------------------------------------------------------------

# "python3" means any working Python 3. PY3 holds the command that runs it.
PY3=(python3)
run_python() { "${PY3[@]}" "$@"; }

# Find a Python 3 and set PY3: python3, then python, then py -3 (the Windows
# launcher). On macOS /usr/bin/python3 is a stub that opens an install dialog
# when the command line tools are missing, so do not run it. On Windows
# python3 and python in WindowsApps can be the Microsoft Store stub, which only
# prints "Python was not found" and fails, so run those once to check them.
find_python() {
  local p
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if [ "$p" = "/usr/bin/python3" ] && [ "$(uname -s)" = "Darwin" ] \
      && ! xcode-select -p >/dev/null 2>&1; then
      continue
    fi
    case "$p" in
      */[Ww]indows[Aa]pps/*) "$p" -c '' >/dev/null 2>&1 </dev/null || continue ;;
    esac
    PY3=("$p")
    return 0
  done <<EOF
$(type -ap python3 2>/dev/null || true)
EOF
  # python can be Python 2 on old systems or the Store stub, so check every candidate.
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if "$p" -c 'import sys; sys.exit(sys.version_info[0] != 3)' >/dev/null 2>&1 </dev/null; then
      PY3=("$p")
      return 0
    fi
  done <<EOF
$(type -ap python 2>/dev/null || true)
EOF
  if command -v py >/dev/null 2>&1 \
    && py -3 -c 'import sys; sys.exit(sys.version_info[0] != 3)' >/dev/null 2>&1 </dev/null; then
    PY3=(py -3)
    return 0
  fi
  return 1
}

tool_usable() {
  [ "$1" = "python3" ] && { find_python; return; }
  command -v "$1" >/dev/null 2>&1
}

detect_json_tool() {
  local t
  if [ -n "${AGENT_MEMORY_JSON_TOOL:-}" ]; then
    JSON_TOOL="$AGENT_MEMORY_JSON_TOOL"
    if [ "$JSON_TOOL" = "python3" ]; then
      find_python || true
    fi
    return 0
  fi
  for t in jq python3 node; do
    if tool_usable "$t"; then
      JSON_TOOL="$t"
      return
    fi
  done
  fail "a JSON tool is required. Install one of: jq (brew install jq, apt install jq), Python 3 (python3, python or py -3), or node. Then run this command again."
}

# Read JSON on stdin. Print the string value found at the key path.
# $1 is a JSON array of keys, for example '["env","ANTHROPIC_BASE_URL"]'.
# Print nothing when the value is missing or is not a string.
json_get() {
  local path="$1"
  case "$JSON_TOOL" in
    jq)
      jq -r --argjson p "$path" 'getpath($p) | select(type == "string")' || true
      ;;
    python3)
      run_python -c 'import json, sys
try:
    v = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    for k in json.loads(sys.argv[1]):
        v = v[k]
    if isinstance(v, str):
        sys.stdout.buffer.write(v.encode("utf-8"))
except Exception:
    pass' "$path" || true
      ;;
    node)
      node -e 'let s = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { s += c; }).on("end", () => {
  try {
    let v = JSON.parse(s);
    for (const k of JSON.parse(process.argv[1])) v = v[k];
    if (typeof v === "string") process.stdout.write(v);
  } catch (e) { /* print nothing */ }
});' "$path" || true
      ;;
    *)
      fail "unknown JSON tool: $JSON_TOOL"
      ;;
  esac
}

# Print the JSON object {"session_id", "cwd", "hook_event_name"} for a test
# report. The values come from AM_SID and AM_CWD.
session_json() {
  case "$JSON_TOOL" in
    jq)
      jq -n -c '{session_id: env.AM_SID, cwd: env.AM_CWD, hook_event_name: "Install"}'
      ;;
    python3)
      run_python -c 'import json, os
print(json.dumps({"session_id": os.environ["AM_SID"], "cwd": os.environ["AM_CWD"],
                  "hook_event_name": "Install"}, separators=(",", ":")))'
      ;;
    node)
      node -e 'process.stdout.write(JSON.stringify({session_id: process.env.AM_SID,
  cwd: process.env.AM_CWD, hook_event_name: "Install"}));'
      ;;
  esac
}

# Edit the settings JSON. Read the file on stdin. $1 is "add" or "remove".
# Print the new document, or print nothing when the document does not change.
# Exit with a non-zero status when the document has an unexpected structure.
edit_settings() {
  local mode="$1"
  case "$JSON_TOOL" in
    jq)
      if [ "$mode" = "add" ]; then
        jq --arg cmd "$HOOK_CMD" '
          def isours: type == "object" and .command == $cmd;
          def ours: type == "object" and ((.hooks | type) == "array") and any(.hooks[]; isours);
          . as $orig
          | (reduce ("SessionStart", "UserPromptSubmit") as $e (.;
              if ((.hooks[$e] // []) | any(.[]; ours)) then .
              else .hooks = ((.hooks // {}) | .[$e] = ((.[$e] // []) + [{hooks: [{type: "command", command: $cmd, timeout: 5}]}]))
              end)) as $new
          | if $new == $orig then empty else $new end'
      else
        jq --arg cmd "$HOOK_CMD" '
          def isours: type == "object" and .command == $cmd;
          def ours: type == "object" and ((.hooks | type) == "array") and any(.hooks[]; isours);
          . as $orig
          | (reduce ("SessionStart", "UserPromptSubmit") as $e (.;
              if (((.hooks | type) == "object") and ((.hooks[$e] | type) == "array") and any(.hooks[$e][]; ours)) then
                .hooks[$e] |= [.[] | if ours then ((.hooks |= map(select(isours | not))) | select((.hooks | length) > 0)) else . end]
                | if (.hooks[$e] | length) == 0 then del(.hooks[$e]) else . end
                | if .hooks == {} then del(.hooks) else . end
              else . end)) as $new
          | if $new == $orig then empty else $new end'
      fi
      ;;
    python3)
      run_python -c '
import json, sys

cmd, mode = sys.argv[1], sys.argv[2]
EVENTS = ("SessionStart", "UserPromptSubmit")
raw = sys.stdin.buffer.read().decode("utf-8")
doc = json.loads(raw) if raw.strip() else {}
if not isinstance(doc, dict):
    sys.exit("settings.json root is not an object")
before = json.dumps(doc)

def is_ours(h):
    return isinstance(h, dict) and h.get("command") == cmd

def group_has(g):
    return isinstance(g, dict) and isinstance(g.get("hooks"), list) and any(is_ours(h) for h in g["hooks"])

hooks = doc.get("hooks")
if mode == "add":
    if hooks is None:
        hooks = doc["hooks"] = {}
    if not isinstance(hooks, dict):
        sys.exit("settings.json hooks is not an object")
    for ev in EVENTS:
        groups = hooks.get(ev)
        if groups is None:
            groups = hooks[ev] = []
        if not isinstance(groups, list):
            sys.exit("settings.json hooks." + ev + " is not an array")
        if not any(group_has(g) for g in groups):
            groups.append({"hooks": [{"type": "command", "command": cmd, "timeout": 5}]})
elif isinstance(hooks, dict):
    removed = False
    for ev in EVENTS:
        groups = hooks.get(ev)
        if not (isinstance(groups, list) and any(group_has(g) for g in groups)):
            continue
        removed = True
        kept = []
        for g in groups:
            if group_has(g):
                g["hooks"] = [h for h in g["hooks"] if not is_ours(h)]
                if not g["hooks"]:
                    continue
            kept.append(g)
        if kept:
            hooks[ev] = kept
        else:
            del hooks[ev]
    if removed and not hooks:
        del doc["hooks"]
if json.dumps(doc) != before:
    sys.stdout.buffer.write((json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
' "$HOOK_CMD" "$mode"
      ;;
    node)
      node -e '
const fs = require("fs");
const cmd = process.argv[1];
const mode = process.argv[2];
const EVENTS = ["SessionStart", "UserPromptSubmit"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const raw = fs.readFileSync(0, "utf8");
const doc = raw.trim() ? JSON.parse(raw) : {};
if (!isObj(doc)) { console.error("settings.json root is not an object"); process.exit(1); }
const before = JSON.stringify(doc);
const isOurs = (h) => isObj(h) && h.command === cmd;
const groupHas = (g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some(isOurs);

if (mode === "add") {
  if (doc.hooks === undefined || doc.hooks === null) doc.hooks = {};
  if (!isObj(doc.hooks)) { console.error("settings.json hooks is not an object"); process.exit(1); }
  for (const ev of EVENTS) {
    if (doc.hooks[ev] === undefined || doc.hooks[ev] === null) doc.hooks[ev] = [];
    if (!Array.isArray(doc.hooks[ev])) { console.error("settings.json hooks." + ev + " is not an array"); process.exit(1); }
    if (!doc.hooks[ev].some(groupHas)) {
      doc.hooks[ev].push({ hooks: [{ type: "command", command: cmd, timeout: 5 }] });
    }
  }
} else if (isObj(doc.hooks)) {
  let removed = false;
  for (const ev of EVENTS) {
    const groups = doc.hooks[ev];
    if (!Array.isArray(groups) || !groups.some(groupHas)) continue;
    removed = true;
    const kept = [];
    for (const g of groups) {
      if (groupHas(g)) {
        g.hooks = g.hooks.filter((h) => !isOurs(h));
        if (g.hooks.length === 0) continue;
      }
      kept.push(g);
    }
    if (kept.length > 0) doc.hooks[ev] = kept; else delete doc.hooks[ev];
  }
  if (removed && Object.keys(doc.hooks).length === 0) delete doc.hooks;
}
if (JSON.stringify(doc) !== before) process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
' "$HOOK_CMD" "$mode"
      ;;
    *)
      fail "unknown JSON tool: $JSON_TOOL"
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Device id. Keep this block the same as the one in hook.sh.
# ---------------------------------------------------------------------------

new_uuid() {
  local u=""
  if command -v uuidgen >/dev/null 2>&1; then
    u=$(uuidgen)
  elif [ -r /proc/sys/kernel/random/uuid ]; then
    u=$(cat /proc/sys/kernel/random/uuid)
  elif tool_usable python3; then
    u=$(run_python -c 'import sys, uuid; sys.stdout.write(str(uuid.uuid4()))')
  elif command -v node >/dev/null 2>&1; then
    u=$(node -e 'console.log(require("crypto").randomUUID())')
  fi
  printf '%s' "$u" | tr '[:upper:]' '[:lower:]'
}

read_device_id() {
  [ -f "$DEVICE_FILE" ] || return 0
  json_get '["device_id"]' < "$DEVICE_FILE"
}

# Print the device id. Create device.json when it is missing or has no id.
ensure_device_id() {
  local id new tmp
  id=$(read_device_id)
  if [ -n "$id" ]; then
    printf '%s' "$id"
    return
  fi
  new=$(new_uuid)
  [ -n "$new" ] || fail "cannot create a device id (no uuidgen, Python 3 or node)"
  mkdir -p "$AM_DIR"
  chmod 700 "$AM_DIR"
  tmp=$(mktemp "$AM_DIR/device.XXXXXX")
  chmod 600 "$tmp"
  printf '{"device_id": "%s", "created_at": "%s"}\n' "$new" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp"
  if [ -e "$DEVICE_FILE" ]; then
    # The file exists but has no usable id. Replace it.
    mv -f "$tmp" "$DEVICE_FILE"
  else
    # A hard link fails if another process created the file first.
    ln "$tmp" "$DEVICE_FILE" 2>/dev/null || true
    rm -f "$tmp"
  fi
  id=$(read_device_id)
  printf '%s' "${id:-$new}"
}

# ---------------------------------------------------------------------------
# settings.json
# ---------------------------------------------------------------------------

# Copy settings.json to a new backup file. Never overwrite an older backup.
backup_settings() {
  local ts dest n=0
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  dest="$SETTINGS_FILE.agent-memory-backup-$ts"
  while [ -e "$dest" ]; do
    n=$((n + 1))
    dest="$SETTINGS_FILE.agent-memory-backup-$ts-$n"
  done
  cp -p "$SETTINGS_FILE" "$dest"
}

# Apply edit_settings "$1" to settings.json. Write the file only on a change.
update_settings() {
  local mode="$1" new
  new=$(edit_settings "$mode" < "$SETTINGS_FILE") \
    || fail "cannot update $SETTINGS_FILE. Is it valid JSON? The file is not changed."
  if [ -n "$new" ]; then
    if [ "$SETTINGS_EXISTED" = "1" ]; then backup_settings; fi
    # Write in place: this keeps the file mode and any symbolic link.
    printf '%s\n' "$new" > "$SETTINGS_FILE"
  fi
}

# ---------------------------------------------------------------------------
# Download and backup helpers
# ---------------------------------------------------------------------------

# Download $1 (origin) + $2 (path) to $3 through a temp file. $4 is the first
# two bytes the file must have.
fetch_file() {
  local origin="$1" rpath="$2" dest="$3" magic="$4" tmp
  mkdir -p "$(dirname "$dest")"
  tmp=$(mktemp "$(dirname "$dest")/fetch.XXXXXX")
  TMP_FILE="$tmp"
  curl -fsSL --connect-timeout 5 --max-time 30 -o "$tmp" "$origin$rpath" \
    || fail "cannot download $origin$rpath"
  [ "$(head -c 2 "$tmp")" = "$magic" ] || fail "$origin$rpath has an unexpected content"
  chmod 755 "$tmp"
  mv -f "$tmp" "$dest"
  TMP_FILE=""
}

# Copy file $1 to a new backup file "$1.agent-memory-backup-<time>". Never
# overwrite an older backup.
backup_file() {
  local src="$1" ts dest n=0
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  dest="$src.agent-memory-backup-$ts"
  while [ -e "$dest" ]; do
    n=$((n + 1))
    dest="$src.agent-memory-backup-$ts-$n"
  done
  cp -p "$src" "$dest" || { rm -f "$dest"; fail "cannot back up $src to $dest. The file is not changed."; }
  LAST_BACKUP="$dest"
}

# Remove hook.sh when no client config refers to it any more.
remove_hook_file_if_unused() {
  if [ -f "$SETTINGS_FILE" ] && grep -qF "$HOOK_FILE" "$SETTINGS_FILE"; then return; fi
  if [ -f "$CODEX_CONFIG" ] && grep -qF "$HOOK_FILE" "$CODEX_CONFIG"; then return; fi
  if [ -f "$AGY_HOOKS_FILE" ] && grep -qF "$HOOK_FILE" "$AGY_HOOKS_FILE"; then return; fi
  # On Windows the agy entry points at hook.cmd, which runs hook.sh.
  if [ -f "$AGY_HOOKS_FILE" ] && grep -qF "hook.cmd" "$AGY_HOOKS_FILE"; then return; fi
  # A client plugin can move the codex hooks from config.toml into hooks.json.
  if [ -f "$CODEX_DIR/hooks.json" ] && grep -qF "$HOOK_FILE" "$CODEX_DIR/hooks.json"; then return; fi
  # On Windows the codex entry points at hook-codex.cmd, in config.toml or hooks.json.
  if [ -f "$CODEX_CONFIG" ] && grep -qF "hook-codex.cmd" "$CODEX_CONFIG"; then return; fi
  if [ -f "$CODEX_DIR/hooks.json" ] && grep -qF "hook-codex.cmd" "$CODEX_DIR/hooks.json"; then return; fi
  rm -f "$HOOK_FILE" "$CODEX_LAUNCHER"
}

# ---------------------------------------------------------------------------
# Codex: connection settings. Keep this block the same as the one in hook.sh.
# ---------------------------------------------------------------------------

# Print the name of the active model provider: the model_provider of the
# profile named by the top-level "profile" key, else the top-level
# model_provider. TOML single quotes become double quotes first.
codex_provider_name() {
  local profile name=""
  [ -f "$CODEX_CONFIG" ] || return 0
  profile=$(awk '/^[[:space:]]*\[/ { exit } /^[[:space:]]*profile[[:space:]]*=/ { print; exit }' "$CODEX_CONFIG" \
    | tr "'" '"' | sed -nE 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/p')
  if [ -n "$profile" ]; then
    name=$(awk -v p="$profile" '
      /^[[:space:]]*\[/ {
        h = $0
        gsub(/[[:space:]]/, "", h)
        sub(/#.*/, "", h)
        ins = (h == "[profiles." p "]" || h == "[profiles.\"" p "\"]")
        next
      }
      ins && /^[[:space:]]*model_provider[[:space:]]*=/ { print; exit }' "$CODEX_CONFIG" \
      | tr "'" '"' | sed -nE 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/p')
  fi
  if [ -z "$name" ]; then
    name=$(awk '/^[[:space:]]*\[/ { exit } /^[[:space:]]*model_provider[[:space:]]*=/ { print; exit }' "$CODEX_CONFIG" \
      | tr "'" '"' | sed -nE 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/p')
  fi
  printf '%s' "$name"
}

# Print the lines of the active provider table and of its http_headers and
# env_http_headers subtables. Each line has a tag: "M|" for the provider table,
# "H|" for http_headers and "E|" for env_http_headers.
codex_provider_lines() {
  local name
  name=$(codex_provider_name)
  [ -n "$name" ] || return 0
  awk -v p="$name" '
    /^[[:space:]]*\[/ {
      h = $0
      gsub(/[[:space:]]/, "", h)
      sub(/#.*/, "", h)
      m1 = "[model_providers." p
      m2 = "[model_providers.\"" p "\""
      tag = ""
      if (h == m1 "]" || h == m2 "]") tag = "M"
      else if (h == m1 ".http_headers]" || h == m2 ".http_headers]") tag = "H"
      else if (h == m1 ".env_http_headers]" || h == m2 ".env_http_headers]") tag = "E"
      next
    }
    tag != "" { print tag "|" $0 }' "$CODEX_CONFIG" | tr "'" '"'
}

# Print "<base_url>" on line 1, "<header-name>" on line 2 and "<token>" on line 3.
# The header name is "authorization" or "x-tdai-user-key". The order is the
# one the proxy uses to find the user key (extractApiKeyFromContext): the
# x-tdai-user-key header first (a literal value, then an environment variable
# named in env_http_headers), then the bearer token (experimental_bearer_token,
# then the env var named by env_key). Print nothing when the active provider
# has no base_url or no token.
codex_connection() {
  local section base token header var key_re
  section=$(codex_provider_lines)
  [ -n "$section" ] || return 0
  base=$(printf '%s\n' "$section" | sed -nE 's/^M\|[[:space:]]*base_url[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' | head -n 1)
  [ -n "$base" ] || return 0
  key_re='"?x-tdai-user-key"?[[:space:]]*=[[:space:]]*"([^"]*)"'
  header="x-tdai-user-key"
  token=$(printf '%s\n' "$section" | sed -nE "s/^H\\|[[:space:]]*$key_re.*/\\1/p" | head -n 1)
  [ -n "$token" ] || token=$(printf '%s\n' "$section" | sed -nE "s/^M\\|[[:space:]]*http_headers[[:space:]]*=.*$key_re.*/\\1/p" | head -n 1)
  if [ -z "$token" ]; then
    var=$(printf '%s\n' "$section" | sed -nE "s/^E\\|[[:space:]]*$key_re.*/\\1/p" | head -n 1)
    [ -n "$var" ] || var=$(printf '%s\n' "$section" | sed -nE "s/^M\\|[[:space:]]*env_http_headers[[:space:]]*=.*$key_re.*/\\1/p" | head -n 1)
    [ -z "$var" ] || token=$(printenv "$var")
  fi
  if [ -z "$token" ]; then
    header="authorization"
    token=$(printf '%s\n' "$section" | sed -nE 's/^M\|[[:space:]]*experimental_bearer_token[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' | head -n 1)
  fi
  if [ -z "$token" ]; then
    var=$(printf '%s\n' "$section" | sed -nE 's/^M\|[[:space:]]*env_key[[:space:]]*=[[:space:]]*"([^"]*)".*/\1/p' | head -n 1)
    [ -z "$var" ] || token=$(printenv "$var")
  fi
  [ -n "$token" ] || return 0
  printf '%s\n%s\n%s\n' "$base" "$header" "$token"
}

# Print the Agent-Memory Codex route of a model provider base URL, which is
# <proxy>/codex/<space>. A trailing /v1 and the /cost-guard marker are not part
# of it. Print nothing when the URL is not a Codex route.
codex_route() {
  printf '%s' "$1" | sed -E 's#/cost-guard(/|$)#\1#g' | sed -nE 's#^(https?://[^?]*/codex/[^/?]+).*#\1#p'
}

# ---------------------------------------------------------------------------
# Codex: config.toml blocks and hook trust
# ---------------------------------------------------------------------------

HOOKS_BEGIN="# >>> agent-memory hooks >>>"
HOOKS_END="# <<< agent-memory hooks <<<"
TRUST_BEGIN="# >>> agent-memory hook trust >>>"
TRUST_END="# <<< agent-memory hook trust <<<"

# Block files that hold an exact copy of each block this installer wrote. They
# let the installer see, before it removes a block, whether Codex or the user
# put other lines inside it.
HOOKS_SAVED="$AM_DIR/codex-hooks.block"
TRUST_SAVED="$AM_DIR/codex-trust.block"

# Print "none" when file $1 has neither marker line $2 nor $3, "ok" when each
# appears exactly once and the end marker comes after the begin marker, and
# "bad" in every other case.
block_state() {
  awk -v b="$2" -v e="$3" '
    $0 == b { nb++; if (!bl) bl = NR }
    $0 == e { ne++; if (!el) el = NR }
    END {
      if (nb == 0 && ne == 0) print "none"
      else if (nb == 1 && ne == 1 && el > bl) print "ok"
      else print "bad"
    }' "$1"
}

# Print the marker lines $2 ... $3 of file $1, with the lines between them.
block_text() {
  awk -v b="$2" -v e="$3" '$0 == b { f = 1 } f { print } $0 == e { f = 0 }' "$1"
}

# Read a file on stdin. Print it without the marked block $1 ... $2, without
# the one blank line before the block and the one blank line after it, so that
# adding and removing a block restores the original bytes. The caller has
# checked with block_state that the markers are well formed.
strip_block() {
  awk -v b="$1" -v e="$2" '
    { line[NR] = $0 }
    END {
      for (i = 1; i <= NR; i++) { if (line[i] == b) bl = i; if (line[i] == e) el = i }
      if (!bl || !el) { for (i = 1; i <= NR; i++) print line[i]; exit }
      lo = bl; hi = el
      if (lo > 1 && line[lo - 1] == "") lo--
      if (hi < NR && line[hi + 1] == "") hi++
      for (i = 1; i <= NR; i++) if (i < lo || i > hi) print line[i]
    }'
}

# Print file $1 with the hooks block file $2 and the trust block file $3 put
# before the first table header of the file, after the top-level keys, and
# before the comment lines that sit directly above that header. Codex appends
# new tables at the end of the file, so the blocks must not be there. $2 or $3
# may be empty.
insert_blocks() {
  if [ ! -s "$2" ] && [ ! -s "$3" ]; then cat "$1"; return; fi
  awk -v hf="$2" -v tf="$3" '
    function slurp(f,   s, l) {
      s = ""
      if (f == "") return s
      while ((getline l < f) > 0) s = s l "\n"
      close(f)
      return s
    }
    { line[NR] = $0 }
    END {
      h = 0
      for (i = 1; i <= NR; i++) if (line[i] ~ /^[[:space:]]*\[/) { h = i; break }
      p = (h ? h : NR + 1)
      if (h) while (p > 1 && line[p - 1] ~ /^[[:space:]]*#/) p--
      for (i = 1; i < p; i++) print line[i]
      if (p > 1) print ""
      printf "%s", slurp(hf)
      printf "%s", slurp(tf)
      if (p <= NR) print ""
      for (i = p; i <= NR; i++) print line[i]
    }' "$1"
}

# Stop when the blocks of this installer in config.toml are not what the
# installer wrote: a marker is missing or repeated, or other lines are inside a
# block. Nothing is changed. $1 is a block name, $2 and $3 are its markers, $4
# is the saved copy and $5 is the text the installer would write now (a file;
# empty when it cannot be known).
check_block() {
  local name="$1" begin="$2" end="$3" saved="$4" generated="$5" state actual expected
  state=$(block_state "$CODEX_CONFIG" "$begin" "$end")
  case "$state" in
    none) return 0 ;;
    ok) ;;
    *) fail "$CODEX_CONFIG has a broken $name block: the line \"$begin\" or the line \"$end\" is missing, repeated, or in the wrong order. Nothing was changed. Fix or remove these marker lines by hand, then run this command again." ;;
  esac
  actual="$WORK_DIR/actual.$name"
  block_text "$CODEX_CONFIG" "$begin" "$end" > "$actual"
  if [ -f "$saved" ]; then
    expected="$saved"
  elif [ -n "$generated" ]; then
    expected="$generated"
  else
    # No saved copy and no way to build the text: accept only the shape the
    # installer writes (comments, blank lines, hook trust tables).
    if awk '
      $0 ~ /^#/ || $0 == "" { next }
      $0 ~ /^\[hooks\.state\."[^"]*"\][[:space:]]*$/ { next }
      $0 ~ /^trusted_hash = "sha256:[0-9a-f]*"$/ { next }
      { bad = 1 }
      END { exit bad }' "$actual"; then
      return 0
    fi
    fail "$CODEX_CONFIG: the $name block between \"$begin\" and \"$end\" holds lines that the installer does not write. Nothing was changed. Move those lines out of the block by hand (or delete the whole block), then run this command again."
  fi
  # A run stopped between the config write and the copy rename leaves the new
  # block in config.toml and in "<copy>.new"; that block is ours too.
  if ! cmp -s "$actual" "$expected" && ! { [ "$expected" = "$saved" ] && [ -f "$saved.new" ] && cmp -s "$actual" "$saved.new"; }; then
    echo "agent-memory install: $CODEX_CONFIG: the $name block between \"$begin\" and \"$end\" was changed after the installer wrote it." >&2
    echo "Lines marked < are expected, lines marked > were added or changed:" >&2
    diff "$expected" "$actual" | grep '^[<>]' >&2 || true
    fail "Nothing was changed. Move the lines marked > out of the block by hand (or delete the whole block), then run this command again."
  fi
}

# Check both blocks.
check_codex_blocks() {
  local hooks_gen="$WORK_DIR/hooks.generated"
  codex_hooks_block > "$hooks_gen"
  check_block hooks "$HOOKS_BEGIN" "$HOOKS_END" "$HOOKS_SAVED" "$hooks_gen"
  check_block "hook trust" "$TRUST_BEGIN" "$TRUST_END" "$TRUST_SAVED" ""
}

# Escape a string for a TOML basic string.
toml_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# Print the hooks block for config.toml.
codex_hooks_block() {
  local cmd
  cmd=$(toml_escape "$HOOK_CMD")
  printf '%s\n' "$HOOKS_BEGIN"
  printf '%s\n' '# Managed by the Agent-Memory installer. Remove it with --uninstall.'
  printf '%s\n' '[[hooks.SessionStart]]' 'matcher = "startup|resume|clear|fork"' '[[hooks.SessionStart.hooks]]' \
    'type = "command"' "command = \"$cmd\"" "timeout = $CODEX_HOOK_TIMEOUT" ''
  printf '%s\n' '[[hooks.UserPromptSubmit]]' '[[hooks.UserPromptSubmit.hooks]]' \
    'type = "command"' "command = \"$cmd\"" "timeout = $CODEX_HOOK_TIMEOUT"
  printf '%s\n' "$HOOKS_END"
}

# Ask `codex app-server` for the hooks that Codex loads. Print the JSON-RPC
# output (one JSON document per line) of the hooks/list call, or nothing when
# the codex command is missing or gives no answer within 15 seconds.
codex_hooks_list() {
  command -v codex >/dev/null 2>&1 || return 0
  local dir out pid wpid="" i cwd
  dir=$(mktemp -d "${TMPDIR:-/tmp}/am-codex.XXXXXX") || return 0
  out="$dir/out"
  : > "$out"
  cwd=$(printf '%s' "$PWD" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
  # Codex puts the config path in each hook key, resolved differently when
  # CODEX_HOME is set. Run app-server with the same environment the user runs
  # Codex with, so the trusted keys match: never set CODEX_HOME ourselves.
  # Its stdin is an anonymous pipe, not a named one: under Git Bash codex reads
  # end of input at once from a named pipe. The writer keeps the pipe open after
  # the requests, because codex stops at end of input. It records its own pid
  # (sleep takes over that pid with exec), and its output goes only into the
  # pipe, so a caller that reads our output through $(...) never waits for it.
  sh -c 'echo $$ > "$1"; shift; printf "%s\n" "$@"; exec sleep 16' sh "$dir/writer.pid" \
    '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent-memory-install","version":"1"}}}' \
    '{"method":"initialized"}' \
    "{\"id\":2,\"method\":\"hooks/list\",\"params\":{\"cwds\":[\"$cwd\"]}}" \
    </dev/null 2>/dev/null | codex app-server > "$out" 2>/dev/null &
  pid=$!
  for i in $(seq 1 150); do
    if grep -q '"id":2' "$out" 2>/dev/null; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.1
  done
  [ ! -s "$dir/writer.pid" ] || wpid=$(cat "$dir/writer.pid")
  case "$wpid" in '' | *[!0-9]*) ;; *) kill "$wpid" 2>/dev/null || true ;; esac
  kill "$pid" 2>/dev/null || true
  wait 2>/dev/null || true
  cat "$out"
  rm -rf "$dir"
}

# Read hooks/list output on stdin. Print "errors<TAB>N" and, for each of our
# hooks, "hook<TAB>key<TAB>hash<TAB>trustStatus". Print nothing when there is no
# answer. Git Bash would turn the hook command argument (/c/Users/...) into a
# Windows path for a native program, so it never equals the command Codex
# reports: MSYS2_ARG_CONV_EXCL stops that for these calls only (set for the whole
# script it breaks curl).
codex_hooks_summary() {
  case "$JSON_TOOL" in
    jq)
      MSYS2_ARG_CONV_EXCL='*' jq -r --arg cmd "$HOOK_CMD" '
        select(.id? == 2)
        | if .error then "errors\t1"
          else (.result.data // [])[]
            | "errors\t\((.errors // []) | length)",
              ((.hooks // [])[] | select(.command == $cmd) | "hook\t\(.key)\t\(.currentHash)\t\(.trustStatus)")
          end' 2>/dev/null || true
      ;;
    python3)
      MSYS2_ARG_CONV_EXCL='*' run_python -c '
import json, sys
cmd = sys.argv[1]
for line in sys.stdin:
    try:
        d = json.loads(line)
    except Exception:
        continue
    if not isinstance(d, dict) or d.get("id") != 2:
        continue
    if "error" in d:
        print("errors\t1")
        continue
    for ent in (d.get("result") or {}).get("data") or []:
        print("errors\t%d" % len(ent.get("errors") or []))
        for h in ent.get("hooks") or []:
            if h.get("command") == cmd:
                print("hook\t%s\t%s\t%s" % (h.get("key"), h.get("currentHash"), h.get("trustStatus")))
' "$HOOK_CMD" 2>/dev/null || true
      ;;
    node)
      MSYS2_ARG_CONV_EXCL='*' node -e '
const cmd = process.argv[1];
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let d;
  try { d = JSON.parse(line); } catch (e) { continue; }
  if (!d || d.id !== 2) continue;
  if (d.error) { console.log("errors\t1"); continue; }
  for (const ent of (d.result && d.result.data) || []) {
    console.log("errors\t" + (ent.errors || []).length);
    for (const h of ent.hooks || []) {
      if (h.command === cmd) console.log(["hook", h.key, h.currentHash, h.trustStatus].join("\t"));
    }
  }
}' "$HOOK_CMD" 2>/dev/null || true
      ;;
  esac
}

# Replace file $2 with the content of file $1, in one step: write a temp file
# in the same folder as the target, then rename it over the target. A reader
# sees the old file or the new one, never a part. A symbolic link stays a link
# (the file it points to is replaced) and the mode stays. Stop with a message
# when a step fails; the target is then unchanged and no temp file is left.
replace_file() {
  local src="$1" dest="$2" real new mode n=0 link
  real="$dest"
  while [ -L "$real" ]; do
    n=$((n + 1))
    [ "$n" -le 40 ] || fail "too many symbolic links in $dest. The file is not changed."
    link=$(readlink "$real") || fail "cannot read the link $real. The file is not changed."
    case "$link" in
      /*) real="$link" ;;
      *) real="$(dirname "$real")/$link" ;;
    esac
  done
  new=$(mktemp "$(dirname "$real")/.am-write.XXXXXX") \
    || fail "cannot create a temp file next to $real. The file is not changed."
  TMP_FILE="$new"
  if [ -f "$real" ]; then
    cp -p "$real" "$new" || { rm -f "$new"; TMP_FILE=""; fail "cannot copy the mode of $real. The file is not changed."; }
  else
    # A new file gets the mode a plain redirect would give it.
    mode=$(printf '%o' $((0666 & ~$(umask))))
    chmod "$mode" "$new" || { rm -f "$new"; TMP_FILE=""; fail "cannot set the mode of $new. The file is not changed."; }
  fi
  cat "$src" > "$new" || { rm -f "$new"; TMP_FILE=""; fail "cannot write $new. The file $real is not changed."; }
  mv -f "$new" "$real" || { rm -f "$new"; TMP_FILE=""; fail "cannot replace $real. The file is not changed."; }
  TMP_FILE=""
}

# Write file $1 from stdin only when the content changes. Make a backup first
# when the file exists. Return 0 when the file is unchanged and when it was
# written. Stop the script with a message when the backup or the write fails;
# a caller in a pipeline runs this in a subshell, so it must add "|| exit 1".
write_if_changed() {
  local dest="$1" tmp
  tmp=$(mktemp "$WORK_DIR/write.XXXXXX") || fail "cannot create a temp file for $dest"
  cat > "$tmp" || { rm -f "$tmp"; fail "cannot read the new content of $dest. The file is not changed."; }
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
    return 0
  fi
  # One backup per run and file: it holds the content from before this run.
  if [ -f "$dest" ] && [ "$BACKED_UP_FILE" != "$dest" ]; then
    backup_file "$dest"
    BACKED_UP_FILE="$dest"
  fi
  replace_file "$tmp" "$dest"
  rm -f "$tmp"
}

# Print config.toml without the blocks of this installer. The trust block goes
# first: it sits after the hooks block.
codex_config_plain() {
  strip_block "$TRUST_BEGIN" "$TRUST_END" < "$CODEX_CONFIG" | strip_block "$HOOKS_BEGIN" "$HOOKS_END"
}

# Copy config.toml and the two block copies into CODEX_SNAP, before the first
# write of a codex install, and note whether this run created config.toml. The
# EXIT trap puts them back when the run fails, until codex_install_done.
snapshot_codex() {
  mkdir -p "$CODEX_SNAP" || fail "cannot create $CODEX_SNAP"
  cp -p "$CODEX_CONFIG" "$CODEX_SNAP/config" || fail "cannot copy $CODEX_CONFIG. Nothing was changed."
  if [ -f "$HOOKS_SAVED" ]; then cp -p "$HOOKS_SAVED" "$CODEX_SNAP/hooks" || fail "cannot copy $HOOKS_SAVED. Nothing was changed."; fi
  if [ -f "$TRUST_SAVED" ]; then cp -p "$TRUST_SAVED" "$CODEX_SNAP/trust" || fail "cannot copy $TRUST_SAVED. Nothing was changed."; fi
  # A staged copy of an earlier stopped run is part of the state to keep: it is
  # the block that config.toml holds then.
  if [ -f "$HOOKS_SAVED.new" ]; then cp -p "$HOOKS_SAVED.new" "$CODEX_SNAP/hooks.new" || fail "cannot copy $HOOKS_SAVED.new. Nothing was changed."; fi
  if [ -f "$TRUST_SAVED.new" ]; then cp -p "$TRUST_SAVED.new" "$CODEX_SNAP/trust.new" || fail "cannot copy $TRUST_SAVED.new. Nothing was changed."; fi
  CODEX_UNDO=1
}

# Put config.toml and the two block copies back as snapshot_codex found them,
# or delete what this run created. Runs in the EXIT trap, so it must not stop
# at the first error: it returns 1 when something could not be put back.
undo_codex_install() {
  local rc=0 f saved
  [ "$CODEX_UNDO" = "1" ] || return 0
  CODEX_UNDO=0
  if [ "$CODEX_CREATED" = "1" ]; then
    rm -f "$CODEX_CONFIG" || rc=1
  elif ! cmp -s "$CODEX_SNAP/config" "$CODEX_CONFIG"; then
    (replace_file "$CODEX_SNAP/config" "$CODEX_CONFIG") || rc=1
  fi
  for f in hooks trust; do
    case "$f" in hooks) saved="$HOOKS_SAVED" ;; *) saved="$TRUST_SAVED" ;; esac
    if [ -f "$CODEX_SNAP/$f" ]; then (replace_file "$CODEX_SNAP/$f" "$saved") || rc=1; else rm -f "$saved"; fi
    if [ -f "$CODEX_SNAP/$f.new" ]; then (replace_file "$CODEX_SNAP/$f.new" "$saved.new") || rc=1; else rm -f "$saved.new"; fi
  done
  if [ "$rc" != "0" ]; then CODEX_UNDO=1; fi
  return "$rc"
}

# Put the config back and stop. $1 is the reason.
restore_codex_config() {
  undo_codex_install || fail "$1 The file could not be restored."
  fail "$1 The file is restored."
}

# Write config.toml as the plain config (without our blocks) plus the hooks
# block and the trust block file $1 (may be empty). The hooks block is left out
# when the config has the hook command outside the block (set by hand): a
# second entry would run the hook twice.
write_codex_config() {
  local trust_file="$1" plain="$WORK_DIR/plain" hooks="$WORK_DIR/hooks.block" new="$WORK_DIR/config.new"
  codex_config_plain > "$plain"
  : > "$hooks"
  if ! grep -qF "$HOOK_CMD" "$plain"; then codex_hooks_block > "$hooks"; fi
  insert_blocks "$plain" "$hooks" "$trust_file" > "$new"
  stage_saved_blocks "$new"
  write_if_changed "$CODEX_CONFIG" < "$new" || exit 1
  commit_saved_blocks
}

# Save an exact copy of each block of the config text file $1 as "<copy>.new",
# before the config is written. If the run stops before the rename in
# commit_saved_blocks, the next install accepts the block of either copy.
stage_saved_blocks() {
  mkdir -p "$AM_DIR"
  rm -f "$HOOKS_SAVED.new" "$TRUST_SAVED.new"
  if [ "$(block_state "$1" "$HOOKS_BEGIN" "$HOOKS_END")" = "ok" ]; then
    block_text "$1" "$HOOKS_BEGIN" "$HOOKS_END" > "$HOOKS_SAVED.new" || fail "cannot write $HOOKS_SAVED.new"
  fi
  if [ "$(block_state "$1" "$TRUST_BEGIN" "$TRUST_END")" = "ok" ]; then
    block_text "$1" "$TRUST_BEGIN" "$TRUST_END" > "$TRUST_SAVED.new" || fail "cannot write $TRUST_SAVED.new"
  fi
}

# After the config write: make each staged copy the saved copy. A block that is
# not in the config has no saved copy.
commit_saved_blocks() {
  local f
  for f in "$HOOKS_SAVED" "$TRUST_SAVED"; do
    if [ -f "$f.new" ]; then mv -f "$f.new" "$f" || fail "cannot save $f"; else rm -f "$f"; fi
  done
}

# Install the hooks block and the hook trust state in config.toml.
codex_install() {
  local list summary line key hash status errs plain n=0 sep="" trust_text="" trust_file
  # The block checks and the block reads need the file, so an empty one is made
  # first. A failed run deletes it again.
  if [ ! -f "$CODEX_CONFIG" ]; then
    mkdir -p "$CODEX_DIR"
    (umask 077; : > "$CODEX_CONFIG") || fail "cannot create $CODEX_CONFIG"
    CODEX_CREATED=1
    CODEX_UNDO=1
  fi
  snapshot_codex

  # Check first: a changed block stops the install before any write.
  check_codex_blocks

  # First write: the hooks block with the trust block of the last install, so a
  # repeated install changes nothing. The file is written from a temp file, not
  # from a pipe, so the backup marker survives in this shell.
  trust_file="$WORK_DIR/trust.block"
  : > "$trust_file"
  if [ "$(block_state "$CODEX_CONFIG" "$TRUST_BEGIN" "$TRUST_END")" = "ok" ]; then
    block_text "$CODEX_CONFIG" "$TRUST_BEGIN" "$TRUST_END" > "$trust_file"
  fi
  write_codex_config "$trust_file"

  if ! command -v codex >/dev/null 2>&1; then
    echo "Note: the codex command was not found, so the hooks are not trusted yet." >&2
    echo "      Start Codex, run /hooks and trust the two Agent-Memory hooks." >&2
    return
  fi

  list=$(codex_hooks_list)
  summary=$(printf '%s\n' "$list" | codex_hooks_summary)
  errs=$(printf '%s\n' "$summary" | awk -F'\t' '$1 == "errors" { s += $2 } END { print s + 0 }')
  if [ -z "$summary" ] || [ "$errs" != "0" ]; then
    restore_codex_config "Codex could not load $CODEX_CONFIG with the new hooks (or gave no answer)."
  fi
  n=$(printf '%s\n' "$summary" | awk -F'\t' '$1 == "hook" { n++ } END { print n + 0 }')
  if [ "$n" -eq 0 ]; then
    restore_codex_config "Codex does not list the Agent-Memory hooks. Is hooks = false in $CODEX_CONFIG?"
  fi

  plain=$(codex_config_plain; printf x)
  plain=${plain%x}
  while IFS="$(printf '\t')" read -r line key hash status; do
    [ "$line" = "hook" ] || continue
    # A table that Codex wrote after /hooks stays: a second one breaks the TOML.
    if printf '%s' "$plain" | grep -qF "[hooks.state.\"$key\"]"; then continue; fi
    trust_text="$trust_text$sep[hooks.state.\"$(toml_escape "$key")\"]
trusted_hash = \"$hash\"
"
    sep="
"
  done <<EOF
$summary
EOF
  : > "$trust_file"
  if [ -n "$trust_text" ]; then
    {
      printf '%s\n' "$TRUST_BEGIN"
      printf '%s\n' '# Hook trust, as computed by Codex (hooks/list). Install again after a hook change.'
      printf '%s' "$trust_text"
      printf '%s\n' "$TRUST_END"
    } > "$trust_file"
  fi
  write_codex_config "$trust_file"

  summary=$(codex_hooks_list | codex_hooks_summary)
  if printf '%s\n' "$summary" | awk -F'\t' '$1 == "hook" && $4 != "trusted" { bad = 1 } END { exit !bad }'; then
    echo "Note: Codex does not trust all Agent-Memory hooks. Start Codex, run /hooks and trust them." >&2
  fi
}

# Remove the blocks of this installer, and the trust tables of our hooks that
# Codex wrote itself, from config.toml.
codex_uninstall() {
  local summary keys key tmp
  [ -f "$CODEX_CONFIG" ] || { rm -f "$HOOKS_SAVED" "$TRUST_SAVED" "$HOOKS_SAVED.new" "$TRUST_SAVED.new"; return 0; }
  check_codex_blocks
  summary=$(codex_hooks_list | codex_hooks_summary)
  keys=$(printf '%s\n' "$summary" | awk -F'\t' '$1 == "hook" { print $2 }')
  tmp="$WORK_DIR/uninstall"
  codex_config_plain > "$tmp"
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    awk -v hdr="[hooks.state.\"$(toml_escape "$key")\"]" '
      BEGIN { gsub(/[[:space:]]/, "", hdr) }
      /^[[:space:]]*\[/ { h = $0; gsub(/[[:space:]]/, "", h); skip = (h == hdr) }
      !skip { print }' "$tmp" > "$tmp.next"
    mv -f "$tmp.next" "$tmp"
  done <<EOF
$keys
EOF
  write_if_changed "$CODEX_CONFIG" < "$tmp" || exit 1
  rm -f "$HOOKS_SAVED" "$TRUST_SAVED" "$HOOKS_SAVED.new" "$TRUST_SAVED.new"
}

# ---------------------------------------------------------------------------
# omp: models.yml
# ---------------------------------------------------------------------------

# The models file of omp: models.yml, else models.yaml. Print nothing when
# neither exists.
omp_models_file() {
  local f
  for f in "$OMP_DIR/models.yml" "$OMP_DIR/models.yaml"; do
    if [ -f "$f" ]; then
      printf '%s' "$f"
      return
    fi
  done
}

# Read a models.yml on stdin. $1 is "info" or "edit".
#
# A provider is a key under the top-level "providers:" whose baseUrl is an
# Agent-Memory omp route (.../omp/<space>[/v1]). The file is read as text: block
# style with spaces, as omp writes it.
#   info: print the baseUrl on line 1 and the apiKey on line 2 of the first
#         provider that matches.
#   edit: print the document with compat.supportsPromptCacheKey set to true in
#         every provider that matches. The compat of a model is not touched.
#         Print nothing when nothing is to change. Exit 3 when a
#         matching provider has a compat value that cannot be edited as text.
omp_models_edit() {
  awk -v mode="$1" -v sq="\047" '
    function indent_of(s) { match(s, /^ */); return RLENGTH }
    function blank(s) { return s ~ /^[ \t]*(#.*)?$/ }
    function value_of(s,   v) {
      v = s
      sub(/^[^:]*:[ \t]*/, "", v)
      if (v ~ /^"/) { sub(/^"/, "", v); sub(/".*$/, "", v) }
      else if (substr(v, 1, 1) == sq) { v = substr(v, 2); sub(sq ".*$", "", v) }
      else { sub(/[ \t]+#.*$/, "", v); sub(/[ \t]+$/, "", v) }
      return v
    }
    function key_of(s,   k) {
      k = s
      sub(/^ +/, "", k)
      sub(/:.*$/, "", k)
      return k
    }
    { line[NR] = $0 }
    END {
      ps = 0
      for (i = 1; i <= NR; i++) if (line[i] ~ /^providers:[ \t]*(#.*)?$/) { ps = i; break }
      if (ps == 0) {
        if (mode == "info") exit 1
        for (i = 1; i <= NR; i++) print line[i]
        exit 0
      }
      # Provider keys sit at the indent of the first content line after "providers:".
      pind = -1
      for (i = ps + 1; i <= NR; i++) {
        if (blank(line[i])) continue
        if (indent_of(line[i]) == 0) break
        pind = indent_of(line[i]); break
      }
      for (i = 1; i <= NR; i++) { out[i] = line[i]; ins[i] = "" }
      status = 0
      changed = 0
      i = ps + 1
      while (pind > 0 && i <= NR) {
        if (!blank(line[i]) && indent_of(line[i]) == 0) break
        if (blank(line[i]) || indent_of(line[i]) != pind || line[i] ~ /^ *-/) { i++; continue }
        bs = i
        be = i
        for (j = i + 1; j <= NR; j++) {
          if (blank(line[j])) continue
          if (indent_of(line[j]) <= pind) break
          be = j
        }
        # Fields of the provider sit at the indent of its first content line.
        fi = -1
        for (j = bs + 1; j <= be; j++) {
          if (blank(line[j])) continue
          fi = indent_of(line[j]); break
        }
        base = ""; apikey = ""; bl = 0; cl = 0
        for (j = bs + 1; j <= be && fi > 0; j++) {
          if (blank(line[j]) || indent_of(line[j]) != fi || line[j] ~ /^ *-/) continue
          k = key_of(line[j])
          if (k == "baseUrl") { base = value_of(line[j]); bl = j }
          else if (k == "apiKey") apikey = value_of(line[j])
          else if (k == "compat") cl = j
        }
        if (base ~ /^https?:\/\/.+\/omp\/[^\/]+(\/v1)?\/?$/) {
          if (mode == "info") { print base; print apikey; exit 0 }
          pad = sprintf("%" fi "s", "")
          if (cl == 0) {
            ins[bl] = pad "compat:\n" pad "  supportsPromptCacheKey: true"
            changed = 1
          } else {
            rest = line[cl]
            sub(/^[^:]*:[ \t]*/, "", rest)
            sub(/[ \t]*#.*$/, "", rest)
            if (rest != "") { status = 3 }
            else {
              ci = -1; found = 0
              for (j = cl + 1; j <= be; j++) {
                if (blank(line[j])) continue
                if (indent_of(line[j]) <= fi) break
                if (ci < 0) ci = indent_of(line[j])
                if (indent_of(line[j]) == ci && key_of(line[j]) == "supportsPromptCacheKey") {
                  found = 1
                  if (value_of(line[j]) != "true") {
                    out[j] = sprintf("%" ci "s", "") "supportsPromptCacheKey: true"
                    changed = 1
                  }
                }
              }
              if (!found) {
                if (ci < 0) ci = fi + 2
                ins[cl] = sprintf("%" ci "s", "") "supportsPromptCacheKey: true"
                changed = 1
              }
            }
          }
        }
        i = be + 1
      }
      if (mode == "info") exit 1
      # Print nothing when no line changes, so that the file is left byte for byte as it is.
      if (changed) for (i = 1; i <= NR; i++) { print out[i]; if (ins[i] != "") print ins[i] }
      exit status
    }'
}

# Stop when the models file has CRLF line endings: the text edit reads LF only.
omp_check_lf() {
  if grep -q "$(printf '\r')" "$1"; then
    fail "$1 has Windows (CRLF) line endings. Convert it to LF line endings, then run this command again."
  fi
}

# Print the baseUrl and the apiKey of the first Agent-Memory omp provider in the
# omp models file $1 (two lines). Print nothing when there is none.
omp_provider_info() {
  omp_models_edit info < "$1" || true
}

# Regex (ERE) of a baseUrl line on the retired pi route: <origin>/pi/<space>/v1, the only
# shape that route ever had. $1 is the origin to match, as a regex. Group 1 is everything
# up to the origin, group 3 is what follows "/pi/".
pi_baseurl_re() {
  printf '%s' "^([[:space:]]*(-[[:space:]]+)?[\"']?baseUrl[\"']?[[:space:]]*:[[:space:]]*[\"']?$1)/pi/([^/[:space:]\"']+/v1/?[\"']?[[:space:]]*(#.*)?)\$"
}

# Move the baseUrl lines of the models file from <origin>/pi/<space>/v1 to
# <origin>/omp/<space>/v1. Only the path segment right after the origin of a baseUrl
# line changes. $1 is the proxy origin (--base-url): only lines of that origin move. Without it
# nothing moves. Before the change the file is copied, and the copy must be
# equal to the file. A file without such a line is not touched and gets no backup.
omp_migrate_pi_routes() {
  local given="$1" models count tmp re origin_re sep
  sep=$(printf '\001')
  models=$(omp_models_file)
  [ -n "$models" ] || return 0
  omp_check_lf "$models"
  if [ -z "$given" ]; then
    # The installer cannot tell which origin is its proxy, and a baseUrl of another origin is not
    # ours to change. Say so when a pi-shaped line exists, and leave the file alone.
    re=$(pi_baseurl_re 'https?://[^/[:space:]"'"'"']+')
    if [ "$(grep -Ec "$re" "$models" || true)" -gt 0 ]; then
      echo "Note: $models has a baseUrl on the retired /pi/ route. Run this installer again with --base-url <proxy origin> to move the lines of that proxy to /omp/." >&2
    fi
    return 0
  fi
  origin_re=$(printf '%s' "$given" | sed 's/[][\\.*^$()+?{}|#]/\\&/g')
  re=$(pi_baseurl_re "$origin_re")
  count=$(grep -Ec "$re" "$models" || true)
  [ "${count:-0}" -gt 0 ] || return 0
  backup_file "$models"
  if [ ! -f "$LAST_BACKUP" ] || ! cmp -s "$models" "$LAST_BACKUP"; then
    fail "the backup $LAST_BACKUP of $models is missing or differs from it. The file is not changed."
  fi
  # The later edits of this run keep this backup: it holds the file from before the run.
  BACKED_UP_FILE="$models"
  tmp=$(mktemp "${TMPDIR:-/tmp}/am-models.XXXXXX")
  # The delimiter is a control character: the regex holds "#", "/" and the origin.
  sed -E "s${sep}${re}${sep}\\1/omp/\\3${sep}" "$models" > "$tmp" \
    || { rm -f "$tmp"; fail "cannot update $models. The file is not changed."; }
  # Write in place, to keep the file mode and any link.
  cat "$tmp" > "$models"
  rm -f "$tmp"
  echo "Moved $count baseUrl line(s) in $models from /pi/ to /omp/. Backup: $LAST_BACKUP"
}

omp_install() {
  local origin="$1" models new rc
  fetch_file "$origin" "/setup/pi-extension.ts" "$OMP_EXTENSION_FILE" "//"
  chmod 644 "$OMP_EXTENSION_FILE"
  models=$(omp_models_file)
  if [ -z "$models" ]; then
    echo "Note: $OMP_DIR/models.yml does not exist. Add the proxy as an omp provider (baseUrl .../omp/<space>, api openai-completions) with compat.supportsPromptCacheKey: true, then run this installer again." >&2
    return
  fi
  omp_check_lf "$models"
  rc=0
  new=$(omp_models_edit edit < "$models") || rc=$?
  if [ "$rc" != "0" ] && [ "$rc" != "3" ]; then
    fail "cannot update $models. The file is not changed."
  fi
  if [ "$rc" = "3" ]; then
    echo "Note: a compat value in $models is not in block style (for example compat: { ... }). Set compat.supportsPromptCacheKey: true there by hand. That provider is not changed." >&2
  fi
  if [ -n "$new" ]; then
    printf '%s\n' "$new" | write_if_changed "$models" || exit 1
  fi
  if [ -z "$(omp_provider_info "$models")" ]; then
    echo "Note: no provider in $models has a baseUrl like .../omp/<space>. omp sends no session id to the proxy until one exists." >&2
  fi
}

# ---------------------------------------------------------------------------
# AntiGravity: hooks.json and the shell profile
# ---------------------------------------------------------------------------

# Print "<origin>|<space>|<analyse or empty>|<key>" for a gateway URL
# <origin>/antigravity/<space>[/analyse]/<key>. Print nothing for any other URL.
# Keep this the same as the function in hook.sh.
agy_parse() {
  printf '%s' "$1" | sed -nE 's#^(https?://[^/?]+)/antigravity/([A-Za-z0-9_.-]+)(/analyse)?/([A-Za-z0-9_.-]+)/?$#\1|\2|\3|\4#p'
}

# Edit hooks.json. Read the file on stdin. $1 is "add" or "remove". Our entry is
# the key AGY_HOOK_NAME. Print the new document, or nothing when it does not change.
# Exit non-zero when the document has an unexpected structure.
edit_agy_hooks() {
  local mode="$1"
  case "$JSON_TOOL" in
    jq)
      # -n with inputs: an empty file counts as {}, as in the python3 and node branches.
      jq -n --arg name "$AGY_HOOK_NAME" --arg cmd "$HOOK_CMD" --arg mode "$mode" '
        ([inputs] | if length == 0 then {} elif length == 1 then .[0] else error("multiple JSON values") end)
        | if type != "object" then error("root is not an object")
        elif ((.[$name] // {}) | type) != "object" then error("entry is not an object")
        else . end
        | . as $orig
        | (if $mode == "add" then
             .[$name] = ((.[$name] // {}) + {
               SessionStart: [{type: "command", command: $cmd, timeout: 5}],
               PreInvocation: [{type: "command", command: $cmd, timeout: 10}]})
           else del(.[$name]) end) as $new
        | if $new == $orig then empty else $new end'
      ;;
    python3)
      run_python -c '
import json, sys

name, cmd, mode = sys.argv[1], sys.argv[2], sys.argv[3]
raw = sys.stdin.buffer.read().decode("utf-8")
doc = json.loads(raw) if raw.strip() else {}
if not isinstance(doc, dict):
    sys.exit("hooks.json root is not an object")
if name in doc and not isinstance(doc[name], dict):
    sys.exit("hooks.json entry is not an object")
before = json.dumps(doc)
if mode == "add":
    entry = doc.setdefault(name, {})
    entry["SessionStart"] = [{"type": "command", "command": cmd, "timeout": 5}]
    entry["PreInvocation"] = [{"type": "command", "command": cmd, "timeout": 10}]
else:
    doc.pop(name, None)
if json.dumps(doc) != before:
    sys.stdout.buffer.write((json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
' "$AGY_HOOK_NAME" "$HOOK_CMD" "$mode"
      ;;
    node)
      node -e '
const fs = require("fs");
const [name, cmd, mode] = process.argv.slice(1);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const raw = fs.readFileSync(0, "utf8");
const doc = raw.trim() ? JSON.parse(raw) : {};
if (!isObj(doc)) { console.error("hooks.json root is not an object"); process.exit(1); }
if (name in doc && !isObj(doc[name])) { console.error("hooks.json entry is not an object"); process.exit(1); }
const before = JSON.stringify(doc);
if (mode === "add") {
  const entry = doc[name] || {};
  entry.SessionStart = [{ type: "command", command: cmd, timeout: 5 }];
  entry.PreInvocation = [{ type: "command", command: cmd, timeout: 10 }];
  doc[name] = entry;
} else {
  delete doc[name];
}
if (JSON.stringify(doc) !== before) process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
' "$AGY_HOOK_NAME" "$HOOK_CMD" "$mode"
      ;;
    *)
      fail "unknown JSON tool: $JSON_TOOL"
      ;;
  esac
}

# Apply edit_agy_hooks "$1" to hooks.json. A missing file counts as {} for add and
# is left alone for remove. write_if_changed makes the backup of an existing file.
update_agy_hooks() {
  local mode="$1" new
  if [ ! -f "$AGY_HOOKS_FILE" ]; then
    [ "$mode" = "add" ] || return 0
    # No file, so no backup: build the first document from {}.
    new=$(printf '{}\n' | edit_agy_hooks add) || fail "cannot create $AGY_HOOKS_FILE"
    mkdir -p "$(dirname "$AGY_HOOKS_FILE")"
    printf '%s\n' "$new" > "$AGY_HOOKS_FILE"
    return 0
  fi
  new=$(edit_agy_hooks "$mode" < "$AGY_HOOKS_FILE") \
    || fail "cannot update $AGY_HOOKS_FILE. Is it valid JSON? The file is not changed."
  if [ -n "$new" ]; then
    printf '%s\n' "$new" | write_if_changed "$AGY_HOOKS_FILE" || exit 1
  fi
}

# Print the shell profile that gets the gateway block.
agy_profile() {
  case "${SHELL:-}" in
    */zsh) printf '%s' "$HOME/.zshrc" ;;
    *) printf '%s' "$HOME/.bashrc" ;;
  esac
}

# Write the gateway block with the URL $1 into the profile $2, or replace the block
# that is there. A block with broken markers stops the install.
agy_profile_add() {
  local url="$1" profile="$2" plain="$WORK_DIR/profile-plain" new="$WORK_DIR/profile-new"
  if [ -f "$profile" ]; then
    [ "$(block_state "$profile" "$AGY_BEGIN" "$AGY_END")" != "bad" ] \
      || fail "$profile has a damaged agent-memory block (a marker is missing or repeated). Fix it by hand, then run this command again."
    strip_block "$AGY_BEGIN" "$AGY_END" < "$profile" > "$plain" || fail "cannot read $profile. The file is not changed."
  else
    : > "$plain"
  fi
  # Build the new profile in a file and check each step: a step that fails
  # half way must not reach the writer.
  cat "$plain" > "$new" || fail "cannot build the new $profile. The file is not changed."
  # A blank line before the block, unless the file is empty or ends with one.
  if [ -s "$plain" ] && [ -n "$(tail -n 1 "$plain")" ]; then
    printf '\n' >> "$new" || fail "cannot build the new $profile. The file is not changed."
  fi
  printf '%s\n' "$AGY_BEGIN" "export AGY_LLM_GATEWAY_URL='$url'" "$AGY_END" >> "$new" \
    || fail "cannot build the new $profile. The file is not changed."
  write_if_changed "$profile" < "$new" || exit 1
}

# Remove the gateway block from the profile $1. Nothing else changes.
agy_profile_remove() {
  local profile="$1"
  [ -f "$profile" ] || return 0
  case "$(block_state "$profile" "$AGY_BEGIN" "$AGY_END")" in
    none) return 0 ;;
    bad) echo "Note: $profile has a damaged agent-memory block. It is left as is." >&2; return 0 ;;
  esac
  strip_block "$AGY_BEGIN" "$AGY_END" < "$profile" > "$WORK_DIR/profile-new" \
    || fail "cannot read $profile. The file is not changed."
  write_if_changed "$profile" < "$WORK_DIR/profile-new" || exit 1
}

# Print the key of the gateway URL in AGY_LLM_GATEWAY_URL or in the file of an earlier install,
# when that URL has the same proxy origin and space as $1 (<proxy>/antigravity/<space>).
# A key of another proxy or space is never reused.
agy_known_key() {
  local want u parsed o s _a k wo ws _wa _wk
  want=$(agy_parse "${1%/}/x")
  [ -n "$want" ] || return 0
  IFS='|' read -r wo ws _wa _wk <<AGYEOF
$want
AGYEOF
  for u in "${AGY_LLM_GATEWAY_URL:-}" "$(cat "$AGY_URL_FILE" 2>/dev/null || true)"; do
    [ -n "$u" ] || continue
    parsed=$(agy_parse "$u")
    [ -n "$parsed" ] || continue
    IFS='|' read -r o s _a k <<AGYEOF
$parsed
AGYEOF
    if [ "$o" = "$wo" ] && [ "$s" = "$ws" ]; then
      printf '%s' "$k"
      return 0
    fi
  done
}

# Ask for the key on the terminal without echo and print it. Read from the terminal device, not
# from stdin: under `curl ... | bash` stdin is the script. Print nothing when no terminal can be
# opened. The key is never written to the output. AGENT_MEMORY_TTY replaces /dev/tty (tests).
prompt_agy_key() {
  local tty="${AGENT_MEMORY_TTY:-/dev/tty}" k=""
  { : < "$tty"; } 2>/dev/null || return 0
  printf 'Agent-Memory user key (input is hidden): ' >&2
  IFS= read -rs k < "$tty" || true
  printf '\n' >&2
  printf '%s' "$k" | tr -d '\r\n[:space:]'
}

# True on Windows under Git Bash, MSYS2 or Cygwin. AGENT_MEMORY_FAKE_WINDOWS=1 forces it:
# it exists only so the tests can exercise the Windows path on another OS (with a fake
# cygpath on PATH). Nothing sets it in normal use.
is_windows() {
  [ "${AGENT_MEMORY_FAKE_WINDOWS:-}" = "1" ] && return 0
  case "$(uname -s 2>/dev/null)" in MINGW* | MSYS* | CYGWIN*) return 0 ;; esac
  return 1
}

# Set WIN_CMD to the hook command that runs the Windows launcher $1 with the argument $2.
# Quote only the path, and only when it needs it: a command that starts with a quote
# and does not end with one keeps its quotes under cmd /c.
win_launcher_cmd() {
  local launcher_win
  command -v cygpath >/dev/null 2>&1 || fail "cygpath not found. Run this installer from Git Bash on Windows."
  launcher_win=$(cygpath -w "$1") || fail "cannot convert $1 with cygpath"
  case "$launcher_win" in
    *[!A-Za-z0-9_.\\/+@:-]*) WIN_CMD="\"$launcher_win\" $2" ;;
    *) WIN_CMD="$launcher_win $2" ;;
  esac
}

# Write the Windows launcher $1 and set WIN_CMD to the hook command (the argument is $2).
# agy and codex on Windows hand the command to cmd.exe as written, and cmd.exe cannot run a
# .sh file. The launcher starts Git's bin\bash.exe (not usr\bin\bash.exe): that wrapper sets up
# the MSYS PATH, so curl, jq and python3 are found even when only node is on the Windows
# PATH. Arguments and stdin pass straight through, so the client's JSON reaches hook.sh and
# its stdout and exit code come back unchanged. hook.sh is passed by its POSIX path, so
# its $0 equals "$AM_DIR/hook.sh" and self_update still runs (a Windows path would not).
# Each client has its own launcher file: removing one client must not break the other.
write_win_launcher() {
  local root bash_win
  command -v cygpath >/dev/null 2>&1 || fail "cygpath not found. Run this installer from Git Bash on Windows."
  root=$(cygpath -w /) || fail "cannot resolve the Git root with cygpath"
  bash_win="$root\\bin\\bash.exe"
  if [ ! -f "$(cygpath -u "$bash_win" 2>/dev/null)" ]; then
    bash_win=$(cygpath -w "$(command -v bash)") || bash_win=""
    [ -n "$bash_win" ] || fail "cannot find Git's bash.exe"
  fi
  case "$bash_win" in *'"'* | *'%'*) fail "the bash path has a character the launcher cannot hold: $bash_win" ;; esac
  case "$HOOK_FILE" in *'"'* | *'%'*) fail "the hook path has a character the launcher cannot hold: $HOOK_FILE" ;; esac
  # CRLF only here: cmd.exe needs it, hook.sh must keep LF.
  printf '@echo off\r\n"%s" "%s" %%*\r\nexit /b %%ERRORLEVEL%%\r\n' "$bash_win" "$HOOK_FILE" > "$1" \
    || fail "cannot write $1"
  win_launcher_cmd "$1" "$2"
}

# Install for agy. $1 is --base-url, $2 --key, $3 --session.
antigravity_install() {
  local base="$1" key="$2" session="$3" parsed origin space analyse url profile device
  parsed=$(agy_parse "$base")
  if [ -z "$base" ]; then
    parsed=$(agy_parse "${AGY_LLM_GATEWAY_URL:-}")
    if [ -z "$parsed" ] && [ -f "$AGY_URL_FILE" ]; then parsed=$(agy_parse "$(cat "$AGY_URL_FILE")"); fi
    [ -n "$parsed" ] || fail "no gateway URL. Use --base-url <proxy>/antigravity/<space>/<key> (or <proxy>/antigravity/<space> with --key), or set AGY_LLM_GATEWAY_URL."
  elif [ -z "$parsed" ]; then
    # <proxy>/antigravity/<space> without a key: --key, AGENT_MEMORY_KEY, the key of an earlier
    # install of the same proxy and space, then a hidden prompt on the terminal.
    [ -n "$key" ] || key="${AGENT_MEMORY_KEY:-}"
    [ -n "$key" ] || key=$(agy_known_key "$base")
    [ -n "$key" ] || key=$(prompt_agy_key)
    [ -n "$key" ] || fail "no key. Give it with --key or AGENT_MEMORY_KEY, or use the full gateway URL <proxy>/antigravity/<space>/<key> in --base-url. The installer asks for it only when a terminal is available."
    parsed=$(agy_parse "${base%/}/${key}")
    [ -n "$parsed" ] || fail "the base URL must look like http(s)://<proxy>/antigravity/<space> (got: $base), and the key may hold only letters, digits, . _ -"
  fi
  IFS='|' read -r origin space analyse key <<AGYEOF
$parsed
AGYEOF
  url="$origin/antigravity/$space$analyse/$key"

  mkdir -p "$AM_DIR"
  chmod 700 "$AM_DIR"
  fetch_file "$origin" "/setup/hook.sh" "$HOOK_FILE" "#!"
  device=$(ensure_device_id)

  if is_windows; then
    write_win_launcher "$AGY_LAUNCHER" antigravity
    HOOK_CMD="$WIN_CMD"
  fi
  update_agy_hooks add
  (umask 077; printf '%s\n' "$url" > "$AGY_URL_FILE")
  profile=$(agy_profile)
  agy_profile_add "$url" "$profile"

  if [ -n "$session" ]; then
    AM_SID="$session" AM_CWD="$PWD" session_json \
      | AGENT_MEMORY_HOOK_STRICT=1 AGY_LLM_GATEWAY_URL="$url" "$HOOK_FILE" antigravity \
      || exit 1
  fi
  echo "Agent-Memory hooks installed for antigravity (device $device)."
  if is_windows; then
    echo "The gateway URL is in $profile. The hooks run through the launcher $AGY_LAUNCHER (it starts Git's bash.exe)."
    echo "Restart agy (and open a new Git Bash), then type /hooks to check that the agent-memory hooks are active."
  else
    echo "The gateway URL is in $profile. Open a new shell, run agy, and type /hooks to check that the agent-memory hooks are active."
  fi
}

# Remove the entry, the profile blocks and the URL file.
antigravity_uninstall() {
  update_agy_hooks remove
  agy_profile_remove "$HOME/.zshrc"
  agy_profile_remove "$HOME/.bashrc"
  rm -f "$AGY_URL_FILE" "$AGY_LAUNCHER"
}

# ---------------------------------------------------------------------------
# Sub shortcut: /sub in Claude Code, $sub in Codex
# ---------------------------------------------------------------------------

# Print the Claude Code command file. Claude Code puts the text after /sub in
# place of $ARGUMENTS and the session id in place of ${CLAUDE_SESSION_ID}, so the
# quoted heredoc keeps both literal. @@ORIGIN@@ and @@SPACE@@ are filled in when the file is
# installed. The command carries its own curl recipe, so it needs nothing that the proxy
# injects into the system prompt.
claude_sub_text() {
  cat <<'EOF'
---
description: Show or switch the subscription account of this conversation
argument-hint: [email]
---
<!-- agent-memory: account switch shortcut -->
Handle this request with one Bash command and answer from its JSON output. Do not use any other tool.

The text after /sub is: $ARGUMENTS

- If it is empty, show the subscription account of this conversation. Run:
  curl -sS -X POST @@ORIGIN@@/subscription-bridge/v1/current -H 'content-type: application/json' -H 'x-tdai-service-id: @@SPACE@@' -H 'x-conversation-id: ${CLAUDE_SESSION_ID}' -d '{}'
- If it is an e-mail, switch this conversation to that account. Run the same command with /switch in place of /current and with -d '{"email": "<the e-mail>"}'. Use only the e-mail that the user gave.
- Never switch the account on your own.
- Show the user the e-mail and the provider of the account. If "code" in the JSON is not 0, tell the user the "message".
- Only a System Admin on a subscription pool can use this. For other users the JSON says so: tell them that.
EOF
}

# Print the Codex skill file. Codex does not replace arguments: the user message holds
# "$sub <text>", so the text is literal. Codex puts the id of the conversation in
# CODEX_THREAD_ID for every command that it runs; it is the session id that the proxy sees.
# The sandbox of Codex has no network by default, so the skill asks for approval.
codex_sub_text() {
  cat <<'EOF'
---
name: sub
description: Show or switch the subscription account of this conversation
---
<!-- agent-memory: account switch shortcut -->
Handle this request with one shell command and answer from its JSON output. Do not use any other tool.

Read the text after $sub in the user message.

- If it is empty, show the subscription account of this conversation. Run:
  curl -sS -X POST @@ORIGIN@@/subscription-bridge/v1/current -H 'content-type: application/json' -H 'x-tdai-service-id: @@SPACE@@' -H "x-conversation-id: $CODEX_THREAD_ID" -d '{}'
- If it is an e-mail, switch this conversation to that account. Run the same command with /switch in place of /current and with -d '{"email": "<the e-mail>"}'. Use only the e-mail that the user gave.
- The sandbox of Codex has no network by default: ask for approval to run the command outside the sandbox.
- Never switch the account on your own.
- Show the user the e-mail and the provider of the account. If "code" in the JSON is not 0, tell the user the "message".
- Only a System Admin on a subscription pool can use this. For other users the JSON says so: tell them that.
EOF
}

# Write the shortcut file $1 with the output of the function $2. $3 is the proxy origin and
# $4 the space; they replace @@ORIGIN@@ and @@SPACE@@. Keep a file without SUB_MARKER: the user
# wrote it. A second run changes nothing.
install_sub_shortcut() {
  local dest="$1" text="$WORK_DIR/sub-shortcut" origin="$3" space="$4"
  if [ -e "$dest" ] && ! grep -qsF "$SUB_MARKER" "$dest"; then
    echo "Note: $dest was not written by Agent-Memory, so it is kept. The sub shortcut is not installed." >&2
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  "$2" | sed -e "s|@@ORIGIN@@|$origin|g" -e "s|@@SPACE@@|$space|g" > "$text"
  write_if_changed "$dest" < "$text" || exit 1
}

# Remove the shortcut file $1 only when it holds SUB_MARKER.
remove_sub_shortcut() {
  if [ -f "$1" ] && grep -qF "$SUB_MARKER" "$1"; then rm -f "$1"; fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  local base="" client="claude-code" session="" uninstall=0 agykey=""
  local origin space device token models route key keyvar

  while [ $# -gt 0 ]; do
    case "$1" in
      --base-url) [ $# -ge 2 ] || fail "--base-url needs a value"; base="$2"; shift 2 ;;
      --client) [ $# -ge 2 ] || fail "--client needs a value"; client="$2"; shift 2 ;;
      --session) [ $# -ge 2 ] || fail "--session needs a value"; session="$2"; shift 2 ;;
      --key) [ $# -ge 2 ] || fail "--key needs a value"; agykey="$2"; shift 2 ;;
      --uninstall) uninstall=1; shift ;;
      *) fail "unknown argument: $1" ;;
    esac
  done

  case "$client" in
    claude-code | codex | omp | antigravity) ;;
    pi)
      [ "$uninstall" = "1" ] || fail "pi is no longer supported. Use --client omp (oh-my-pi)."
      ;;
    *) fail "unsupported client: $client (use claude-code, codex, omp or antigravity)" ;;
  esac
  case "$HOME" in /*) ;; *) fail "HOME must be an absolute path" ;; esac

  # The hook command in settings.json. Quote the path if it has special characters.
  case "$HOOK_FILE" in
    *[!A-Za-z0-9_./+@:-]*) HOOK_CMD="\"$HOOK_FILE\" $client" ;;
    *) HOOK_CMD="$HOOK_FILE $client" ;;
  esac
  # Codex on Windows hands the hook command to cmd.exe, which cannot run a .sh file:
  # the entry runs a launcher instead.
  if [ "$client" = "codex" ] && is_windows; then
    win_launcher_cmd "$CODEX_LAUNCHER" codex
    HOOK_CMD="$WIN_CMD"
    CODEX_HOOK_TIMEOUT=20
  fi

  detect_json_tool

  SETTINGS_EXISTED=0
  if [ -f "$SETTINGS_FILE" ]; then SETTINGS_EXISTED=1; fi

  if [ "$uninstall" = "1" ]; then
    case "$client" in
      claude-code)
        if [ "$SETTINGS_EXISTED" = "1" ]; then update_settings remove; fi
        remove_sub_shortcut "$CLAUDE_SUB_FILE"
        ;;
      codex)
        codex_uninstall
        remove_sub_shortcut "$CODEX_SUB_FILE"
        # Also remove the skill directory when it is empty.
        rmdir "$(dirname "$CODEX_SUB_FILE")" 2>/dev/null || true
        ;;
      pi) rm -f "$PI_EXTENSION_FILE" ;;
      omp) rm -f "$OMP_EXTENSION_FILE" ;;
      antigravity) antigravity_uninstall ;;
    esac
    remove_hook_file_if_unused
    echo "Agent-Memory hooks removed."
    return
  fi

  if [ "$client" = "antigravity" ]; then
    antigravity_install "$base" "$agykey" "$session"
    return
  fi

  # Proxy base URL: argument, then the client's own settings.
  if [ -z "$base" ] && [ "$client" = "claude-code" ]; then base="${ANTHROPIC_BASE_URL:-}"; fi
  if [ -z "$base" ] && [ "$client" = "claude-code" ] && [ "$SETTINGS_EXISTED" = "1" ]; then
    base=$(json_get '["env","ANTHROPIC_BASE_URL"]' < "$SETTINGS_FILE")
  fi
  if [ -z "$base" ] && [ "$client" = "codex" ]; then
    base=$(codex_connection | sed -n 1p)
  fi
  if [ "$client" = "omp" ]; then
    omp_migrate_pi_routes "$(printf '%s' "$base" | sed -nE 's|^(https?://[^/?]+).*|\1|p')"
  fi
  if [ -z "$base" ] && [ "$client" = "omp" ]; then
    models=$(omp_models_file)
    if [ -n "$models" ]; then omp_check_lf "$models"; base=$(omp_provider_info "$models" | sed -n 1p); fi
    [ -n "$base" ] || fail "no proxy URL. Add the proxy as a provider in $OMP_DIR/models.yml (baseUrl .../omp/<space>, api openai-completions, compat.supportsPromptCacheKey: true), or use --base-url."
  fi
  [ -n "$base" ] || fail "no proxy URL. Use --base-url, or configure the client first (claude-code: ANTHROPIC_BASE_URL in env or $SETTINGS_FILE; codex: $CODEX_CONFIG)."
  origin=$(printf '%s' "$base" | sed -nE 's|^(https?://[^/?]+).*|\1|p')
  [ -n "$origin" ] || fail "the base URL must start with http:// or https:// (got: $base)"
  # The space is the last segment of the client route: <origin>/codex/<space> or
  # <origin>/claude-code/<space>. A /v1 suffix and the /cost-guard marker are not part of it.
  if [ "$client" = "codex" ]; then
    space=$(codex_route "$base" | sed -nE 's#^https?://[^?]*/codex/([A-Za-z0-9_.-]+).*#\1#p')
  else
    space=$(printf '%s' "$base" | sed -E 's#/cost-guard(/|$)#\1#g' | sed -nE 's#^https?://[^?]*/claude-code/([A-Za-z0-9_.-]+).*#\1#p')
  fi
  [ -n "$space" ] || space="default"

  if [ "$client" = "omp" ]; then
    mkdir -p "$AM_DIR"
    chmod 700 "$AM_DIR"
    device=$(ensure_device_id)
    omp_install "$origin"
    echo "Agent-Memory omp extension installed (device $device)."
    if [ -n "$session" ]; then
      # A running omp does not load the new extension, so the installer sends the
      # report of this session. The hook script sends it with the omp route and key.
      models=$(omp_models_file)
      [ -n "$models" ] || fail "no models file to read the proxy provider from (needed for --session)"
      route=$(omp_provider_info "$models" | sed -n 1p | sed -E 's#/v1/?$##')
      key=$(omp_provider_info "$models" | sed -n 2p)
      [ -n "$route" ] || fail "no provider with a baseUrl like .../omp/<space> in $models (needed for --session)"
      case "$key" in
        '!'*) fail "the apiKey of the provider is a command (!...). Set it to the key or to the name of an environment variable, then run this command again." ;;
      esac
      # The apiKey is an environment variable name when that variable is set, else the key itself.
      case "$key" in
        '' | *[!A-Za-z0-9_]* | [0-9]*) ;;
        *) keyvar=$(printenv "$key" || true); if [ -n "$keyvar" ]; then key="$keyvar"; fi ;;
      esac
      [ -n "$key" ] || fail "the provider in $models has no apiKey (needed for --session)"
      fetch_file "$origin" "/setup/hook.sh" "$HOOK_FILE" "#!"
      AM_SID="$session" AM_CWD="$PWD" session_json \
        | AGENT_MEMORY_HOOK_STRICT=1 ANTHROPIC_BASE_URL="$route" ANTHROPIC_AUTH_TOKEN="$key" \
            "$HOOK_FILE" omp \
        || exit 1
    fi
    return
  fi

  # Hook script: download to a temp file, then move it in place.
  mkdir -p "$AM_DIR"
  chmod 700 "$AM_DIR"
  fetch_file "$origin" "/setup/hook.sh" "$HOOK_FILE" "#!"

  device=$(ensure_device_id)

  if [ "$client" = "codex" ]; then
    if is_windows; then write_win_launcher "$CODEX_LAUNCHER" codex; fi
    codex_install
    install_sub_shortcut "$CODEX_SUB_FILE" codex_sub_text "$origin" "$space"
    if [ -n "$session" ]; then
      AM_SID="$session" AM_CWD="$PWD" session_json \
        | AGENT_MEMORY_HOOK_STRICT=1 "$HOOK_FILE" codex \
        || exit 1
    fi
    # Until here a failure puts the codex files back as they were.
    CODEX_UNDO=0
    echo "Agent-Memory hooks installed for codex (device $device)."
    return
  fi

  if [ "$SETTINGS_EXISTED" = "0" ]; then
    mkdir -p "$CLAUDE_DIR"
    (umask 077; printf '{}\n' > "$SETTINGS_FILE")
  fi
  update_settings add
  install_sub_shortcut "$CLAUDE_SUB_FILE" claude_sub_text "$origin" "$space"

  if [ -n "$session" ]; then
    token="${ANTHROPIC_AUTH_TOKEN:-${ANTHROPIC_API_KEY:-}}"
    if [ -z "$token" ]; then token=$(json_get '["env","ANTHROPIC_AUTH_TOKEN"]' < "$SETTINGS_FILE"); fi
    if [ -z "$token" ]; then token=$(json_get '["env","ANTHROPIC_API_KEY"]' < "$SETTINGS_FILE"); fi
    [ -n "$token" ] || fail "no API token found for --session (set ANTHROPIC_AUTH_TOKEN or add it to $SETTINGS_FILE)"
    AM_SID="$session" AM_CWD="$PWD" session_json \
      | AGENT_MEMORY_HOOK_STRICT=1 ANTHROPIC_BASE_URL="$base" ANTHROPIC_AUTH_TOKEN="$token" \
          "$HOOK_FILE" "$client" \
      || exit 1
  fi

  echo "Agent-Memory hooks installed (device $device)."
}

main "$@"
