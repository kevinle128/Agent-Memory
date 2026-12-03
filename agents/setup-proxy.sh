#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# agents/setup-proxy.sh — One-shot interactive proxy configuration for AI agents
#
# Supports: Claude Code | CodeBuddy | Codex | WorkBuddy | dsh | Hermes | OpenClaw | omp | OpenCode | AntiGravity
#
# Usage:
#   bash agents/setup-proxy.sh            # interactive
#   bash agents/setup-proxy.sh --agent claude-code --quick   # skip confirmations
# ──────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ─── Colors & Helpers ─────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'
CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; RESET='\033[0m'

info()    { echo -e "${BLUE}ℹ${RESET}  $*"; }
success() { echo -e "${GREEN}✔${RESET}  $*"; }
warn()    { echo -e "${YELLOW}⚠${RESET}  $*"; }
error()   { echo -e "${RED}✖${RESET}  $*" >&2; }
header()  { echo -e "\n${BOLD}${CYAN}═══ $* ═══${RESET}\n"; }
prompt_input() {
  local varname="$1" prompt="$2" default="${3:-}"
  if [[ -n "$default" ]]; then
    echo -en "${BOLD}?${RESET} ${prompt} ${DIM}[${default}]${RESET}: "
    read -r val
    eval "$varname=\"\${val:-$default}\""
  else
    echo -en "${BOLD}?${RESET} ${prompt}: "
    read -r val
    eval "$varname=\"\$val\""
  fi
}

# numbered list selector, sets SELECTED_IDX (0-based) and SELECTED_VAL
select_one() {
  local prompt="$1"; shift
  local options=("$@")
  echo -e "${BOLD}?${RESET} ${prompt}"
  for i in "${!options[@]}"; do
    echo -e "  ${CYAN}$((i+1))${RESET}) ${options[$i]}"
  done
  while true; do
    echo -en "  ${DIM}Enter number [1-${#options[@]}]${RESET}: "
    read -r num
    if [[ "$num" =~ ^[0-9]+$ ]] && (( num >= 1 && num <= ${#options[@]} )); then
      SELECTED_IDX=$((num - 1))
      SELECTED_VAL="${options[$SELECTED_IDX]}"
      return 0
    fi
    echo -e "  ${RED}Invalid choice, try again${RESET}"
  done
}

confirm() {
  local prompt="$1" default="${2:-y}"
  local hint="[Y/n]"
  [[ "$default" == "n" ]] && hint="[y/N]"
  echo -en "${BOLD}?${RESET} ${prompt} ${DIM}${hint}${RESET}: "
  read -r ans
  ans="${ans:-$default}"
  # 不用 ${ans,,}：那是 bash 4+ 语法，macOS 自带 bash 3.2 会报 bad substitution。
  # 改用 tr 转小写，等价且兼容所有 bash。
  ans="$(printf '%s' "$ans" | tr '[:upper:]' '[:lower:]')"
  [[ "$ans" == "y" || "$ans" == "yes" ]]
}

backup_file() {
  local filepath="$1"
  if [[ -f "$filepath" ]]; then
    local bak="${filepath}.bak.$(date +%Y%m%d_%H%M%S)"
    cp "$filepath" "$bak"
    info "Backed up: ${DIM}${bak}${RESET}"
  fi
}

ensure_dir() {
  local dir
  dir="$(dirname "$1")"
  [[ -d "$dir" ]] || mkdir -p "$dir"
}

check_jq() {
  if ! command -v jq &>/dev/null; then
    error "jq is required but not found. Install: apt install jq / brew install jq"
    exit 1
  fi
}

# ─── Model sources (GET <proxy>/<agent>/<space>/v1/models) ────────────────────
# Agents that list <source>/<model> entries and need one client provider per format.
MULTI_SOURCE_AGENTS=("codebuddy" "workbuddy" "dsh" "opencode" "hermes" "openclaw" "omp")
SOURCE_MODELS_JSON="[]"
SOURCE_MODELS_LOADED=false

is_multi_source_agent() {
  local a
  for a in "${MULTI_SOURCE_AGENTS[@]}"; do
    [[ "$a" == "$1" ]] && return 0
  done
  return 1
}

# Fill SOURCE_MODELS_JSON with the entries that carry a "source" field. Any failure
# (no network, non-JSON, old proxy) leaves "[]", so the caller writes the single-provider config.
load_source_models() {
  $SOURCE_MODELS_LOADED && return 0
  SOURCE_MODELS_LOADED=true
  is_multi_source_agent "$CHOSEN_AGENT" || return 0
  local body
  body=$(curl -s --connect-timeout 5 -m 15 \
    -H "Authorization: Bearer ${USER_KEY}" \
    "${PROXY_HOST}/${CHOSEN_AGENT}/${INSTANCE_ID}/v1/models" 2>/dev/null || true)
  SOURCE_MODELS_JSON=$(printf '%s' "$body" | jq -c \
    '[(.data // [])[] | select((.source // "") != "" and (.id // "") != "" and (.format // "") != "")]' \
    2>/dev/null || true)
  [[ -n "$SOURCE_MODELS_JSON" ]] || SOURCE_MODELS_JSON="[]"
  local n
  n=$(printf '%s' "$SOURCE_MODELS_JSON" | jq 'length')
  if [[ "$n" -gt 0 ]]; then
    info "从 /v1/models 读到 ${n} 个来源模型"
    info "提示: 之后启用订阅池时，请重新运行本脚本以加入其模型"
  fi
}

has_source_models() {
  [[ "$(printf '%s' "$SOURCE_MODELS_JSON" | jq 'length')" -gt 0 ]]
}

# Ids of every source model (one per line), whatever the source format: the client
# speaks its own wire format and the proxy converts.
source_ids_all() {
  printf '%s' "$SOURCE_MODELS_JSON" | jq -r '.[].id'
}

# Ids of the source models for one format (one per line).
source_ids_for_format() {
  printf '%s' "$SOURCE_MODELS_JSON" | jq -r --arg f "$1" '.[] | select(.format == $f) | .id'
}

# Default model for the client: MODEL_ID when listed, else the first source model.
pick_default_source_model() {
  local picked
  picked=$(printf '%s' "$SOURCE_MODELS_JSON" | jq -r --arg m "$MODEL_ID" \
    'if any(.[]; .id == $m) then $m else .[0].id end')
  [[ "$picked" != "$MODEL_ID" ]] && warn "模型 ${MODEL_ID} 不在 /v1/models 中，默认改用 ${picked}" >&2
  printf '%s' "$picked"
}

# ─── Constants ────────────────────────────────────────────────────────────────
AGENTS=("claude-code" "codebuddy" "codex" "workbuddy" "dsh" "hermes" "openclaw" "omp" "opencode" "antigravity")
# agy reads its gateway URL from the shell profile. The hook installer writes the block there.
if [[ "${SHELL:-}" == */zsh ]]; then AGY_PROFILE_DISPLAY="~/.zshrc"; else AGY_PROFILE_DISPLAY="~/.bashrc"; fi
AGENT_LABELS=(
  "Claude Code       — Anthropic Messages, ~/.claude/settings.json"
  "CodeBuddy         — OpenAI Chat, ~/.codebuddy/models.json"
  "Codex             — OpenAI Responses, ~/.codex/config.toml"
  "WorkBuddy         — OpenAI Responses/Chat, ~/.workbuddy/models.json"
  "dsh (DeepSeek)    — OpenAI Chat, ~/.dsh/settings.yaml + .credentials.yaml"
  "Hermes            — OpenAI Chat + Header预选, ~/.hermes/config.yaml"
  "OpenClaw          — OpenAI Chat + Header预选, ~/.openclaw/openclaw.json"
  "omp (oh-my-pi)    — 多来源 (Anthropic/Responses/Chat), ~/.omp/agent/models.yml"
  "OpenCode          — OpenAI Chat 多来源, ~/.config/opencode/opencode.json"
  "AntiGravity (agy) — Gemini 网关 URL (AGY_LLM_GATEWAY_URL), shell profile + ~/.gemini/config/hooks.json"
)

DEFAULT_CONFIG_PATHS=(
  "~/.claude/settings.json"
  "~/.codebuddy/models.json"
  "~/.codex/config.toml"
  "~/.workbuddy/models.json"
  "~/.dsh/settings.yaml"
  "~/.hermes/config.yaml"
  "~/.openclaw/openclaw.json"
  "~/.omp/agent/models.yml"
  "~/.config/opencode/opencode.json"
  "$AGY_PROFILE_DISPLAY"
)

# Expand ~ to $HOME for actual file operations
expand_path() { echo "${1/#\~/$HOME}"; }

# For agents that need header preselect
HEADER_AGENTS=("hermes" "openclaw")

# ─── Parse args ───────────────────────────────────────────────────────────────
ARG_AGENT="" ; ARG_QUICK=false ; ARG_NONINTERACTIVE=false ; CODEX_OWN_LOGIN=false
ARG_PROXY="" ; ARG_INSTANCE="" ; ARG_KEY="" ; ARG_MODEL=""
ARG_TEAM_ID="" ; ARG_AGENT_ID="" ; ARG_TASK_ID="" ; ARG_CONV_ID=""
ARG_CONFIG_PATH=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent)          ARG_AGENT="$2"; shift 2 ;;
    --quick)          ARG_QUICK=true; shift ;;
    --codex-own-login) CODEX_OWN_LOGIN=true; shift ;;
    --non-interactive) ARG_NONINTERACTIVE=true; shift ;;
    --proxy-host)     ARG_PROXY="$2"; shift 2 ;;
    --instance-id)    ARG_INSTANCE="$2"; shift 2 ;;
    --user-key)       ARG_KEY="$2"; shift 2 ;;
    --model)          ARG_MODEL="$2"; shift 2 ;;
    --team-id)        ARG_TEAM_ID="$2"; shift 2 ;;
    --agent-id)       ARG_AGENT_ID="$2"; shift 2 ;;
    --task-id)        ARG_TASK_ID="$2"; shift 2 ;;
    --conv-id)        ARG_CONV_ID="$2"; shift 2 ;;
    --config-path)    ARG_CONFIG_PATH="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [OPTIONS]"
      echo ""
      echo "Interactive mode (default):"
      echo "  --agent <name>     Pre-select agent"
      echo "  --quick            Skip confirmations"
      echo "  --codex-own-login  Codex: keep your own ChatGPT login as fallback (user key goes in x-tdai-user-key)"
      echo ""
      echo "Non-interactive mode (all params required):"
      echo "  --non-interactive  Skip all prompts, use flags below"
      echo "  --proxy-host URL   Proxy address (e.g. http://127.0.0.1:8096)"
      echo "  --instance-id ID   Memory instance ID (default: default)"
      echo "  --user-key KEY     User API key"
      echo "  --model MODEL      Upstream model ID"
      echo "  --agent <name>     Agent to configure"
      echo "  --config-path PATH Override config file path"
      echo ""
      echo "  For Hermes/OpenClaw (header preselect):"
      echo "  --team-id ID       Team ID"
      echo "  --agent-id ID      Agent ID (the memory agent, not the client)"
      echo "  --task-id ID       Task ID (or 'no-task')"
      echo "  --conv-id ID       Conversation ID"
      echo ""
      echo "Agents: claude-code|codebuddy|codex|workbuddy|dsh|hermes|openclaw|omp|opencode|antigravity"
      echo "  (antigravity needs no --model: agy lists the pool models itself)"
      exit 0 ;;
    *) error "Unknown arg: $1"; exit 1 ;;
  esac
