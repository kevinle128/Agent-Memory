# Agent-Memory on K3s (`common-dev`)

Kustomize base for the namespace `agent-memory`. Argo CD deploys it from `master`, path `deploy/k8s`.
The cluster, Argo CD and Rancher are described in the operator repo `docs/blr-k3s-deploy.md`.

| Workload | Port on the node (`100.88.18.71`) | Service | Volume (`local-path`, RWO) |
|---|---|---|---|
| `memory-core` | 8420 | `memory-core:8420` | `memory-core-data` 50 Gi at `/data/tdai-memory` |
| `memory-hub` | 8125 (Panel), 8424 (Knowledge) (Service `externalIPs`, see below) | `memory-hub:8125`, `:8424` | `memory-hub-data` 5 Gi at `/data/knowledge` |
| `proxy` (until it is removed) | 8096 (Service `externalIPs`, see below) | `proxy:8096` | `proxy-data` 1 Gi at `/data/tdai-memory-proxy` |
| `redis` (AOF on, `notify-keyspace-events Ex`) | none | `redis:6379` | `redis-data` 1 Gi at `/data` |

All Deployments use `replicas: 1`. Only `redis` uses `strategy: Recreate`; the others roll. The Services
`memory-hub`, `memory-core` and `proxy` list `10.66.10.49` (the private IP of the node) in `externalIPs`, so the
reverse proxy on the Rancher host (10.66.10.19) can reach them over
the private network. The node firewall allows only 10.66.10.19 on 8125, 8420 and 8096 on that network.
`tailscale serve` (`:8126 -> 8125`, `:8097 -> 8096`) is unchanged. The public address `https://am.vtczone.vn`
(Cloudflare, then that nginx) serves the Panel and the Proxy on one origin; the tailnet addresses
`https://vtc.taildae6a9.ts.net:8126` (Panel) and `:8097` (Proxy) still work on the tailnet.

The `proxy` has no `hostPort`: with a `hostPort`, readiness does not gate traffic and two pods cannot hold the
same port, so a rolling update is impossible. Its Service `proxy` carries `externalIPs: [100.88.18.71]`, so
kube-proxy forwards only traffic addressed to the Tailscale IP of the node (not the public IP) to Ready pods.
The Service keeps its in-cluster name `proxy:8096`. Never enable ServiceLB for this: it would bind every node IP.
`spec.externalIPs` is deprecated since Kubernetes 1.36 (kubectl prints a warning). It still works on the
cluster version, K3s v1.37.2; check it again before a Kubernetes upgrade.

A deploy rolls the proxy with `RollingUpdate` (`maxSurge: 1`, `maxUnavailable: 0`):

1. The new pod starts and becomes Ready (startup probe, then a readiness probe on `/health` every 5 s).
2. The old pod leaves the Service endpoints, then `preStop` sleeps 10 s so that every kube-proxy path has dropped it.
3. SIGTERM: the proxy stops accepting connections, closes idle keep-alive sockets and lets open requests and
   streams finish. The wait is capped at `server.forwardTimeoutMs` of `config/proxy-config.yaml` (600 s, the
   longest a request may run, so a deploy never cuts a request the proxy still allows);
   `PROXY_SHUTDOWN_DRAIN_MS` overrides it. Then it flushes pending memory writes (up to 10 s), also after a
   drain that hit the cap, and exits. `/health` does not fail during the drain: the endpoint is already gone
   from the Service and the closed listener refuses new connections. An open Codex WebSocket refuses new turns
   from that moment (a new upgrade gets 503) and closes with code 1013 ("try again later") when its current turn
   ends, or at once when it is idle. A request that arrives meanwhile is not forwarded and gets no reply; the turn
   in progress is not cut, and the 1013 close makes Codex send the request again on a new connection, to the new pod. 1013 is the code that the proxy
   already uses for its other reconnect closes and that its tests pin; 1012 ("service restart") would fit by
   name, but no Codex behaviour for it is verified. A request that was started before the shutdown but is still
   running at the cap is cut: a retry chain that runs longer than `forwardTimeoutMs` is an accepted edge.
4. `terminationGracePeriodSeconds` is 650 s: `preStop` 10 s + drain 600 s + flush 10 s + 30 s margin. Raise it
   together with `forwardTimeoutMs`.

