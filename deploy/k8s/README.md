# Agent-Memory on K3s (`common-dev`)

Kustomize base for the namespace `agent-memory`. Argo CD deploys it from `master`, path `deploy/k8s`.
The cluster, Argo CD and Rancher are described in the operator repo `docs/blr-k3s-deploy.md`.

| Workload | Port on the node (`100.88.18.71`) | Service | Volume (`local-path`, RWO) |
|---|---|---|---|
| `memory-core` | 8420 | `memory-core:8420` | `memory-core-data` 50 Gi at `/data/tdai-memory` |
| `memory-hub` | 8125 (Panel), 8424 (Knowledge) | `memory-hub:8125`, `:8424` | `memory-hub-data` 5 Gi at `/data/knowledge` |
| `proxy` (until it is removed) | 8096 | `proxy:8096` | `proxy-data` 1 Gi at `/data/tdai-memory-proxy` |
| `redis` (AOF on, `notify-keyspace-events Ex`) | none | `redis:6379` | `redis-data` 1 Gi at `/data` |

All Deployments use `replicas: 1` and `strategy: Recreate`. The host ports are `hostPort` entries with
`hostIP: 100.88.18.71`; `tailscale serve` (`:8126 -> 8125`, `:8097 -> 8096`) is unchanged. Core stays on
`stateBackend: local` in `config/core.yaml`: Core has no Redis integration yet, so it gets no Redis
settings. Only the `redis` pod and its PVC are deployed. The PVCs carry `Prune=false`, so removing one from Git never deletes data.

## Deploy path

A push to `master` runs `.github/workflows/deploy.yml`. It builds and pushes
`ghcr.io/kevinle128/agent-memory-{core,hub,proxy}:<short-sha>`, then commits the new `newTag` values in
`kustomization.yaml` to `master` with `[skip ci]`. Argo CD syncs the change (about 3 minutes). The
Komodo files under `deploy/komodo/` stay for the rollback window; nothing calls them.
`config/core.yaml` is a copy of `deploy/compose/core.yaml` (Kustomize cannot read outside this folder);
change both while Komodo remains a rollback path.

## Secret `agent-memory-secrets`

Create it by hand from the OMB Vault (`omb secrets`); never commit a value. Each key is the compose
variable name. The Komodo variable is `AGENT_MEMORY_<key>`; the Vault entry has the same name unless the
table says otherwise.

| Key | Used by | Vault entry |
|---|---|---|
| `MEMORY_CORE_GATEWAY_API_KEY` | core, hub, proxy | `AGENT_MEMORY_MEMORY_CORE_GATEWAY_API_KEY` |
| `MEMORY_LLM_BASE_URL` | core, hub | `AGENT_MEMORY_MEMORY_LLM_BASE_URL` |
| `MEMORY_LLM_API_KEY` | core, hub | `AGENT_MEMORY_MEMORY_LLM_API_KEY` |
| `MEMORY_LLM_MODEL` | core, hub | `AGENT_MEMORY_MEMORY_LLM_MODEL` |
| `LANGFUSE_HOST` | core, proxy | `AGENT_MEMORY_LANGFUSE_HOST` |
| `LANGFUSE_PUBLIC_KEY` | core, proxy | `AGENT_MEMORY_LANGFUSE_PUBLIC_KEY` |
| `LANGFUSE_SECRET_KEY` | core, proxy | `AGENT_MEMORY_LANGFUSE_SECRET_KEY` |
| `ANTIGRAVITY_OAUTH_CLIENT_ID` | core | `AGENT_MEMORY_ANTIGRAVITY_OAUTH_CLIENT_ID` |
| `ANTIGRAVITY_OAUTH_CLIENT_SECRET` | core | `AGENT_MEMORY_ANTIGRAVITY_OAUTH_CLIENT_SECRET` |
| `KNOWLEDGE_SERVICE_KEY` | hub | `AGENT_MEMORY_KNOWLEDGE_SERVICE_KEY` |
| `KNOWLEDGE_PUBLIC_BASE_URL` | hub | `AGENT_MEMORY_KNOWLEDGE_PUBLIC_BASE_URL` |
| `TDAI_PROXY_ADMIN_API_KEY` | hub, proxy | `AGENT_MEMORY_TDAI_PROXY_ADMIN_API_KEY` |
| `PANEL_EXT_VTC_PRIVATE_KEY` | hub | `VTC_SSO_AGENT_MEMORY_PRIVATE_KEY` |
| `PANEL_EXTENSIONS_SYSTEM_USER_KEY` | hub | `AGENT_MEMORY_SYSTEM_ADMIN_USER_KEY` |
| `TDAI_METADATA_DEFAULT_TEAM_NAME` (optional) | core | `AGENT_MEMORY_TDAI_METADATA_DEFAULT_TEAM_NAME` |
| `PANEL_LANGFUSE_PROJECT_URL` (optional) | hub | `AGENT_MEMORY_PANEL_LANGFUSE_PROJECT_URL` |

Check the Vault entry names against the Komodo Variables before you create the Secret. The proxy init
container stops with a clear error when one of its four variables is empty. The login encryption key of
a later phase is added to this Secret under its own key; no manifest reads it yet.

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
- The device WebSocket through the published HTTPS address `https://vtc.taildae6a9.ts.net:8097`.
- Panel login with VTC SSO at `https://vtc.taildae6a9.ts.net:8126`; `GET /api/v1/extensions` lists `vtc` as `active`.
- One user logs in with a key and sees the teams; the pool accounts are listed.
- A merge to `master` changes the tags in `kustomization.yaml` and the pods run the new tag within about 5 minutes.

## Rollback

1. Pause Argo CD first: `argocd app set agent-memory --sync-policy none` (or revert the Git change).
2. `$K scale deploy --all --replicas=0`; wait until the pods are gone and `ss -ltnp` shows the four ports free.
3. Start the Komodo stack `agent-memory` with its original volumes. Check that only one stack answers on each port.