done

# ─── Non-interactive fast path ────────────────────────────────────────────────
if $ARG_NONINTERACTIVE; then
  # Validate required params
  [[ -z "$ARG_PROXY" ]] && { error "--proxy-host is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_KEY" ]] && { error "--user-key is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_AGENT" ]] && { error "--agent is required in non-interactive mode"; exit 1; }
  [[ -z "$ARG_MODEL" && "$ARG_AGENT" != "antigravity" ]] && { error "--model is required in non-interactive mode"; exit 1; }

  PROXY_HOST="${ARG_PROXY%/}"
  INSTANCE_ID="${ARG_INSTANCE:-default}"
  USER_KEY="$ARG_KEY"
  MODEL_ID="${ARG_MODEL:-agy models}"

  # Resolve agent index
  AGENT_FOUND=false
  for i in "${!AGENTS[@]}"; do
    if [[ "${AGENTS[$i]}" == "$ARG_AGENT" ]]; then
      SELECTED_IDX=$i; AGENT_FOUND=true; break
    fi
  done
  $AGENT_FOUND || { error "Unknown agent: $ARG_AGENT"; exit 1; }

  CHOSEN_AGENT="$ARG_AGENT"
  CHOSEN_CONFIG_PATH="${DEFAULT_CONFIG_PATHS[$SELECTED_IDX]}"
  TEAM_ID="$ARG_TEAM_ID"
  AGENT_ID="$ARG_AGENT_ID"
  TASK_ID="$ARG_TASK_ID"
  CONVERSATION_ID="${ARG_CONV_ID:-conv-$(date +%Y%m%d)-$(head -c 4 /dev/urandom | xxd -p)}"

  # Config path
  if [[ -n "$ARG_CONFIG_PATH" ]]; then
    CONFIG_DISPLAY="$ARG_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$ARG_CONFIG_PATH")"
  else
    CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CHOSEN_CONFIG_PATH")"
  fi

  # dsh dual-file
  if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
    DSH_SETTINGS_PATH="$CONFIG_PATH"
    DSH_CREDENTIALS_PATH="$(dirname "$CONFIG_PATH")/.credentials.yaml"
    DSH_DISPLAY_SETTINGS="$CONFIG_DISPLAY"
    DSH_DISPLAY_CREDENTIALS="$(dirname "$CONFIG_DISPLAY")/.credentials.yaml"
  fi

  USE_SCANNED=false
  CONFIG_DISPLAY="${CONFIG_DISPLAY:-$CHOSEN_CONFIG_PATH}"

  check_jq
  info "Non-interactive mode: configuring ${CHOSEN_AGENT}..."
fi

# ─── Main Flow ────────────────────────────────────────────────────────────────
if ! $ARG_NONINTERACTIVE; then

echo -e "${BOLD}${CYAN}"
echo "  ╔══════════════════════════════════════════════════════════╗"
echo "  ║   Memory Proxy — Agent Configuration Wizard             ║"
echo "  ╚══════════════════════════════════════════════════════════╝"
echo -e "${RESET}"

check_jq

# ━━━ Step 0: Scan existing agent configs for proxy settings ━━━━━━━━━━━━━━━━━━
header "扫描现有配置"

SCAN_PROXY="" ; SCAN_KEY="" ; SCAN_MODEL="" ; SCAN_INSTANCE=""
SCAN_FOUND=false
SCAN_SOURCES=()