Cost of a rollout: the old pod stays until its last request ends, up to about 10 min while a long stream or a
Codex turn is open. The new pod serves all new requests meanwhile, so clients see no gap; only the Argo CD
sync and `kubectl rollout status` take that long.

Both pods open the same RWO volume (same node) at the same time: from the start of the new pod until the old
pod exits, that is the new pod start, `preStop`, the drain and the flush, so up to about 10 min. This is safe
for the proxy because its SQLite files use WAL mode with a busy timeout, it reads shared state through SQLite on
every operation, and its read-modify-write updates are single transactions (`BEGIN IMMEDIATE`):
`KvBindingRepo.touchLastSeen`, `putBinding` and `deleteBinding` (on SQLite one transaction; on other backends
the same per-key lock, so a pending touch cannot bring a deleted binding back), the session rebind and the
round-robin cursor of the subscription pool. A cursor update only applies if the cursor still has the value
the request read, so a stale pod never moves it back. A last-used refresh of a pool binding (`touchBinding`)
changes only the timestamp and keeps the account stored now, so it cannot undo a `/sub` switch made through
the other pod; only a real change of account calls `rebindSession`.
State kept in memory (pending `mem:` confirmations, caches) is not shared; it rebuilds after a restart.
The Hub rolls the same way, with its own values. Its Service carries `externalIPs: [100.88.18.71, 10.66.10.49]`,
`preStop` sleeps 5 s, and then the Panel and Knowledge each stop listening, close their connections and wait up to
10 s for the requests in flight (`terminationGracePeriodSeconds: 30`). Both Hub pods use `memory-hub-data` for a
short time: the Panel reads its JSON documents again when they change, its sessions are encrypted files in
`sessions/`, so people stay signed in, and Knowledge marks only its own unfinished builds as failed when it
stops. A sign-in that is in progress or a device code starts again after a rollout. The first rollout to this
manifest still has a gap: the old pod holds the node ports and has the old stop code.

## Rollout of Core

Core rolls with `RollingUpdate` (`maxSurge: 1`, `maxUnavailable: 0`), and its Service carries
`externalIPs: [100.88.18.71, 10.66.10.49]`. Only one process has the data open: it holds an exclusive lock on
`core.lock.db` in the data folder, which the kernel drops when the process ends.

1. The new pod loads all that needs no data, listens, and answers `/ready` with 200 (state `waiting`). It does
   not open a data file. It is Ready while the old pod still has the data.
2. New requests reach the new pod, which holds them without reading their body: at most 1,000, each for at most
   10 s, then 503 with `Retry-After: 1`.
3. The old pod leaves the Service endpoints, `preStop` sleeps 1 s, and it gets SIGTERM. It answers what still
   arrives, each answer with `Connection: close`, until it is quiet for 200 ms (at most 3 s). It then closes the
   device sockets with 1001, gives each worker 1 s, closes the stores and ends.
4. The new pod takes the lock, migrates, opens the stores and lets the held requests go in their order.

A caller waits for the length of steps 3 and 4. A caller with a shorter limit, such as the 1.5 s skill calls of
the proxy, can time out in that time; the proxy then goes on without the optional part. An event loop that is
blocked in the old process makes the wait longer by the length of the block.

A release whose migration takes more than a few seconds has a gap: held requests get 503 after 10 s, while Core
goes on opening. If a store cannot open, Core ends with an error and Kubernetes starts it again.

Who has the data: `kubectl -n agent-memory exec <pod> -- curl -s localhost:8420/ready` answers
`{"state":"open"}` for the pod that holds the lock and `{"state":"waiting"}` for one that waits. The waiting pod
also logs `start step=data-lock waits`, and `start step=data-lock ms=<n>` when it has the lock.

Rollback to an image from before this manifest: revert `memory-core.yaml` (`Recreate`, `hostPort`, the probes on
`/health`) in the same commit as the image tag. With `RollingUpdate`, such an image is never Ready beside the
running pod, or, when it takes no lock, opens the data beside it.

The first rollout to this manifest still has a short gap: the old pod has no `preStop` sleep and the old stop
code. Do not count it as a measure.

