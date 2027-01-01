# MemoryCore

MemoryCore is the **memory and metadata core** of TencentDB Agent Memory. It provides unified storage and APIs for three types of data:

- **Memory**: L0 conversations, L1 atomic memories, L2 scenarios, and L3 profiles.
- **Knowledge metadata**: identifiers, types, status, associations, and service locations for Wiki, Code Graph, and other knowledge sources.
- **Asset management metadata**: users, teams, Agents, tasks, Skills, knowledge assets, memberships, ownership, and access relationships.

MemoryCore runs independently and exposes these capabilities through an HTTP Gateway. OpenClaw, Hermes, and custom applications connect through lightweight adapters or SDKs. An Agent is a caller and a managed metadata entity; MemoryCore does not host, schedule, or execute the Agent itself.

> MemoryCore stores knowledge metadata, not knowledge content. Wiki parsing, code graph construction, indexing, and content retrieval are provided by `MemoryKnowledge/`.

## Core capabilities

- **Memory storage and processing**: records L0 conversations and maintains L1 atomic memories, L2 scenarios, and L3 profiles.
- **Memory recall**: supports keyword, embedding, and hybrid retrieval; BM25 remains available without an embedding provider.
- **Knowledge metadata registry**: registers knowledge sources and tracks their identifiers, types, status, associations, and service locations.
- **Asset metadata management**: manages users, teams, Agents, tasks, Skills, knowledge assets, memberships, ownership, and access relationships.
- **Skill Memory**: supports Skill creation, versions, resources, search, routing, and conversation-driven extraction.
- **Unified access**: provides HTTP APIs and TypeScript/Python SDKs for adapters and applications.

## Architecture

```text
OpenClaw / Hermes / Custom Application
                  │
                  │ HTTP API / SDK
                  ▼
          MemoryCore Gateway :8420
          ├─ Memory
          │  └─ L0 / L1 / L2 / L3
          ├─ Knowledge Metadata
          ├─ Asset Management Metadata
          └─ SQLite + local files

MemoryKnowledge
      └─ knowledge parsing / indexing / retrieval
```

## Runtime

MemoryCore is distributed as a standalone runtime for local development, single-node deployment, and Agent sidecars:

- Listens on `127.0.0.1:8420` by default.
- Uses SQLite, local files, and in-process state.
- Requires no external service other than an LLM API.
- Disables remote embeddings by default and uses BM25 retrieval.
- Stores data under `~/.memory-tencentdb/memory-tdai` by default.

## Requirements

- Node.js `>= 22.16.0`
- npm
- An OpenAI-compatible LLM API. Read-only queries may not invoke an LLM, but memory extraction and aggregation require valid credentials.
- **SQLite FTS5 module** for BM25 keyword / hybrid recall. The official Node binaries are not guaranteed to include FTS5 (e.g. v22.13.1 lacks it; v22.23.2 has it). When FTS5 is absent, keyword search silently returns nothing and recall degrades to embedding-only — check `GET /health` → `stores.ftsAvailable`.

## Quick start

### 1. Install and build

```bash
cd MemoryCore
npm install
npm run build
```

### Run the tests

```bash
cd MemoryCore
npx -y npm@11 install   # no lockfile, so `npm ci` is not available; skip if already done
npm test         # vitest run: src/**/*.test.ts and __tests__/**/*.test.ts, excludes *.e2e.test.ts
```

Install with npm 11 through `npx -y npm@11 install`, which needs no global install (with npm 11 already on the path, plain `npm install` is enough). npm 10 fails on a clean install with `Cannot read properties of null (reading 'edgesOut')`. To run one area, pass a path: `npx vitest run src/core/skill`. The full suite takes more than 8 minutes (120 s test timeout). `npm run test:standalone:*` and `npm run test:e2e:bm25` need a running gateway and are not unit tests.

### Replay a captured turn