# --- Scan Claude Code (~/.claude/settings.json) ---
_cc_path="$(expand_path "~/.claude/settings.json")"
if [[ -f "$_cc_path" && -s "$_cc_path" ]]; then
  _cc_url=$(jq -r '.env.ANTHROPIC_BASE_URL // empty' "$_cc_path" 2>/dev/null)
  if [[ "$_cc_url" == *"/claude-code/"* ]]; then
    SCAN_PROXY=$(echo "$_cc_url" | sed -E 's|(/claude-code/.*)$||')
    SCAN_INSTANCE=$(echo "$_cc_url" | sed -E 's|.*/claude-code/([^/]+).*|\1|')
    SCAN_KEY=$(jq -r '.env.ANTHROPIC_AUTH_TOKEN // empty' "$_cc_path" 2>/dev/null)
    SCAN_MODEL=$(jq -r '.env.ANTHROPIC_MODEL // empty' "$_cc_path" 2>/dev/null)
    [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("claude-code → $_cc_path")
  fi
fi

# --- Scan CodeBuddy (~/.codebuddy/models.json) ---
if ! $SCAN_FOUND; then
  _cb_path="$(expand_path "~/.codebuddy/models.json")"
  if [[ -f "$_cb_path" && -s "$_cb_path" ]]; then
    _cb_url=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .url' "$_cb_path" 2>/dev/null | head -1)
    if [[ -n "$_cb_url" ]]; then
      SCAN_PROXY=$(echo "$_cb_url" | sed -E 's|(/codebuddy/.*)$||')
      SCAN_INSTANCE=$(echo "$_cb_url" | sed -E 's|.*/codebuddy/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .apiKey' "$_cb_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.models[]? | select(.url and (.url | contains("/codebuddy/"))) | .id' "$_cb_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("codebuddy → $_cb_path")
    fi
  fi
fi

# --- Scan WorkBuddy (~/.workbuddy/models.json) ---
if ! $SCAN_FOUND; then
  _wb_path="$(expand_path "~/.workbuddy/models.json")"
  if [[ -f "$_wb_path" && -s "$_wb_path" ]]; then
    _wb_url=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .url' "$_wb_path" 2>/dev/null | head -1)
    if [[ -n "$_wb_url" ]]; then
      SCAN_PROXY=$(echo "$_wb_url" | sed -E 's|(/workbuddy/.*)$||')
      SCAN_INSTANCE=$(echo "$_wb_url" | sed -E 's|.*/workbuddy/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .apiKey' "$_wb_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.[]? | select(.url and (.url | contains("/workbuddy/"))) | .id' "$_wb_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("workbuddy → $_wb_path")
    fi
  fi
fi

# --- Scan Codex (~/.codex/config.toml) ---
if ! $SCAN_FOUND; then
  _codex_path="$(expand_path "~/.codex/config.toml")"
  if [[ -f "$_codex_path" && -s "$_codex_path" ]]; then
    _codex_url=$(grep -E '^\s*base_url\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
    if [[ "$_codex_url" == *"/codex/"* ]]; then
      SCAN_PROXY=$(echo "$_codex_url" | sed -E 's|(/codex/.*)$||')
      SCAN_INSTANCE=$(echo "$_codex_url" | sed -E 's|.*/codex/([^/]+).*|\1|')
      SCAN_KEY=$(grep -E '^\s*experimental_bearer_token\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
      SCAN_MODEL=$(grep -E '^\s*model\s*=' "$_codex_path" 2>/dev/null | head -1 | sed -E 's/.*=\s*"(.*)"/\1/')
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("codex → $_codex_path")
    fi
  fi
fi

# --- Scan dsh (~/.dsh/settings.yaml) ---
if ! $SCAN_FOUND; then
  _dsh_path="$(expand_path "~/.dsh/settings.yaml")"
  _dsh_cred="$(expand_path "~/.dsh/.credentials.yaml")"
  if [[ -f "$_dsh_path" && -s "$_dsh_path" ]]; then
    _dsh_url=$(grep -E '^\s*baseURL:' "$_dsh_path" 2>/dev/null | head -1 | sed -E 's/.*baseURL:\s*//')
    if [[ "$_dsh_url" == *"/dsh/"* ]]; then
      SCAN_PROXY=$(echo "$_dsh_url" | sed -E 's|(/dsh/.*)$||')
      SCAN_INSTANCE=$(echo "$_dsh_url" | sed -E 's|.*/dsh/([^/]+).*|\1|')
      SCAN_MODEL=$(grep -E '^\s*model:' "$_dsh_path" 2>/dev/null | head -1 | sed -E 's/.*model:\s*//')
      if [[ -f "$_dsh_cred" ]]; then
        SCAN_KEY=$(grep -E '^\s*PROXY_USER_KEY:' "$_dsh_cred" 2>/dev/null | head -1 | sed -E 's/.*PROXY_USER_KEY:\s*//')
      fi
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("dsh → $_dsh_path")
    fi
  fi
fi

# --- Scan Hermes (~/.hermes/config.yaml) ---
if ! $SCAN_FOUND; then
  _hermes_path="$(expand_path "~/.hermes/config.yaml")"
  if [[ -f "$_hermes_path" && -s "$_hermes_path" ]]; then
    _hermes_url=$(grep -E '^\s*base_url:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*base_url:\s*//')
    if [[ "$_hermes_url" == *"/hermes/"* ]]; then
      SCAN_PROXY=$(echo "$_hermes_url" | sed -E 's|(/hermes/.*)$||')
      SCAN_INSTANCE=$(echo "$_hermes_url" | sed -E 's|.*/hermes/([^/]+).*|\1|')
      SCAN_KEY=$(grep -E '^\s*api_key:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*api_key:\s*//')
      SCAN_MODEL=$(grep -E '^\s*default:' "$_hermes_path" 2>/dev/null | head -1 | sed -E 's/.*default:\s*//')
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("hermes → $_hermes_path")
    fi
  fi
fi

# --- Scan OpenClaw (~/.openclaw/openclaw.json) ---
if ! $SCAN_FOUND; then
  _oc_path="$(expand_path "~/.openclaw/openclaw.json")"
  if [[ -f "$_oc_path" && -s "$_oc_path" ]]; then
    _oc_url=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .baseUrl' "$_oc_path" 2>/dev/null | head -1)
    if [[ -n "$_oc_url" ]]; then
      SCAN_PROXY=$(echo "$_oc_url" | sed -E 's|(/openclaw/.*)$||')
      SCAN_INSTANCE=$(echo "$_oc_url" | sed -E 's|.*/openclaw/([^/]+).*|\1|')
      SCAN_KEY=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .apiKey' "$_oc_path" 2>/dev/null | head -1)
      SCAN_MODEL=$(jq -r '.models.providers[]? | select(.baseUrl and (.baseUrl | contains("/openclaw/"))) | .models[0].id' "$_oc_path" 2>/dev/null | head -1)
      [[ -n "$SCAN_PROXY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("openclaw → $_oc_path")
    fi
  fi
fi

# --- Scan AntiGravity (~/.agent-memory/antigravity.url, written by the hook installer) ---
if ! $SCAN_FOUND; then
  _agy_path="$(expand_path "~/.agent-memory/antigravity.url")"
  if [[ -f "$_agy_path" && -s "$_agy_path" ]]; then
    _agy_url=$(head -1 "$_agy_path" 2>/dev/null)
    if [[ "$_agy_url" == *"/antigravity/"* ]]; then
      SCAN_PROXY=$(echo "$_agy_url" | sed -E 's|(/antigravity/.*)$||')
      SCAN_INSTANCE=$(echo "$_agy_url" | sed -E 's|.*/antigravity/([^/]+).*|\1|')
      # -n ... p: a URL without the key segment gives an empty key, not the whole URL.
      SCAN_KEY=$(echo "$_agy_url" | sed -nE 's|^https?://[^/?]+/antigravity/[^/]+(/analyse)?/([^/?]+)/?$|\2|p')
      [[ -n "$SCAN_PROXY" && -n "$SCAN_KEY" ]] && SCAN_FOUND=true && SCAN_SOURCES+=("antigravity → $_agy_path")
    fi
  fi
fi

# --- Show scan results and let user confirm or override ---
USE_SCANNED=false
if $SCAN_FOUND; then
  success "检测到现有 Proxy 配置:"
  echo ""
  echo -e "  来源:      ${DIM}${SCAN_SOURCES[*]}${RESET}"
  echo -e "  Proxy:     ${BOLD}${SCAN_PROXY}${RESET}"
  echo -e "  Instance:  ${BOLD}${SCAN_INSTANCE}${RESET}"
  if [[ ${#SCAN_KEY} -gt 8 ]]; then
    echo -e "  User Key:  ${BOLD}${SCAN_KEY:0:4}...${SCAN_KEY: -4}${RESET}"
  elif [[ -n "$SCAN_KEY" ]]; then
    echo -e "  User Key:  ${BOLD}***${RESET}"
  fi
  echo -e "  Model:     ${BOLD}${SCAN_MODEL}${RESET}"
  echo ""
  if confirm "使用上述配置? (选 n 则手动输入)" "y"; then
    USE_SCANNED=true
    PROXY_HOST="$SCAN_PROXY"
    INSTANCE_ID="${SCAN_INSTANCE:-default}"
    USER_KEY="$SCAN_KEY"
    MODEL_ID="$SCAN_MODEL"
    success "已采用现有配置"
  fi
else
  info "未检测到现有 Proxy 配置，将引导手动输入"
fi

# ━━━ Step 1: Proxy address + Instance ID ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
if ! $USE_SCANNED; then
  header "Step 1: Proxy Address"

  prompt_input PROXY_HOST "Proxy 地址 (含协议和端口)" "http://127.0.0.1:8096"
  # Strip trailing slash
  PROXY_HOST="${PROXY_HOST%/}"

  prompt_input INSTANCE_ID "Memory 实例 ID (本地部署一般是 default)" "default"

  success "Proxy: ${PROXY_HOST}, Instance: ${INSTANCE_ID}"

  # ━━━ Step 2: User Key ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  header "Step 2: User API Key"

  info "这是团队记忆下发的 API Key，从面板 → API Key 页获取"
  while true; do
    prompt_input USER_KEY "User Key"
    if [[ -n "$USER_KEY" ]]; then
      break
    fi
    warn "Key 不能为空，请重新输入"
  done
  # 只显示首尾，中间脱敏
  if [[ ${#USER_KEY} -gt 8 ]]; then
    success "User Key: ${USER_KEY:0:4}...${USER_KEY: -4}"
  else
    success "User Key: ***"
  fi
fi

# ━━━ Select Agent ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "选择要配置的 Agent"

if [[ -n "$ARG_AGENT" ]]; then
  # Validate pre-selected agent
  AGENT_FOUND=false
  for i in "${!AGENTS[@]}"; do
    if [[ "${AGENTS[$i]}" == "$ARG_AGENT" ]]; then
      SELECTED_IDX=$i
      SELECTED_VAL="${AGENT_LABELS[$i]}"
      AGENT_FOUND=true
      break
    fi
  done
  if ! $AGENT_FOUND; then
    error "Unknown agent: $ARG_AGENT"
    error "Available: ${AGENTS[*]}"
    exit 1
  fi
  info "Pre-selected: ${AGENTS[$SELECTED_IDX]}"
else
  select_one "本次要配置哪个 Agent?" "${AGENT_LABELS[@]}"
fi

CHOSEN_AGENT="${AGENTS[$SELECTED_IDX]}"
CHOSEN_CONFIG_PATH="${DEFAULT_CONFIG_PATHS[$SELECTED_IDX]}"
success "选择: ${CHOSEN_AGENT}"

# ━━━ Model ID ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
if [[ "$CHOSEN_AGENT" == "antigravity" ]]; then
  header "模型配置"
  info "AntiGravity 不需要在配置里写模型：agy 从 Proxy 读取订阅池的模型列表 (运行 agy models 查看)"
  MODEL_ID="agy models"
elif $USE_SCANNED && [[ -n "$MODEL_ID" ]]; then
  header "模型配置"
  info "使用扫描到的模型: ${BOLD}${MODEL_ID}${RESET}"
  info "如需更换，输入新模型 ID；直接回车保持不变"
  prompt_input MODEL_ID "模型 ID" "$MODEL_ID"
else
  header "模型配置"
  info "输入上游模型 ID (Proxy 的 upstream 必须支持此模型)"
  info "例: claude-sonnet-4-20250514, claude-opus-4.7, gpt-5.5, deepseek-r1"

  case "$CHOSEN_AGENT" in
    claude-code) DEFAULT_MODEL="claude-sonnet-4-20250514" ;;
    codex)       DEFAULT_MODEL="claude-opus-4.7" ;;
    dsh)         DEFAULT_MODEL="deepseek-r1" ;;
    *)           DEFAULT_MODEL="claude-sonnet-4-20250514" ;;
  esac

  prompt_input MODEL_ID "模型 ID" "$DEFAULT_MODEL"
fi
success "模型: ${MODEL_ID}"

# ━━━ Health Probe (使用真实 agent + model) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "Proxy 健康探测"

PROBE_METHOD="POST"
PROBE_URL_DISPLAY=""
# Build probe URL based on chosen agent's actual protocol path
case "$CHOSEN_AGENT" in
  claude-code)
    PROBE_URL="${PROXY_HOST}/claude-code/${INSTANCE_ID}/v1/messages"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
  codex)
    PROBE_URL="${PROXY_HOST}/codex/${INSTANCE_ID}/v1/responses"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"input\":[{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"ping\"}]}],\"stream\":false}"
    ;;
  antigravity)
    # agy sends no auth header: the user key is a path segment. The model list answers in Gemini format.
    PROBE_METHOD="GET"
    PROBE_URL="${PROXY_HOST}/antigravity/${INSTANCE_ID}/${USER_KEY}/v1beta/models"
    PROBE_URL_DISPLAY="${PROXY_HOST}/antigravity/${INSTANCE_ID}/<user key>/v1beta/models"
    PROBE_BODY=""
    ;;
  workbuddy)
    # WorkBuddy 双协议 (Desktop=Responses, Web=Chat)，探测用 Chat 更通用
    PROBE_URL="${PROXY_HOST}/workbuddy/${INSTANCE_ID}/v1/chat/completions"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
  dsh)
    # dsh 不带 /v1
    PROBE_URL="${PROXY_HOST}/dsh/${INSTANCE_ID}/chat/completions"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
  *)
    # codebuddy / hermes / openclaw → OpenAI Chat
    PROBE_URL="${PROXY_HOST}/${CHOSEN_AGENT}/${INSTANCE_ID}/v1/chat/completions"
    PROBE_BODY="{\"model\":\"${MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1,\"stream\":false}"
    ;;
esac

info "探测 URL: ${PROBE_URL_DISPLAY:-$PROBE_URL}"
info "探测 Model: ${MODEL_ID}"

PROBE_RESPONSE_FILE=$(mktemp)
HTTP_CODE=$(curl -s -w "%{http_code}" \
  --connect-timeout 5 -m 10 \
  -X "$PROBE_METHOD" "$PROBE_URL" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${USER_KEY}" \
  ${PROBE_BODY:+-d "$PROBE_BODY"} \
  -o "$PROBE_RESPONSE_FILE" 2>/dev/null || echo "000")

if [[ "$HTTP_CODE" == "000" ]]; then
  error "无法连接到 Proxy (${PROXY_HOST})，请检查地址和端口是否正确"
  error "确认 proxy 服务已启动: docker ps | grep proxy"
  rm -f "$PROBE_RESPONSE_FILE"
  exit 1
elif [[ "$HTTP_CODE" =~ ^2 ]]; then
  success "Proxy 连通正常，请求成功 (HTTP ${HTTP_CODE})"
  if [[ "$CHOSEN_AGENT" == "antigravity" ]] && ! jq -e 'type == "object" and (.models | type == "array" and length > 0)' "$PROBE_RESPONSE_FILE" >/dev/null 2>&1; then
    warn "响应里没有可用模型：订阅池可能没有可用 AntiGravity 账号/模型，或该分组未包含 antigravity agent"
  fi
elif [[ "$HTTP_CODE" =~ ^4 && "$CHOSEN_AGENT" != "antigravity" ]]; then
  # 4xx = proxy alive, show response for transparency
  success "Proxy 连通正常 (HTTP ${HTTP_CODE})"
  PROBE_RESP=$(cat "$PROBE_RESPONSE_FILE" 2>/dev/null)
  if [[ -n "$PROBE_RESP" ]]; then
    info "响应内容 (供参考):"
    echo -e "  ${DIM}$(echo "$PROBE_RESP" | head -c 500)${RESET}"
  fi
else
  warn "Proxy 返回 HTTP ${HTTP_CODE}，服务可能有问题"
  PROBE_RESP=$(cat "$PROBE_RESPONSE_FILE" 2>/dev/null)
  if [[ -n "$PROBE_RESP" ]]; then
    error "响应内容:"
    echo -e "  ${RED}$(echo "$PROBE_RESP" | head -c 500)${RESET}"
  fi
  if ! confirm "是否继续配置?" "y"; then
    rm -f "$PROBE_RESPONSE_FILE"
    exit 1
  fi
fi
rm -f "$PROBE_RESPONSE_FILE"

# ━━━ Header Preselect (Hermes/OpenClaw only) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TEAM_ID="" ; AGENT_ID="" ; TASK_ID="" ; CONVERSATION_ID=""

needs_header_preselect() {
  for ha in "${HEADER_AGENTS[@]}"; do
    [[ "$ha" == "$1" ]] && return 0
  done
  return 1
}

if needs_header_preselect "$CHOSEN_AGENT"; then
  header "Header 预选配置 (${CHOSEN_AGENT})"
  info "${CHOSEN_AGENT} 不支持交互式 Form，需要在配置文件中预填 team/agent/task ID"
  echo ""

  # Ask if user wants to provide Panel address for auto-discovery
  USE_PANEL_API=false
  if confirm "是否提供面板后端地址以自动拉取 Team/Agent/Task 列表?" "y"; then
    prompt_input PANEL_URL "面板后端地址 (Panel API)" "http://127.0.0.1:8125"
    PANEL_URL="${PANEL_URL%/}"

    # Verify panel connectivity
    PANEL_HTTP=$(curl -s -o /dev/null -w "%{http_code}" \
      --connect-timeout 5 -m 10 \
      "${PANEL_URL}/health" 2>/dev/null || echo "000")

    if [[ "$PANEL_HTTP" == "000" || "$PANEL_HTTP" =~ ^5 ]]; then
      warn "面板后端不可达 (HTTP ${PANEL_HTTP})，将改为手动输入"
    else
      success "面板后端连通正常"
      USE_PANEL_API=true
    fi
  fi

  if $USE_PANEL_API; then
    # ── Resolve user_id from user_key (needed to filter agents by owner) ──
    RESOLVED_USER_ID=""
    VERIFY_JSON=$(curl -s --connect-timeout 5 -m 10 \
      -X POST "${PANEL_URL}/api/v1/meta/auth/verify" \
      -H "Content-Type: application/json" \
      -H "x-tdai-service-id: ${INSTANCE_ID}" \
      -d "{\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')
    RESOLVED_USER_ID=$(echo "$VERIFY_JSON" | jq -r '.data.user.user_id // empty' 2>/dev/null)
    if [[ -n "$RESOLVED_USER_ID" ]]; then
      info "用户: $(echo "$VERIFY_JSON" | jq -r '.data.user.username // empty') (${RESOLVED_USER_ID})"
    fi

    # ── Pick Team ──
    info "正在拉取 Team 列表..."
    TEAMS_JSON=$(curl -s --connect-timeout 5 -m 10 \
      -X POST "${PANEL_URL}/api/v1/meta/team/list" \
      -H "Content-Type: application/json" \
      -H "x-tdai-user-key: ${USER_KEY}" \
      -H "x-tdai-service-id: ${INSTANCE_ID}" \
      -d "{\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')

    TEAM_COUNT=$(echo "$TEAMS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

    if [[ "$TEAM_COUNT" -eq 0 ]]; then
      warn "未找到 Team（可能 Key 权限不足或未创建 Team），改为手动输入"
      USE_PANEL_API=false
    else
      # Build team options — Panel returns {data: {items: [...]}}
      TEAM_NAMES=()
      TEAM_IDS=()
      while IFS= read -r line; do
        TEAM_NAMES+=("$line")
      done < <(echo "$TEAMS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .team_name // .id')
      while IFS= read -r line; do
        TEAM_IDS+=("$line")
      done < <(echo "$TEAMS_JSON" | jq -r '(.data.items // .data // [])[] | .team_id // .id')

      select_one "选择 Team:" "${TEAM_NAMES[@]}"
      TEAM_ID="${TEAM_IDS[$SELECTED_IDX]}"
      success "Team: ${TEAM_NAMES[$SELECTED_IDX]} (${TEAM_ID})"

      # ── Pick Agent ──
      info "正在拉取 Agent 列表..."
      _agent_body="{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\"}"
      if [[ -n "$RESOLVED_USER_ID" ]]; then
        _agent_body="{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\",\"owner_user_id\":\"${RESOLVED_USER_ID}\"}"
      fi
      AGENTS_JSON=$(curl -s --connect-timeout 5 -m 10 \
        -X POST "${PANEL_URL}/api/v1/meta/agent/list" \
        -H "Content-Type: application/json" \
        -H "x-tdai-user-key: ${USER_KEY}" \
        -H "x-tdai-service-id: ${INSTANCE_ID}" \
        -d "$_agent_body" 2>/dev/null || echo '{}')

      AGENT_COUNT=$(echo "$AGENTS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

      if [[ "$AGENT_COUNT" -eq 0 ]]; then
        warn "该 Team 下未找到 Agent，请手动输入 agent_id"
        prompt_input AGENT_ID "Agent ID"
      else
        AGENT_NAMES=()
        AGENT_IDS_LIST=()
        while IFS= read -r line; do
          AGENT_NAMES+=("$line")
        done < <(echo "$AGENTS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .agent_name // .id')
        while IFS= read -r line; do
          AGENT_IDS_LIST+=("$line")
        done < <(echo "$AGENTS_JSON" | jq -r '(.data.items // .data // [])[] | .agent_id // .id')

        select_one "选择 Agent:" "${AGENT_NAMES[@]}"
        AGENT_ID="${AGENT_IDS_LIST[$SELECTED_IDX]}"
        success "Agent: ${AGENT_NAMES[$SELECTED_IDX]} (${AGENT_ID})"
      fi

      # ── Pick Task ──
      info "正在拉取 Task 列表..."
      TASKS_JSON=$(curl -s --connect-timeout 5 -m 10 \
        -X POST "${PANEL_URL}/api/v1/meta/task/list" \
        -H "Content-Type: application/json" \
        -H "x-tdai-user-key: ${USER_KEY}" \
        -H "x-tdai-service-id: ${INSTANCE_ID}" \
        -d "{\"team_id\":\"${TEAM_ID}\",\"user_key\":\"${USER_KEY}\"}" 2>/dev/null || echo '{}')

      TASK_COUNT=$(echo "$TASKS_JSON" | jq -r '.data.items // .data // [] | length' 2>/dev/null || echo "0")

      if [[ "$TASK_COUNT" -eq 0 ]]; then
        warn "该 Team 下未找到 Task"
        if confirm "是否跳过 Task 绑定 (使用 'no-task')?" "y"; then
          TASK_ID="no-task"
        else
          prompt_input TASK_ID "Task ID"
        fi
      else
        TASK_NAMES=("本次不关联任务 (no-task)")
        TASK_IDS_LIST=("no-task")
        while IFS= read -r line; do
          TASK_NAMES+=("$line")
        done < <(echo "$TASKS_JSON" | jq -r '(.data.items // .data // [])[] | .name // .title // .id')
        while IFS= read -r line; do
          TASK_IDS_LIST+=("$line")
        done < <(echo "$TASKS_JSON" | jq -r '(.data.items // .data // [])[] | .task_id // .id')

        select_one "选择 Task (可选):" "${TASK_NAMES[@]}"
        TASK_ID="${TASK_IDS_LIST[$SELECTED_IDX]}"
        success "Task: ${TASK_NAMES[$SELECTED_IDX]} (${TASK_ID})"
      fi
    fi
  fi

  # Manual fallback
  if ! $USE_PANEL_API; then
    info "手动输入 Header 预选信息 (从面板对应页面获取 ID)"
    prompt_input TEAM_ID "x-team-id (团队 ID)"
    prompt_input AGENT_ID "x-agent-id (Agent ID)"
    prompt_input TASK_ID "x-task-id (Task ID, 无 Task 填 no-task)" "no-task"
  fi

  # conversation-id: auto-generate a default
  DEFAULT_CONV_ID="conv-$(date +%Y%m%d)-$(head -c 4 /dev/urandom | xxd -p)"
  prompt_input CONVERSATION_ID "x-conversation-id (会话标识，每次新对话需更换)" "$DEFAULT_CONV_ID"
  success "Header 预选完成"
else
  header "Header 预选配置"
  if [[ "$CHOSEN_AGENT" == "antigravity" ]]; then
    info "antigravity 不需要预填 header (跳过)；首次会话会在对话里用文本菜单选 Team/Agent/Task"
  else
    info "${CHOSEN_AGENT} 支持交互式 Form，无需预填 header (跳过)"
  fi
fi

# ━━━ Config File Path & Write ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
header "写入配置文件"

# dsh has two files
if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
  DSH_DISPLAY_SETTINGS="~/.dsh/settings.yaml"
  DSH_DISPLAY_CREDENTIALS="~/.dsh/.credentials.yaml"
  info "dsh 需要配置两个文件:"
  echo -e "  1) ${BOLD}${DSH_DISPLAY_SETTINGS}${RESET}"
  echo -e "  2) ${BOLD}${DSH_DISPLAY_CREDENTIALS}${RESET}"
  if ! confirm "使用上述默认路径?" "y"; then
    prompt_input DSH_DISPLAY_SETTINGS "settings.yaml 路径" "$DSH_DISPLAY_SETTINGS"
    DSH_DISPLAY_CREDENTIALS="$(dirname "$DSH_DISPLAY_SETTINGS")/.credentials.yaml"
    prompt_input DSH_DISPLAY_CREDENTIALS "credentials.yaml 路径" "$DSH_DISPLAY_CREDENTIALS"
  fi
  DSH_SETTINGS_PATH="$(expand_path "$DSH_DISPLAY_SETTINGS")"
  DSH_CREDENTIALS_PATH="$(expand_path "$DSH_DISPLAY_CREDENTIALS")"
  CONFIG_PATH="$DSH_SETTINGS_PATH"
  CONFIG_DISPLAY="$DSH_DISPLAY_SETTINGS"
elif [[ "$CHOSEN_AGENT" == "antigravity" ]]; then
  # The hook installer picks the profile (zsh: ~/.zshrc, else ~/.bashrc), so there is no path to choose.
  info "安装器会把 AGY_LLM_GATEWAY_URL 写入 ${BOLD}${CHOSEN_CONFIG_PATH}${RESET}，hook 写入 ~/.gemini/config/hooks.json (写入前自动备份)"
  CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
  CONFIG_PATH="$(expand_path "$CHOSEN_CONFIG_PATH")"
else
  info "配置文件默认路径: ${BOLD}${CHOSEN_CONFIG_PATH}${RESET}"
  if confirm "使用此路径?" "y"; then
    CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CHOSEN_CONFIG_PATH")"
  else
    prompt_input CONFIG_DISPLAY "输入配置文件路径" "$CHOSEN_CONFIG_PATH"
    CONFIG_PATH="$(expand_path "$CONFIG_DISPLAY")"
  fi
fi

fi  # end if ! $ARG_NONINTERACTIVE

# Codex: the user's own ChatGPT login serves as fallback when every pool account is at its limit.
# The proxy user key then travels in x-tdai-user-key and Authorization carries the ChatGPT login.
if [[ "$CHOSEN_AGENT" == "codex" ]] && ! $CODEX_OWN_LOGIN && ! $ARG_QUICK && ! $ARG_NONINTERACTIVE; then
  echo ""
  info "订阅账号池用尽时，可以回退到你自己的 ChatGPT 登录 (需先执行 codex login)。"
  if confirm "是否保留自己的 ChatGPT 登录作为回退?" "n"; then
    CODEX_OWN_LOGIN=true
  fi
fi

# ─── Write Functions ──────────────────────────────────────────────────────────

# Install the session-report hooks with the installer that the proxy serves.
# A failure here only prints a warning: the proxy setup itself is complete.
install_project_hooks() {
  local client="$1" base_url="$2"
  if curl -fsSL "${PROXY_HOST}/setup/hooks.sh" | bash -s -- --client "$client" --base-url "$base_url"; then
    success "已安装项目上报 hook（~/.agent-memory/hook.sh，client=${client}）"
  else
    warn "hook 安装失败，已跳过（不影响代理配置）。稍后可手动重试："
    warn "  curl -fsSL ${PROXY_HOST}/setup/hooks.sh | bash -s -- --client ${client} --base-url ${base_url}"
  fi
}

write_claude_code() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/claude-code/${INSTANCE_ID}"

  local write_fresh=false

  if [[ -f "$filepath" && -s "$filepath" ]]; then
    # File exists and is non-empty — try to merge
    local tmp
    tmp=$(mktemp)
    if jq --arg url "$base_url" \
          --arg key "$USER_KEY" \
          '.env = (.env // {}) |
           .env.ANTHROPIC_BASE_URL = $url |
           .env.ANTHROPIC_AUTH_TOKEN = $key |
           del(.env.ANTHROPIC_MODEL, .env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
               .env.ANTHROPIC_DEFAULT_SONNET_MODEL, .env.ANTHROPIC_DEFAULT_OPUS_MODEL,
               .env.CLAUDE_CODE_SUBAGENT_MODEL)' \
          "$filepath" > "$tmp" 2>/dev/null && [[ -s "$tmp" ]]; then
      mv "$tmp" "$filepath"
    else
      rm -f "$tmp"
      warn "现有 ${filepath} 不是合法 JSON，将覆盖写入"
      write_fresh=true
    fi
  else
    write_fresh=true
  fi

  if $write_fresh; then
    cat > "$filepath" <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "${base_url}",
    "ANTHROPIC_AUTH_TOKEN": "${USER_KEY}"
  }
}
EOF
  fi
  success "已写入 ${filepath}"
  install_project_hooks claude-code "$base_url"
  echo ""
  info "启动方式:"
  echo -e "  ${GREEN}claude${RESET}   ${DIM}# 直接启动，会从 settings.json 读取 env${RESET}"
}

# Merge entries into a models list: drops the same ids and this space's earlier <source>/<model>
# entries, keeps everything else. $1 file, $2 base url,
# $3 JSON array of entries, $4 jq path of the list ("." for a top-level array, ".models" for an object).
merge_models_json() {
  local filepath="$1" base_url="$2" entries="$3" list="$4" tmp
  tmp=$(mktemp)
  if [[ -f "$filepath" ]]; then
    if [[ "$list" == "." ]]; then
      jq --arg u "$base_url" --argjson e "$entries" \
        '($e | map(.id)) as $ids
         | [.[] | select(((.id | IN($ids[])) or (.url == $u and (.id | tostring | contains("/")))) | not)] + $e' "$filepath" > "$tmp"
    else
      jq --arg u "$base_url" --argjson e "$entries" \
        '($e | map(.id)) as $ids
         | .models = ([(.models // [])[] | select(((.id | IN($ids[])) or (.url == $u and (.id | tostring | contains("/")))) | not)] + $e)' "$filepath" > "$tmp"
    fi
  elif [[ "$list" == "." ]]; then
    printf '%s' "$entries" > "$tmp"
  else
    jq -n --argjson e "$entries" '{ models: $e }' > "$tmp"
  fi
  mv "$tmp" "$filepath"
}

write_codebuddy() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/codebuddy/${INSTANCE_ID}"
  load_source_models
  local entries
  if has_source_models; then
    entries=$(source_ids_all | jq -R . | jq -s \
      --arg url "$base_url" --arg key "$USER_KEY" \
      'map({id: ., name: ., vendor: "claude", apiKey: $key, maxInputTokens: 200000,
            url: $url, supportsToolCall: true, supportsImages: true})')
  else
    entries=$(jq -n \
      --arg id "$MODEL_ID" \
      --arg url "$base_url" \
      --arg key "$USER_KEY" \
      '[{
        id: $id,
        name: "proxy-memory-agent",
        vendor: "claude",
        apiKey: $key,
        maxInputTokens: 200000,
        url: $url,
        supportsToolCall: true,
        supportsImages: true
      }]')
  fi
  merge_models_json "$filepath" "$base_url" "$entries" ".models"
  success "已写入 ${filepath}"
  echo ""
  if has_source_models; then
    info "启动方式: 在 CodeBuddy 对话框中选择模型 ${BOLD}<来源>/<模型>${RESET}"
  else
    info "启动方式: 在 CodeBuddy 对话框中选择模型 ${BOLD}proxy-memory-agent${RESET}"
  fi
}

codex_auth_lines() {
  if $CODEX_OWN_LOGIN; then
    echo "requires_openai_auth = true"
    echo "http_headers = { \"x-tdai-user-key\" = \"${USER_KEY}\" }"
  else
    echo "experimental_bearer_token = \"${USER_KEY}\""
  fi
}

write_codex() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/codex/${INSTANCE_ID}"

  if [[ -f "$filepath" ]]; then
    # Patch existing config.toml: replace top-level proxy keys + [model_providers.team-proxy] section
    local tmp
    tmp=$(mktemp)

    # 1) Remove top-level keys we manage (model_provider, model, model_reasoning_effort, disable_response_storage)
    # 2) Remove existing [model_providers.team-proxy] section entirely (until next [section] or EOF)
    awk '
      # Skip model_provider (re-added below). Earlier versions of this script also wrote
      # model / model_reasoning_effort / disable_response_storage; drop them so the
      # managed config holds only the provider selection.
      /^# --- (managed by setup-proxy\.sh|end managed) ---$/ { next }
      /^model_provider[[:space:]]*=/ { next }
      /^model[[:space:]]*=/ { next }
      /^model_reasoning_effort[[:space:]]*=/ { next }
      /^disable_response_storage[[:space:]]*=/ { next }

      # Skip [model_providers.team-proxy] section
      /^\[model_providers\.team-proxy\]/ { in_section=1; next }
      in_section && /^\[/ { in_section=0 }
      in_section { next }

      { print }
    ' "$filepath" > "$tmp"

    # 2) Prepend our top-level keys (after any leading comments)
    {
      echo "# --- managed by setup-proxy.sh ---"
      echo "model_provider = \"team-proxy\""
      echo "# --- end managed ---"
      echo ""
      cat "$tmp"
      echo ""
      echo "[model_providers.team-proxy]"
      echo "name       = \"TDAI team-proxy\""
      echo "wire_api   = \"responses\""
      echo "supports_websockets = true"
      echo "base_url   = \"${base_url}\""
      codex_auth_lines
      echo ""
      echo "request_max_retries    = 2"
      echo "stream_max_retries     = 3"
      echo "stream_idle_timeout_ms = 120000"
    } > "${tmp}.final"
    mv "${tmp}.final" "$filepath"
    rm -f "$tmp"
  else
    # Fresh file
    cat > "$filepath" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
model_provider = "team-proxy"

[model_providers.team-proxy]
name       = "TDAI team-proxy"
wire_api   = "responses"
supports_websockets = true
base_url   = "${base_url}"
$(codex_auth_lines)

request_max_retries    = 2
stream_max_retries     = 3
stream_idle_timeout_ms = 120000
EOF
  fi

  success "已写入 ${filepath}"
  # The installer reads $CODEX_HOME/config.toml. Set CODEX_HOME only for a
  # non-default path: Codex resolves hook trust keys differently when it is set.
  if [[ "$(dirname "$filepath")" == "${CODEX_HOME:-$HOME/.codex}" ]]; then
    install_project_hooks codex "$PROXY_HOST"
  else
    CODEX_HOME="$(dirname "$filepath")" install_project_hooks codex "$PROXY_HOST"
    warn "Codex 配置不在默认位置：启动 codex 前请设置 CODEX_HOME=$(dirname "$filepath")，否则 hook 不会被信任"
  fi
  echo ""
  info "启动方式:"
  echo -e "  ${GREEN}codex${RESET}"
  warn "⚠️  首次对话前必须切到 Plan 模式 (Shift+Tab)，选完 Team→Agent→Task 后再切回 Agent 模式"
}

write_workbuddy() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/workbuddy/${INSTANCE_ID}"
  load_source_models
  local ids
  if has_source_models; then
    ids=$(source_ids_all)
  else
    ids="$MODEL_ID"
  fi
  local entries
  entries=$(printf '%s\n' "$ids" | jq -R . | jq -s \
    --arg url "$base_url" --arg key "$USER_KEY" \
    'map({id: ., name: ., vendor: "Custom", url: $url, apiKey: $key,
          supportsToolCall: true, supportsImages: false, supportsReasoning: false,
          useCustomProtocol: false})')
  # WorkBuddy models.json is a top-level array
  merge_models_json "$filepath" "$base_url" "$entries" "."
  success "已写入 ${filepath}"
  echo ""
  if has_source_models; then
    info "启动方式: 在 WorkBuddy 自定义模型列表中选择 ${BOLD}<来源>/<模型>${RESET}"
  else
    info "启动方式: 在 WorkBuddy 自定义模型列表中选择 ${BOLD}${MODEL_ID}${RESET}"
  fi
}

write_dsh() {
  local settings_path="$1"
  local credentials_path="$DSH_CREDENTIALS_PATH"

  local dsh_dir
  dsh_dir="$(dirname "$settings_path")"
  mkdir -p "$dsh_dir"

  backup_file "$settings_path"
  backup_file "$credentials_path"

  local base_url="${PROXY_HOST}/dsh/${INSTANCE_ID}"
  load_source_models
  local default_model="$MODEL_ID" models_block=""
  if has_source_models; then
    default_model=$(pick_default_source_model)
    models_block="  # 来源模型 (<来源>/<模型>)"$'\n'"  models:"$'\n'
    local sid
    while IFS= read -r sid; do
      models_block+="    - id: $(yq_str "$sid")"$'\n'
    done < <(source_ids_all)
  fi

  cat > "$settings_path" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
llm-deepseek:
  # dsh 从这个环境变量名里读 proxy user_key
  apiKeyEnv: PROXY_USER_KEY

  # ⚠️ 尾巴不要加 /v1 —— dsh 硬编码 \${baseURL}/chat/completions
  baseURL: ${base_url}

  model: ${default_model}

${models_block}  # thinking 模式
  reasoningEffort: high
EOF

  cat > "$credentials_path" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
PROXY_USER_KEY: ${USER_KEY}
EOF

  # Set permissions (dsh hard-checks these)
  chmod 700 "$dsh_dir"
  chmod 600 "$credentials_path"

  success "已写入 ${settings_path}"
  success "已写入 ${credentials_path}"
  info "权限已设置: chmod 700 ${dsh_dir}, chmod 600 ${credentials_path}"
  echo ""
  info "启动方式:"
  echo -e "  ${GREEN}dsh${RESET}   ${DIM}# CLI 模式${RESET}"
  echo -e "  ${GREEN}dsh web --port 3080${RESET}   ${DIM}# Web UI 模式${RESET}"
}

# Client provider name for one /v1/models format.
provider_name_for_format() {
  case "$1" in
    anthropic-messages) echo "memory-anthropic" ;;
    openai-responses)   echo "memory-responses" ;;
    *)                  echo "memory-chat" ;;
  esac
}

# Formats present in the source models, in a fixed order.
source_formats_present() {
  local f
  for f in anthropic-messages openai-responses openai-chat; do
    [[ -n "$(source_ids_for_format "$f")" ]] && echo "$f"
  done
  return 0
}

# JSON-quote a value so it is a valid YAML scalar.
yq_str() { printf '%s' "$1" | jq -Rs .; }

# One custom_providers entry per format; model.provider points at the default model's entry.
write_hermes_sources() {
  local filepath="$1" base_url="$2"
  local default_model default_fmt fmt id first
  default_model=$(pick_default_source_model)
  default_fmt=$(printf '%s' "$SOURCE_MODELS_JSON" | jq -r --arg m "$default_model" '.[] | select(.id == $m) | .format' | head -n1)

  {
    echo "# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')"
    echo "model:"
    echo "  default: $(yq_str "$default_model")"
    echo "  provider: $(yq_str "custom:$(provider_name_for_format "$default_fmt")")"
    echo "custom_providers:"
    while IFS= read -r fmt; do
      first=$(source_ids_for_format "$fmt" | head -n1)
      [[ "$fmt" == "$default_fmt" ]] && first="$default_model"
      echo "  - name: $(provider_name_for_format "$fmt")"
      echo "    base_url: $(yq_str "$base_url")"
      echo "    api_key: $(yq_str "$USER_KEY")"
      case "$fmt" in
        anthropic-messages) echo "    api_mode: anthropic_messages" ;;
        openai-responses)   echo "    api_mode: codex_responses" ;;
        *)                  echo "    api_mode: chat_completions" ;;
      esac
      echo "    model: $(yq_str "$first")"
      echo "    models:"
      while IFS= read -r id; do
        echo "      $(yq_str "$id"): {}"
      done < <(source_ids_for_format "$fmt")
      echo "    extra_headers:"
      echo "      x-team-id: $(yq_str "$TEAM_ID")"
      echo "      x-agent-id: $(yq_str "$AGENT_ID")"
      echo "      x-task-id: $(yq_str "$TASK_ID")"
      echo "      x-conversation-id: $(yq_str "$CONVERSATION_ID")"
    done < <(source_formats_present)
  } > "$filepath"

  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • 每种格式一个 provider (memory-anthropic / memory-responses / memory-chat)，用 ${BOLD}/model custom:<provider>:<来源/模型>${RESET} 切换"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
}