Core stays on `stateBackend: local` in `config/core.yaml`. Core uses Redis only for the device login feature
(`DEVICE_LOGIN_REDIS_URL`, expiry events of the refresh keys); that feature is on (`DEVICE_LOGINS_ENABLED: "true"`).
When it is on, Core pushes the pool logins to Devices and only Devices refresh the pool tokens (see ADR 0004).
The `redis` pod and its PVC are deployed. The PVCs carry `Prune=false`, so removing one from Git never deletes data.

## Backup of the captured sessions

Core keeps the captured sessions in SQLite files in the metadata folder of the instance, on the `memory-core-data` volume: `metadata.history.db`, and `sessions.db` when `CAPTURE_SESSIONS_FILE` was `on`. A backup needs both files.

- Copy each file with `sqlite3 <file> "VACUUM INTO '<copy>'"`. This gives one complete file. It reads the whole file, and the copy needs its own disk space.
- `sessions.db`: make the copy at any time. Core continues to write. The `-wal` file holds all that Core writes during the copy, so the volume needs free space for it too. Core uses that space again, but the file does not become smaller while Core runs.
- `metadata.history.db` while `CAPTURE_SESSIONS_FILE` is `on`: make the copy at any time after Core has started, because Core then only reads this file. During a start, Core can write to it one time: it rolls back a write that a crash cut off (`metadata.history.db-journal`).
- `metadata.history.db` while the switch is `off`: stop Core before the copy. The copy holds a lock that blocks the writes of Core. While a write waits, Core answers no request, and after 5 seconds the write fails.
- After a session moved to the object store, its text is not in these files (see "Move quiet sessions to an object store").
- Do not copy `sessions.db` or `metadata.history.db` with `cp` while Core runs. `sessions.db` is in WAL mode, so a part of its data is in the `-wal` file beside it. `metadata.history.db` keeps its rollback journal, so a copy that is made during a write can be torn.

`CAPTURE_SESSIONS_FILE` is `on` in `memory-core.yaml`. To go back, set it to `off`; Core then writes to `metadata.history.db` again and still reads `sessions.db`. After it was `on`, do not run a Core image older than `4f0cc42`: it does not know `sessions.db`. While sessions have their text in an object store, keep it `on`: with it `off`, a user who deletes such a session does not remove its object.

## Large requests are stored in pieces

`CAPTURE_ROW_PIECES` of Core: `on` stores each new large request as a list of pieces, and each piece once for the whole file. A coding tool sends its whole conversation with every request, so this takes much less space. `off` (the default) stores each request whole. Core reads both forms in both cases. It is `on` in `memory-core.yaml`.

- Turn it on only after a Core that knows the switch runs. An older Core cannot read the rows in pieces.
- After it was on, do not run a Core image older than `caa6aed`: it cannot read the rows in pieces. Turn the switch `off` instead: new rows are whole again, and the rows in pieces stay readable.
- Rows that were stored before stay as they are.

## One conversation for each session

`CAPTURE_CONVERSATIONS` of Core: `on` also keeps the requests of one session of a coding tool as one text that only grows. Each request adds only what is new, and its stored row then names the places in that text. Core gives the same bytes back when it reads the row. `off` (the default) changes no table and no row. It is not set in `memory-core.yaml`.

- It needs `CAPTURE_SESSIONS_FILE=on`. Without it Core does not start.
- A conversation belongs to one user, one team, one tool, one session ID of that tool and, for Claude Code, one subagent. Only `sessions.db` holds the conversations.
- A request stays as it was when nothing says for certain which session it belongs to. Child agents of Codex are such a case: they carry the session ID of their parent. A request whose bytes are not valid UTF-8 stays as it was too. The log of Core counts these requests.
- Turn it on only after a Core that knows the switch runs. An older Core cannot read the rows that are stored this way.
- After it was on, do not run a Core image that was built before the switch. Turn the switch `off` instead: new rows are stored as before, and the rows with places stay readable.
- Rows of turns that were complete before stay as they are. A conversation begins with the next request of its session.

### Send each conversation to Langfuse

`CAPTURE_CONVERSATION_EXPORT` of Core: `on` sends each conversation to the Langfuse of its team as one record that holds the whole chat, and a small record for each call. `off` (the default) sends each call whole, as before. It needs `CAPTURE_CONVERSATIONS=on`; without it Core does not start. It is not set in `memory-core.yaml`.