`npm run replay-turn -- --turn <turn_id> --into <empty folder>` rebuilds the files of one captured turn (the top repo and every submodule at the stored commits, plus the uncommitted changes) from the git state kept in the capture history, then compares the hash of the folder with the hash the plugin recorded. Read-only against Core. Set `AM_URL`, `AM_USER_KEY`, `AM_GATEWAY_TOKEN` (when the gateway has a token) and optionally `AM_SERVICE_ID`; `--acting-user <id>` is for system-admin keys. A turn that stored no git change is rebuilt as the newest stored state of its pane (the turn's `session_id` is the pane id). Exit code 0 = match, 1 = mismatch, 2 = refused, failed or stopped by SIGINT/SIGTERM (the folder is left empty). When the checkpoint lists `initialized` submodules, only those are cloned and the others stay empty folders; without the list (an older plugin) every submodule is cloned and the command warns that the hash can differ. The remotes of the repos must still be reachable with the credentials of the machine that runs the command. Each repo is opened empty and gets only the commits the replay needs, one at a time, without history, in one pack (`git fetch --depth=1 <commit>`; a checkout needs every file of the tree, so a partial clone would fetch them in many small requests). git never fetches on its own during the replay (`GIT_NO_LAZY_FETCH`), so a missing object fails at once. A server that does not give a commit by its id gets one ordinary fetch of its branches instead (full history for that repo). `--step-timeout-min <n>` (default 15, 0 = off) stops the replay, empties the folder and names the repo when one git call runs longer. `--reference-root <dir>` reuses the objects of clones already on the machine (top repo at `<dir>`, a submodule at `<dir>/<path>`; a folder that is no repo is ignored). `--min-free-gb <n>` (default 20, 0 = off) stops the replay and empties the folder when the drive of `--into` has less free space, checked before the start, after each repo and every 2 s while git works. Progress lines per repo (name, time, size, free space) go to stderr; `--quiet` hides them. Tests: `npx vitest run scripts/replay-turn`.

### 2. Start the Standalone Gateway

```bash
export TDAI_GATEWAY_CONFIG="$PWD/tdai-gateway.standalone.yaml"
export TDAI_LLM_API_KEY="your-api-key"
export TDAI_LLM_BASE_URL="https://api.openai.com/v1"
export TDAI_LLM_MODEL="gpt-4o-mini"

node --import tsx src/gateway/server.ts
```

Check the Gateway after startup:

```bash
curl http://127.0.0.1:8420/health
```

To accept traffic from another machine or container, configure both the bind address and authentication:

```bash
export TDAI_GATEWAY_HOST="0.0.0.0"
export TDAI_GATEWAY_API_KEY="replace-with-a-strong-random-token"
```

Once authentication is enabled, every endpoint except `/health` and CORS preflight requires:

```text
Authorization: Bearer <TDAI_GATEWAY_API_KEY>
x-tdai-service-id: <memory-instance-id>
```

## Upgrading from Older Versions

If upgrading from v1.x or v0.x (data format v2) to v2.0.0+ (data format v3), run the data migration script **before starting the new Gateway**.

> ⚠️ Back up your entire data directory before migration.

```bash
# Dry-run inspection
python scripts/migrate-v2-to-v3/v2-to-v3-migrate.py ~/.memory-tencentdb/memory-tdai --dry-run

# Run migration
python scripts/migrate-v2-to-v3/v2-to-v3-migrate.py ~/.memory-tencentdb/memory-tdai
```

See [migration script documentation](scripts/migrate-v2-to-v3/README.md) for details.

## Docker

Build from the `MemoryCore/` directory:

```bash
docker build -t memory-core:local .
```

Run a Standalone container:

```bash
docker run --rm \
  -p 8420:8420 \
  -e TDAI_LLM_API_KEY="your-api-key" \
  -e TDAI_GATEWAY_API_KEY="replace-with-a-strong-random-token" \
  -v "$PWD/tdai-gateway.standalone.yaml:/data/config/tdai-gateway.yaml:ro" \
  -v memory-core-data:/data/tdai-memory \
  memory-core:local
```

Inject credentials through environment variables or a secret manager. Do not store API keys or other credentials in images or committed configuration files.

## Agent integration

### OpenClaw

Use the lightweight client adapter under `openclaw-plugin/`. It connects to an existing MemoryCore Gateway and does not run a second memory pipeline inside the OpenClaw process.

Run from the repository root:

```bash
bash MemoryCore/scripts/install-openclaw-plugin.sh
```

Common connection settings:

```text
TDAI_MEMORY_ENDPOINT=http://127.0.0.1:8420
TDAI_MEMORY_API_KEY=<the same API key configured on the Gateway>
TDAI_MEMORY_INSTANCE_ID=default
```

### Hermes

`hermes-plugin/` provides the Hermes Memory Provider. It follows the same adapter model and uses the Gateway for conversation capture and memory recall.

### Custom Agents

Custom runtimes can use the SDKs included in this repository:

- `../sdk/memory-core/typescript/`
- `../sdk/memory-core/python/`

An adapter generally has three responsibilities:

1. Write completed turns or sessions to L0.
2. Recall L1/L2/L3 before constructing the next prompt.
3. Inject recalled results into the Agent as bounded, clearly labeled context.

## API surface

| API | Purpose | Status |
| --- | --- | --- |
| `/capture`, `/recall`, `/search/*` | Early Gateway compatibility endpoints | Compatibility |
| `/v2/conversation/*` | L0 write, query, search, delete, and count | Stable |
| `/v2/atomic/*` | L1 query, search, update, delete, and count | Stable |
| `/v2/scenario/*`, `/v2/core/*` | L2/L3 read and write | Stable |
| `/v3/conversation/*`, `/v3/atomic/*`, `/v3/scenario/*`, `/v3/core/*` | Strongly isolated L0–L3 data plane | Recommended for new integrations |
| `/v3/skill/*` | Skill management, search, versions, resources, and extraction | Stable |
| `/v3/meta/*` | User, Team, Agent, Task, Asset, and access relationships | Management plane |
| `/v3/knowledge/*` | Knowledge asset metadata registration | Management plane |
| `/health` | Health check | Public |

The v3 memory data plane requires `team_id`, `agent_id`, and `user_id`. Supply them in the request body or the corresponding `x-tdai-*` headers. `session_id` is optional and narrows operations to a session when provided.

## Configuration

The Gateway resolves configuration in this order:

1. A YAML or JSON file specified by `TDAI_GATEWAY_CONFIG`.
2. `tdai-gateway.yaml` or `tdai-gateway.json` in the current directory.
3. `tdai-gateway.yaml` or `tdai-gateway.json` in the data directory.
4. Environment variables and built-in defaults.

Environment variables override file configuration. Common settings:

| Environment variable | Default | Description |
| --- | --- | --- |
| `TDAI_GATEWAY_CONFIG` | Auto-discovered | Configuration file path |
| `TDAI_GATEWAY_HOST` | `127.0.0.1` | Gateway bind address |
| `TDAI_GATEWAY_PORT` | `8420` | Gateway port |
| `TDAI_GATEWAY_API_KEY` | Unset | HTTP Bearer authentication; required for non-loopback binding |
| `TDAI_CORS_ORIGINS` | Empty | Comma-separated allowed origins |
| `TDAI_DATA_DIR` | `~/.memory-tencentdb/memory-tdai` | Local data directory |
| `TDAI_LLM_API_KEY` | Empty | LLM API key |
| `TDAI_LLM_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API URL |
| `TDAI_LLM_MODEL` | `gpt-4o` | LLM model |
| `TDAI_SKILL_ENABLED` | File configuration | Force-enable the Skill module |
| `CAPTURE_SESSIONS_FILE` | `off` | `on` stores new captured sessions in `sessions.db` (see [Captured sessions](#captured-sessions)) |
| `CAPTURE_ROW_PIECES` | `off` | `on` stores each new large captured request as pieces, each piece once, and writes a damaged piece again when new content needs it |

The record of which skills each captured turn loaded is off by default. Set `memory.skillLoads.enabled: true` to turn it on. It makes no model call. Core stores the time it was first on. A turn that ended at or after that time gets its record, also in an older session; a turn that ended before it gets none. The record is stored in `sessions.db`, so it needs `CAPTURE_SESSIONS_FILE=on`. With that switch off, Core records no load; the read routes still return what `sessions.db` holds and say in `not_recorded` that new loads are missing.

The search for repeated tasks in captured sessions is off by default. Set `memory.skillSuggestions.enabled: true` to turn it on. It takes only the work of persons who are on in their team (off, some members, or the whole team). A turn counts when it ended at or after the time the setting was first on, and while the team was on for its author.

Core analyses a session while the session runs. The first run is 1 hour after the first turn ended. While the session has new turns, Core runs it again, with 3 hours or more between two runs. A run sends only the new turns to the split, with a short list of the tasks that earlier runs found. Core reads up to 3 sessions at once, and does the steps after the read for one session at a time. New turns with fewer than 10 model calls together wait until they grow, or until no turn ended for 3 hours. Only a finished task gets the steps after the split, and only its skill uses are judged. The session history shows an unfinished task with no new line for 3 days as abandoned.

There are two limits. A turn that ended while the search was off is not analysed later, unless it gets new content after the search is on again, or it lies between an older turn that still waits for its run and a newer turn of the same session. If you set `CAPTURE_SESSIONS_FILE` to `on` later, the search analyses only what Core captures after the switch.

It splits, summarises and names with the model that a System Admin saves for it on a model source (`/v3/meta/skill-split/update`). It asks whether two tasks are the same kind of work, and checks each group of tasks, with the model that a System Admin saves for that (`/v3/meta/skill-pair/update`): a model of a source, or JEV. It also needs the [embedding provider](../docs/embedding-provider.md), and the [decision provider](../docs/decision-provider.md) only while JEV is that model. Each of these calls costs money.

While one of its six models is missing (split, pair question, embedding, the model that judges skill uses, the model that groups their problems, or the model that writes suggestions), it starts no run; it goes on by itself when the model is there again. The problems that the judge finds in skill uses are put into groups of equal problems with the model saved for that (`/v3/meta/skill-group/update`). When a problem of a private synced skill repeats for its owner (3 sessions, or one correction by the user), the model saved for suggestions (`/v3/meta/skill-author/update`) writes a small change of its `SKILL.md`. The change waits as a proposal; it never applies by itself. When the judgements behind it are made again and its problem is then found in fewer than 3 sessions, Core withdraws the suggestion; this is no rejection, and a suggestion from a correction by the user stays. It waits only for judgements that can still come: a use whose task is not finished, or that the judge gave up on, does not hold it, and the session of such a use that the suggestion rests on still counts. After a withdrawal, the uses that only this suggestion saw count again. Problems that waited behind a suggestion are looked at when it ends. With `CAPTURE_SESSIONS_FILE` off, the search starts only when the file of the captured sessions already has its tables; otherwise the server logs why it did not start.

Configuration templates:

- `tdai-gateway.standalone.yaml`: minimal single-node Memory configuration.
- `tdai-gateway.yaml`: default Standalone + Skill configuration.
- `tdai-gateway.proxy.yaml`: LLM access through an OpenAI-compatible proxy.

## Storage and isolation

- Memory and metadata are stored in SQLite.
- Files and large objects are stored in the local data directory.
- Pipeline state is maintained in process.
- BM25 works without an external embedding service; an OpenAI-compatible embedding API can be configured when needed.

Every business request should identify its memory instance through `x-tdai-service-id`. New adapters should use the v3 data plane and always provide Team, Agent, and User isolation dimensions.

### Captured sessions

The sessions that device capture receives are in `metadata.history.db`, next to the metadata database. With `CAPTURE_SESSIONS_FILE=on`, new sessions go to `sessions.db` in the same folder. Core does not write to `metadata.history.db` then: it attaches that file read-only and reads both files. At start it only rolls back a journal that a crash left there. A session that continues after the change moves over as far as it changes.

`sessions.db` is in WAL mode. `metadata.history.db` keeps its rollback journal.

- Set it back to `off` to write to `metadata.history.db` again. Core then reads `sessions.db` too, and nothing is lost.
- After the switch was `on`, do not start an image that does not know `sessions.db`. It does not show what is in that file, and it can store a row twice.
- Back up each file with `VACUUM INTO`, for example `sqlite3 sessions.db "VACUUM INTO 'sessions-backup.db'"`. This gives one complete file. It reads the whole file, and the copy needs its own disk space.
  - `sessions.db`: make the copy at any time. Core continues to write. The `-wal` file holds all that Core writes during the copy. Core uses that space again, but the file does not become smaller while Core runs.
  - `metadata.history.db` while the switch is `on`: make the copy at any time, because Core only reads this file.
  - `metadata.history.db` while the switch is `off`: stop Core first. The copy holds a lock that blocks the writes of Core. While a write waits, Core does no other work, and after 5 seconds the write fails.
- Do not copy a file with `cp` while Core runs. A part of the data of `sessions.db` is in the `-wal` file beside it, and a copy of `metadata.history.db` that is made during a write can be torn.

### Kept model calls

Core can keep the input and the answer of model calls, so that you can give the same input to a different model later. This is off by default. To turn it on, list the stages to keep:

```yaml
memory:
  llmCallLog:
    keepTextStages:
      - skill-suggestion-split      # split of a session, and the repair of one sentence
      - skill-suggestion-work-kind
      - skill-suggestion-summary
      - skill-suggestion-pair       # pair question and group check, when a model and not JEV answers them
      - skill-suggestion-name       # name of a group
      - skill_judge                 # judge of a skill use
      - skill_group                 # groups of equal problems
      - skill_author                # suggested change of a skill
      - memory.l1-extract           # extraction of memories
```

Only these names are accepted. For each other name, Core writes one warning at start and keeps nothing: the other stages cannot yet name all the sessions whose text they send, so a deletion could not reach their records. `memory.llmCallLog.enabled: false` turns this off too.

- **What a record holds:** stage, model, time, duration, output limit, thinking level and tokens (when the source reports them), team, user, each session whose text the input holds, the system text, the user text and the answer. Only a call that returned a text gets a record.
- **Secrets:** Core masks keys, passwords and tokens before it writes. Message ids and hashes of 40 or 64 hex characters stay, so a key of that form with no name beside it stays too. The mask is a filter, not a proof. It does not mask personal data.
- **File:** `model-calls.db`, beside the database of the memories. Only the SQLite store keeps records. There is no route or page that reads the file, no deletion by age and no backup. Each person with access to the server or a copy can read all of it.
- **Disk:** below 20 GB of free space, Core keeps no more records and writes one warning. It goes on when there is space again. `/health` shows `services.modelCalls`: `off`, `on` or `stopped_low_disk`. In service mode this is the state of the store of Core, not of each instance.
- **Faults:** a record that cannot be written gives one warning without text. The call is not changed and there is no second try. A stop of Core waits for at most 1 second for the records that are not written yet. A killed process loses them. A write that takes more than 50 ms gives one log line with the stage, the time and the number of characters, without text or ids.
- **Deletion:** `/conversation/delete` with session ids deletes each record that names one of these sessions for this user (and for this team, when the request has one). A request without a user deletes for every user. `/v3/meta/team/delete` deletes the records of the team. `/v3/meta/user/delete` deletes the records of the user and those that name one of their sessions. No later record of a deleted session, team or user is kept; for a session this is for the user, in each team. A deletion does not need the list of stages or the switch. A request fails when the records cannot be deleted, and then a team or a user is not removed; send the request again. After a removal of a team or a user that failed, Core reads in the background, once a minute until it can, whether each one is still there: the calls of one that is there are kept again, and the rest of the records of one that is gone is deleted. After a failed deletion of a session, no call of that session may be kept. A deletion that a stop of Core left open is finished in the background after the next start.
- **Not deleted:** a deletion of single messages, "clear the memory of an agent", and the older routes that only archive a team or deactivate a user delete no record. SQLite uses the free space again but does not overwrite it at once.
- **Not recorded:** Core as a plugin inside OpenClaw without its own model setting uses the model runner of that program.
- **After a change back to an older image**, a deletion does not reach the file. Remove `model-calls.db` and its `-wal` and `-shm` files by hand.

#### Copy records for a model test

This command writes the newest records of one stage into a folder. It only reads the file, so Core can run.

```bash
node --import tsx scripts/export-model-calls.ts <path>/model-calls.db --stage skill_judge --from 2026-01-01 --to 2026-01-07 --limit 20 --out /tmp/model-calls
```

All arguments are necessary. The days are in UTC, and both are included. `--out` must be empty or new, and outside each Git repository. Each call gets a folder with `system.txt`, `packet.txt`, `answer.txt` and `record.json` (without the ids of team, user and session).

A person with access to the server runs the command in the Core container and copies only the folder from the server. `model-calls.db` stays there. The masks hide secrets only: names and conversations stay readable. A deletion does not reach a copy, so delete each copy, also the one in the container, after the test.

For `skill_judge`, the folder also works with the bench: give it to `scripts/bench-skill-judge` `run` as `--cases`, with the `system.txt` of a call as `--prompt`, and give the two run files to `compare`. A run sends one system text for all calls, so when the screen shows more than one system text, choose days with one. The exported calls give no scores against a key, because the version of the prompt differs.

## Project layout

```text
MemoryCore/
├── src/core/              L0–L3 Memory, Skill, Store, and Storage abstractions
├── src/gateway/           HTTP Gateway and v2/v3 routers
├── src/services/          Pipeline scanner, workers, and scheduling services
├── openclaw-plugin/       Lightweight OpenClaw client adapter
├── hermes-plugin/         Hermes Memory Provider
├── scripts/               Installation, build, migration, and operations tools
├── Dockerfile             MemoryCore Gateway image
├── tdai-gateway*.yaml     Gateway configuration templates
└── package.json           Node.js package metadata and commands
```

## External sources (Task)

Import tasks from external task systems (TAPD, Jira, …) into `meta_tasks`:

- Implementation: `src/task-source/`
- Guide (import tasks from TAPD / add a new source like ONES): [`docs/external-task-source.md`](./docs/external-task-source.md)

> Config goes to the **`tdai-memory-core`** container (not hub) — `TASK_SOURCE_*` is read by
> `src/task-source/registry.ts`. Panel only forwards `/api/v1/task/source/*` → `/v3/task-source/*`.
> Wiki and code sources live in MemoryKnowledge instead, see
> [`MemoryKnowledge/docs/`](../MemoryKnowledge/docs/README.md).

## Local data utilities

```bash
npm run read-local-memory
npm run seed-v2
```

## Security recommendations

- Always configure `TDAI_GATEWAY_API_KEY` when binding to a non-loopback address.
- CORS is disabled by default. Allow only explicitly trusted origins and do not use `*` in production.
- Inject secrets through environment variables or a secret manager.
- Do not commit `.env` files, databases, logs, exports, or real service configurations.
- Validate instance and Team/User/Agent ownership on every request to prevent cross-tenant access.

## License

MIT