write_hermes() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/hermes/${INSTANCE_ID}"

  load_source_models
  if has_source_models; then
    write_hermes_sources "$filepath" "$base_url"
    return
  fi

  cat > "$filepath" <<EOF
# Generated by setup-proxy.sh at $(date '+%Y-%m-%d %H:%M:%S')
model:
  default: ${MODEL_ID}
  provider: custom
  base_url: ${base_url}
  api_key: ${USER_KEY}
  extra_headers:
    x-team-id: "${TEAM_ID}"
    x-agent-id: "${AGENT_ID}"
    x-task-id: "${TASK_ID}"
    x-conversation-id: "${CONVERSATION_ID}"
EOF

  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
  echo -e "  • x-task-id 当前版本必填，无 Task 可填 'no-task'"
  echo -e "  • 切换 Team/Agent/Task 需编辑配置文件"
}

# OpenClaw provider JSON. $1 base URL, $2 api, $3 model ids (one per line).
# OpenClaw 2026.3.13 rejects a "request" key, so none is written.
openclaw_provider() {
  printf '%s\n' "$3" | jq -Rn \
    --arg url "$1" --arg api "$2" \
    --arg key "$USER_KEY" \
    --arg tid "$TEAM_ID" \
    --arg aid "$AGENT_ID" \
    --arg taskid "$TASK_ID" \
    --arg convid "$CONVERSATION_ID" \
    '[inputs | select(length > 0)] as $ids | {
      baseUrl: $url,
      apiKey: $key,
      api: $api,
      headers: {
        "x-team-id": $tid,
        "x-agent-id": $aid,
        "x-task-id": $taskid,
        "x-conversation-id": $convid
      },
      models: ($ids | map({
        id: ., name: ., reasoning: false, input: ["text"],
        contextWindow: 128000, maxTokens: 32000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }))
    }'
}