Turn it on only when all four are true:

1. The skill judge and the raw-call page of the running Core can read the new records. Turn it on only with a Core whose release says so.
2. The Langfuse user has the ClickHouse setting `final = 1`. Without it Langfuse can show an old version of a text.
3. The cost of `final = 1` was measured on a copy of the large table: list, search and metrics, with and without it, time and memory.
4. The Langfuse worker takes 5 ingestion jobs at once (`LANGFUSE_OTEL_INGESTION_QUEUE_PROCESSING_CONCURRENCY=5`). A record with a whole chat can be tens of megabytes, and with 6 or more such jobs at once the worker can run out of memory.

What it does:

- A session is sent when it got no new call for 30 minutes, and at the latest 3 hours after its first call that was not sent. Core then asks Langfuse for it. A version that is not there after 15 minutes goes again, then after twice the time, up to a day. There is no last try. The 3 hours do not hold while an earlier version is not proved, or while a session waits after an error of Langfuse for it; a new call does not end that wait.
- The requests of a turn that have no conversation stay whole, as before.
- At the first switch-on the sessions that have a conversation already are sent from their first call. The records of before stay in Langfuse, so a call of before has two records, and its tokens count twice. Turn `CAPTURE_CONVERSATIONS` and this switch on close together.
- A team without a Langfuse connection gets nothing. When it connects, its conversations are sent.
- A record with a whole chat can be tens of megabytes. Core reads up to 200 MB in 120 s from Langfuse for it.

To turn it off: set it to `off`. At the next start, the turns that Langfuse is not proved to hold go up whole, once. The records that are in Langfuse stay.

- Before you turn `CAPTURE_SESSIONS_FILE` off, start Core once with only this switch off. Core cannot change the turns of `sessions.db` when the sessions file is off.
- Before an upgrade of Langfuse, send one conversation three times and check that one record with the newest text remains. The update of a record depends on the table type of Langfuse.

### Move quiet sessions to an object store

`CAPTURE_SESSION_ARCHIVE` of Core: `on` moves the text of a session that got no new call for 7 days out of `sessions.db`, into one compressed object in an S3 store. When the chat of such a session goes on, Core brings the text back and the chat continues where it was. `off` (the default) moves nothing. It needs `CAPTURE_CONVERSATION_EXPORT=on`. It is not set in `memory-core.yaml`.

`CAPTURE_ARCHIVE_EXPIRY` of Core: `on` deletes an object 30 days after its move. The record in Langfuse stays. `off` (the default) deletes no object for its age. It needs `CAPTURE_SESSION_ARCHIVE=on`.

The store: `CAPTURE_ARCHIVE_ENDPOINT`, `_REGION`, `_BUCKET`, `_PREFIX`, `_ACCESS_KEY` and `_SECRET_KEY`. Core needs all six to turn the move on, and also with both switches off while a session has its text in the store. Without them it does not start.

Before you turn the move on:

1. Give each Core its own area (`CAPTURE_ARCHIVE_PREFIX`). Do not start a Core on a copy of the data of another Core with the area of that Core: it deletes objects there.
2. The bucket has no deletion rule, and its versioning is off. A rule deletes by the age of the object and does not know what Core still needs. With versioning on, a deletion only hides the object.
3. No retention rule in Langfuse is shorter than the time that Core and the store keep a session. Core cannot tell a record that a rule removed from a record that was lost.
4. Turn `CAPTURE_SESSION_ARCHIVE` on within 7 days after `CAPTURE_CONVERSATIONS=on`. If you do it later, the first run moves all sessions of the days between, one after the other.

Before you turn `CAPTURE_ARCHIVE_EXPIRY` on, compare moved sessions of real users with their records in Langfuse.

What it does:

