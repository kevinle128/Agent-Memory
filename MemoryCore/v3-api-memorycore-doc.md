# v3 接口文档 · 卷一 MemoryCore

> 服务：MemoryCore（记忆内核），端口 `8420`
> 本卷覆盖 MemoryCore 暴露的全部 `/v3/*` 接口。MemoryKnowledge（`/v3/wiki`、`/v3/code-graph` 等）见卷二，MemoryProxy 见卷三。
> 维护约定：接口变更（新增/改字段/改错误码）须在同一 PR 内更新本文档。

---

## 1. 公共约定

### 1.1 服务与端口

| 项 | 值 |
|---|---|
| 服务 | MemoryCore（记忆内核网关） |
| 端口 | 8420 |
| 方法 | 全部 `POST`（v3 是 RPC 风格，无 GET） |
| Content-Type | `application/json` |
| 健康检查 | `GET /health`（**非 v3**，无鉴权，返回裸 JSON `status/version/uptime/stores/services`，不属本文档范围） |

### 1.2 响应信封

所有 v3 接口统一返回：

```json
{ "code": 0, "message": "ok", "request_id": "abc-123", "data": { } }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| code | number | `0` 成功；非 0 失败。**注意**：skill 模块的失败 code 是 5 位数字（见 §1.6） |
| message | string | 成功固定 `"ok"`；失败为错误描述（格式见 §1.6） |
| request_id | string | 请求 ID，来自 `x-request-id` 或服务端生成 |
| data | any | 业务数据；失败时通常缺失或为 null |

### 1.3 分页约定

- 数据面 list/query 接口：`limit` 默认 `20`、上限 `100`，`offset` 默认 `0`（`paginationSchema`）。
- meta list 接口：`limit` 默认 `20`、上限 `100`、`offset` 默认 `0`（`DEFAULT_PAGINATION`），出参统一 `{ items, total, limit, offset }`。
- skill `list`：`limit` 上限 `1000`；skill `search`：`top_k` 上限 `50`。
- knowledge `list`：`pagination.limit` 上限 `1000`（`knowledgeListRequestSchema`，与 skill list 相同）。
- memory-prompt / generation-log 的 list：`limit` 默认 `20`、上限 `100`。

### 1.4 鉴权分层

v3 接口按鉴权方式分四层（均需 `Authorization: Bearer <KERNEL_AUTH_TOKEN>` 作为 Layer 1 网关闸门，`apiKey` 未配置时不强制）：

| 层 | 路由范围 | 额外鉴权 |
|---|---|---|
| 数据面 | `/v3/conversation·atomic·scenario·core/*`、`/v3/session/add`、`/v3/skill/*`、`/v3/knowledge/*`、`/v3/chat-memory/*`、`/v3/memory-prompt/*`、`/v3/memory-generation-log/*`、`/v3/session-history/*`、`/v3/llm-call/*`、`/v3/persona/*` | `x-tdai-service-id`（实例 ID） |
| 元数据面 | `/v3/meta/*` | `x-tdai-service-id` + `x-tdai-user-key`（用户 key，`auth/verify` 免 user-key） |
| 内部运维面 | `/v3/internal/meta/*` | 仅 Bearer，**不解析** user-key |
| 实例销毁 | `/v3/instance/destroy` | 仅 Bearer apiKey（v1 风格，运维接口） |

> 隔离字段说明：数据面接口的 `team_id / agent_id / user_id / task_id` 可从 **body 或 Header** 传入（`x-tdai-team-id` / `x-tdai-agent-id` / `x-tdai-user-id` / `x-tdai-task-id`），body 优先。v3 数据面**强制** team + agent + user 三元组隔离（缺省回落到 `default` 桶）。例外：`/v3/session/add` 的隔离字段**只从 Header 取**（`x-tdai-user-id` / `x-tdai-session-id` 必填、`x-tdai-team-id` 可选、无 agent），body 传 `user` / `session` 即拒绝，缺必填 Header 返回 `400`，见该接口说明。

### 1.5 错误码语义（数据面通用）

| code | 语义 |
|---|---|
| 400 | 参数不合法（ID 缺失、互斥字段、空入参） |
| 401 | 鉴权失败 |
| 403 | 归属一致性校验失败（如 `(team_id, agent_id)` 不构成有效归属、`task_id` 不属于 `team_id`） |
| 404 | 资源不存在或不属于当前调用上下文（不暴露存在性） |
| 409 | 并发竞争超时 |
| 422 | schema 通过但业务规则不通过 |
| 429 | 频控 / 配额超限 |
| 500 | 内部错误 |
| 503 | 依赖不可用（LLM / 存储 / VDB） |

### 1.6 错误 message 格式（三类，重要）

不同模块的失败 `message` 格式不同，前端需分别处理：

| 模块 | message 格式 | HTTP code 特征 | 示例 |
|---|---|---|---|
| meta / internal-meta | `"{error_code}: {detail}"`（error_code 为 snake_case 大写） | 标准 4xx/5xx | `"team_not_found: not found: t_1"` |
| skill | `SkillCoreError.message` 原文 | **5 位数字**（40001 等） | `"SKILL_NOT_FOUND: ..."` |
| 数据面 / knowledge / chat-memory / memory-prompt / generation-log | 纯文本或纯大写枚举 | 标准 4xx/5xx | `"Knowledge not found"`、`"MEMORY_PROMPT_NOT_FOUND"`、`"Store not available"` |

---

## 2. 接口目录

| 模块 | 接口数 | 前缀 |
|---|---|---|
| L0–L3 数据面 | 19 | `/v3/conversation·atomic·scenario·core/*`、`/v3/session/add` |
| Skill | 22 | `/v3/skill/*` |
| Knowledge 明细 | 5 | `/v3/knowledge/*` |
| Chat-Memory | 1 | `/v3/chat-memory/*` |
| Memory-Prompt | 7 | `/v3/memory-prompt/*` |
| Memory-Generation-Log | 2 | `/v3/memory-generation-log/*` |
| Session-History | 4 | `/v3/session-history/*` |
| LLM-Call 日志 + Persona 重生成 | 3 | `/v3/llm-call/*`、`/v3/persona/*` |
| Meta 元数据 | 57 | `/v3/meta/*` |
| Internal Meta | 4 | `/v3/internal/meta/*` |
| Instance Destroy | 1 | `/v3/instance/destroy` |

**合计 118 个接口。**

---

## 3. 接口明细

## 3.1 L0–L3 数据面（19）

> 记忆分层：L0 原始对话（conversation）、L1 记忆原子（atomic，含 episodic/persona/instruction 三类）、L2 场景文件（scenario）、L3 核心人格（core）。
> 全部接口接受 4 ID 隔离字段（`team_id/agent_id/user_id/task_id`，body 或 Header）。
> `conversation/delete`、`atomic/delete` 等删除接口信任 Bearer + `x-tdai-service-id`，不做用户级鉴权（与面板转发前校验一致）。

### POST /v3/conversation/add

写入 L0 原始对话消息。写成功后异步触发 L1 抽取 pipeline（`notifyPipeline`）。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| session_id | string | 是 | 业务会话 ID |
| messages | object[] | 是 | 1–100 条，`{ role: "user"\|"assistant", content: 1–8192 字, timestamp?, recorded_at? }` |
| team_id / agent_id / user_id / task_id | string | 否* | 隔离字段（*v3 强制 team+agent+user，缺省回落 default 桶） |
| project_key / project_hash | string | 否 | 项目标签（也可用 Header `x-tdai-project-key` / `x-tdai-project-hash`，body 优先）。`project_key` 1–512 字符；`project_hash` 为 `^[0-9a-f]{16}$`（sha256(project_key) 前 16 位十六进制，不做校验）。两者必须同时提供且合法，否则忽略并按「无项目」存储，不报错。写入 L0，并在 L1 抽取时仅当来源消息全部属于同一项目才传递给 L1 |

**响应** `data`

| 字段 | 类型 | 说明 |
|---|---|---|
| accepted_ids | string[] | 已接收消息 ID |
| accepted_versions | string[] | 与 accepted_ids 同序，新建固定 `v1` |
| total_count | number | 接收总数 |

**示例**

```json
// 请求
{ "session_id": "sess_1", "messages": [ { "role": "user", "content": "帮我看看这个 bug" } ] }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": { "accepted_ids": ["msg_1"], "accepted_versions": ["v1"], "total_count": 1 }
}
```

### POST /v3/conversation/query

分页查询 L0 消息。

**请求体**：`session_id?`、`limit?`(默认20/上限100)、`offset?`、`time_start?`、`time_end?` + 隔离字段。

**响应** `data`：`{ messages: ConversationItem[], total }`，ConversationItem = `{ id, version, role, content, timestamp?, recorded_at?, session_id?, team_id?, user_id?, agent_id? }`。

### POST /v3/conversation/search

关键词检索 L0 消息。

**请求体**：`query`(1–2048)、`limit?`(默认5/上限100)、`session_id?`、`time_start?`、`time_end?` + 隔离字段。

**响应** `data`：`{ messages: (ConversationItem & { score })[] }`。

### POST /v3/conversation/delete

按 message_ids 或 session_ids 批量删除 L0。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| message_ids | string[] | 二选一 | ≤5000 条 |
| session_ids | string[] | 二选一 | ≤100 条 |
| session_id | string | 否 | @deprecated，改用 session_ids |

**响应** `data`：`{ deleted_count: number }`。

**错误**：`400`（二者至少填一个）。

### POST /v3/conversation/count

L0 计数（**仅 v3，无 v2 入口**）。

**请求体**：`session_id?`、`time_start?`、`time_end?`。

**响应** `data`：`{ total: number }`。

---

### POST /v3/atomic/update

更新单条 L1 记忆原子（版本自增）。

**请求体**：`id`、`content`(≤8192)、`background?` + 隔离字段。

**响应** `data`：`{ id, version, updated_at }`，其中 `version` 为**字符串** `"v{n}"`（如 `"v2"`）。

> ⚠️ 版本类型不一致：`update` 返回字符串 `"v{n}"`，但 `query`/`search` 返回**数字** `number`（`r.version ?? 0`）。根源在代码（`generated/types.ts` 声明 `string "v1"`，但 `v2-schemas.ts` 又 override 成 `number`），文档无法同时满足，前端需按接口分别处理。

### POST /v3/atomic/query

分页查询 L1。

**请求体**：`type?`(episodic/persona/instruction)、`time_start?`、`time_end?`、`limit?`、`offset?` + 隔离字段。

**响应** `data`：`{ items: AtomicDetail[], total }`。

**AtomicDetail** 字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| id | string | 原子 ID |
| version | number | 当前版本号（**query/search 返回数字**；注意 `update` 返回字符串 `"v{n}"`，类型不一致） |
| type | string | `episodic` / `persona` / `instruction` |
| background | string? | 背景 |
| content | string | 正文 |
| created_at / updated_at | string | ISO 时间 |
| team_id / agent_id / user_id / task_id | string? | 隔离字段 |

**示例**

```json
// 请求
{ "type": "episodic", "limit": 20, "offset": 0 }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": {
    "items": [ { "id": "rec_1", "version": 1, "type": "episodic", "content": "下周一发版", "created_at": "2026-08-20T00:00:00Z", "updated_at": "2026-08-20T00:00:00Z" } ],
    "total": 1
  }
}
```

### POST /v3/atomic/search

关键词检索 L1。

**请求体**：`query`(1–2048)、`limit?`(默认5/上限100)、`type?`、`time_start?`、`time_end?` + 隔离字段。

**响应** `data`：`{ items: (AtomicDetail & { score })[] }`。

### POST /v3/atomic/delete

按 id 批量删除 L1。

**请求体**：`ids: string[]`（≤5000）。

**响应** `data`：`{ deleted_count: number }`。

### POST /v3/atomic/count

L1 计数（**仅 v3**）。

**请求体**：`type?`、`time_start?`、`time_end?`。

**响应** `data`：`{ total: number }`。

---

### POST /v3/scenario/ls

L2 场景文件列表（一次性全量列举，无分页）。

**请求体**：`path_prefix?`（空/不传 = 根目录递归列举）、`project_hash?`（`^[0-9a-f]{16}$`，格式非法返回 400） + 隔离字段。不传 `project_hash` 只列出 user-global 场景（`projects/…` 一律不可见）；传入则只列出该项目的场景，`path` 与 `path_prefix` 都相对于项目（不带 `projects/<hash>/` 前缀），摘要取自该项目的场景索引，`version` 为该项目场景行的版本。 请求带 `project_hash` 时，响应 `data` 回显 `project_hash`（与请求值完全相同，空结果也回显）；不带时响应不变。调用方应在 `data.project_hash` 等于所请求的值时才把结果当作项目数据，因为不识别该字段的旧版 gateway 会忽略它并返回 user-global 数据。

**响应** `data`：`{ entries: ScenarioEntry[], total }`。

**ScenarioEntry**：`{ path, summary?, version, team_id?, agent_id?, created_at, updated_at }`（目录 `version=0`，path 以 `/` 结尾）。

### POST /v3/scenario/read

读取单个 L2 文件。

**请求体**：`path`（相对路径，防穿越校验）、`version?`、`project_hash?`（`^[0-9a-f]{16}$`，格式非法返回 400） + 隔离字段。不传 `project_hash` 读取 user-global 场景；传入则读取该项目的场景（`path` 相对于项目）。`path` 以 `projects/` 开头一律按「文件不存在」处理。 请求带 `project_hash` 时，响应 `data` 回显 `project_hash`（与请求值完全相同，空结果也回显）；不带时响应不变。调用方应在 `data.project_hash` 等于所请求的值时才把结果当作项目数据，因为不识别该字段的旧版 gateway 会忽略它并返回 user-global 数据。

**响应** `data`：`{ path, version?, content, created_at, updated_at }`。**文件不存在返回 200，content/created_at/updated_at 为 null（非 404）**。

### POST /v3/scenario/write

写入 L2 文件（自动剥 META 头）。

**请求体**：`path`、`content`、`summary?` + 隔离字段。

**响应** `data`：`{ path, version, updated_at }`。

### POST /v3/scenario/rm

删除 L2 文件/目录。

**请求体**：`path`（以 `/` 结尾 = 删目录，否则删单文件）+ 隔离字段。

**响应** `data`：无（`successEnvelope(undefined)`）。

### POST /v3/scenario/count

L2 计数（**仅 v3**）。

**请求体**：`path_prefix?`、`project_hash?`（`^[0-9a-f]{16}$`，格式非法返回 400）。不传 `project_hash` 只统计 user-global 场景；传入则只统计该项目的场景。 请求带 `project_hash` 时，响应 `data` 回显 `project_hash`（与请求值完全相同，空结果也回显）；不带时响应不变。调用方应在 `data.project_hash` 等于所请求的值时才把结果当作项目数据，因为不识别该字段的旧版 gateway 会忽略它并返回 user-global 数据。

**响应** `data`：`{ total: number }`。

---

### POST /v3/core/read

读取 L3 核心记忆（persona.md）。

**请求体**：`version?`、`project_hash?`（`^[0-9a-f]{16}$`，格式非法返回 400） + 隔离字段（body 可空）。不传 `project_hash` 返回 user-global 的 persona.md；传入则返回该项目的项目记忆文档（`project_personas/<hash>.md`），响应结构相同。 请求带 `project_hash` 时，响应 `data` 回显 `project_hash`（与请求值完全相同，空结果也回显）；不带时响应不变。调用方应在 `data.project_hash` 等于所请求的值时才把结果当作项目数据，因为不识别该字段的旧版 gateway 会忽略它并返回 user-global 数据。

**响应** `data`：`{ content, version?, team_id?, agent_id?, created_at, updated_at }`。**文件不存在（含该项目尚无项目记忆文档）返回 200，content 为 null**。

### POST /v3/core/write

写入 L3 核心记忆（自动剥离 Scene Navigation 与首尾空白）。

**请求体**：`content` + 隔离字段。

**响应** `data`：`{ version, updated_at }`。

### POST /v3/core/count

L3 计数（**仅 v3**）。

**请求体**：`{}`（空对象）。

**响应** `data`：`{ total: number }`。

### POST /v3/session/add

写入一个会话轮次（一轮 = 用户一次提问 + agent 为它做的全部事情），一次调用写一个对象。在线会话由 MemoryProxy 在轮次结束时调用（`source: online`），冷启动导入逐条调用（`source: offline`）。对象路径与记录格式见 `docs/cos-format.md`，设计说明见 `docs/session-api.md`。

Core **不做协议转换**，只校验路径段和记录顶层字段，`messages` / `output` 内容原样保存。

**请求头**（隔离字段只从 Header 取，**不接受 body 传入**，与其它数据面接口不同）

| 名称 | 必填 | 说明 |
|---|---|---|
| `Authorization` | 是* | `Bearer <KERNEL_AUTH_TOKEN>`，`apiKey` 未配置时不强制 |
| `x-tdai-service-id` | 是 | 实例 ID |
| `x-tdai-user-id` | 是 | 用户 ID，即对象里的 `user`。未知时传 `unknown` |
| `x-tdai-session-id` | 是 | 会话 ID，即对象里的 `session`。子 agent 传父会话的 ID |
| `x-tdai-team-id` | 否 | 团队 ID。缺省或空串时写入 `_unassigned` |

ID 类取值（含 body 中的 `subagent`）会成为路径的一段：非空、不超过 256 字节、不含 `/`、`\` 或控制字符、不等于 `.` / `..`。Core 不做 trim 和转义，不满足返回 `400`。本接口不做用户级鉴权，信任 Bearer + `x-tdai-service-id`。

**请求体**（上限 **32 MiB**，可用环境变量 `MEMORY_SESSION_MAX_BODY_BYTES` 调整；其它接口仍为 1 MiB）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| source | string | 是 | `online` \| `offline` |
| started_at | string | 是 | 本轮开始时刻，固定格式 `YYYY-MM-DDTHH:MM:SS.sssZ`，同时决定文件名 |
| ended_at | string | 是 | 本轮结束时刻，格式同上 |
| user_query | string | 是 | 本轮用户提问（纯文本），可以为空串 |
| model | string | 是 | 本轮末次调用的模型，非空 |
| messages | array | 是 | 本轮末次调用发出的消息数组，至少一条，内容不校验 |
| output | object | 是 | 本轮末次调用的模型回复，内容不校验 |
| subagent | string | 否 | 子 agent 的 ID，仅子 agent 的轮次传；出现时必须是非空串，不能是 `null` |

不接受上表以外的字段，传 `user` / `session` 同样拒绝。

**落盘**：body 去掉 `source`，补上 Header 里的 `user` / `session`，序列化为 UTF-8 JSON，同步写入实例根目录下的：

```
sessions/<source>/<team-id>/<user-id>/<session-id>/<started-at>-<id>.json
sessions/<source>/<team-id>/<user-id>/<session-id>/subagents/<subagent-id>/<started-at>-<id>.json
```

`<started-at>` 为 `started_at` 去掉 `-` 和 `:`，`<id>` 为 8 位小写十六进制随机数。实例根目录：service 形态为 COS `<path-prefix>/<instance-id>/`；standalone / 开源版为 Gateway 数据目录（`data.baseDir`，不区分实例）。

**不幂等**：每次调用生成新的 `<id>`，重复调用会写出多个对象。调用方只在 `500` / `503` / 网络错误时重试。

**响应** `data`

| 字段 | 类型 | 说明 |
|---|---|---|
| object_key | string | 写入的对象路径（相对实例根目录，不含 `<path-prefix>/<instance-id>/`） |
| bytes | number | 写入的字节数 |

**错误**（失败时无 `data`）

| code | 场景 |
|---|---|
| 400 | 缺 `x-tdai-service-id` / `x-tdai-user-id` / `x-tdai-session-id`（`missing header: <name>`），路径段非法，`source` 缺失或取值非法，请求体不是合法 JSON |
| 401 | 鉴权失败 |
| 413 | 请求体超过上限 |
| 415 | 不支持的 `Content-Encoding`（支持 gzip / deflate） |
| 422 | body 不是 JSON 对象，必填字段缺失、类型或格式错误，含未定义字段或 `user` / `session` |
| 503 | 存储不可用（COS 凭证 / 网络异常，本地磁盘写失败），可重试 |
| 500 | 内部错误 |

**示例**

```json
// 请求
// Header: x-tdai-service-id: ins-01
// Header: x-tdai-team-id: team-7
// Header: x-tdai-user-id: 124e14bf
// Header: x-tdai-session-id: 8df5f09b4c614ed19f49697201c39b0b
{
  "source": "online",
  "started_at": "2026-06-11T02:18:20.359Z",
  "ended_at": "2026-06-11T02:18:47.945Z",
  "user_query": "怎样将当前二进制发布到机器 10.0.0.1",
  "model": "deepseek-v4-flash-ioa",
  "messages": [ { "role": "user", "content": "怎样将当前二进制发布到机器 10.0.0.1" } ],
  "output": { "role": "assistant", "content": "发布步骤如下：…" }
}

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": {
    "object_key": "sessions/online/team-7/124e14bf/8df5f09b4c614ed19f49697201c39b0b/20260611T021820.359Z-3f9a1c2e.json",
    "bytes": 1832
  }
}
```

---

## 3.2 Skill（17）

> Skill 数据面独立存储（`skill_id` 前缀 `skl-`），团队内可读、owner 可写。身份字段放 body。
> 失败 code 为 **5 位数字**（见 §1.6），错误码映射见附录 §4.2。

### POST /v3/skill/create

创建 skill（成功后自动登记 meta_asset 并绑定到 owner agent）。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| name | string | 是 | ≤64 字，须等于 frontmatter.name |
| content | string | 是 | SKILL.md 全文 |
| resources | object[] | 否 | ≤100 个，`{ path ≤512, content, encoding: "utf-8"\|"base64", mime_type?, is_executable? }` |
| metadata | object | 否 | 自定义元数据 |
| team_id / agent_id / user_id / task_id | string | 见下 | 写接口要求 team+agent+user 提供 |

> 约束：`agent_id` 必须以 `team_id` 为命名空间（有 agent 必须有 team）。

**响应** `data`：`SkillSummary`（见 §3.2 末尾统一说明）。

**错误**：`40001`(参数/frontmatter 不一致)、`42201`(重名)、`42204`(重名且在另一范围/项目)、`42205`(项目 skill 缺合法 `project_hash`；`code` 模式下 extracted skill 缺项目)、`4291`(配额超限)、`50304`(skill_id 连续碰撞)。

A copy synced from a machine cannot be forked: when `metadata.forked_from.skill_id` names one, the answer is `40001` with `data.error_code` `SKILL_SYNC_COPY_NOT_FORKABLE`.

**范围与审计字段（可选，新增）**

| 字段 | 类型 | 说明 |
|---|---|---|
| scope | `"global"`\|`"project"` | 默认 global；`project` 必须带 `project_hash` |
| project_hash | string | 16 位小写十六进制 |
| project_key / project_name | string | 项目标识与展示名 |
| change_source | `"manual"`\|`"extracted"` | 默认 manual（人工）；`extracted` 表示系统提议 |
| change_reason | string ≤1000 | 修改原因。`code` 模式下 `extracted` 必填 |
| change_summary | string[] 1–5 项，每项 ≤200 | 本次改进摘要。`code` 模式下 `extracted` 必填；manual 未填则系统生成，每项以 `(auto) ` 开头 |
| source_session_id | string | 产生本版本的 session |

> `update` / `patch` / `files/write` / `files/remove` 同样接受 `change_source`、`change_reason`、`change_summary`、`source_session_id`。
> `code` 模式（实例 `promptMode`）：`origin=extracted` 必须是 `scope=project` 且 `project_hash` 合法；`chat` 模式不受此限。
> 全局 skill 上 `change_source=extracted` 的修改**不产生新版本**，而是创建待审批提案，响应 `data` 为 `{ applied: false, skill_id, proposal }`（`code` 为 0）。 A synced copy is the exception: the write is refused and no proposal is made (see the read rule of a synced copy below).

**示例**

```json
// 请求
{ "team_id": "t_1", "agent_id": "agt_1", "user_id": "u_1", "name": "code-review", "content": "---\nname: code-review\n---\n# Code Review" }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": { "skill_id": "skl_1", "name": "code-review", "version": 1, "status": "active", "owner_user_id": "u_1", "owner_agent_id": "agt_1", "team_id": "t_1" }
}
```

### POST /v3/skill/update

全量更新（乐观锁）。

**请求体**：`skill_id`、`expected_version`(≥1)、`content` + id 字段。

**响应** `data`：`SkillSummary`。

**错误**：`40901`(版本过期，data 带 `current_version`)、`40401`、`40301`。

### POST /v3/skill/patch

局部替换（乐观锁，string patch）。

**请求体**：`skill_id`、`expected_version`、`old_string`、`new_string`、`replace_all?` + id 字段。

**响应** `data`：`SkillSummary`。

**错误**：`40901`、`42202`(patch 不唯一)、`40401`。

### POST /v3/skill/delete

物理删除（**2026-07 变更，原为软删**）：删除全部版本 + 清 storage，级联清 meta_asset / ACL / agent 绑定。

**请求体**：`skill_id`、`expected_version`、`team_id?` + id 字段。

The shared copy of a third-party plugin skill (see `/v3/skill/sync/stop`) is not removed: `40001` with `data.error_code` `SKILL_SYNC_SHARED_COPY`. A personal synced copy is removed as any skill, with its proposals, and no stop record is kept. See the read rule of a synced copy below.

**响应** `data`：`{ skill_id, archived: boolean }`，`archived` 语义为「删除成功」`deleted > 0`（**非归档状态**，真删也复用该字段）。

**错误**：`40401`、`40901`、`40301`、`40302`。

### POST /v3/skill/get

按 skill_id 取详情（含 content / manifest 可选）。

**请求体**：`skill_id`、`version?`、`include_content?`(默认 true)、`include_manifest?`(默认 true) + id 字段。

**响应** `data`：`SkillSummary + { content?, manifest?, content_hash?, storage_dir? }`。

**错误**：`40401`。

### POST /v3/skill/get-by-name

按 `(team_id, agent_id, skill_name)` 唯一取详情（供 agent 工具调用时一次拿到全文）。

**请求体**：`team_id`(必)、`agent_id`(必)、`skill_name`(≤64)、`version?`、`include_content?`、`include_manifest?`。

**响应** `data`：同 `get`。

**错误**：`40401`（找不到 name 统一返回，不暴露是没 name 还是没 id）。

### POST /v3/skill/list

分页列表（默认只返回 active，需 archived 显式传 `filters.status`）。

**请求体**：`filters?`(`{ owner_agent_id?, name_prefix?, status?: ["active"\|"archived"] }`)、`pagination?`(`{ limit ≤1000, offset }`) + id 字段。

**响应** `data`：`{ items: SkillSummary[], total }`。

### POST /v3/skill/search

检索 skill。

**请求体**：`query`(≤2048)、`top_k?`(≤50)、`mode?`(bm25/embedding/hybrid)、`scope?`(="team" 时团队范围不带 owner 过滤) + id 字段。

**响应** `data`：`{ items: (SkillSummary & { score, snippet })[] }`。

### POST /v3/skill/versions

版本列表。

**请求体**：`skill_id`、`pagination?` + id 字段。

**响应** `data`：`{ items: (SkillSummary & { is_expired, folder_hash })[], total }`。`folder_hash`：由 `sync/send` 或 `sync/merge` 写入的版本为 64 位小写十六进制的目录哈希，其他版本为 `null`。其他接口的应答不含此字段。

`SkillSummary` 新增（只增不改）：`scope`、`project_key`、`project_hash`、`project_name`、`origin`(`extracted`\|`manual`\|`template`)、`source_session_id`、`change_source`(`extracted`\|`manual`\|`rollback`\|`promotion`\|`template`，历史行为 `null`)、`change_reason`、`change_summary`(string[])、`approved_by`(无审批人为 `""`)、`approved_at_ms`(无为 0)、`base_version`、`proposal_id`。历史行读出为 `scope=global`、`origin=extracted`、审计字段为空。

**错误**：`40401`(skill 不存在)。

### POST /v3/skill/versions/diff

任意两个版本的 SKILL.md 行级差异。

**请求体**：`skill_id`、`from_version`、`to_version` + id 字段。

**响应** `data`：`{ skill_id, from_version, to_version, lines: { type: "added"\|"removed"\|"unchanged", text, old_line?, new_line? }[], added, removed, unchanged, approximate }`。`approximate=true` 表示差异块过大，按「整块删除 + 整块新增」返回。

**错误**：`40401`(skill 或版本不存在)。

### POST /v3/skill/rollback

回滚：以旧版本的内容、文件和 manifest 创建**新版本**（`change_source=rollback`，`change_summary=["Restored content of vN"]`，`base_version`=当前 head）。旧版本及其后的版本都保留。

**请求体**：`skill_id`、`target_version`(≥1)、`reason`(必填，≤1000)、`expected_version?`(传则要求 head 仍是该版本) + id 字段（`user_id` 记为审批人）。

**响应** `data`：`SkillSummary`（新 head）。

**错误**：`40001`(缺 reason / 目标是当前版本)、`40401`、`40901`(`expected_version` 过期)、`4291`。

**Private synced copy.** Its owner, proved by `user_key`, takes back the newest approval by the server. `target_version`, `reason` and `expected_version` are required: `expected_version` is the newest version and was written by `proposals/approve`, and `target_version` is its `base_version`. The new version has the files and the folder hash of the target. A repeated request answers with the version of the first one, also below newer versions. `40901` when the head moved or the approval was cleaned, `50301` when files of a version are incomplete and cannot be copied again. Every other rollback of a synced copy is refused: `40001` when `expected_version` is the head or is not given, and `40901` when it is not the head, which is the answer to a repeated request of a caller who is not the owner.

### POST /v3/skill/mark-template

把 skill 标记为模板（内容不变，新建版本：`scope=global`、`origin=template`、`change_source=template`）。用于初始化或整理 agent 的模板 skill。

**请求体**：`skill_id`、`reason?`(≤1000)、`expected_version?` + id 字段（`user_id` 记为审批人）。**响应** `data`：`SkillSummary`（新 head）。

### POST /v3/skill/proposals/list

待审批提案列表（新到旧）。

**请求体**：`team_id`、`agent_id?`、`skill_id?`、`source_session_id?`、`status?`(`pending`\|`approved`\|`rejected`\|`stale`\|`expired` 数组)、`pagination?`。

`source_session_id` returns only the proposals made from that session. The vector database skill store cannot filter by it and answers `501`.

**响应** `data`：`{ items: Proposal[], total }`。`Proposal`：`proposal_id`、`team_id`、`owner_agent_id`、`skill_id`、`skill_name`、`base_version`、`proposed_content`、`proposed_description`、`proposed_files`(`{ write, remove }`)、`change_reason`、`change_summary`、`source_session_id`、`created_by`、`status`、`created_at_ms`、`decided_at_ms`、`decided_by`、`result_version`。

A row of a private synced copy also has `decide_in_skill_hub: true`: only its owner decides on it, in the Skill Hub, so a page offers no decision for a waiting one. Every other row has no such field, and so has a copy whose asset cannot be read at that moment.

### POST /v3/skill/proposals/approve

批准并**立即应用**（同一次调用创建新版本，带 `proposal_id`、`approved_by`、`approved_at_ms`，复制提案的原因和摘要）。

**请求体**：`team_id`、`user_id`(审批人)、`proposal_id`、`agent_id?`。审批人需对该 skill 有 `write` 权限（资产 ACL）。

**响应** `data`：`{ applied: true, proposal, skill: SkillSummary }`。

**错误**：`40901`(提案已 `stale`：head 已不是 `base_version`，不应用，`data` 带 `current_version` 和 `proposal`)、`40902`(提案已决定)、`40401`、`40301`、`4291`。

**Private synced copy.** Its owner, proved by `user_key`, applies a suggestion on the server: the new version has the files of the base with the new `SKILL.md`, within the limits of a `sync/send`. A repeated request answers with the version of the first one. `40901` when the row of that version was cleaned, or a send or a merge with the text of the suggestion closed it; `50301` when files of a version are incomplete and cannot be copied again. For every other caller that the read rule below lets see the suggestion, a `pending` suggestion for the present version of a synced copy answers `40001` and stays `pending`. A repeated request of such a caller, after the suggestion was applied, answers `40902`.

### POST /v3/skill/proposals/reject

拒绝 `pending` 或 `stale` 提案。请求体同 approve。**响应** `data`：`{ proposal }`。**错误**：`40902`、`40401`、`40301`。

For a private synced copy only its owner rejects, proved by `user_key` (`user_id` is not enough): anybody else gets `40301`, and an empty `reason` gets `40001`. A team admin does not reject such a suggestion.

### POST /v3/skill/files/write

写脚本/资源文件。

**请求体**：`skill_id`、`expected_version`、`files`(1–100，结构同 create 的 resources) + id 字段。

**响应** `data`：`SkillSummary`。

### POST /v3/skill/files/remove

删文件。

**请求体**：`skill_id`、`expected_version`、`paths`(1–100) + id 字段。

**响应** `data`：`SkillSummary`。

### POST /v3/skill/files/read

读单个文件。

**请求体**：`skill_id`、`path`、`version?`、`encoding?` + id 字段。

**响应** `data`：`{ content, version, size_bytes, encoding, ... }`。

### POST /v3/skill/export

导出 skill（zip）。

**请求体**：`skill_id`、`version?`、`format?`(仅 "zip") + id 字段。

**响应** `data`：`{ version, file_count, total_bytes, ... }`。

**错误**：`41301`(过大)。

### POST /v3/skill/listing

生成 `<available_skills>` 注入块（供 agent prompt）。

**请求体**：`query?`(≤2048)、`char_budget?`(0–64000，默认 8000) + id 字段。

**响应** `data`：`{ mode: "full"\|"search", listing: string, hits: [{ skill_id, version, name }] }`。

### POST /v3/skill/extract

direct-trigger 手动归档一次会话切片（等价一次独立 skill 抽取）。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| user_id / team_id / agent_id | string | 是 | 均不能含 `\|` |
| messages | object[] | 是 | 1–500 条，`{ role: user\|assistant\|tool_call\|tool_result\|system, content, timestamp?, tool_name?, tool_call_id? }` |
| session_id | string | 否 | 缺省生成 `sx-` 前缀 |
| space_id | string | 否 | 缺省回落 auth.serviceId |
| task_id / reason / options | — | 否 | `options.max_iterations`(1–64) |

**响应** `data`：`{ ok: true, task_id, archived_at_ms, archive_key }`。

### POST /v3/skill/conversation/add

每轮对话结束同步调用，做拼接 + 阈值判定 + 归档（skill 抽取主链路）。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| session_id / user_id / team_id / agent_id | string | 是 | 均不能含 `\|` |
| messages | object[] | 是 | 1–500 条（role 同 extract，`tool_call`/`tool_result` 必须带 tool_name+tool_call_id） |
| space_id / task_id | string | 否 | — |

**响应** `data`：`{ status: "ok"\|"archived", archived?: { task_id, archived_at_ms, archive_key, reason } }`，`archived.reason ∈ tool_calls\|bytes\|compressed\|oversize`。

**错误**：`40001`(schema/校验)、`404`(模块未启用)、`50001`。

### POST /v3/skill/conversation/force-archive

手动强制归档当前 session buffer（跳过阈值）。

**请求体**：`space_id`、`user_id`、`team_id`、`agent_id`、`session_id`（均必填）、`reason?`(≤2000)、`task_id?`。

**响应** `data`：`{ status: "empty" \| "archived", task_id?, archived_at_ms?, archive_key?, message? }`。

---

**SkillSummary 统一出参**（list/create/update 等返回）：

| 字段 | 类型 | 说明 |
|---|---|---|
| skill_id | string | 全局唯一，`skl-` 前缀 |
| name | string | 名称 |
| description | string? | 描述 |
| version | number | 版本号（单调递增） |
| is_head | boolean | 是否 head 版本 |
| status | string | `active` / `archived` |
| owner_user_id | string | owner 用户 |
| owner_agent_id | string | owner agent |
| team_id / task_id | string? | 归属 |
| created_at_ms / updated_at_ms | number | ms epoch |
| metadata | object? | 自定义元数据（若有） |

### POST /v3/skill/usage/record

Usage events of the caller, sent by the client. **Body:** `user_key`, `events` (1 to 200). Each event: `machine_id`, `harness`, `source`, `skill_name`, and optionally `event_id`, `root_kind`, `relative_path`, `content_hash`, `folder_hash`, `team_id`, `used_at_ms`, `agent_id`, `turn_id`, `call_id` (the agent, turn and tool call of the use; 1 to 256 characters). Any other field is refused.

`folder_hash` is the team catalog content hash of the whole used folder (64 hex). `team_id` is the team of the session. Core stores `team_id` only when the user is an active member of that team; a system admin gets no pass.

**`data`:** `{ recorded, duplicates }`; an `event_id` that the user sent before is a duplicate. When an event has a `team_id`, `data` also has `answers`: one entry for each event with a `team_id`, in event order. An entry is `"need"` (send the folder), `"have"` (Core holds this content), `"stopped"` (an admin removed the copy, see `/v3/skill/sync/stop`; send nothing), or `null` (no answer: not a member, or `folder_hash`, `root_kind` or `relative_path` is missing). A duplicate event is answered again.

An answer with a 5xx code (`50001`, `50301`) means that nothing of the batch was stored, so the client can send it again. After the events are stored, a folder that cannot be answered gets `null` in `answers` and the call succeeds.

### POST /v3/skill/usage/list

**Body:** `user_key`, and optionally `machine_id`, `harness`, `skill_name`, `limit`, `owner_user_id`, `team_id`. Without `owner_user_id` the caller reads their own uses. Another person's uses need `team_id`, and the caller must be an admin of that team; only the uses stored with that team are returned.

### POST /v3/skill/sync/send

The machine of the owner sends a used skill folder. **Body:** `user_key`, `team_id`, `machine_id`, `harness`, `root_kind`, `relative_path`; for a project skill `git_remote` and `repo_path`; for a third-party plugin skill `marketplace`, `plugin` and `skill_path`. Then exactly one of:

- `folder_hash` and `files`: 1 to 1000 entries `{ path, content, encoding: "utf-8" | "base64", is_executable? }` with `SKILL.md` at the root. One file is at most 5 MB and the folder at most 50 MB.
- `reason`: why the folder cannot be sent (`not_found`, `too_large`, `too_many_files`, `secret_found`, `unreadable`, `not_a_skill`, `case_collision`), and for `secret_found` optionally `reason_path`. `folder_hash` is optional.

**`data`:** `{ answer: "have" | "stopped", skill_id }` for files (`skill_id` is null when a team catalog skill already holds the folder; with `"stopped"` it names the removed copy), `{}` for a reason.

**Errors:** 40301 `SKILL_SYNC_MEMBER_REQUIRED`; 40001 `SKILL_SYNC_HASH_MISMATCH`, `SKILL_SYNC_SECRET_FILE`, or an invalid body or package; 41301 too large.

### POST /v3/skill/sync/list

**Body:** `user_key`, `team_id`, `owner_user_id`. For that person or an admin of the team, else 40301 `SKILL_SYNC_READ_REFUSED`.

**`data`:** `{ items }`. Each item: `skill_id`, `name`, `version`, `stopped` (`{ by, at_ms }` or null) and `folders`: `machine_id`, `harness`, `root_kind`, `relative_path`, `folder_hashes` (oldest first), `synced_version`, `synced_at_ms` (when the version that `synced_version` names was made, in milliseconds; null when `synced_version` is null), `machine_name` (the name of the machine, or null), `present` (in the last inventory of the machine), `reason` (`{ code, path }` or null).

The list of the owner also has `steps` on each item. It is an empty list for a copy that another person owns and that a folder of the caller feeds. For an own copy it is oldest first: `{ from, to, hash, kind }`, one for each version that the server wrote for an approval (`kind: "approved"`) or an undo (`"undone"`). `hash` is the folder hash of `to`. A send or a merge makes no step. A version whose files are incomplete has no step until they are copied again.

`machine_name` is given to the owner in their own call, and to a current admin of `team_id` while the owner is a current member of that team. It is null for every other caller, and when the name is not known: device logins are off, the request is for an instance that has no device logins, or the machine has no live device with a name.

When one copy has the last hash of a folder in two or more versions, `synced_version` and `synced_at_ms` come from the highest of them.

There are three kinds of item:

- A copy: `skill_id`, `name` and `version` are set, `stopped` is null. The list holds the copies that a folder of this person feeds, and then every other copy that this person owns in the team, with `folders: []`. A folder that gets a new skill name starts a new copy, so the old copy has no folder of this person.
- A stopped copy: `skill_id` and `stopped` are set, `name` and `version` are null. It is given once, with the folders of this person that are bound to it, also when there are none.
- A folder with no copy: `skill_id`, `name`, `version` and `stopped` are null, with one folder. The folder was never synced, or its copy is gone with no stop record (removed by `/v3/skill/delete`, or stopped and then allowed). With no `reason`, it waits for its next send.

### POST /v3/skill/improvements/list

The waiting suggestions of the system for the private synced copies of one person, newest first.

**Body:** `user_key`, `team_id`, `owner_user_id`. For that person while a member of the team, or for an admin of the team while the owner is a current member, else 40301 `SKILL_SYNC_READ_REFUSED`.

**`data`:** `{ items }`. Only suggestions whose base is the present version of the copy. Each item: `proposal_id`, `skill_id`, `name`, `base_version`, `can_decide` (true for the owner only), `old_content`, `new_content` (both the whole `SKILL.md`), `reason`, `kind` (`outdated_command`, `missing_step`, `wrong_order`, `unclear_text`, `structure`: a part of another file of the skill moved into `SKILL.md`, because agents do not open that file), `created_at_ms`, and:

- `numbers`: `{ sessions, uses, judged }` of the problem on this version; 1 session and 1 use for a single correction by the user.
- `uses`: the uses that the suggestion names, newest first: `at_ms`, `tool`, `task`, `goal` (`yes`, `no`, `unknown`), `follow` (`full`, `broken`, `not_used`, `unknown`), `corrected`, `step`, `problem`, `note`, `message_id` (`step`, `problem` and `message_id` can be null). A use whose session was deleted is left out.
- `good_uses`: at most 3 uses that followed the whole skill: `at_ms`, `tool`, `task`.
- `protected_fields`: which of `allowed-tools`, `disallowed-tools`, `permissionMode`, `hooks`, `mcpServers`, `shell`, `model` the change touches.

Without the capture store or its tables of the judged uses, the items come with zero numbers and no uses.

The owner takes a suggestion by writing `new_content` to `SKILL.md` on the machine. When `/v3/skill/sync/send` or `/v3/skill/sync/merge` then makes a version with exactly this text from `base_version`, the suggestion becomes `approved` with the sender and the new version. Every other new version makes it `stale`.

### POST /v3/skill/sync/stop, POST /v3/skill/sync/allow

**Body:** `user_key`, `team_id`, `skill_id`. For an admin of the team only, else 40301 `SKILL_SYNC_ADMIN_REQUIRED`. `stop` removes the content of the copy (versions, files, search rows, proposals) and keeps the stop record and the recorded uses. `allow` removes the stop record; its `data` is `{ folders }`.

The stop record holds the team, the owner, the copy id, the admin, the time and the folder hashes of the versions that the copy had. It holds no name, file or skill text. `folders` in the answer of `allow` counts the folders that are bound to the copy.

`/v3/skill/usage/record` and `/v3/skill/sync/send` answer `"stopped"` in two cases. First, the folder is bound to a removed copy: this holds for any content and for every user whose folder is bound to it. Second, a folder of the copy's owner in the same team has one of the recorded hashes. The second case holds for every `root_kind`, also with `marketplace`, `plugin` and `skill_path`. It does not apply to a folder that is linked to a skill that the server already holds; at a use, which carries no files, that skill is found by the `skill_name` of the event or by the folder name. A folder that is stopped only by its hash gets no binding, so `/v3/skill/sync/list` does not show it. One `allow` removes the record of one copy; a hash that another stopped copy also had stays stopped until that copy is allowed too.

Both work by `skill_id`, also for a copy with no folder. A second `stop` succeeds while the record is there. A file that fails to go is removed at a later `stop` or `send` for a copy of the same owner. A shared third-party copy is not removed; a copy with no folder that the team can see counts as shared.

**Errors:** 40401 `SKILL_SYNC_NOT_FOUND`; 40001 `SKILL_SYNC_NOT_A_COPY`, `SKILL_SYNC_SHARED_COPY`.

### POST /v3/skill/sync/merge

The owner of a synced copy writes the merged files of two machines as one new version of the copy.

**Body** (no other key): `user_key`, `team_id`, `skill_id`, `expected_head_version` (integer, at least 1), `merged_from` (exactly two integers, at least 1), `base_version` (integer of at least 1, or null), `folder_hash` (64 hex characters of either case) and `files`, as for `sync/send`: 1 to 1000 entries with `SKILL.md` at the root, one file at most 5 MB and the folder at most 50 MB.

**Who:** the owner of the copy, while an active member of `team_id`. A team admin or a system admin gets no pass. Every other caller gets 40301 `SKILL_SYNC_OWNER_REQUIRED` with one message, also when the copy does not exist.

**Checks, in this order:**

1. The body (40001) and the key (401).
2. The caller (40301 `SKILL_SYNC_OWNER_REQUIRED`).
3. The files, as for `sync/send`: a bad path or package 40001, too large 41301.
4. A team admin removed the copy (40301 `SKILL_SYNC_STOPPED`, told to its owner only).
5. A copy with this id in the team (40401 `SKILL_SYNC_NOT_FOUND`), which is a synced copy (40001 `SKILL_SYNC_NOT_A_COPY`) and no shared third-party copy (40001 `SKILL_SYNC_SHARED_COPY`).
6. The head version equals `expected_head_version` (40901 `SKILL_SYNC_HEAD_MOVED`).
7. No secret file name (40001 `SKILL_SYNC_SECRET_FILE`), and `folder_hash` matches the files (40001 `SKILL_SYNC_HASH_MISMATCH`).

**`data`:** `{ skill_id, version }`. When `folder_hash` equals the folder hash of the head, nothing is written and `version` is the head version.

The new version has `change_source` `machine_sync` and the summary `Merged v<a> and v<b> (base v<c>)`, with no base part when `base_version` is null. `merged_from` and `base_version` are recorded as sent; they are not compared with the stored versions. The merge changes no folder binding, so each machine stays at the content that it has. Earlier versions stay, subject to the version retention of the instance as for every version. A later `sync/send` makes a new head on top of the merged version.

**A lost answer:** the same push again answers 40901 `SKILL_SYNC_HEAD_MOVED`. The client then reads `/v3/skill/versions`: the push arrived when a version with a number above `expected_head_version` has the pushed `folder_hash`.

The content of a synced copy changes only through its owner: from a machine through `/v3/skill/sync/send`, or with a merge through `/v3/skill/sync/merge`. The owner of a private copy can also approve a suggestion and undo that approval on the server (`proposals/approve`, `rollback`). For every other request that the read rule below lets see the copy, `update`, `patch`, `rollback`, `files/write` and `files/remove` on a synced copy answer `40001`; a `rollback` whose `expected_version` is not the head answers `40901`. `update`, `patch`, `files/write` and `files/remove` do so for every `change_source`, also `extracted`, and make no proposal. `proposals/approve` answers every other caller that the read rule lets see the proposals of the copy: `40001` for a `pending` suggestion of the present version, `40901` for one of an older version, and `40902` for one that is decided. A proposal on a synced copy can still be made inside Core; a refused approve leaves it `pending`. See `/v3/skill/improvements/list` for how such a suggestion is taken.

**Read rule of a synced copy.** Every skill route that takes a `skill_id` or a `proposal_id` answers a synced copy only when the body has a `user_key` of its owner or of a current admin of its team; every current member of the team is also answered for a third-party copy. The routes are `get`, `versions`, `versions/diff`, `files/read`, `export`, `update`, `patch`, `delete`, `rollback`, `mark-template`, `files/write`, `files/remove`, `proposals/approve` and `proposals/reject`. Any other request, also with no `user_key` or with a system admin who is not an admin of the team, gets the answer of an unknown id. `user_id` in the body gives no access. The proposals of a third-party copy (`proposals/list`, `approve`, `reject`) are for the current admins of the team only; the member who sent the copy first gets the answer of an unknown id too. `proposals/list` leaves out the proposals of a copy that is closed to the key, with or without `skill_id` and `user_id`; `total` does not count them. The extraction skill tools answer `SKILL_NOT_FOUND` for every synced copy. A skill that is no synced copy is answered as before; its request needs no `user_key`.

The server writes the asset record of a synced copy (`source_type` `machine_sync`) when it makes the copy and when it removes it; its visibility is private for a personal copy and team for a third-party copy. A caller cannot write it. `POST /v3/meta/asset/update` (every field, also with the stored value), `asset/delete`, `asset/touch-usage`, `acl/grant`, `acl/revoke`, and `asset/create` with that `source_type`, answer 403. `agent-fixed-asset/set` with a copy in the list answers 409 `asset_not_bindable`, and no agent holds a copy. A member who leaves the team loses access, and the copies stay on the server.

---

## 3.3 Knowledge 明细（5）

> 内核侧 knowledge **元数据明细** CRUD（团队维度管理面）。wiki/code-graph 的实际存储与运营在 MemoryKnowledge（卷二），此处仅记录明细元数据。无绑定接口（TODO）。

### POST /v3/knowledge/create

upsert 知识明细（幂等）。

**请求体**：`knowledge_id`、`type`("wiki"\|"code-graph")、`service_url`(url)、`name`、`summary?`(≤256)、`team_id`、`user_id?`、`repo_url?`、`branch?`。

**响应** `data`：`KnowledgeEntity`。

### POST /v3/knowledge/get

单查明细。

**请求体**：`knowledge_id`、`team_id?`（传了则校验归属）。

**响应** `data`：`KnowledgeEntity`。

**错误**：`404`(不存在)、`403`(team 不匹配)。

### POST /v3/knowledge/update

局部更新。

**请求体**：`knowledge_id`、`team_id?`、`name?`、`summary?`、`service_url?`、`repo_url?`、`branch?`。

**响应** `data`：`KnowledgeEntity`。

**错误**：`404`、`403`。

### POST /v3/knowledge/delete

批量删除。

**请求体**：`knowledge_ids`(1–100)、`team_id?`。

**响应** `data`：`BatchDeleteResult`（`{ deleted_ids, failed: [{ id, reason }] }`）。

### POST /v3/knowledge/list

按 team 分页列表。

**请求体**：`team_id`、`type?`、`knowledge_ids?`(≤200)、`pagination?`(`{ limit ≤1000, offset }`)。

**响应** `data`：`KnowledgeListResult`。

**通用错误**：`503`(store 不可用)、`400`(schema 失败)。

**示例**（create）

```json
// 请求
{ "knowledge_id": "wiki_1", "type": "wiki", "service_url": "https://ks.example.com/wiki_1", "name": "团队 wiki", "team_id": "t_1" }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": { "knowledge_id": "wiki_1", "type": "wiki", "name": "团队 wiki", "team_id": "t_1" }
}
```

---

## 3.4 Chat-Memory（1）

### POST /v3/chat-memory/clear

清空若干记忆的**内容**（L0/L1/L2/L3），**保留资产**（归属/绑定/ACL 不变）。

> 鉴权：Bearer + `x-tdai-service-id` 视为可信管理员级凭据，**不做用户级 Owner 校验**（Owner 校验由面板转发前完成）。

**请求体**：`memory_ids: string[]`（1–100，自动去重去空）。

**响应** `data`

| 字段 | 类型 | 说明 |
|---|---|---|
| items | object[] | 每个 memory 的清空结果 |
| all_cleared | boolean | 全部成功为 true |

**items[] 字段**：`memory_id`、`cleared`、`l0_deleted`、`l1_deleted`、`profile_deleted`、`reason?`、`retryable?`、`attempts?`。

**错误**：`400`(schema)、`503`(store/storage/metadata 不可用)；单个 memory 失败不整体报错，写入 `items[]` 的 `cleared=false`。

**示例**

```json
// 请求
{ "memory_ids": ["chat_memory-t_1-agt_1"] }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": {
    "items": [ { "memory_id": "chat_memory-t_1-agt_1", "cleared": true, "l0_deleted": 10, "l1_deleted": 3, "profile_deleted": 1 } ],
    "all_cleared": true
  }
}
```

---

## 3.5 Memory-Prompt（7）

> 记忆提示词管理（L1/L2/L3 三层 prompt），`layer` 取值为小写 `l1`/`l2`/`l3`。

### POST /v3/memory-prompt/create

创建 prompt。

**请求体**：`name`(≤100 字)、`layer`("l1"\|"l2"\|"l3")、`prompt`(≤10000 字)。

**响应** `data`：`{ memory_prompt_id: "mp-xxx", version: 1, created_at_ms }`。

**错误**：`409`(PROMPT_LIMIT_EXCEEDED，单实例上限 500)。

### POST /v3/memory-prompt/get

三种模式（互斥）：
1. `memory_prompt_id` → 返回单条 prompt（非 active 返回 404）。
2. `layer` + (`team_id`/`agent_id`) → 解析生效 prompt（无则返回内置 fallback）。
3. 仅 `layer` → 返回列表 `{ items }`。

**请求体**：`memory_prompt_id?`、`team_id?`、`agent_id?`、`layer?`、`limit?`(默认20)、`offset?`、`time_order?`(默认 desc)。

**错误**：`404`(MEMORY_PROMPT_NOT_FOUND)。

### POST /v3/memory-prompt/update

更新 name/prompt。

**请求体**：`memory_prompt_id`、`name?`、`prompt?`（至少一个）。

**响应** `data`：`{ memory_prompt_id, version, updated_at_ms }`。

**错误**：`404`。

### POST /v3/memory-prompt/delete

批量删除（要求每个 id 都存在）。

**请求体**：`memory_prompt_ids`(1–100，去重)。

**响应** `data`：删除结果。

**错误**：`404`(有 id 不存在)。

### POST /v3/memory-prompt/set

设置生效 prompt（apply / clear）。

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| action | string | 是 | `apply` / `clear` |
| layer | string | 是 | l1/l2/l3 |
| memory_prompt_id | string | apply 必填 | prompt ID |
| team_id | string | 否 | 目标 team（与 agent_ids 配合） |
| agent_ids | string[] | 否 | 1–100，需 team_id |

**响应** `data`：`{ affected: number }`。

**错误**：`404`(prompt 不存在)、`400`(PROMPT_LAYER_MISMATCH，prompt 层不匹配)。

### POST /v3/memory-prompt/setting/list

生效设置列表。

**请求体**：`memory_prompt_id?`、`target_type?`(instance/team/agent)、`team_id?`、`agent_id?`、`layer?`、`limit?`、`offset?`、`time_order?`。

**响应** `data`：`{ items }`。

### POST /v3/memory-prompt/log

操作日志（默认近 7 天）。

**请求体**：`memory_prompt_id?`、`start_time?`、`end_time?`、`team_id?`、`agent_id?`、`action?`(apply/replace/clear)、`limit?`、`offset?`、`time_order?`。

**响应** `data`：`{ items }`。

> 约束：`start_time`/`end_time` 须成对，时间范围 ≤90 天。

---

## 3.6 Memory-Generation-Log（2）

> 记忆生成日志（L1/L2/L3 生成溯源），`layer` 小写 l1/l2/l3。

### POST /v3/memory-generation-log/list

日志列表（默认近 7 天，游标分页）。

**请求体**：`layer?`、`status?`(succeeded/failed)、`start_time?`、`end_time?`、`limit?`(默认20/上限100)、`cursor?`(≤512)。

**响应** `data`：列表结果。

**错误**：`503`(GENERATION_LOG_STORE_UNAVAILABLE)、`400`(INVALID_GENERATION_LOG_CURSOR)。

### POST /v3/memory-generation-log/get

两种模式：
1. `log_id` → 直接取日志。
2. `memory_id` + `layer` → 按 memory 反查生成日志。

**请求体**：`log_id?`、`memory_id?`、`layer?`（log_id 与 memory_id 二选一，memory_id 需配 layer）。

**响应** `data`：日志对象。

An L1 log can have `decisions`, one entry for each memory that the run extracted: `text`, `type`, `action` (`store`, `update`, `merge`, `skip`), `source_message_ids`, `old_memories` (id and text of the replaced memories), `stored_memory_id`, `same_as` and `candidates` (for a skip), and `comparison` (`failed` or `not_run`, when the run did not compare the memory with old memories). An L2 or L3 log can have `added_lines`: for each document that the run changed, the lines that were not in the text before the run. The META header of a topic document does not count: a topic with a change only in its header has no entry. The Scene Navigation section of the L3 profile does not count either. Old logs do not have these fields.

**错误**：`404`(MEMORY_GENERATION_LOG_NOT_FOUND)、`503`。

---

## 3.6A LLM-Call 日志与 Persona 重生成（3）

### LLM-Call 日志（`llm_calls`）

> Core 里**所有**经过 LLM runner 的调用都由同一个包装层记录：任何环节（L1 抽取/去重、L2 scene、L3 persona、persona 作用域 judge、skill 抽取等）的**失败调用**都会写一行；persona 作用域 judge 的**成功调用**也会写（带 verdict 与原始回复）。各调用点不自己写记录。
> 存储：sqlite 表 / mongodb 集合 / tcvdb 集合 `llm_calls`（均为新增，按实例隔离，保留 30 天）。**不重试**：包装层只记录并原样重新抛出错误，各环节行为不变（AI SDK 自身的内部重试 `maxRetries` 未改动，其次数记在 `sdk_attempts`）。
> **总开关**：`memory.llmCallLog.enabled`（默认 `true`），环境变量 `TDAI_LLM_CALL_LOG_ENABLED=true|false` 覆盖文件配置。关闭后任何环节都不写记录、不做清理；已有记录仍可经下面两个接口读取。可选子项：`retentionDays`(30)、`bodyExcerptBytes`(1024，上限 8192)、`recordSuccessStages`(额外记录成功调用的 stage 列表，默认空)。配置示例见 `tdai-gateway.yaml` 与 `deploy/compose/core.yaml` 的注释。
> 不会存：prompt 原文、任何密钥（响应体与错误信息中的 Bearer/API key/长令牌会被脱敏）。
>
> **error_kind**：`timeout`(我们设的超时)、`rate_limit`(429 限速，读 Retry-After / x-ratelimit-reset)、`quota_exhausted`(402，或 429/403/400 且错误码/信息指向额度、账单、余额)、`overloaded`(529/503 或 overloaded_error)、`server_error`(其余 5xx)、`network`(ECONNREFUSED/ENOTFOUND/ECONNRESET/socket hang up/fetch failed)、`auth`(401，或非额度的 403)、`context_too_long`(400 且 context_length_exceeded / prompt is too long 等)、`bad_request`(其余 4xx)、`empty_reply` / `unparseable`(调用成功但回复为空/不是期望的 JSON，仅调用方能判断时)、`unknown`(保留 `error_class` 与 `error_message`)。

**记录字段**

| 字段 | 说明 |
|---|---|
| `id` | `llmc_…` |
| `instance_id` | 所属实例 |
| `created_at_ms` / `finished_at_ms` / `latency_ms` | 调用起止与耗时 |
| `stage` / `trace_name` | 调用的 taskId（如 `l1-extraction`、`persona-generation`、`persona-scope-check`）与 Langfuse trace 名 |
| `model` | 模型名 |
| `team_id` / `agent_id` / `user_id` / `session_id` / `project_hash` | 归属（调用方带了才有） |
| `generation_id` | 与 L3 生成日志的 `generation_id` 相同（judge 调用） |
| `outcome` | `ok` / `error` |
| `timeout_ms` / `prompt_chars` | 该次调用的超时与 prompt 字符数 |
| `error_kind` / `error_class` / `http_status` | 错误类型、错误类名、HTTP 状态（无响应为 0） |
| `provider_error_type` / `provider_error_code` | 供应商响应体里的 type / code |
| `retry_after_ms` | 供应商要求的等待（0 为没给） |
| `sdk_attempts` | AI SDK 内部尝试次数（0 为未知） |
| `error_message` / `response_excerpt` | 脱敏、限长后的错误信息与响应体片段 |
| `verdict` | 调用方的结论 JSON（judge：`{outcome, leaks, persona_sha256, persona_chars, scene_index_count}`） |
| `reply` / `reply_truncated` | 记录成功调用与不可用回复时保存的原始回复（≤16 KiB；tcvdb ≤8 KiB） |

> Langfuse：AI SDK 内部创建 span，Core 拿不到 trace id，因此记录 `trace_name`，judge 调用的 trace 带 `team:`、`agent:`、`scope:user-global`/`project:` 标签，可按名称+时间+标签跳转。

### POST /v3/llm-call/list

按 `created_at_ms` 倒序，游标分页，**按 `x-tdai-service-id` 限定实例**（默认近 7 天；只给 `generation_id` 时默认近 90 天）。

**请求体**（均可选）：`stage`、`outcome`(`ok`|`error`)、`error_kind`、`team_id`、`agent_id`、`generation_id`、`start_time`、`end_time`（ISO 8601，范围 ≤90 天）、`limit`(默认50/上限200)、`cursor`(≤512)。

**响应** `data`：`{ items, next_cursor? }`，item 为上表记录。

**错误**：`400`(参数非法 / `INVALID_LLM_CALL_CURSOR`)、`503`(store 不支持)。

### POST /v3/llm-call/stats

聚合统计，用于周期性复盘哪些错误最常出现。

**请求体**：`group_by`(`error_kind`(默认)|`http_status`|`provider_error_code`|`stage`|`model`|`day`|`outcome`)；可选 `stage`、`team_id`、`agent_id`、`start_time`、`end_time`（默认近 7 天，范围 ≤90 天）。

**响应** `data`：`{ group_by, start_time, end_time, total, groups: [{ key, count, first_seen_ms, last_seen_ms, example_id }] }`，按 `count` 降序；没有该值的记录归入 `key="none"`（如成功调用没有 error_kind）。`day` 按 UTC 日期。`example_id` 是该组最新一条记录的 id，可用 list 接口按 `generation_id` 或时间窗取回详情。tcvdb 后端最多读 20000 条再在内存分组。

**错误**：`400`、`503`。

### 保留调用的输入与回答（`model-calls.db`）

> 与 `llm_calls` 分开，默认关闭。`memory.llmCallLog.keepTextStages` 列出的环节，在调用返回非空文本后，把脱敏后的 system、user 文本与回答写入记忆库旁的 `model-calls.db`（仅 SQLite），供换模型后用同一输入做测试。上面“不会存 prompt 原文”指的是 `llm_calls`。
> 没有读取接口。`/conversation/delete`（带 session id）、`/v3/meta/team/delete`、`/v3/meta/user/delete` 会同时删除相关记录；记录删不掉时请求失败，团队或用户不会被移除。磁盘剩余低于 20 GB 时停止记录，`/health` 的 `services.modelCalls` 为 `off` | `on` | `stopped_low_disk`。
> 可接受的环节名、记录内容与限制见 [README 的 Kept model calls](README.md#kept-model-calls)。

### persona 作用域 judge 与 L3 生成日志

> user-global persona 写入前由 LLM judge 检查是否含项目专属内容。**每次检查只调用 judge 一次**，调用经 LLM-Call 日志记录（成功与失败都写）。
> judge 失败（任何 `error_kind`，含超时/回复不可用）：恢复上一版 persona 原字节（原本没有则删除未检查的文件），**不写 rejected 标记，不设重试标志，不重试**；pending 记忆计数清零，由常规阈值触发下一次。只有 judge 或结构检查真的报出 leaks（并在重生成一次后仍有）才写 rejected 标记。
> L3 生成日志（`/v3/memory-generation-log/*`）新增可选字段 `scope_check`：`{ result: "passed"|"rejected"|"judge_failed", reason?, error_kind?, leaks?, judge_attempts, judge_record_ids }`；`judge_record_ids` 是 `llm_calls` 的记录 id；`judge_failed` 的日志 `status="failed"`、`error_code="SCOPE_JUDGE_FAILED"`。

### POST /v3/persona/regenerate

手动对一个 agent 立即跑一次 L3（不等 50 条记忆阈值）。流程：先把当前 persona 文件复制到同一存储内的带时间戳备份（与最新一份字节相同则不新建，只保留最新 20 份），再跳过 trigger/JEV 门禁，按**全部 scene** 整篇重写（含 judge 检查）。

**请求体**：`team_id`、`agent_id`（必填）；`reason`（必填，≤200）；`user_id?`；`project_hash?`（16 位小写 hex；给出则只重写该项目文档，否则只重写 user-global persona）；`timeout_ms?`（默认300000，范围1000–900000，仅是调用方等待上限，超时后任务继续运行）。

**备份**：user-global 复制到 `.backup/persona-manual/persona-<UTC时间戳>.md`（相对该 agent 的 profile 存储）；项目文档在项目视图内同一相对路径（实际 key 为 `.backup/projects/<hash>/persona-manual/…`，原文件为 `project_personas/<hash>.md`）。该目录不被自动备份轮转清理，也不参与 profile 同步。备份失败则整次不执行。

**并发**：与调度器的该 agent L2/L3 任务共用锁 `pipeline:{<instance>:<team>:<agent>}`；同 agent 已有手动或调度任务在跑时返回 `409`。

**响应** `data`：

| 字段 | 说明 |
|---|---|
| `status` | `completed`；等待超时则为 `running`（此时只有 `generation_id`、`backup_key`、`lookup`、`elapsed_ms`，用 `lookup` 指向的 list 接口按 `generation_id` 查 judge 调用） |
| `scope` / `project_hash` | 目标文档 |
| `generation_id` | 本次运行 ID，judge 调用记录与 L3 生成日志共用 |
| `backup_key` | 备份 key；原本没有 persona 时为 `null` |
| `outcome` | `pass`(通过，已写 accepted 标记) / `leaks`(重生成一次后仍有泄漏，已写 rejected 标记) / `technical_failure`(judge 没有结论，**已恢复上一版 persona**) / `generated`(项目文档，无作用域检查) / `unchanged` / `skipped`(见 `skipped_reason`) / `failed`(见 `error_message`) |
| `leaks` | `outcome=leaks` 时的泄漏片段 |
| `persona_kept` | `technical_failure` / `skipped` / `unchanged` 时为 `true`；`failed` 时为 `false` 仅表示未知 |
| `scope_check` | `{ result, reason?, error_kind?, leaks?, judge_attempts, judge_record_ids }` |
| `judge_record_ids` | 本次 judge 调用在 `llm_calls` 中的记录 id |

**错误**：`400`、`409`(PERSONA_REGENERATION_BUSY)、`429`(额度用尽)、`503`(锁后端或 L3 运行器不可用)。

---

## 3.6B Session-History (4)

What one session gave to memory. For the Panel. Both routes use `POST` and need `team_id`. Only the SQLite store serves them; another store answers `501`. A step that ran before this version has no record.

### POST /v3/session-history/list

Sessions of the team, newest `last_ts` first. The list never has the session `default`.

**Body:** `team_id`, `user_id?`, `session_id_contains?` (part of a session id; `%` and `_` are plain characters), `time_start?`, `time_end?` (ISO 8601), `limit?` (default 20, maximum 100), `offset?`.

**`data`:** `{ sessions: [{ session_id, user_id, agent_id, first_user_message, first_ts, last_ts, message_count, l1_count, has_failed_run, task_count? }] }`.

`task_count` is the number of tasks that were split out of the session for this team. It is there only while `memory.skillSuggestions.enabled` is on, and it is left out when it cannot be counted.

The list covers the whole history. The next page starts at `offset` plus the number of rows received. A page with fewer rows than `limit` means that no older session exists. A session that gets a new message between two pages moves the rows, so one row can come twice. With a time range, `first_user_message`, `first_ts`, `last_ts` and `message_count` cover the messages in the range only.

### POST /v3/session-history/get

**Body:** `team_id`, `user_id`, `agent_id`, `session_id`.

**`data`:**

| Field | Content |
|---|---|
| `l1_records` | The L1 memories of the session, as in `atomic/query`, plus `source_positions`: the 1-based places of the source messages in the ascending order of `conversation/query`. A source message that the session no longer has is left out |
| `l1_runs` | L1 generation logs. Each decision also has `source_positions`, by the same rule, so a memory that was skipped, not stored or replaced has its place too |
| `l2_runs` | L2 generation logs that read memories of this session, plus `session_count` (sessions that the run read; one session id of two users counts as two) and `documents` (`record_id`, `filename`, `content`) for the topics that the run changed |
| `l3_run` | The first L3 log of the team and agent after an L2 run of this session, with the profile in `documents`; `null` when there is none |
| `recording_since` | Time of the oldest recorded run of the team; `null` when the team has none |
| `skill_suggestions` | Only while `memory.skillSuggestions.enabled` is on. See below |
| `skill_suggestions_error` | `read_failed` when the tasks could not be read; the other fields are still there |

A document that no longer exists has `record_id` only. L0 messages come from `conversation/query`.

`skill_suggestions` holds what the search for repeated tasks stored for this session and team:

| Field | Content |
|---|---|
| `started_at` | When skill suggestions were first turned on |
| `tools` | The recorder tools of the captured turns of this session and team; empty when there is no such turn |
| `run` | `status` (`waiting`, `running`, `done`, `failed`, `skipped`), `reason`, `provider?` and `covered` (the tasks come from all turns of the session; false while the session has turns that are not split yet). `null` when no run is due or was made |
| `tasks` | `task_id`, `label`, `work_kind`, `status` (`done`; `ongoing`; `abandoned`: not finished, and no new line for 3 days), `model_calls`, `summary`, `items` (first and last captured item of each run of the task, from 1), `steps` and `group` |
| `tasks[].steps` | `step` (1 split, 2 size, 3 summary, 4 similar tasks, 5 check of the pairs, 6 group, 7 skill), `status` (`passed`, `stopped`, `waiting`, `failed`), `reason`, `provider?`, `at`, `model`, `prompt_version`, and `scores`, `probabilities`, `guide`, `fit` or `skill` where the step has them |
| `tasks[].group` | The group as it is now: `sessions`, `title`, `reason`, `skill`, `skill_state` (`checked`, `not_checked`), `skill_reason`, `skill_by_name`. `null` when the task is in no group |

### Skill loads

Which skills the captured sessions loaded. A load is a fact, not a use: these routes give no use count and no score. Loads are recorded while `memory.skillLoads.enabled` is on (default off). A turn that ended at or after the time the setting was first on gets its loads, also in an older session. A turn that ended before that time gets none.

Both routes need `user_key`, and the read rule is applied to that user. A wrong key is `401`, a caller without the right is `403`, and a gateway without device capture is `503`.

#### POST /v3/session-history/skill-loads/session

The loads of one session, oldest first. For a team admin, the team owner or a system admin.

**Body:** `user_key`, `team_id`, `user_id` (owner of the session), `session_id`.

**`data`:** `{ loads, recording_since, no_record_before?, not_recorded }`. `recording_since` is when the setting was first on, or `null`. `no_record_before` is that time again, and is there only when the session has turns of the team that ended before it: those turns have no record. `not_recorded` names what is not seen: `claude_subagent_loads`, and, while `CAPTURE_SESSIONS_FILE` is off, `loads_while_capture_sessions_file_off`. Both routes return this list. The loads are stored in `sessions.db`.

#### POST /v3/session-history/skill-loads/skill

The loads of one skill in one team, oldest first. The caller is an active member of the team.

**Body:** `user_key`, `team_id`, `skill`, and optional `since` (an ISO time: `score` counts the loads from this time on; `loads`, `total` and `flagged` do not change). `skill` is one of:

| `kind` | Fields |
|---|---|
| `core` | `skill_id` |
| `team_plugin` | `item_id`, `path` (of the `SKILL.md` in the plugin) |
| `local` | `user_id` (owner), `machine_id`, `harness`, `root_kind`, `relative_path` |

**`data`:** `{ skill, loads, total, flagged, score, not_recorded }`. `flagged` is the number of loads with `edited`, out of `total`. A team admin gets all loads of the team. A member gets their own loads; for a team skill (a Core skill with visibility `team`, or a team plugin skill) `total` and `flagged` count all users. A private Core skill is for its owner and the team admins. A local skill is for its owner and the team admins. The loads of a personal skill folder that feeds a synced copy are under the `core` key of that copy (see `skill` below), so its `local` key gives none of them. The `core` key of a synced copy gives the loads of all folders of its owner that feed it now, also when a folder name differs from the name of the copy.

#### A load

| Field | Content |
|---|---|
| `skill` | The `kind` and fields above, or `{ "kind": "unknown" }` when no stored skill matches. Only stored skills of the same folder name are compared (for a synced copy loaded from its folder, the folder can have any name), for a team plugin its file `skills/<folder>/SKILL.md`. A stored version with the loaded text (Core or team plugin) decides before the path of a local skill. When two stored skills hold the text, for example a Core skill and a team plugin skill, the load is unknown. A load of a local folder that feeds a synced copy in the asked team, owned by the user of the turn, is `{ "kind": "core", "skill_id" }` of that copy, so all folders that feed one copy are one skill. A shared copy of a marketplace skill, a removed copy, the copy of another user and a folder without a copy stay `local` |
| `version` | Core skill version or team catalog version whose text is the loaded text, `"unknown"` when more than one version has it. For a local skill and for a synced copy loaded from its folder (never the version number of the copy): the SHA-256 of a complete Codex or Antigravity read, also when the inventory lists another hash, or of a complete Claude read when the inventory lists the same hash. Else, for a Claude body or a complete Claude read: the SHA-256 of the file of the version with the loaded text in that synced copy. `"unknown"` when there is no such version, when the fitting versions have different files, or for a Claude body when the copy has more versions than one read gives (1,000) |
| `name`, `path` | The skill folder and the `SKILL.md` path as the tool saw it. When the path of a shell read gives no folder name, `name` is the `name` in the front matter of the printed text, and a read without a name is not stored. `path` is `null` for `skill_call` |
| `how` | `body` (the skill text in a Claude request), `skill_call` (a Claude `Skill` call with no text), `read` (a `Read`, a file view, or a shell command of Codex or Claude `Bash` that prints `SKILL.md`). A shell or view read has a hash only when its text starts with the `---` line. A Claude `Bash` command is no load when it prints at most 60 lines of the file by its own count (`head`, `tail`, `sed -n 'A,Bp'`; several prints of one file add up), or when it reads the file by a relative path that starts with `skills/` |
| `partial` | Only a part of the file was read |
| `edited` | The same turn also wrote this file |
| `session_id`, `device_id`, `stream_id`, `turn_id`, `item_key` | The load's place. `item_key` is the timeline item of the call or of the request; a call that reads two skills adds `#2` to the second |
| `call_id` | The tool call, or `null` |
| `user_id`, `project`, `harness`, `ts` | From the turn: its user, `{ key, name }` or `null`, `claude`, `codex` or `agy`; and the time |
| `message_id` | The id of the first message of the turn, or `null` when that message is not stored |
| `judgement` | Only on the first load of a use (one skill in one task), of a team whose sessions are judged. See below |

#### The judgement of a use

One model call for each use answers two questions: did the task get done (`goal`), and did the agent follow the skill (`follow`). A repeated load of the same skill in the same task has no `judgement`. A member gets it on their own loads only.

| Field | Content |
|---|---|
| `status` | `waiting` (not judged yet), `judged`, or `stopped` (3 failed tries; asked again after a change of the source, model or level) |
| `reason` | A fixed code or `null`. On a `judged` use it says why an answer is `unknown`: `no_skill_text`, `other_load_no_text` (the text of another load of the task is gone), `no_load_line`, `no_evidence`. On a `waiting` or `stopped` use it is the last fault, for example `task_changed`, `langfuse_unreachable`, `quota_exhausted`, `timeout` |
| `task_label` | The label of the task |
| `goal` | `yes`, `no`, `unknown`, or `null` while there is no answer |
| `follow` | `full`, `broken`, `not_used`, `unknown`, or `null` |
| `note` | What happened, in the words of the model, masked |
| `problem` | `null`, or `{ step: { id, line }, text }` when a step was broken |
| `correction` | The item key of a message of the user that corrects the agent, or `null` |
| `evidence` | `[{ item_key, message_id }]` |
| `source_name` | The name of the model source, as it was at the time of the judgement: a renamed or deleted source keeps its old name here. `null` while `waiting`, and when no name is stored |
| `model`, `thinking`, `prompt_version`, `judged_at` | Who judged, and when; `null` while `waiting` |

#### The score of a skill

`score` counts the judged uses that the caller may count (the same loads as `total`), without loads with `edited`. It has `full`, `broken`, `not_used`, `follow_unknown`, `goal_yes`, `goal_no`, `goal_unknown`; `score` = `full` / (`full` + `broken` + `not_used`) x 100, or `null` below 5 of these; `goal_share` = `goal_yes` / (`goal_yes` + `goal_no`), or `null` without one; and `models`, the names of the models that gave these judgements, each once, sorted. `versions` holds the same counts for each version that is known, with `version`; a use of an unknown version counts for the skill only. `weeks` holds the same counts for each of the last five weeks, oldest first, with `from` and `to`.

## 3.7 Meta 元数据（57）

> 元数据面 `/v3/meta/*`，鉴权 `Bearer + x-tdai-service-id + x-tdai-user-key`（`auth/verify` 免 user-key）。
> 失败 message 格式 `"{error_code}: {detail}"`，HTTP 状态由 mapErrorCode 映射（见 §4.2）。
> 所有 list 接口出参统一 `{ items, total, limit, offset }`。

**Who may read a team (permissions).** A team, its agents, its tasks and what belongs to them may be read by a system admin, an active member of the team, or the owner in the team record. A read by anyone else gets the same answer as an unknown id:

| Route | Answer to a caller who may not read the team |
|---|---|
| `team/get`, `agent/get`, `task/get` | 404 `team_not_found` / `agent_not_found` / `task_not_found` |
| `agent/list`, `task/list` with `team_id` | empty page |
| `agent/list`, `task/list` without `team_id` | only the rows of teams that the caller may read; `total` counts those rows |
| `task-agent/list` | empty page |
| `agent-fixed-asset/list`, `agent-fixed-asset/list-with-detail` | 404 `agent_not_found` |
| `agent-fixed-asset/summary-by-agents` | the agent id stays in the answer, with zero counts |

**A request about one person.** `team/list`, `asset/list-accessible`, `acl/check`, and `agent/list` or `task/list` without `team_id` answer only for the caller: the `user_id` or `user_key` in the body (for the lists, `owner_user_id`/`owner_user_key` or `creator_user_id`/`creator_user_key`) must resolve to the caller, else 403 `permission_denied`. A system admin may name any user. With `team_id`, a reader of the team may filter by any owner or creator.

**Behaviour changes** for clients of earlier versions:

- `agent-fixed-asset/list` answers 404 `agent_not_found` for an unknown agent. It answered an empty page before. A client that reads this list and then writes the whole set with `agent-fixed-asset/set` must stop on the 404.
- A request that names another person's user id or user key is refused with 403 `permission_denied` on the routes above.
- The routes that change, archive or delete an agent or a task, `agent-fixed-asset/set` and the task-agent routes answer 404 to a caller who may not read the team. `task/update` answered 403 to such a caller before. A team admin may now manage what a person who is no active member made (see 3.7.5 and 3.7.6).
- The asset and ACL routes now apply the same rule to the owner of an asset, and `asset/create` refuses `chat_memory-` and `skl-` ids from a person (see 3.7.9).

### 3.7.1 User（5）

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `POST /user/create` | system_admin | 建普通用户，返回 `{ user_id, user_type, created_at, default_user_key }` |
| `POST /user/create-with-key` | system_admin | 姊妹接口，可显式指定 user_key |
| `POST /user/get` | 本人/admin | 按 user_id 或 user_key 查 |
| `POST /user/delete` | admin | 批量删除 |
| `POST /user/list` | admin | 分页列表 |

**create 请求体**：`username`、`user_id?`（可指定确定性 ID）。
**create-with-key 请求体**：`username`、`user_key`。
**get 请求体**：`user_id` 或 `user_key`（二选一）。
**list 请求体**：`team_id?`、`user_ids?`(≤100)、`username?` + 分页。

**UserPublic 响应**：`{ user_id, user_type: "normal"\|"system_admin", username, created_at }`。

**示例**（create）

```json
// 请求
{ "username": "zhangsan" }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": { "user_id": "usr_1", "user_type": "normal", "created_at": "2026-08-20T00:00:00Z", "default_user_key": "tk_xxx" }
}
```

### 3.7.2 User-Key（6）

| 接口 | 说明 |
|---|---|
| `POST /user-key/create` | 建 key，`user_id` 缺省取当前 caller |
| `POST /user-key/list` | 分页列表 |
| `POST /user-key/get` | 按 key_id 查（脱敏） |
| `POST /user-key/revoke` | 吊销 |
| `POST /user-key/update` | 更新 name/expires_at |
| `POST /user-key/reveal` | 本人、system_admin 或 team admin：返回该用户最新且仍有效（未吊销、未过期）的完整非设备 key |

**reveal**：请求 `{ user_id }`，响应 `{ key_id, key_value }`。用户没有可给出的有效 key 时返回 `user_key_not_found`（404）。key 的选择不看 `is_default`，取 `created_at` 最新的有效 key。list/get 仍只返回脱敏结果。

- 调用者是本人：返回自己的 key。
- 调用者是 system_admin：返回任意用户的 key，另一个 system_admin 除外。
- 调用者是某个 `active` team 的有效 `admin`（仅作为 `owner_user_id` 不算）：返回该 team 有效成员的 key，但不包括 system_admin 和内部账号（`user_id` 不是 Core 生成的 `usr-` 加 10 个 `a-z`/`0-9` 字符的形式）。
- 其他情况一律返回同一个 `permission_denied`，目标用户不存在时也一样。

从不给出设备 key（`metadata_json.kind` = `device`）：它属于一台电脑，不能用于 key 登录。

**create 请求体**：`user_id?`、`name?`(≤128)、`expires_at?`。

**UserKeyPublic 响应**：`{ key_id, user_id, key_prefix, name?, status: "active"\|"revoked", is_default, last_used_at?, expires_at?, created_at, revoked_at? }`。create 额外返回 `key_value`（仅此一次完整 key）。

### 3.7.3 Team（5）

| 接口 | 说明 |
|---|---|
| `POST /team/create` | 建 team |
| `POST /team/get` | 按 team_id 查 |
| `POST /team/update` | 更新（owner 不可改） |
| `POST /team/delete` | 批量删除 |
| `POST /team/list` | 按 user 列出其所属 team |

**create 请求体**：`name`、`owner_user_id`、`description?`、`status?`(active/archived)、`metadata_json?`。
**create 调用方**：仅 System Admin；其他用户（含团队 admin）返回 403 `permission_denied`。`owner_user_id` 必须等于调用方自己。
**update 请求体**：`team_id`、`name?`、`description?`、`status?`、`metadata_json?`（owner 传入被 strip）。
**list 请求体**：`user_id`/`user_key`(二选一) + `name?` + 分页。

**TeamEntity 响应**：`{ team_id, name, description?, owner_user_id, status, created_at, updated_at, metadata_json }`。

### 3.7.4 Team-Member（5）

| 接口 | 说明 |
|---|---|
| `POST /team-member/add` | 加成员 |
| `POST /team-member/remove` | 移除成员 |
| `POST /team-member/update-role` | 改成员角色（admin / member / service） |
| `POST /team-member/list` | 成员列表（active 成员或 System Admin） |
| `POST /team-member/get` | 单查成员（active 成员或 System Admin） |

**add 请求体**：`team_id`、`user_id`、`role?`(admin/member/reviewer/service)、`status?`。
**update-role 请求体**：`team_id`、`user_id`、`role`（`admin`、`member` 或 `service`；`service` 成员的 Device 只在账号用尽前使用共享账号，从不刷新登录，也不能添加账号）。调用者须是团队的 active admin 或 System Admin（System Admin 不必是成员）。成功返回该 TeamMember。`403 permission_denied`：团队创建者（"cannot change team owner role"）、调用者自己（"cannot change your own role"）、调用者无权；`404 member_not_found`：目标不是该团队的 active 成员；未知 `role` 返回 `400`。
**list 请求体**：`team_id` + 分页。

**TeamMemberView 响应**：`{ id, team_id, user_id, role, joined_at, status, username }`（username 为 JOIN 所得）。

### 3.7.5 Agent（6）

| 接口 | 说明 |
|---|---|
| `POST /agent/create` | 建 agent |
| `POST /agent/get` | 按 agent_id 查 |
| `POST /agent/update` | 更新（owner 不可改） |
| `POST /agent/delete` | 批量删除 |
| `POST /agent/list` | 按 team 或 owner 列表 |
| `POST /agent/archive` | 归档 |

**create 请求体**：`team_id`、`owner_user_id`、`name`、`description?`、`prompt?`、`visibility?`、`status?`、`metadata_json?`。
**list 请求体**：`team_id`/`owner_user_id`/`owner_user_key`(至少一) + `status?`、`name?` + 分页。

**权限（Permissions）**：`agent/update`, `agent/delete` and `agent/archive` are for the owner of the agent. A team admin may also do them when the owner is no active member of the team. `agent-fixed-asset/set` is for the owner and for any active team admin. A caller who may not read the team gets 404 `agent_not_found`; this includes an owner who left the team. Every other caller gets 403 `permission_denied`. A batch delete with one refused id deletes nothing.

**AgentEntity 响应**：`{ agent_id, team_id, owner_user_id, name, description?, prompt?, visibility, status, created_at, updated_at, metadata_json }`。

**示例**（create）

```json
// 请求
{ "team_id": "t_1", "owner_user_id": "u_1", "name": "发版助手" }

// 响应
{
  "code": 0,
  "message": "ok",
  "request_id": "abc-123",
  "data": { "agent_id": "agt_1", "team_id": "t_1", "name": "发版助手", "status": "active" }
}
```

### 3.7.6 Task（6）

| 接口 | 说明 |
|---|---|
| `POST /task/create` | 建 task（可带 linked_agents） |
| `POST /task/get` | 按 task_id 查 |
| `POST /task/update` | 更新 |
| `POST /task/delete` | 批量删除 |
| `POST /task/list` | 按 team 或 creator 列表 |
| `POST /task/archive` | 归档 |
| `POST /task/upsert` | Create or refresh a Plane task by its work item id (see 3.7.6a) |

**权限（Permissions）**：`task/update` is open to every active member of the task's team. `task/delete`, `task/archive`, `task-agent/link`, `task-agent/unlink` and setting `status: "completed"` through `task/update` are for the creator of the task. A team admin may also do them when the creator is no active member of the team. A caller who may not read the team gets 404 `task_not_found`; this includes a creator who left the team. Every other caller gets 403 `permission_denied`. A batch delete with one refused id deletes nothing. `task-agent/unlink` checks the right on the task first. Then an unknown agent and an agent of a team that the caller may not read get the same 404 `agent_not_found`.

**create 请求体**：`team_id`、`creator_user_id`、`title`、`description?`、`source_type?`(manual/tapd/github/other)、`source_url?`、`status?`(running/completed)、`auto_assign_floating_assets?`、`risk_level?`、`metadata_json?`、`linked_agents?`(`[{ agent_id, role_in_task? }]`)。

**TaskEntity 响应**：`{ task_id, team_id, creator_user_id, title, description?, source_type, source_url?, source_key?, status, auto_assign_floating_assets, risk_level?, created_at, updated_at, metadata_json }`。`source_key` is the code of the task in its source system (for a Plane task, `NT-42`). It is `null` when the task has none. `task/create` and `task/update` accept an optional `source_key` (1 to 64 characters). `task/create` does not accept `task_id`, and it refuses `source_type: "plane"`.

### 3.7.6a Plane tasks, workspace mapping and session webhook

A Plane work item is an Agent-Memory task. Its `task_id` is the Plane work item UUID, `source_type` is `"plane"`, and the code goes in `source_key`. `task/update` refuses (400 `plane_task_identity_readonly`) any change of `source_type` to or from `"plane"` and any change of the `source_key` of a Plane task. Title, description, status and the other fields stay editable by every active member.

**`POST /task/upsert`** body: `{ task_id, plane_host, workspace_slug, source_type: "plane", source_key, source_url?, title }`. The team comes from the Plane workspace mapping saved by `webhook/register`; the caller must be an active member of that team. A new `task_id` creates the task (creator = caller, status `running`). An existing `task_id` of the same team changes only `source_key`, `title`, `source_url` (a missing `source_url` becomes `null`). The write is one atomic step: it checks again that the mapping and the membership still hold.

`plane_host` is the web origin with scheme, no path, no trailing slash (`https://plane.example.com`), compared exactly. Any other form returns 400.

| Error | HTTP | Cause |
|---|---|---|
| `plane_workspace_not_mapped` | 409 | No webhook is registered for `plane_host` and `workspace_slug` |
| `task_team_mismatch` | 409 | The `task_id` belongs to a task of another team. Nothing is written |
| `task_source_mismatch` | 409 | The `task_id` belongs to a task that is not a Plane task. Nothing is written |
| `team_mapped_to_other_workspace` | 409 | `webhook/register`: the team already has another workspace |
| `webhook_needs_transactions` | 409 | `webhook/register`: the store cannot commit a session write and its outbox row together (MongoDB without transactions) |
| `plane_task_identity_readonly` | 400 | `task/update` changes the source type or the code of a Plane task |

**Sessions.** One Paseo pane is one session, bound to one task. Both routes use the caller's own session only.

| Route | Body | Rule |
|---|---|---|
| `POST /session/bind` | `{ session_id, task_id }` | `session_id` is the Paseo agent id. The caller must be an active member of the task's team (any member, not only the creator). A new session starts `active`, with `started_at` = now and `turns` = 0. Binding again by the same user moves the session to the other task (and team). Another user's session returns 403 |
| `POST /session/update` | `{ session_id, state?, harness?, repo?, turns?, started_at?, ended_at? }` | At least one field besides `session_id`. Only the user of the session, still an active member of its team, may call. Unknown session: 404 `session_not_found` |

`state` is `active`, `idle` or `completed`. Any state may follow any other, so `completed` then `active` (unarchive) is valid; send `ended_at: null` with it to clear the end time. `harness` and `repo` have 1 to 200 characters, `turns` is an integer of 0 or more, `started_at` and `ended_at` are ISO 8601 date-times (`ended_at` may be `null`). The reply is the session record: `{ session_id, team_id, task_id, user_id, state, harness, repo, turns, started_at, ended_at, created_at, updated_at }`. `updated_at` increases strictly on every write of a session, also for two writes in the same millisecond.

Deleting a task or a team deletes its sessions. Deleting a user keeps the sessions of that user as history.

**`POST /webhook/register`** (System Admin only): `{ team_id, url, secret, plane_host, workspace_slug, rotate_secret? }`. `url` is an `http` or `https` URL; `secret` has 16 to 256 characters. One workspace maps to one team, and one team to one workspace. Reply: `{ webhook_id, team_id, plane_host, workspace_slug, url, secret_changed, created_at, updated_at }`; the secret is never returned. When the workspace is already registered, the same row and `webhook_id` are kept: for the same team the stored secret stays (`secret_changed: false`) unless `rotate_secret` is `true`; for another team the team, URL and secret are replaced.

**`POST /webhook/delete`** (System Admin only): `{ webhook_id }` returns `{ ok: true }`. It also ends the workspace mapping. An unknown id returns 404 `webhook_not_found`.

**Session webhook delivery.** Every session change (`session/bind`, `session/update`) of a team with a webhook is put into an outbox in the same transaction as the session write, and a worker in Core sends it to the webhook URL. A webhook gets only the changes made after its registration. A session of a task that has no `source_key` is sent with `task_key: null`. Store requirement: the session write and the outbox row must commit together, so MongoDB needs transactions (`webhook/register` is refused without them).

- Request: `POST <url>` with `content-type: application/json` and the header `X-AM-Signature: sha256=<hex>`. `<hex>` is the lowercase hex HMAC-SHA256 of the raw request body bytes, with the secret of the webhook as the key. The receiver must compute it over the raw bytes, before it parses the JSON.
- Body: `{ "event": "session.upserted", "event_id", "team_id", "session": { "session_id", "task_id", "task_key", "user": { "email", "name", "username", "vtc_user_id"? }, "harness", "repo", "state", "started_at", "ended_at", "turns", "updated_at", "purpose": "implement" } }`. `task_key` is the `source_key` of the task. `user.username` is the Agent-Memory username of the user. `user.vtc_user_id` is there only when the user signed in with VTC. `session.updated_at` increases with each change: a receiver must ignore an event whose `updated_at` is older than the row it holds. `event_id` is new with each snapshot; a receiver must ignore an `event_id` it already processed.
- Delivery is at least once and carries the newest state only. The outbox has one row per webhook and session; a new change replaces the row that waits. Core never starts a send of an older snapshot after a newer one. A request that timed out in Core and that the receiver still processed later is the one case Core cannot prevent: `updated_at` covers it.
- Answer 2xx: done. Answer 4xx other than 408 and 429: the receiver refused it, no retry, the row is kept as `dead` until the next change of that session. Any other answer, a redirect, a timeout or a network error: retry after 10 s, 30 s, 1 min, 5 min, 15 min, then every hour, up to 30 attempts (about one day), then the row is kept as `dead`. A redirect is a failure; the worker does not follow it. Timeout of one request: 10 s.
- The secret is never returned by any route and never written to a log. The request body of `webhook/register` is fully redacted in the API trace log.

### 3.7.7 Task-Agent（3）

| 接口 | 说明 |
|---|---|
| `POST /task-agent/link` | 关联 agent 到 task |
| `POST /task-agent/unlink` | 解除关联 |
| `POST /task-agent/list` | 列出 task 的 agents |

**link 请求体**：`task_id`、`agent_id`、`role_in_task?`。

**TaskAgentEntity 响应**：`{ id, task_id, agent_id, role_in_task?, status, created_at }`。

### 3.7.8 Participation-Log（2）

| 接口 | 说明 |
|---|---|
| `POST /participation-log/append` | 追加参与事件 |
| `POST /participation-log/list` | 列表（支持时间/实体过滤 + dedupe） |

**append 请求体**：`team_id`、`task_id`、`agent_id`、`user_id`（均必填）、`created_at?`、`source?`、`metadata_json?`。
**list 请求体**：`team_id` + `task_id?`、`agent_id?`、`user_id?`、`created_after?`、`created_before?`、`dedupe?` + 分页。

### 3.7.9 Asset（7）

| 接口 | 说明 |
|---|---|
| `POST /asset/create` | 登记资产（asset_id 由调用方提供） |
| `POST /asset/get` | 按 asset_id 查 |
| `POST /asset/update` | 更新 |
| `POST /asset/delete` | 批量删除 |
| `POST /asset/list` | 按 team 列表 |
| `POST /asset/list-accessible` | 按权限列出可访问资产 |
| `POST /asset/touch-usage` | 触碰使用（更新 last_used_at） |

`source_type` 为 `machine_sync` 的资产（同步副本）只由服务端写入：对它的 `asset/update`、`asset/delete`、`asset/touch-usage`、`acl/grant`、`acl/revoke`，以及用该 `source_type` 的 `asset/create`，一律返回 403；`agent-fixed-asset/set` 返回 409 `asset_not_bindable`。

**create 请求体**：`asset_id`、`team_id`、`asset_type`(skill/llm_wiki/code_graph/chat_memory)、`name`、`owner_user_id`、`source_type`、`description?`、`source_ref?`、`visibility?`、`status?`、`confidence?`、`expires_at?`、`content_ref?`、`metadata_json?`。
**list 请求体**：`team_id`、`asset_type?`、`status?`、`owner_user_id?`、`visibility?`、`owner_left?` + 分页。
**list-accessible 请求体**：`user_id`/`user_key`(二选一) + `team_id?`、`action?`、`asset_type?`、`agent_id?`、`visibility?`(单值或数组) + 分页。

**AssetEntity 响应**：`{ asset_id, team_id, asset_type, name, description?, owner_user_id, source_type, source_ref?, version, visibility, status, confidence?, expires_at?, last_used_at?, usage_count, content_ref?, created_at, updated_at, metadata_json }`。

**权限（Permissions）**. The owner of an asset has the rights of an owner only while they may read its team (see "Who may read a team"). When the owner is no active member of the team, an active team admin has these rights:

| `asset_type` | `asset/get`, `acl/check` and the lists on a `private` asset | `asset/update`, `asset/touch-usage`, `acl/grant`, `acl/revoke` | `asset/delete` |
|---|---|---|---|
| `llm_wiki`, `code_graph` | yes (`read`, `write`, `assign`, `share`) | yes | yes |
| `chat_memory` | no | no | yes |
| `skill` | no | no | no (the skill routes have their own rules) |

- For an active owner these five write routes stay with the owner. Any other caller who may read the team gets 403 `permission_denied`.
- A caller who may not read the team gets the answer of an unknown id: 404 `asset_not_found` (`acl_not_found` for `acl/revoke`), and `{ "allowed": false, "reason": "asset_not_available" }` from `acl/check`. `asset/delete` lists such an id in `deleted_ids`, as it does an unknown id, and does not delete it. A batch with one id that gets 403 deletes nothing.
- `acl/list` is for the owner and for any active team admin.
- `asset/delete` of a `chat_memory` removes the record, its bindings and its grants. It does not remove content. The service makes the record again when the agent is used.
- `asset/create`: an `asset_id` that starts with `chat_memory-` or `skl-` (the ids of skills) is for the service only. A caller who is not a system admin gets 403 `permission_denied`.
- `asset/list` with `owner_left: true` lists the assets of the team whose owner is no active member of it, for an active team admin and a system admin. Every other caller gets an empty page. The other filters and the paging apply to this list. Each row also holds `owner_display_name`, the `display_name` of the old owner, when that user has one; no login name and no email is given, and no other answer has this field. A `chat_memory` row holds only `asset_id`, `team_id`, `asset_type`, `name`, `owner_user_id` and `owner_display_name`; being in this list gives no right to read the memory.

### 3.7.10 Agent-Fixed-Asset（4）

| 接口 | 说明 |
|---|---|
| `POST /agent-fixed-asset/set` | 全量设置 agent 固定资产绑定 |
| `POST /agent-fixed-asset/list` | 分页列出绑定 |
| `POST /agent-fixed-asset/list-with-detail` | 带详情 + 可见性过滤 |
| `POST /agent-fixed-asset/summary-by-agents` | 多 agent 按类型聚合计数 |

**set 请求体**：`agent_id`、`bindings: [{ asset_id, asset_type, injection_mode?, priority?, created_by }]`。
A caller who is not the owner of the agent cannot add a `private` `chat_memory` whose owner is no active member of the team (`asset_not_bindable`). Bindings that the agent already has can be sent again.
**list-with-detail 请求体**：`agent_id`、`apply_visibility_filter?`、`touch_usage?` + 分页。
**summary-by-agents 请求体**：`agent_ids`(1–100 去重)、`asset_id?`。

**summary 响应**：`{ items: [{ agent_id, counts: { skill, code_graph, llm_wiki, chat_memory }, total }], total }`。

### 3.7.11 ACL（4）

| 接口 | 说明 |
|---|---|
| `POST /acl/grant` | 授权 |
| `POST /acl/revoke` | 撤销 |
| `POST /acl/list` | 按 asset 列 ACL |
| `POST /acl/check` | 权限校验 |

**grant 请求体**：`asset_id`、`subject_type`(user/team_role/agent)、`subject_id`、`permission`(read/write/delete/assign/share/use)、`effect?`(allow/deny)、`granted_by`/`granted_by_key`(二选一)。
`acl/grant` checks the right on the asset first, then the subject. For `subject_type: agent`, an unknown agent and an agent of a team that the caller may not read get the same 404 `agent_not_found`. For `subject_type: user`, only a caller who may change the asset gets 404 `user_not_found`.
**revoke 请求体**：`id`（**注意是 ACL 条目 `id`，非 `asset_id`**，`aclRevokeSchema`）。
**list 请求体**：`asset_id` + 分页。
**check 请求体**：`asset_id`、`action`、`user_id`/`user_key`(二选一)、`agent_id?`。

**AclEntity 响应**：`{ id, asset_id, subject_type, subject_id, permission, effect, granted_by, created_at, updated_at }`。

### 3.7.12 Auth（1）

### POST /v3/meta/auth/verify

校验 user_key，返回 caller 身份。**免 user-key**（本身就是验 key，在 `V3_NO_USER_KEY_ROUTES` 白名单，走 handler 而非鉴权中间件）。

**请求体**：`{ user_key: string }`（`authVerifySchema`，缺 user_key 走 Zod 校验 → `400`）。

**响应** `data`：`{ valid: boolean, user: UserPublic | null }`（**嵌套结构，非扁平**）。

- 合法 key：`{ valid: true, user: { user_id, user_type, username, created_at } }`
- 非法 key：`{ valid: false, user: null }`（**HTTP 仍 200，code=0，不返回 401**）

> ⚠️ 前端必须检查 `data.valid`，**不能按 401 分支处理非法 key**。`401 unauthorized: invalid_user_key` 是**其他 meta 接口**走鉴权中间件（`x-tdai-user-key` header 校验）时的行为，不是 `auth/verify` 自身的行为。

**示例**

```json
// 请求
{ "user_key": "tk_xxx" }

// 响应（合法）
{ "code": 0, "message": "ok", "request_id": "abc-123", "data": { "valid": true, "user": { "user_id": "usr_1", "user_type": "normal", "username": "zhangsan", "created_at": "2026-08-20T00:00:00Z" } } }

// 响应（非法 key，注意 code 仍为 0）
{ "code": 0, "message": "ok", "request_id": "abc-123", "data": { "valid": false, "user": null } }
```

### 3.7.13 Instance-Quota & Config（3）

| 接口 | 说明 |
|---|---|
| `POST /instance-quota/get` | 取实例配额限制 |
| `POST /config/user/get` | 取用户配置（需 owner） |
| `POST /config/user/set` | 设用户配置（需 owner） |

**config get 请求体**：`user_id`、`module`、`param_name?`。
**config set 请求体**：`user_id`、`module`、`params: Record<string, string>`。

---

## 3.8 Internal Meta（3）

> `/v3/internal/meta/*`，运维/控制面，仅 Bearer（不解析 user-key）。

### POST /v3/internal/meta/user/init-admin

初始化 system_admin 用户（首次引导）。

**请求体**：`username`、`user_key?`。

**响应** `data`：`{ user_id, user_key }`。

**错误**：`409`(already_initialized)。

### POST /v3/internal/meta/user/list-by-instance

按实例列出用户（支持 status/user_type 过滤）。

**请求体**：`instance_id?`、`status?`、`user_type?`(normal/system_admin)、`user_ids?`(≤100) + 分页。

**响应** `data`：`{ items, total, limit, offset }`。

### POST /v3/internal/meta/user/has-session

某 `user_id` 在闭区间 `[since, until]`（ISO datetime，对应 L0 的 `timestamp`，SQLite / MongoDB / TCVDB 都按这个字段过滤）内是否至少有一条 L0。读的是 `countL0Exact`：store 不存在、没有该方法、`isDegraded()`，或底层查询失败（库已关闭、网络错误）时返回 `503` `store_unavailable`。`countL0` 对旧调用方仍可在失败时返回 0，这条路由不会把那种 0 当成“没有会话”。

**请求体**：`user_id`、`since`、`until`。

**响应** `data`：`{ has_session: boolean }`。

### POST /v3/internal/meta/instance-upstream/list

InstanceUpstreamConfig v2 的 §6.D 接口：Proxy 拉该实例全量组配置（**api_key 明文**），响应同时触发 default 组 seed。

**请求体**：`instance_id?`。
 Every row has `team_id` (`""` for a group that is not a team pool).
**响应** `data`：`{ items: InstanceUpstreamConfig[] }`。

### POST /v3/meta/skill-judge/*

One setting for the whole instance: the model source and model that judge skill uses. System Admin only (`403 permission_denied`). There is no switch for it. Both calls answer with the same object:

| Field | Meaning |
|---|---|
| `configured` | `false` until a source was saved once. While it is `false`, `model` and `thinking` are the start values of the step (`claude-sonnet-5-6`, `medium`); after a save they are the saved ones |
| `source_group_id`, `source_name` | `""` and `null` while not configured; `source_name` is `null` when the source is gone |
| `model`, `thinking` | The saved model id (sent to the source unchanged) and level. `default` means that no level is sent |
| `problem` | Why the saved model cannot judge now, or `null`. First the setting: the first of `source_missing`, `source_off` and `model_missing` that holds. Else, while the judge has stopped its source, the word for the fault: `auth` (key refused), `quota` (no credit or quota), `rate_limit`, `unreachable` (time limit, network, server error or overload), `level_refused` (the source does not accept this level for this model), `not_found` (404). A stopped source changes this field only; the judge tests it again by itself and the word goes when it answers |
| `levels` | The levels of each API source that is on, by group id. The format is the first of `anthropic-messages`, `openai-chat`, `openai-responses` that the source has. Anthropic: `default, low, medium, high, xhigh, max`; OpenAI: `default, low, medium, high, xhigh` |

| Path | Body | Result |
|---|---|---|
| `get` | `{}` | The setting. No provider call |
| `update` | `source_group_id`, `model` (both required) | Makes one test call with a 45 s limit, then stores. Core takes the level of the step (`medium`) when the source has it, else it sends none. When the source refuses the level, one more call goes without it. The test call holds a fixed, invented input in the form of the step, and the setting is stored only when the answer has this form. A failed call stores nothing. A good save ends a stop of the source of this step at once |

A source is an API source of the Model Provider page; a subscription pool and a `custom_passthrough` group are not. A source that the judge uses can still be turned off or deleted. When the source no longer has the saved level, a call sends none. Errors: `404 SOURCE_NOT_FOUND`, `409 SOURCE_DISABLED`, `400 SOURCE_MODEL_NOT_FOUND` (not in the list, not selected or not available), `400 SKILL_JUDGE_REJECTED` (the test call failed; the text is only its kind, such as `auth`, `timeout`, `quota_exhausted` or `level_refused`, or `bad_form` when the answer does not have the form of the step).

### POST /v3/meta/skill-split/*

One setting for the whole instance: the model source and model with which the search for repeated tasks splits a session into tasks, summarises each task and names each group. System Admin only (`403 permission_denied`). There is no switch for it. The server model is not used in its place: while no source is saved, the search waits and calls no model. The paths, the fields of the answer, the test call and the errors are those of `skill-judge`, with these differences:

| | `skill-split` |
|---|---|
| Start values | `claude-haiku-5-5`, `medium` |
| Test call | Only the form of the split is tested; an answer that fails a check of a split is accepted |
| `problem` of a stopped source | `rate_limit`, `quota` (used-up quota or payment), `unreachable` (also while the model is paused), `auth`, `not_found` |

A change of source, model or level gives each failed session of the search new tries. A new key of the source is used by the next call.

### POST /v3/meta/skill-pair/*

One setting for the whole instance: the model with which the search for repeated tasks answers whether two tasks are the same kind of work, and checks each group of tasks. The choice is a model of a source, or JEV: `source_group_id` `jev` with `model` `JEV`. JEV takes its address, key and real model from the decision provider (`/v3/meta/instance-upstream/decision/*`). `jev` is a source of this setting only. System Admin only (`403 permission_denied`). There is no switch for it: while no choice is saved, the search calls no model for the question. The paths, the fields of the answer, the test call and the errors are those of `skill-judge`, with these differences:

| | `skill-pair` |
|---|---|
| Start values | `claude-haiku-5-5`, `medium`, no source |
| Test call, model of a source | An invented pair of tasks; the answer must have one of the four words `clearly yes`, `rather yes`, `rather no`, `clearly no` |
| Test call, JEV | The decision provider must exist, be on and have a key, else `400 DECISION_PROVIDER_NOT_CONFIGURED` and no call. Then one probe of the provider. A failed probe is `400 SKILL_JUDGE_REJECTED` with `auth` (401, 403), `quota_exhausted` (402) or `other` |
| `get` of JEV | `source_name` `JEV`, `model` `JEV`, `thinking` `default`. `problem`: `source_missing` (no decision provider), `auth` (off after a refused key), `source_off` (off or no key), else the word for the stop |
| `problem` of a stopped source | `rate_limit`, `quota`, `unreachable`, `auth`, `not_found`; with JEV also `limited` (a `429`) |

A model of a source answers in four words, which count as 0.8, 0.6, 0.4 and 0.1, and a group passes its check from 0.6. JEV answers with a number, and a group passes from 0.7. A pair that has an answer is not asked again after a change of the choice. A change gives each failed session of the search new tries.

### POST /v3/meta/skill-group/*

One setting for the whole instance: the model source and model that decide which problems of a skill are the same problem. For each judged use with a problem, of a team that is on, at most one call is made; the first problem of a skill needs none. System Admin only (`403 permission_denied`). There is no switch for it: while no source is saved, the problems wait and no model is called. The paths, the fields of the answer, the test call and the errors are those of `skill-judge`, with these differences:

| | `skill-group` |
|---|---|
| Start values | `claude-haiku-5-5`, `medium` |
| Test call | An invented problem and a list of one |

A problem that ended after 3 failed tries gets new tries when the source or the model changes. No route gives out the groups yet.

### POST /v3/meta/skill-author/*

One setting for the whole instance: the model source and model that write a suggestion for a skill. System Admin only (`403 permission_denied`). There is no switch for it: while no source is saved, the model is missing, so a save that switches a person on is refused and every skill step waits. Choose it directly after an upgrade. The paths, the fields of the answer, the test call and the errors are those of `skill-judge`, with these differences:

| | `skill-author` |
|---|---|
| Start values | `claude-opus-5-6`, `medium` |
| Test call | An invented skill of two steps and three bad uses |

**When a suggestion is made.** Only for a private synced copy of one person, from the judged uses of its owner on the present `SKILL.md`, while the owner is on in the team. It starts when 3 sessions had the same problem, or with one correction by the user; several ready problems go by their rate. There is no call while a suggestion of the skill waits. After a rejection, only uses judged after it count, and the next call needs 3 new sessions. A use that a call saw never counts again for the same text. The suggestion is a proposal with `source` `extracted` that waits for a person in `chat` and `code` mode; its `change_summary` is the kind of the problem. Approving a proposal of a synced copy is refused today.

### POST /v3/meta/subscription-pool/*

A Subscription Pool belongs to one team: one pool row (with `team_id`) per team and provider (`claude`, `codex`, `antigravity`), with its accounts. Every call except `settings/update` names the team (`team_id`, required). Rules:

- View (`status`, `account/oauth-start`): an active member of the team, or System Admin. `account/oauth-complete` has the same check; see "Only me" below.
- Manage (all other calls): an admin of the team, or System Admin.
- "Only me" account: `owner_user_id` is set. Any active member may add one. `account/oauth-complete` forces `only_me` when the caller is not an admin of the team and not System Admin. Only the owner and System Admin see or manage an owned account; a team admin or another member gets `404 account_not_found` for it, and `status` leaves it out. `status` returns the shared accounts and the caller's own accounts; System Admin gets every account. Each account row has `owner_user_id` (null for shared; the caller's id on its own account; for System Admin the id of the owner) and `owner_name` (the owner's username, only for System Admin, else null). `check-all` checks every account but counts only the accounts the caller sees. The internal list for the proxy leaves owned accounts out.
- A caller who fails the check for an account id or pool group id gets `404 account_not_found` / `404 POOL_NOT_FOUND`, the same answer as for an id that does not exist. A team call for a team the caller is not in gets `403 permission_denied`. A System Admin naming an unknown team gets `404 team_not_found`; a blank team gets `400 team_required`.
- Public responses never include `access_token` or `refresh_token`.
- Each account has its own `threshold_pct` (integer 50-100, else `400 INVALID_THRESHOLD`). The usage check, the reset-check timer and the Proxy use the value of the account.
- Each shared account has a User limit, `user_limit_pct` (integer 50-100, default 100). When the weekly usage of the account reaches it, only service members' Devices may still use the account (Device logins only; the Proxy does not read it). The view adds `user_usage_pct` (the weekly usage the limit is measured on: Claude `seven_day`, Codex `secondary_window`, Antigravity the highest Gemini window; `null` when none is known) and `user_limit_reached` (always `false` at a limit of 100). An "Only me" account shows `user_limit_pct: 100` and `user_limit_reached: false`.
- A service member (team role `service`) cannot add accounts: `account/oauth-start` and `account/oauth-complete` answer `403 permission_denied`.

| Path | Body | Check | Result |
|---|---|---|---|
| `status` | `team_id`, `provider?` | view | `{ team_id, default_threshold_pct, providers[] }`. Each provider: `enabled`, `group_id`, `clients` (agents of the pool row plus `source_agents`), `accounts` (each with `threshold_pct`, `user_limit_pct`, `user_usage_pct`, `user_limit_reached`), `summary`, `source`. A team without a pool row gets no accounts |
| `enable` | `team_id`, `provider` | manage | Create or switch on the team pool row with its fixed source name. Clients do not move |
| `disable` | `team_id`, `provider` | manage | Switch the team pool off. `409 SOURCE_IN_USE` (`detail.clients`) while a client uses it; clear the clients with `clients/update` first. `409 POOL_NOT_ENABLED` when it is off |
| `clients/update` | `team_id`, `provider`, `agents[]` | manage | Set the clients of the team pool. A single-source client goes to `agents`, a multi-source client to `source_agents`; the client keeps its place in its instance group. `409 SOURCE_DISABLED` when the pool is off and `agents` is not empty; `400 SOURCE_FORMAT_MISMATCH`; `400 INVALID_AGENTS` |
| `settings/update` | `threshold_pct` 50-100 | System Admin | Start value (config param `subscription_pool.threshold_pct`) for new accounts. It never changes an existing account |
| `account/oauth-start` | `team_id`, `provider` | view | `{ state, authorize_url, expires_at }`. The state is bound to the team and the caller |
| `account/oauth-complete` | `team_id`, `provider`, `state`, `code?` or `redirect_url?`, `display_name?`, `threshold_pct?`, `only_me?` | view, then `only_me` is forced for a caller who is not an admin or System Admin | Masked account plus `created`. A new account has `owner_user_id` = caller when `only_me` holds; a re-login keeps the owner. A re-login of a provider account that another user owns gives `404 account_not_found`; a member re-login of a shared account gives `403 permission_denied`. A state of another team or caller gives `400 INVALID_OAUTH_STATE`. A new account takes `threshold_pct` from the request, else the start value; a login of an existing account keeps its value. The first account creates the pool row switched off |
| `account/update` | `account_id`, `display_name?`, `enabled?`, `status?`, `threshold_pct?`, `user_limit_pct?`, `expected_version?` | manage, by account (owner or System Admin for an owned account) | Masked account. `user_limit_pct` is an integer 50-100 (else `400 invalid_user_limit`) and is refused on an owned account and for a caller who cannot manage the account (`403 permission_denied`); it is the weekly usage at which only service members may still use the account. A bound Device of another user is moved to an account under the limit, else to the Exhausted account that frees up first, else it keeps its account. |
| `account/delete` | `account_id` | manage, by account | `{ deleted }` |
| `account/check-usage` | `account_id` | manage, by account | Masked account after a usage API call |
| `account/redeem-reset-credit` | `account_id`, `credit_id`, `request_id` | manage, by account | Redeem result and masked account |
| `check-all` | `team_id?` | manage; without `team_id`, System Admin only | `{ checked, failed }` for the accounts of the team (or of every team) |

Generic group routes (`instance-upstream/groups/create|update|toggle|delete`) answer `400 POOL_GROUP_TEAM_SCOPED` for a pool row. `groups/source-models/update` and `groups/source-refresh` accept a pool row from an admin of its team or System Admin; every other caller gets `403 permission_denied`, also for an unknown id. `client-sources/list` has no pool sources, and `client-sources/update` with a pool source name answers `404 SOURCE_NOT_FOUND`. The names `sub-claude`, `sub-openai` and `sub-antigravity` are reserved for pool rows: an API source with one of them gets `400 SOURCE_NAME_RESERVED`. `team/delete` also deletes the pool rows and accounts of the team and stops their timers. `groups/list` rows carry `team_id`.

### POST /v3/meta/team-skill-analysis/get, /v3/meta/team-skill-analysis/save

The switch of a team for the analysis of its sessions: the split into tasks, the search for repeated tasks, the judge of skill uses and the grouping of problems. An admin of the team or a System Admin only, else `403 permission_denied`. A team that was never saved is off, and nothing switches a team on by itself.

`mode` is `off`, `some` (the members in `user_ids`) or `all` (the whole team, also members who join later). No model is called for a session of a person who is not on. A session is analysed only if it began while the switch was on for its team and its author. A person who is taken out keeps their results, and their waiting work goes on after they are switched on again.

| Path | Body | Result |
|---|---|---|
| `get` | `team_id` | The view below |
| `save` | `team_id`, `mode`, `user_ids`, `expected_version?` | The view after the save |

View: `{ mode, user_ids, on_since, version, server_enabled, sessions, models }`. `on_since` is the ISO time of the last change of the mode or the members while on, `null` while off. `version` is `null` for a team that was never saved. `server_enabled` is the main switch of the server, `memory.skillSuggestions.enabled`: it is not one of the models and `save` does not check it.

`sessions` is `{ done, waiting, failed }`, the sessions that the search has taken for the team (in mode `some`, those of the members in `user_ids`), or `null` when the search does not run. `waiting` holds also the running sessions and those that the team is still owed from a time when it was off. `failed` sessions were not finished after their tries. A session that the search has not taken yet, or that was skipped for another reason, is in no number.

`models` has the keys `model` (the model that splits, see `skill-split`), `pair` (the model of the pair question, see `skill-pair`), `embedding`, `judge`, `group` (the model that groups problems, see `skill-group`) and `author` (the model that writes suggestions, see `skill-author`), each `{ state, stop }`, where `stop` is `null` unless the state is `stopped`:

| `state` | Meaning |
|---|---|
| `ready` | Configured and on |
| `stopped` | A call to it failed. `stop` has the `step`, the `model` (model name), the `reason` (a fixed code), `problem`, `since` (ISO time of the first fault of this stop) and `next_at` (ISO time of the next test). `problem` is `auth`, `quota`, `rate_limit`, `limited` (a `429` of the decision or embedding provider, which does not say whether the credit is used or the calls are limited), `unreachable`, `level_refused`, `not_found`, or `null` when the reason names no fault. A config that turned itself off after `401` or `403` is also `stopped` |
| `missing` | No config, or turned off by an admin. `model`, `judge`, `group` and `author` are `missing` while no source is saved for them, or the source is off or does not offer the chosen model. `pair` is `missing` in the same cases; with JEV chosen, it is `missing` while the decision provider does not exist, was turned off by an admin or has no key (one that turned itself off after a refused key is `stopped`) |

No answer holds a key, an address or the text of a provider error.

`some` needs one or more `user_ids`, and `off` and `all` take none, else `400 invalid_input`. A user ID that is not an active member of the team answers `404 member_not_found`. A save that switches on a person who is not on now (`all` over `off` or `some`, or a new ID in `some`) answers `409 SKILL_ANALYSIS_MODEL_MISSING` with `data.models` (the names) while a model is `missing`, or while its config turned itself off. A `stopped` model whose config is on does not refuse it. A save that switches nobody on is not refused for a missing model. A save on another `expected_version` answers `409 WRITE_CONFLICT`. `team/delete` removes the switch with the team.

### POST /v3/internal/meta/subscription-pool/accounts/list

Proxy service token. Accounts of enabled `subscription_pool` groups of every team. Each row has `threshold_pct` (threshold of the account), `group_id`, `access_token`, `provider_account_id`, `display_name` and `account_label` (the e-mail and plan from the provider profile). The proxy sends `provider_account_id` as the Codex `ChatGPT-Account-ID` header together with the bearer token. `refresh_token` is omitted.

### POST /v3/internal/meta/subscription-pool/report

Body `{ account_id, status_code?, retry_after?, active_sessions?, windows? }`. Per window the newest observation wins. **A bare 429 or Retry-After never marks an account exhausted and never fabricates 100% usage.** A measured, unreset shared window at 100% exhausts the account until all full shared windows reset; a full window with no reset schedules a bounded recheck. Model-specific windows do not exhaust the whole account. Transient 429 retry coordination belongs to Proxy.

### POST /v3/internal/meta/subscription-pool/check-usage

Trusted Proxy service-token endpoint; not exposed by the Panel meta proxy and does not grant
members permission to run manual usage checks. Body `{ account_id }`.
Runs the same provider usage check as public admin **Check now** and returns
`{ failed: boolean, account: <public account without access_token/refresh_token> }`.
Concurrent internal checks for the same account share one provider call, and reuse the completed
result for 10 seconds. A failed check is returned as `failed: true`; it is not quota evidence.

Proxy calls this only after its 1/2/4/8-second retry sequence still receives 429. A successful check
with applicable, unreset 100% usage permits switching accounts; otherwise Proxy keeps its session
account and retries within its original 30-second budget. See MemoryProxy's **Limits and retries**
for the request timeline, concurrency and deadline behavior. Public member access remains status-only.

### POST /v3/internal/meta/subscription-pool/refresh

Body `{ account_id, held_expires_at? }`. Call it after a 401. `held_expires_at` is the `token_expires_at` of the token the proxy used. When the stored token is newer, Core returns it without a provider call; otherwise Core refreshes at once (one provider call for concurrent requests). Result `{ account_id, access_token, provider_account_id, token_expires_at }`. `502 token_refresh_failed` when the refresh fails; a refused refresh token also sets the account to `auth_error` (new login needed). A call also starts a usage check of the account, at most once per 60 seconds, which decides whether the provider refused the stored token.

### Subscription pool timers

Core keeps the timers in memory and does not scan the database. When Core first serves an instance (at start in standalone mode, on the first metadata request in service mode) it refreshes tokens with less than 10 minutes left and reads usage for every account, one account per second. Timers: token refresh 10 minutes before expiry; usage check 30 s after an exhausted account's reset and after each reset of a window at or above the threshold; usage check of every account each `SUBSCRIPTION_POOL_CHECK_INTERVAL_MIN` minutes (default 30), which also refreshes tokens with less than 40 minutes left; retries after 1, 5 and 15 minutes when a refresh or a usage call fails. `SUBSCRIPTION_POOL_ENABLED=false` turns all timers off. Run one Core process per instance: several replicas would refresh the same rotating token.

### Team of the pool rows at start

An older database has pool rows without a team. On each start, Core gives every pool row without a team to the default team, and it also puts each pooled agent back into the `agents` of the default instance group, so no client gets `400 AGENT_NOT_CONFIGURED`. The first time Core opens an older database, it also copies the global start value of the threshold (`subscription_pool.threshold_pct`) into the `threshold_pct` of every existing account. The start is safe to repeat: when nothing changes, Core writes no log line.

The default team is found by name with one rule for SQLite and MongoDB:

1. When the optional variable `TDAI_METADATA_DEFAULT_TEAM_NAME` is set, only a team with that name matches.
2. When it is not set, a team named `default` matches. Only when no team has that name, a team named `default-team` (the name that a new install creates) matches.
3. A name that matches exactly one active team wins. A name that matches two or more teams stops the rule at once; Core does not try the next name. No match gives no team.

On success Core logs one line: `[subscription-pool] team backfill team=<team_id> groups=<count> agents_restored=<agents>`. When Core finds no single team, the pool rows stay at `team_id = ''`: no team uses them, every client runs on its instance group, and Core logs an error with the `candidates=` team ids on each start. Set `TDAI_METADATA_DEFAULT_TEAM_NAME` (or fix the team name) and restart Core to give the rows to the team. A database that has one team named `default` needs no setting.

Core reads `TDAI_METADATA_DEFAULT_TEAM_NAME` from its own process environment, next to the other `TDAI_METADATA_*` variables. A blank value counts as not set. `compose.yaml` and `deploy/global-images/start-memory-core.sh` pass the variable to the container when the deploy environment (the Komodo stack environment or the `.env` file) sets it.

### POST /v3/internal/meta/upstream/supported-agents

§6.A 的内部镜像：返回支持的 agent 全集，数据源同 Core `tdai-gateway.yaml` 的 `upstream.supportedAgents`。供无 user-key 的控制面服务（shark 等，典型场景是**实例发货**）调用。

与公开版 `/v3/meta/upstream/supported-agents` 的三点差异：

1. 不做 system_admin 校验（本族只校验 Layer 1 Bearer，不解析用户身份）；
2. **不触发 default seed**，保持只读；
3. **免 `x-tdai-service-id`**（见下方 `NO_INSTANCE_ROUTES`）——数据源是 Core 级 yaml，不落实例库，发货时实例尚不存在。

**请求头**：仅 `Authorization: Bearer <TDAI_GATEWAY_API_KEY>`（Core 未配该 key 时可省略）。

**请求体**：`{}`。

**响应** `data`：`{ items: SupportedAgent[] }`，每项 `{ agent_source, protocol, display_name }`。

> 其余 `/v3/internal/meta/*` 路由仍强制 `x-tdai-service-id`（它们要落到 `{prefix}_{instance_id}` 实例库）。

---

## 3.9 Instance Destroy（1）

### POST /v3/instance/destroy

彻底清理实例全部数据（state/store/COS/quota + v3 metadata 分库）。**仅 Bearer apiKey（运维接口，不走 user-key）**。

**请求体**：`{ instance_id: string }`。

**响应** `data`：`{ instance_id, cleaned: { state, store_evicted, skill_store_evicted, ..., v3_metadata } }`。

**错误**：`400`(缺 instance_id)。

---

## 4. 附录

### 4.1 废弃接口（v1 / v2，不在本卷正文）

| 类别 | 路径 | 说明 |
|---|---|---|
| v1 旧版 | `POST /recall`、`/capture`、`/search/memories`、`/search/conversations`、`/session/end`、`/seed` | 已被 v3 数据面拆分替代（hermes 迁移文档已列映射） |
| v2 数据面 | `/v2/conversation·atomic·scenario·core/*`（14 条） | 与 v3 同一 handler 双入口；无 count 接口；isolation 校验较松（team 可选、可走 legacyCompat） |
| v2 entity | `/v2/team·user·agent·task/*`（16 条） | @deprecated，改用 `/v3/meta/*`，计划删除 |
| v2 运维 | `/v2/pipeline/status`、`/v2/instance/destroy` | instance/destroy 有 v3 版本；pipeline/status 仅 v2 |

### 4.2 错误码汇总

#### Skill（5 位数字 code）

| code | SkillCoreError | 说明 |
|---|---|---|
| 40001 | INVALID_FRONTMATTER / INVALID_PATH | frontmatter 不一致 / 路径非法 |
| 40301 | SKILL_NOT_OWNER | 非 owner |
| 40302 | SKILL_TEAM_MISMATCH | team 不匹配 |
| 40401 | SKILL_NOT_FOUND | skill 不存在 |
| 40901 | SKILL_VERSION_STALE | 版本过期（data 带 current_version） |
| 41002 | SKILL_VERSION_EXPIRED | 版本过期（data 带 latest_version） |
| 41301 | RESOURCE_TOO_LARGE / SKILL_EXPORT_TOO_LARGE | 资源过大 |
| 42201 | SKILL_NAME_DUPLICATE | 重名 |
| 42202 | SKILL_PATCH_NOT_UNIQUE | patch 不唯一 |
| 42203 | SKILL_FRONTMATTER_INVALID | frontmatter 非法 |
| 501 | SKILL_FILTER_UNSUPPORTED | The store cannot filter proposals by `source_session_id` |
| 4291 | — | 配额超限（memory limit exceeded） |
| 50001 | 其他 | 内部错误 |
| 50301 | STORAGE_NOT_FOUND | 存储/版本目录 GC 缺失 |
| 50302 | LLM_UNAVAILABLE | LLM 不可用 |
| 50303 / 50304 | SKILL_COS_REQUIRED / SKILL_ID_COLLISION | COS 缺失 / ID 碰撞 |

#### Meta / Internal-Meta（标准 HTTP code，message 带 error_code）

| HTTP | error_code | 说明 |
|---|---|---|
| 400 | missing_instance_id / invalid_instance_id / missing_team_id / filter_not_allowed / invalid_user_ids | 参数/实例非法 |
| 401 | invalid_credentials / invalid_password / unauthorized | 鉴权失败 |
| 403 | permission_denied / agent_team_mismatch / task_agent_not_linked / user_inactive | 权限/归属 |
| 404 | `*_not_found`（team/agent/task/asset/user_key 等） | 资源不存在 |
| 409 | duplicate_entry / duplicate_user_key / key_limit_exceeded / user_limit_exceeded / team_limit_exceeded / last_key_cannot_revoke / already_initialized / last_system_admin / member_already_exists / asset_not_bindable | 冲突/超限 |

#### 数据面 / knowledge / chat-memory / memory-prompt / generation-log（标准 HTTP code，message 纯文本或枚举）

| HTTP | message 示例 | 说明 |
|---|---|---|
| 400 | 字段校验失败文本 / `missing header: x-tdai-session-id` | Zod schema 失败；session/add 缺必填 Header、路径段或 `source` 非法 |
| 403 | Knowledge team_id mismatch | 归属不一致 |
| 404 | Knowledge not found / MEMORY_PROMPT_NOT_FOUND / MEMORY_GENERATION_LOG_NOT_FOUND | 资源不存在 |
| 409 | PROMPT_LIMIT_EXCEEDED | 超限 |
| 413 | Request body exceeds N bytes limit | 请求体超限（session/add 默认 32 MiB，其它 1 MiB） |
| 422 | unknown field: extra / missing field: model / field not allowed: user | session/add 记录字段不符合 cos-format.md |
| 503 | Store not available / Storage not available / Session storage unavailable / Metadata service not available / GENERATION_LOG_STORE_UNAVAILABLE | 依赖不可用 |