write_openclaw() {
  local filepath="$1"
  ensure_dir "$filepath"
  backup_file "$filepath"

  local base_url="${PROXY_HOST}/openclaw/${INSTANCE_ID}"

  # One provider per source format, or the single memory-proxy provider without sources.
  load_source_models
  local providers_obj
  if has_source_models; then
    local fmt api ids
    providers_obj="{}"
    while IFS= read -r fmt; do
      case "$fmt" in
        anthropic-messages) api="anthropic-messages" ;;
        openai-responses)   api="openai-responses" ;;
        *)                  api="openai-completions" ;;
      esac
      ids=$(source_ids_for_format "$fmt")
      providers_obj=$(printf '%s' "$providers_obj" | jq \
        --arg name "$(provider_name_for_format "$fmt")" \
        --argjson p "$(openclaw_provider "$base_url" "$api" "$ids")" '.[$name] = $p')
    done < <(source_formats_present)
  else
    providers_obj=$(jq -n --argjson p "$(openclaw_provider "$base_url" "openai-completions" "$MODEL_ID")" \
      '{"memory-proxy": $p}')
  fi

  if [[ -f "$filepath" ]]; then
    local tmp
    tmp=$(mktemp)
    # Merge providers into existing openclaw.json
    jq --argjson providers "$providers_obj" \
      '.models = (.models // {}) |
       .models.mode = (.models.mode // "merge") |
       .models.providers = ((.models.providers // {}) + $providers)' \
      "$filepath" > "$tmp"
    mv "$tmp" "$filepath"
  else
    jq -n --argjson providers "$providers_obj" \
      '{ models: { mode: "merge", providers: $providers } }' \
      > "$filepath"
  fi
  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
  echo -e "  • x-task-id 当前版本必填，无 Task 可填 'no-task'"
  echo -e "  • 在 OpenClaw 中选择 provider 为 ${BOLD}memory-proxy${RESET}，模型选 ${BOLD}${MODEL_ID}${RESET}"
}

# omp: rewrite retired /pi/ base URLs of this proxy to /omp/ (origin only), after a verified backup.
omp_migrate_pi_urls() {
  local filepath="$1" bak n tmp
  [[ -f "$filepath" ]] || return 0
  n=$(grep -c "baseUrl:.*${PROXY_HOST}/pi/" "$filepath" || true)
  [[ "$n" -gt 0 ]] || return 0
  bak="${filepath}.pi-backup.$(date +%Y%m%d_%H%M%S)"
  cp "$filepath" "$bak"
  cmp -s "$filepath" "$bak" || { error "备份校验失败: ${bak}"; exit 1; }
  tmp=$(mktemp)
  awk -v o="${PROXY_HOST}/pi/" -v r="${PROXY_HOST}/omp/" '
    /^[ \t]*baseUrl:/ { i = index($0, o); if (i > 0) $0 = substr($0, 1, i - 1) r substr($0, i + length(o)) }
    { print }' "$filepath" > "$tmp"
  mv "$tmp" "$filepath"
  info "已把 ${n} 行 baseUrl 从 /pi/ 改为 /omp/，备份: ${DIM}${bak}${RESET}"
}

# One provider block (YAML, indent 2) for omp. $1 name, $2 api, $3 baseUrl, $4 model ids (lines).
omp_provider_yaml() {
  local id
  echo "  $1:"
  echo "    baseUrl: $(yq_str "$3")"
  echo "    apiKey: $(yq_str "$USER_KEY")"
  echo "    api: $2"
  echo "    headers:"
  echo "      x-team-id: $(yq_str "$TEAM_ID")"
  echo "      x-agent-id: $(yq_str "$AGENT_ID")"
  echo "      x-task-id: $(yq_str "$TASK_ID")"
  echo "      x-conversation-id: $(yq_str "$CONVERSATION_ID")"
  echo "    compat:"
  echo "      supportsPromptCacheKey: true"
  echo "    models:"
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    echo "      - id: $(yq_str "$id")"
    echo "        name: $(yq_str "$id")"
  done <<< "$4"
}

write_omp() {
  local filepath="$1" base="${PROXY_HOST}/omp/${INSTANCE_ID}"
  ensure_dir "$filepath"
  backup_file "$filepath"
  omp_migrate_pi_urls "$filepath"

  load_source_models
  local block fmt api url
  block=$(mktemp)
  echo "  # >>> setup-proxy memory providers (managed)" > "$block"
  if has_source_models; then
    while IFS= read -r fmt; do
      case "$fmt" in
        anthropic-messages) api="anthropic-messages"; url="$base" ;;
        openai-responses)   api="openai-responses";   url="$base/v1" ;;
        *)                  api="openai-completions"; url="$base/v1" ;;
      esac
      omp_provider_yaml "$(provider_name_for_format "$fmt")" "$api" "$url" "$(source_ids_for_format "$fmt")" >> "$block"
    done < <(source_formats_present)
  else
    omp_provider_yaml "memory-chat" "openai-completions" "$base/v1" "$MODEL_ID" >> "$block"
  fi
  echo "  # <<< setup-proxy memory providers" >> "$block"

  local tmp
  tmp=$(mktemp)
  if [[ -f "$filepath" ]] && grep -q '^providers:' "$filepath"; then
    # Drop the previous managed region, then insert the new one right after "providers:".
    awk -v blk="$block" '
      /# >>> setup-proxy memory providers/ { skip = 1; next }
      /# <<< setup-proxy memory providers/ { skip = 0; next }
      skip { next }
      { print }
      /^providers:[ \t]*$/ { while ((getline l < blk) > 0) print l }' "$filepath" > "$tmp"
  else
    { [[ -f "$filepath" ]] && cat "$filepath"; echo "providers:"; cat "$block"; } > "$tmp"
  fi
  mv "$tmp" "$filepath"
  rm -f "$block"
  chmod 600 "$filepath"
  success "已写入 ${filepath}"
  echo ""
  warn "⚠️  注意事项:"
  echo -e "  • 每种格式一个 provider (memory-anthropic / memory-responses / memory-chat)，模型名形如 ${BOLD}<来源>/<模型>${RESET}"
  echo -e "  • x-conversation-id 标识当前会话，${BOLD}每次新对话需手动更换${RESET}"
}