- Core does this work at its start and then once a day. A session moves only when Langfuse answers with the same text and every call.
- Turns, their timeline items, messages and memories stay in Core. The text and the recorded requests of the session go into the object.
- A chat that goes on gets the text back from the store. When the object is gone, it gets the text from Langfuse, without the recorded requests. While neither gives it, the new request waits. No chat starts again from zero.
- Before Core deletes an object for its age, it compares the session with Langfuse. When Langfuse does not have the session as it was sent, the session comes back to Core, Core sends it again, and it moves again. This needs the move and the export of conversations on, and every recorded request of the session. When Core cannot do this, the object stays, and the log has a line each day.
- When a user deletes a session, its object is deleted at once. When the store does not answer, the next daily run does it, also with `CAPTURE_ARCHIVE_EXPIRY=off`. Core tells from the stored messages whose a session is: the object of a session without any stored message stays until its days are over.

Limits:

- The export of the captured sessions (`export` of a device login) gives the turns of a moved session without the recorded requests and replies that went into the object. A session that came back from Langfuse has lost them for good.
- `sessions.db` does not become smaller. It uses the free space again.
- A session of about 5,000 calls or more can hold Core for about 0.3 s when it moves.
- After a session moved, do not run a Core image that was built before the archive: it does not know that the text is in the store. Turn the switches `off` instead and keep the six values.

## Deploy path

A push to `master` runs `.github/workflows/deploy.yml`. It builds and pushes
`ghcr.io/kevinle128/agent-memory-{core,hub,proxy}:<short-sha>` for the services whose sources changed, then
commits the new `newTag` of those services in `kustomization.yaml` to `master` with `[skip ci]`. A service
that did not change keeps its tag, so Argo CD does not restart its pod: a proxy-only change no longer
rolls Core and the Hub. Argo CD syncs the change (about 3 minutes). The Komodo files under
`deploy/komodo/` stay for the rollback window; nothing calls them.

`.github/scripts/changed-services.sh` decides what changed. It compares the commit with the commit of the tag
that runs now (the `newTag`), so a change is never lost after a failed run. A service is built from:

| Service | Inputs |
|---|---|
| `core` | `MemoryCore/` |
| `hub` | `MemoryPanel/`, `MemoryKnowledge/`, `deploy/compose/Hub.Dockerfile` (and its `.dockerignore`), `deploy/panel-knowledge-combined/start-combined.sh`, `deploy/panel-knowledge-combined/README.md` |
| `proxy` | `MemoryProxy/`, `deploy/compose/Proxy.Dockerfile` (and its `.dockerignore`) |

The build matrix holds only the changed services, so a failing build of one service cannot block another, and
a push that changes none builds and tags nothing. An unknown tag rebuilds the service. Run the workflow by hand with `all` set to build all three. Change the
script when a Dockerfile starts to copy another path. A change to `deploy/k8s/` alone builds nothing; Argo CD
applies it directly.

`config/core.yaml` is a copy of `deploy/compose/core.yaml` (Kustomize cannot read outside this folder);
change both while Komodo remains a rollback path.

## One-time switch of the proxy from `hostPort` to the Service

The first rollout that carries this change cannot be zero-downtime. The pod that runs now has the old
template and the old shutdown code: it holds `hostPort` 8096, it has no `preStop` sleep and its SIGTERM handler
exits at once. A `hostPort` is a port mapping of the container network plugin that sits in front of the
Service rules. Until the old pod exits, new connections and open ones to `100.88.18.71:8096` still go to the
old pod, even when the new pod is Ready. When the old pod exits the mapping goes and traffic moves to the
Service.

- Expected impact, from the local test: requests that are open at that moment end (streams, the Codex
  WebSocket; clients retry), and about 1 new request fails in a gap of 2 s or less. The total is a few seconds,
  not the minute of a `Recreate` rollout.
- Schedule it off-peak, once. Pause auto-sync before the merge (`argocd app set agent-memory --sync-policy none`),
  merge, run `argocd app sync agent-memory` at the chosen time, then turn auto-sync on again
  (`argocd app set agent-memory --sync-policy automated --auto-prune --self-heal`). Every later rollout drains.
- Checks after it: `$K rollout status deploy/proxy`; `$K get svc proxy -o jsonpath='{.spec.externalIPs}'` prints
  `["100.88.18.71"]`; `curl -fsS http://100.88.18.71:8096/health` and
  `curl -fsS https://am.vtczone.vn/health` (public) and `curl -fsS https://vtc.taildae6a9.ts.net:8097/health`
  (tailnet) answer; on the node `ss -ltnp | grep :8096` prints
  nothing and `iptables-save | grep CNI-HOSTPORT | grep 8096` prints nothing; a `curl` to the public IP of
  the node on port 8096 is refused.

## Proxy setting `POOL_VIA_PROXY_DISABLED`

`POOL_VIA_PROXY_DISABLED` is a string, `"true"` or `"false"`; the default is `"false"`. The init container of the
proxy sets it in `proxy.yaml` (`render-config`), and `config/render.js` writes it to `subscriptionPool.poolViaProxyDisabled`
of the rendered `/rendered/config.yaml`. The proxy also reads the environment variable when the YAML key is absent.
A value other than `"true"` or `"false"` stops the start.

- `"false"`: the proxy serves requests from the subscription pool (Claude Code, Codex, Antigravity) as before.
- `"true"`: the proxy refuses such a request with 403, before it picks a pool account or calls the provider. The body
  has the error shape of the client (Anthropic `permission_error`; OpenAI/Codex `permission_error` with code
  `plugin_update_required`; Google `PERMISSION_DENIED`) and tells the user to update the Agent Memory plugin in Paseo.
  A Codex WebSocket upgrade gets the same 403. The proxy logs one line per user and client each minute.
- Not affected: requests that do not use the pool (own API key or model provider), `/v1/devices/recall`, memory,
  health, admin and Panel routes, hook reports.

Change the value to `"true"` only after the plugin version that pushes the pool logins to the Devices is released.
Rollback: set it back to `"false"` and let Argo CD sync; the proxy pod restarts.

## Proxy setting `MODEL_API_DISABLED`

`MODEL_API_DISABLED` is a string, `"true"` or `"false"`; the default is `"false"`. It is set in `proxy.yaml`
(`render-config`) like `POOL_VIA_PROXY_DISABLED`, and `config/render.js` writes it to `modelApiDisabled` of the rendered
`/rendered/config.yaml`. The template needs the variable: the init container stops when it is missing. The proxy also reads
the environment variable when the YAML key is absent. A value other than `"true"` or `"false"` stops the start.

- `"false"`: the proxy forwards model requests as before.
- `"true"`: the proxy refuses every model request with 403 (pool or own credential, HTTP and the Codex WebSocket, the
  AntiGravity model list, `/direct/*` and the catch-all), before the identity lookup and any upstream call. The body tells the
  user to update the Agent Memory plugin in Paseo. One log line per user and client each minute.
- Not affected: `/v1/devices/recall`, `/<agent>/<spaceId>/v3/hook/*`, `/setup/*`, health, bridges, admin and Panel routes.

Rollback: set it back to `"false"` and let Argo CD sync; the proxy pod restarts.

## Secret `agent-memory-secrets`

Create it by hand from the OMB Vault (`omb secrets`); never commit a value. Each key is the compose
variable name. The Komodo variable is `AGENT_MEMORY_<key>`; the Vault entry has the same name unless the
table says otherwise.

| Key | Used by | Vault entry |
|---|---|---|
| `MEMORY_CORE_GATEWAY_API_KEY` | core, hub, proxy | `AGENT_MEMORY_MEMORY_CORE_GATEWAY_API_KEY` |
| `MEMORY_LLM_BASE_URL` | core, hub | `AGENT_MEMORY_MEMORY_LLM_BASE_URL` |
| `MEMORY_LLM_API_KEY` | core, hub | `AGENT_MEMORY_MEMORY_LLM_API_KEY` |
| `MEMORY_LLM_MODEL` | hub (Core has its model in `memory-core.yaml`) | `AGENT_MEMORY_MEMORY_LLM_MODEL` |
| `ANTIGRAVITY_OAUTH_CLIENT_ID` | core | `AGENT_MEMORY_ANTIGRAVITY_OAUTH_CLIENT_ID` |
| `ANTIGRAVITY_OAUTH_CLIENT_SECRET` | core | `AGENT_MEMORY_ANTIGRAVITY_OAUTH_CLIENT_SECRET` |
| `KNOWLEDGE_SERVICE_KEY` | hub | `AGENT_MEMORY_KNOWLEDGE_SERVICE_KEY` |
| `KNOWLEDGE_PUBLIC_BASE_URL` | hub | `AGENT_MEMORY_KNOWLEDGE_PUBLIC_BASE_URL` |
| `TDAI_PROXY_ADMIN_API_KEY` | hub, proxy | `AGENT_MEMORY_TDAI_PROXY_ADMIN_API_KEY` |
| `PANEL_EXT_VTC_PRIVATE_KEY` | hub | `VTC_SSO_AGENT_MEMORY_PRIVATE_KEY` |
| `PANEL_EXTENSIONS_SYSTEM_USER_KEY` | hub | `AGENT_MEMORY_SYSTEM_ADMIN_USER_KEY` |
| `DEVICE_LOGIN_KEYS` (optional while the feature is off) | core | `AGENT_MEMORY_DEVICE_LOGIN_KEYS` |
| `TDAI_METADATA_DEFAULT_TEAM_NAME` (optional) | core | `AGENT_MEMORY_TDAI_METADATA_DEFAULT_TEAM_NAME` |
| `PANEL_LANGFUSE_PROJECT_URL` (optional) | hub | `AGENT_MEMORY_PANEL_LANGFUSE_PROJECT_URL` |