# OpenCode: one openai-compatible provider listing every source model (<source>/<model>).
write_opencode() {
  local filepath="$1" base="${PROXY_HOST}/opencode/${INSTANCE_ID}"
  ensure_dir "$filepath"
  if [[ -s "$filepath" ]] && ! jq -e . "$filepath" >/dev/null 2>&1; then
    error "${filepath} 不是严格 JSON (可能含注释)，未修改。请手动添加 provider memory-chat (baseURL ${base}/v1)"
    return 1
  fi
  backup_file "$filepath"
  load_source_models
  local ids default_model
  if has_source_models; then
    ids=$(source_ids_all)
    default_model=$(pick_default_source_model)
  else
    ids="$MODEL_ID"
    default_model="$MODEL_ID"
  fi
  local models tmp
  models=$(printf '%s\n' "$ids" | jq -R . | jq -s 'map({key: ., value: {name: .}}) | from_entries')
  tmp=$(mktemp)
  [[ -s "$filepath" ]] || echo '{}' > "$filepath"
  jq --arg url "$base/v1" --arg key "$USER_KEY" --argjson models "$models" --arg dm "memory-chat/$default_model" \
    '."$schema" //= "https://opencode.ai/config.json"
     | .provider = ((.provider // {}) + {"memory-chat": {
         npm: "@ai-sdk/openai-compatible", name: "Memory Proxy",
         options: {baseURL: $url, apiKey: $key}, models: $models}})
     | .model //= $dm' "$filepath" > "$tmp"
  mv "$tmp" "$filepath"
  chmod 600 "$filepath"
  success "已写入 ${filepath}"
  echo ""
  info "启动方式: 运行 opencode，用 /models 选择 ${BOLD}memory-chat/<来源>/<模型>${RESET}"
}