Check the Vault entry names against the Komodo Variables before you create the Secret. The proxy init
container stops with a clear error when one of its four variables is empty. `DEVICE_LOGIN_KEYS` is the
encryption keyring of the device feature (the capture history of the Devices), `<id>:<base64 of 32 random bytes>` (several keys separated by commas; the
first is the active one unless `DEVICE_LOGIN_ACTIVE_KEY_ID` says otherwise). Core refuses to start the feature
without it. Create it before you set `DEVICE_LOGINS_ENABLED` to `"true"`, and back up `metadata.db*` first.

Create the Secret from a file or from `omb secrets run`, for example:

```bash
k3s kubectl -n agent-memory create secret generic agent-memory-secrets \
  --from-literal=MEMORY_CORE_GATEWAY_API_KEY="$MEMORY_CORE_GATEWAY_API_KEY" ...
```

## Cutover (Komodo to K3s)

The cutover ran on 2026-12-06 and succeeded. It was done by one script that ran on the node as root,
not by the manual steps of the first draft. Reasons:

- The session that ran the cutover sent its own traffic through the old proxy. Stopping that proxy by hand
  would cut the session in the middle of the work, so the script runs on the server and does not depend on it.
- The manifests use `hostPort`. A K3s pod with `hostPort` takes the port from the old container as soon as it
  starts, or fails to start while the old container still holds the port. The old containers must be stopped
  before `kubectl apply`.

Prerequisites on the node `vtc-dev`: `KUBECONFIG=/etc/rancher/k3s/k3s.yaml`, the namespace and the Secret
(table above), the Argo CD repo credential, and `sqlite3` (`apt install sqlite3`; the CLI was missing before
the cutover and the node now has 3.45.1). `migrate-accounts.sh` stops with exit 2 when `sqlite3` is missing
and prints the version it uses; it works on SQLite 3.45 and later. The old Core data is in the Docker volume
`agent-memory-core-data`; its metadata database is `<volume>/metadata/tdai_metadata_default/metadata.db`.
`K="k3s kubectl -n agent-memory"`.

Steps of the script, in order:

1. Pre-initialise the Core schema. Start a one-off pod of the Core image without `hostPort` on the PVC
   `memory-core-data`, wait until it has created the schema in the empty volume, then delete it. The final
   Core pods then start on a database that already has its tables, and the migration has a destination.