# AntiGravity: the hook installer is the writer. It adds the agent-memory hook to
# ~/.gemini/config/hooks.json, writes the marked AGY_LLM_GATEWAY_URL block to the shell profile
# and ~/.agent-memory/antigravity.url, and backs up each file it changes. The user key goes in
# AGENT_MEMORY_KEY, so it does not appear in the process list.
write_antigravity() {
  # The hook installer picks the shell profile itself, so a --config-path cannot change it.
  if [[ -n "$ARG_CONFIG_PATH" && "$ARG_CONFIG_PATH" != "$CHOSEN_CONFIG_PATH" ]]; then
    warn "antigravity 由 hook 安装器固定写入 ${CHOSEN_CONFIG_PATH}，已忽略 --config-path (${ARG_CONFIG_PATH})"
  fi
  CONFIG_DISPLAY="$CHOSEN_CONFIG_PATH"
  local gateway_base="${PROXY_HOST}/antigravity/${INSTANCE_ID}"
  case "$PROXY_HOST" in
    http://localhost* | http://127.0.0.1* | "http://[::1]"* | https://*) ;;
    *) warn "远程 Proxy 必须使用 https://，agy 只对 localhost 接受 http://" ;;
  esac
  if curl -fsSL "${PROXY_HOST}/setup/hooks.sh" \
    | AGENT_MEMORY_KEY="$USER_KEY" bash -s -- --client antigravity --base-url "$gateway_base"; then
    success "已安装 AntiGravity 网关配置和 hook (client=antigravity)"
  else
    error "AntiGravity 安装失败。检查 Proxy 地址、实例 ID 和 User Key 后重试："
    error "  curl -fsSL ${PROXY_HOST}/setup/hooks.sh | AGENT_MEMORY_KEY=<user key> bash -s -- --client antigravity --base-url ${gateway_base}"
    exit 1
  fi
  echo ""
  info "启动方式: 打开一个新的终端，运行 ${GREEN}agy${RESET}"
  info "检查: ${GREEN}agy models${RESET} 列出订阅池模型；在 agy 里输入 ${GREEN}/hooks${RESET} 应看到 agent-memory"
}