2. `docker stop` the old `proxy`, `memory-hub` and `memory-core` containers (stop, do not remove; keep the volumes).
3. Back up the old database: `mkdir -p ~/backups/$(date +%F)-pre-k3s && sqlite3 <old metadata.db> ".backup ~/backups/$(date +%F)-pre-k3s/metadata.db"`.
4. Migrate the accounts, with the new Core not running (path of the new database:
   `/var/lib/rancher/k3s/storage/pvc-*_agent-memory_memory-core-data/metadata/tdai_metadata_default/metadata.db`):
   `./migrate-accounts.sh ~/backups/<date>-pre-k3s/metadata.db <new metadata.db>`.
   The script saves `<new>.pre-migrate.<time>`, copies the tables with `INSERT OR IGNORE` (it never changes a
   destination row) and exits 1 on any difference; a failed check prints `CHECK FAILED: <check> (<count>)`
   for each failing check and then rolls back. Before it writes, it lists source rows that collide with a
   different destination row (table, index and id only, no secret) and stops without writing;
   `--allow-conflicts` writes the other rows and keeps the destination row. A rerun on identical data is safe.
   Do not start Core after a non-zero exit. `entity_users` and `entity_teams` live in `vectors.db`; if the
   Panel needs them, add the old and new `vectors.db` of the `default` instance as third and fourth arguments.
   `--replace-fresh-admin` deletes the system admin that a new Core creates at first start (with its keys,
   team and members) so that the old admin and its key `PANEL_EXTENSIONS_SYSTEM_USER_KEY` are kept. The cutover
   did not need it: the fresh Core had no system admin.
5. Wait until `ss -ltnp | grep -E ':(8420|8125|8424|8096)\b'` prints nothing.
6. `kubectl apply -k deploy/k8s`.
7. Health gate: poll the four health endpoints (see Validation) and wait for all pods Ready. On a timeout or a
   failed check the script rolls back to the old containers (see Rollback).
8. After the gate passes, register the Argo CD app with auto-sync off and sync once by hand:
   `sed '/automated:/,/selfHeal: true/d' argocd-application.yaml | kubectl apply -f -` then
   `argocd app sync agent-memory`. Then turn on auto-sync:
   `argocd app set agent-memory --sync-policy automated --auto-prune --self-heal`.
   Keep the old containers stopped for 48 h, then remove them.

## Validation

- Argo CD app `agent-memory` Healthy and Synced; all four pods Ready.
- `curl -fsS http://100.88.18.71:8420/health`, `:8125/health`, `:8424/health`, `:8096/health` each answer.
- Hub to Core and proxy to Core: the Panel loads teams; a proxy request with a user key passes auth.
- Redis: the pod is Ready; `$K exec deploy/redis -- redis-cli config get appendonly` says `yes` and
  `redis-cli config get notify-keyspace-events` says `Ex`.
- The device WebSocket through the public HTTPS address `https://am.vtczone.vn` (the tailnet address
  `https://vtc.taildae6a9.ts.net:8097` still works).
- Panel login with VTC SSO at `https://am.vtczone.vn`; `GET /api/v1/extensions` lists `vtc` as `active`. A browser
  page request on the tailnet address `https://vtc.taildae6a9.ts.net:8126` redirects to the public address;
  `/api/*` and `/health` on it do not redirect.
- One user logs in with a key and sees the teams; the pool accounts are listed.
- A merge to `master` changes the tags in `kustomization.yaml` and the pods run the new tag within about 5 minutes.

## Rollback

1. Pause Argo CD first: `argocd app set agent-memory --sync-policy none` (or revert the Git change).
2. `$K scale deploy --all --replicas=0`; wait until the pods are gone and `ss -ltnp` shows the ports 8420, 8125 and
   8424 free. Then `$K delete svc proxy`: the port 8096 is not a host listener any more, so `ss` never shows it,
   and while the Service exists with no endpoints kube-proxy rejects traffic to `100.88.18.71:8096`. Wait a few
   seconds after the delete for kube-proxy to remove that rule before you start the Komodo stack.
3. Start the Komodo stack `agent-memory` with its original volumes. Check that only one stack answers on each port.

## Panel callback and key sign-in auth

- `POST /api/v1/knowledge/status-callback` needs `Authorization: Bearer <KNOWLEDGE_SERVICE_KEY>`. `memory-hub.yaml` already sets `KNOWLEDGE_SERVICE_KEY` and `KNOWLEDGE_AUTH_TOKEN` from the same Secret key (`KNOWLEDGE_SERVICE_KEY`), so no new Secret or env is needed. If the Secret value is empty, the Panel refuses every callback. A callback that was in flight during a rollout and came from an old Knowledge process without the header gets 401; the sender retries once and then logs the failure, and the next ingest or sync sends a new callback.
- `POST /api/v1/auth/user-key/login` and `/preview` accept only the key of an admin account and never create a user.