# ─── Execute Write ────────────────────────────────────────────────────────────
case "$CHOSEN_AGENT" in
  claude-code) write_claude_code "$CONFIG_PATH" ;;
  codebuddy)   write_codebuddy "$CONFIG_PATH" ;;
  codex)       write_codex "$CONFIG_PATH" ;;
  workbuddy)   write_workbuddy "$CONFIG_PATH" ;;
  dsh)         write_dsh "$CONFIG_PATH" ;;
  hermes)      write_hermes "$CONFIG_PATH" ;;
  omp)         write_omp "$CONFIG_PATH" ;;
  opencode)    write_opencode "$CONFIG_PATH" ;;
  openclaw)    write_openclaw "$CONFIG_PATH" ;;
  antigravity) write_antigravity ;;
esac

# ━━━ Summary ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
echo ""
echo -e "${BOLD}${GREEN}═══ 配置完成 ═══${RESET}"
echo ""
echo -e "  Agent:     ${BOLD}${CHOSEN_AGENT}${RESET}"
echo -e "  Proxy:     ${PROXY_HOST}"
echo -e "  Instance:  ${INSTANCE_ID}"
echo -e "  Model:     ${MODEL_ID}"
echo -e "  Config:    ${CONFIG_DISPLAY}"
if [[ "$CHOSEN_AGENT" == "dsh" ]]; then
  echo -e "  Creds:     ${DSH_DISPLAY_CREDENTIALS}"
fi
if [[ -n "$TEAM_ID" ]]; then
  echo -e "  Team ID:   ${TEAM_ID}"
  echo -e "  Agent ID:  ${AGENT_ID}"
  echo -e "  Task ID:   ${TASK_ID}"
  echo -e "  Conv ID:   ${CONVERSATION_ID}"
fi
echo ""
# Model switch reminder (per agent)
case "$CHOSEN_AGENT" in
  claude-code)
    warn "使用时直接运行 claude 即可，settings.json 已指向 Proxy"
    ;;
  codebuddy)
    warn "使用时需在 CodeBuddy 对话框中切换模型为 ${BOLD}proxy-memory-agent${RESET} (${MODEL_ID}) 才会走 Proxy"
    ;;
  codex)
    warn "使用时直接运行 codex 即可，config.toml 已指定 model_provider = team-proxy"
    ;;
  workbuddy)
    warn "使用时需在 WorkBuddy 模型选择器中切换到自定义模型 ${BOLD}${MODEL_ID}${RESET} 才会走 Proxy"
    ;;
  dsh)
    warn "使用时直接运行 dsh 即可，settings.yaml 已指定模型"
    ;;
  antigravity)
    warn "使用时打开新的终端再运行 agy：AGY_LLM_GATEWAY_URL 已写入 ${CONFIG_DISPLAY}。首次会话会在对话里用文本菜单选 Team/Agent/Task，也可以在面板设置账号默认值；recall 需要 git 项目"
    ;;
  hermes|openclaw|omp|opencode)
    warn "使用时确保客户端选择的模型/provider 指向 Proxy 配置（${MODEL_ID}）"
    ;;
esac
echo ""
if [[ "$CHOSEN_AGENT" != "antigravity" ]]; then
  info "首次使用时会弹出 Team→Agent→Task 选择 (${CHOSEN_AGENT} 支持交互式 Form 的情况下)"
fi
info "再次运行此脚本可配置其他 Agent"

# ━━━ Optional: Asset Import ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
echo ""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSET_IMPORT_SCRIPT="${SCRIPT_DIR}/asset-import.ts"

if [[ -f "$ASSET_IMPORT_SCRIPT" ]] && ! $ARG_NONINTERACTIVE && [[ "$CHOSEN_AGENT" != "antigravity" ]]; then
  header "资产导入 (可选)"
  info "检测到资产导入脚本，可以将该 Agent 的本地 skill/对话历史导入到团队记忆中"
  info "冷启动 skill 抽取固定使用 ${BOLD}严格模式${RESET}(v1 五分类 + 四维打分 gate),"
  info "只捕获高价值 SOP,减少 Background/Preference 类低价值 skill 噪音;"
  info "实时抽取(日常代理调用)仍走宽松默认模式,行为不变。"
  echo ""
  if confirm "是否导入该 Agent 的本地资产 (skill + 对话) 到团队记忆?" "n"; then
    # Determine Panel URL for asset-import
    IMPORT_PANEL_URL="${PANEL_URL:-}"
    if [[ -z "$IMPORT_PANEL_URL" ]]; then
      prompt_input IMPORT_PANEL_URL "面板后端地址 (Panel API)" "http://127.0.0.1:8125"
    fi

    # Determine team-id and agent-id for asset-import (required params)
    IMPORT_TEAM_ID=""
    IMPORT_AGENT_ID=""

    if [[ -n "$TEAM_ID" && -n "$AGENT_ID" ]]; then
      # Hermes/OpenClaw path: already picked team/agent earlier
      info "检测到之前已选择的 Team/Agent:"
      echo -e "  Team ID:  ${BOLD}${TEAM_ID}${RESET}"
      echo -e "  Agent ID: ${BOLD}${AGENT_ID}${RESET}"
      if confirm "使用上述 Team/Agent 进行资产导入?" "y"; then
        IMPORT_TEAM_ID="$TEAM_ID"
        IMPORT_AGENT_ID="$AGENT_ID"
      fi
    fi

    if [[ -z "$IMPORT_TEAM_ID" ]]; then
      info "资产导入需要指定目标 Team 和 Agent"
      prompt_input IMPORT_TEAM_ID "Team ID (从面板获取)"
      prompt_input IMPORT_AGENT_ID "Agent ID (从面板获取)"
    fi

    # Check if tsx/npx is available
    RUNNER=""
    if command -v tsx &>/dev/null; then
      RUNNER="tsx"
    elif command -v npx &>/dev/null; then
      RUNNER="npx tsx"
    fi

    IMPORT_ARGS=(--source "$CHOSEN_AGENT" --team-id "$IMPORT_TEAM_ID" --agent-id "$IMPORT_AGENT_ID")

    if [[ -z "$RUNNER" ]]; then
      warn "未找到 tsx 或 npx，无法直接运行资产导入脚本"
      info "请手动运行:"
      echo -e "  ${GREEN}PANEL_URL=${IMPORT_PANEL_URL} TDAI_SERVICE_ID=${INSTANCE_ID} TDAI_USER_KEY=${USER_KEY} \\"
      echo -e "    tsx agents/asset-import.ts ${IMPORT_ARGS[*]}${RESET}"
    else
      info "启动资产导入 (source=${CHOSEN_AGENT}, team=${IMPORT_TEAM_ID})..."
      echo -e "${DIM}────────────────────────────────────────${RESET}"
      # Hand off to asset-import — it handles its own interactive flow from here
      PANEL_URL="$IMPORT_PANEL_URL" \
      TDAI_SERVICE_ID="$INSTANCE_ID" \
      TDAI_USER_KEY="$USER_KEY" \
        $RUNNER "$ASSET_IMPORT_SCRIPT" "${IMPORT_ARGS[@]}" || true
      echo -e "${DIM}────────────────────────────────────────${RESET}"
      success "资产导入流程结束"
    fi
  fi
fi
echo ""
