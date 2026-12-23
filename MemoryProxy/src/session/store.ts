/**
 * SessionStore — L1 in-memory cache for session initialization state.
 *
 * Two-layer persistence:
 *   - L2a: `SessionRepo` — full SessionInitState (30 min pending TTL)
 *   - L2b: `BindingRepo` — minimal id-group binding, used for waking sleeping
 *          conversations (currently permanent under nottl/ prefix)
 *
 * See docs/design/2026-07-10-cos-ttl-nottl-split-plan.md §4.3.
 *
 * ── A session belongs to its user ─────────────────────────────────────────
 * The key of a state in memory, of a recovery in progress and of a stored row is
 * space, user, client and session id. A caller names the user with {@link SessionStore.forUser}
 * or with the identity of `getOrRecover` / `peekForTeam`; a keyId is `${agentSource}:${sessionId}`.
 * Readers that have a session id and no user (the bridges, refresh-cache, force-archive) use
 * {@link SessionStore.getForLastUser}.
 */

import type { SessionInitState, SessionInfo, AgentDetail, TaskDetail } from "./types.js";
import { getSessionRepo, type SessionRepo } from "../db/sessionRepo.js";
import type { BindingOwner, BindingRepo, SessionBinding } from "../db/binding-repo.js";
import type { MetadataClient } from "../meta/client.js";
import { isDshRuntimeContextSnapshot } from "../common/user-query-extractor.js";
import type { PresetIdentity } from "./preset.js";

const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Identity tuple used by every Repo call (SessionRepo / BindingRepo).
 *
 * `spaceId` 是 P4 (kernel-sts) 新增字段，用于 STS 权限按 space 隔离时的 key 拼接。
 * 老 caller 不传时视作 `""`（空串），Repo 内部会用 `_default` 兜底段处理。
 */
export interface SessionIdentity {
  userId: string;
  agentSource: string;
  sessionId: string;
  spaceId?: string;
}

/** Extract spaceId from identity, defaulting to `""` for repo helpers. */
function spaceOf(id: SessionIdentity): string {
  return id.spaceId ?? "";
}

/** Context passed to getOrRecover for recovery. */
export interface RecoveryContext {
  /** MetadataClient for kernel agent/task get during recovery. */
  metadataClient?: MetadataClient;
  /** Full message history for fallback recovery via form-envelope scan. */
  messages?: Record<string, unknown>[];
  /**
   * Identity pre-parsed from request headers (x-team-id/x-agent-id/x-task-id).
   * When present, history-scan is skipped: header-identity agents (e.g. Pi)
   * carry no interactive form markers, so scanning would unconditionally bypass
   * them. Instead we defer to handleSessionInit (the headerAutoSelect path).
   */
  presetIdentity?: PresetIdentity;
}

/**
 * What the session store knows about the team of a session, for routing only.
 *   - `none`: no state of this user for this session.
 *   - `pending`: a registration form is open; `teamId` is the team the user chose so far.
 *   - `registered`: init is final. `teamId` is the registered team, or the team the user chose
 *     before a bypass. Null when the session was bypassed without a chosen team.
 */
export type SessionTeamPeek =
  | { state: "none" }
  | { state: "pending"; teamId: string | null }
  | { state: "registered"; teamId: string | null };

/** The key in memory. JSON keeps the four parts apart, whatever characters they hold. */
function memoryKey(id: SessionIdentity): string {
  // Stored rows name an empty space "_default".
  const space = spaceOf(id) === "_default" ? "" : spaceOf(id);
  return JSON.stringify([space, id.userId || "anonymous", id.agentSource, id.sessionId]);
}

function keyIdOf(id: SessionIdentity): string {
  return `${id.agentSource}:${id.sessionId}`;
}

/** Space part of a memory key: stored rows name an empty space "_default". */
function normSpace(spaceId: string | undefined): string {
  return !spaceId || spaceId === "_default" ? "" : spaceId;
}

/** Key of the last-user index of one space. */
function spaceKeyIdOf(spaceId: string | undefined, keyId: string): string {
  return JSON.stringify([normSpace(spaceId), keyId]);
}

function ownerOf(id: SessionIdentity): BindingOwner {
  return { userId: id.userId, agentSource: id.agentSource };
}

/**
 * Whether the shared record is one that a request may resume from: the user's own, or a bypass that
 * names no user; and of this client, when it names one.
 */
function sharedIsFor(shared: SessionBinding, id: SessionIdentity): boolean {
  if (shared.agentSource && shared.agentSource !== id.agentSource) return false;
  return shared.userId ? shared.userId === id.userId : shared.outcome === "bypassed";
}

/** A stored row without a user takes it from its key; a row that names another user is not used. */
function isStateOf(state: SessionInitState, userId: string): boolean {
  const stored = state.userId ?? state.sessionInfo?.user_id;
  return !stored || !userId || stored === userId;
}

/** The sessions of one user in one space. */
export interface UserSessions {
  get(keyId: string): SessionInitState | undefined;
  set(keyId: string, state: SessionInitState): Promise<void>;
  /** For a reset: after it, no binding brings the old choice back. */
  forgetBinding(keyId: string): Promise<void>;
}

function peekOfState(state: SessionInitState): SessionTeamPeek {
  if (state.status === "initialized") {
    const teamId = state.bypassed
      ? state.selectedTeamId ?? state.sessionInfo?.team_id
      : state.sessionInfo?.team_id;
    return { state: "registered", teamId: teamId || null };
  }
  return { state: "pending", teamId: state.selectedTeamId || null };
}

export class SessionStore {
  private states = new Map<string, { identity: SessionIdentity; state: SessionInitState }>();
  /** keyId → memory key of the user who used the id last, for readers that have no user. */
  private lastUser = new Map<string, string>();
  /** [space, keyId] → memory key of the user who used the id last in that space. */
  private lastUserInSpace = new Map<string, string>();
  private ttlMs: number;
  private repo?: SessionRepo;
  private bindingRepo?: BindingRepo;
  private recoveryInFlight = new Map<string, Promise<SessionInitState | undefined>>();

  constructor(
    ttlMs: number = DEFAULT_TTL_MS,
    repo?: SessionRepo,
    bindingRepo?: BindingRepo,
  ) {
    this.ttlMs = ttlMs;
    this.repo = repo;
    this.bindingRepo = bindingRepo;
  }

  /** Attach BindingRepo late (called after Redis / storage activation). */
  setBindingRepo(repo: BindingRepo): void {
    this.bindingRepo = repo;
  }

  /**
   * 让 skill/memory bridge 拿到同一份 BindingRepo 实例。
   *
   * bridge L2 fallthrough 从这里拿 —— 保证 injection pipeline 装配时的 Kv/Redis
   * 实例、单元测试注入的 mock 都能被 bridge 直接读到,不用重新构造。
   */
  getBindingRepo(): BindingRepo | undefined {
    return this.bindingRepo;
  }

  forUser(userId: string | null | undefined, spaceId?: string): UserSessions {
    const identity = (keyId: string): SessionIdentity => {
      const at = keyId.indexOf(":");
      return {
        userId: userId || "anonymous",
        agentSource: keyId.slice(0, at),
        sessionId: keyId.slice(at + 1),
        spaceId,
      };
    };
    return {
      get: (keyId) => this.read(identity(keyId)),
      set: (keyId, state) => this.write(identity(keyId), state),
      forgetBinding: (keyId) => this.forgetBinding(identity(keyId)),
    };
  }

  /**
   * For a reader that has a session id and no user. Gives the session of the user who used the id
   * last. With a `spaceId`, only a session of that space (or one stored without a space) counts, so a
   * request never gets the session of another space. Without one, any space, as the shared binding
   * record does.
   */
  getForLastUser(
    keyId: string,
    spaceId?: string,
  ): { state: SessionInitState; userId: string; spaceId?: string } | undefined {
    let entry: { identity: SessionIdentity; state: SessionInitState } | undefined;
    if (normSpace(spaceId)) {
      entry = this.states.get(this.lastUserInSpace.get(spaceKeyIdOf(spaceId, keyId)) ?? "");
      if (!entry) {
        const any = this.states.get(this.lastUser.get(keyId) ?? "");
        if (any && !normSpace(any.identity.spaceId)) entry = any;
      }
    } else {
      entry = this.states.get(this.lastUser.get(keyId) ?? "");
    }
    if (!entry) return undefined;
    const state = this.read(entry.identity);
    return state && { state, userId: entry.identity.userId, spaceId: entry.identity.spaceId };
  }

  private read(identity: SessionIdentity): SessionInitState | undefined {
    const key = memoryKey(identity);
    const state = this.states.get(key)?.state;
    if (!state) return undefined;

    if (state.status !== "initialized" && Date.now() - state.startedAt > this.ttlMs) {
      this.states.delete(key);
      if (this.lastUser.get(keyIdOf(identity)) === key) this.lastUser.delete(keyIdOf(identity));
      const spaceKey = spaceKeyIdOf(identity.spaceId, keyIdOf(identity));
      if (this.lastUserInSpace.get(spaceKey) === key) this.lastUserInSpace.delete(spaceKey);
      this.repo?.deleteBySessionId(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId);
      return undefined;
    }

    return state;
  }

  private remember(identity: SessionIdentity, state: SessionInitState): void {
    const key = memoryKey(identity);
    this.states.set(key, { identity, state });
    this.markLastUser(identity, key);
  }

  /** Records `key` as the last user of the id, globally and in its space. */
  private markLastUser(identity: SessionIdentity, key: string, onlyIfAbsent = false): void {
    const keyId = keyIdOf(identity);
    const spaceKey = spaceKeyIdOf(identity.spaceId, keyId);
    if (!onlyIfAbsent || !this.lastUser.has(keyId)) this.lastUser.set(keyId, key);
    if (!onlyIfAbsent || !this.lastUserInSpace.has(spaceKey)) this.lastUserInSpace.set(spaceKey, key);
  }

  /**
   * 把 recovery source 挂到 state 的**非可枚举**字段上——handler 侧读取
   * `state.__recoverySource` 语义不变，但 `deepEqual` / `JSON.stringify` /
   * `Object.keys` 都不会看到这一枚 transient marker，避免测试断言"恢复后
   * state 与原 state 完全等价"因新增字段挂掉。
   */
  private tagRecoverySource<T extends SessionInitState>(
    state: T,
    src: NonNullable<SessionInitState["__recoverySource"]>,
  ): T {
    const copy = { ...state } as T;
    Object.defineProperty(copy, "__recoverySource", {
      value: src,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    return copy;
  }

  /**
   * L1 write + L2a await write-through + L2b fire-and-forget binding。
   *
   * ⚠ 契约：`await set(...)` 完成时，L2a repo 已被 await（成功或静默失败）。
   * 见 2026-07-13 修复：原来 fire-and-forget 语义在多节点部署下会让 pod A
   * 关流时 COS PUT 还在飞，pod B 的 turn-2 因 L2a miss 直接掉进 tryHistoryScan
   * 兜底 → bypass → 请求透传 LLM。
   *
   * L2b binding 仍是 fire-and-forget —— 只在 `initialized` 状态写入，属于
   * "小纸条"型持久化，用于长睡对话唤醒；写延迟不影响 pending 状态跨节点恢复。
   */
  private async write(identity: SessionIdentity, state: SessionInitState): Promise<void> {
    // `__recoverySource` is a transient hint produced by getOrRecover() only,
    // and must not leak into L1/L2a/L2b persistence. Strip it defensively here
    // so future callers who forward a getOrRecover() result into set() don't
    // pollute the repo (业务 caller 目前都从 get() 拿 state，本身没有该
    // 字段；这里是最后一道兜底).
    if (state.__recoverySource !== undefined) {
      const { __recoverySource: _drop, ...clean } = state;
      void _drop;
      state = clean as SessionInitState;
    }
    if (!state.userId) state = { ...state, userId: identity.userId };
    // resetFlow / resetEpoch 自动继承 —— pre-hook 写入这两个字段后,form 流程会
    // 经过多次 state 转换（pending_asset_confirm → pending_team_select → ...）,
    // 每次转换点若手工 new 一个 state 对象很容易漏掉这俩字段,导致 completeRegistration
    // 拿到 resetFlow=undefined,handler 侧就无法识别"这是 reset 引导的完成回合"→
    // 请求被透传给 LLM 产生幻觉响应。
    // 保守做法：只在新 state 未显式声明这俩字段（值为 undefined）时,从旧 state
    // 继承一次。显式传 false / 具体值的 caller 不会被覆盖。
    const prev = this.states.get(memoryKey(identity))?.state;
    if (prev) {
      if (state.resetFlow === undefined && prev.resetFlow !== undefined) {
        state = { ...state, resetFlow: prev.resetFlow };
      }
      if (state.resetEpoch === undefined && prev.resetEpoch !== undefined) {
        state = { ...state, resetEpoch: prev.resetEpoch };
      }
    }
    this.remember(identity, state);
    // L2a write-through —— MUST await；见方法头注释。
    // 二次防御性 catch：契约要求实现方（KvSessionRepo / RedisSessionRepo /
    // SqliteSessionRepo）内部静默降级不抛，但接口层再兜一层，保证任何后来
    // 新增的 repo 或 test-mock 都不会把异常泄给 44 处 `await store.set(...)`
    // caller —— L1 已成功写入，主流程不因 L2a 写失败挂掉。
    if (this.repo) {
      try {
        await this.repo.upsert(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId, state);
      } catch (err) {
        console.warn(
          `[session] L2a upsert failed for ${keyIdOf(identity)}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
    // L2b: only write binding on terminal states
    // await 而非 fire-and-forget，保持与 L2a 一致的契约：
    // `await set(...)` return 时，L1 / L2a / L2b 三层都已 durable。
    // 每个 session 只会在初始化终态触发一次，成本可控。
    if (state.status === "initialized") {
      // agentSource / userKey 现在存进 binding 内部字段(不再在 key 里),
      // 让 bridge 只凭 (spaceId, sessionId) 就能反查回完整身份。
      // 见 docs/design/2026-08-03-binding-flatten.md。
      const binding: SessionBinding = state.bypassed
        ? {
            outcome: "bypassed",
            userId: identity.userId,
            // A bypassed session keeps the team it chose (no sessionInfo), so peekForTeam can find it.
            teamId: state.selectedTeamId ?? state.sessionInfo?.team_id,
            agentId: state.sessionInfo?.agent_id,
            taskId: state.sessionInfo?.task_id,
            agentSource: identity.agentSource,
            userKey: state.sessionInfo?.user_key,
          }
        : {
            outcome: "initialized",
            userId: identity.userId,
            teamId: state.sessionInfo?.team_id,
            agentId: state.sessionInfo?.agent_id,
            taskId: state.sessionInfo?.task_id,
            agentSource: identity.agentSource,
            userKey: state.sessionInfo?.user_key,
          };
      await this.writeBinding(identity, binding);
    }
  }

  /** The own record first, then the shared one. */
  private async writeBinding(identity: SessionIdentity, binding: SessionBinding): Promise<void> {
    await this.guardBinding(identity, "write", (repo) =>
      repo.putOwnBinding(spaceOf(identity), identity.sessionId, ownerOf(identity), binding));
    await this.writeSharedBinding(identity, binding);
  }

  private async writeSharedBinding(identity: SessionIdentity, binding: SessionBinding): Promise<void> {
    await this.guardBinding(identity, "keep", (repo) => this.keepSharedBinding(repo, identity));
    await this.guardBinding(identity, "write", (repo) => repo.putBinding(spaceOf(identity), identity.sessionId, binding));
  }

  /**
   * Before the shared record changes, keeps what it holds for another user or client as the own
   * record of that one, unless they have one. Returns the shared record.
   */
  private async keepSharedBinding(repo: BindingRepo, identity: SessionIdentity): Promise<SessionBinding | null> {
    const shared = await repo.getBinding(spaceOf(identity), identity.sessionId);
    if (shared?.userId) {
      const owner = { userId: shared.userId, agentSource: shared.agentSource ?? identity.agentSource };
      if (owner.userId !== identity.userId || owner.agentSource !== identity.agentSource) {
        await repo.keepOwnBinding(spaceOf(identity), identity.sessionId, owner, shared);
      }
    }
    return shared;
  }

  private async forgetBinding(identity: SessionIdentity): Promise<void> {
    // The shared record first: once the own one is gone, nothing may remain that would be kept again.
    await this.guardBinding(identity, "delete", async (repo) => {
      const shared = await this.keepSharedBinding(repo, identity);
      // Only a record of this owner: the user and the client of the reset, where it names them.
      if (
        shared &&
        (!shared.userId || shared.userId === identity.userId) &&
        (!shared.agentSource || shared.agentSource === identity.agentSource)
      ) {
        await repo.deleteBinding(spaceOf(identity), identity.sessionId);
      }
    });
    await this.guardBinding(identity, "delete", (repo) =>
      repo.deleteOwnBinding(spaceOf(identity), identity.sessionId, ownerOf(identity)));
  }

  /** A binding that can not be written is logged and stops no request. */
  private async guardBinding(
    identity: SessionIdentity,
    operation: string,
    run: (repo: BindingRepo) => Promise<unknown>,
  ): Promise<void> {
    if (!this.bindingRepo) return;
    try {
      await run(this.bindingRepo);
    } catch (err) {
      console.warn(
        `[session] L2b binding ${operation} failed for ${keyIdOf(identity)}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  cleanup(): void {
    for (const { identity } of this.states.values()) this.read(identity);
  }

  async hydrateFromDb(): Promise<number> {
    if (!this.repo) return 0;
    try {
      const rows = await this.repo.loadAllInitialized();
      let loaded = 0;
      for (const row of rows) {
        // The same rule as `probeL2a`: memory only holds a state under the key of its own user.
        if (!isStateOf(row.state, row.userId)) continue;
        const identity = {
          userId: row.userId,
          agentSource: row.agentSource,
          sessionId: row.sessionId,
          spaceId: row.spaceId || undefined,
        };
        const key = memoryKey(identity);
        if (!this.states.has(key)) {
          this.states.set(key, { identity, state: row.state });
          this.markLastUser(identity, key, true);
          loaded++;
        }
      }
      if (loaded > 0) {
        console.log(`[session-db] hydrated ${loaded} initialized session(s) from disk`);
      }
      return loaded;
    } catch (err) {
      console.warn(
        "[session-db] hydrateFromDb failed:",
        err instanceof Error ? err.message : String(err),
      );
      return 0;
    }
  }

  /**
   * Read-only look at the team of a session of the user. It reads L1, then L2a, then the L2b binding
   * rows. It never rebuilds a state from the
   * binding, never scans the history, never calls Core and never writes, so a routing decision
   * can use it before session init has run.
   *
   * An initialized L1 state answers at once. A pending L1 state is not authoritative on a
   * multi-node setup, so L2a is read first and the L1 state is the fallback when L2a has none.
   */
  async peekForTeam(keyId: string, identity: SessionIdentity): Promise<SessionTeamPeek> {
    const live = (state: SessionInitState): boolean =>
      state.status === "initialized" || Date.now() - state.startedAt <= this.ttlMs;

    const l1 = this.states.get(memoryKey(identity))?.state;
    const l1Usable = l1 !== undefined && live(l1);
    if (l1Usable && l1.status === "initialized") return peekOfState(l1);

    if (this.repo) {
      try {
        const row = await this.repo.getBySessionId(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId);
        if (row && isStateOf(row, identity.userId) && live(row)) return peekOfState(row);
      } catch {
        // A failed read counts as a miss, the same as in getOrRecover.
      }
    }
    if (l1Usable) return peekOfState(l1);

    if (this.bindingRepo) {
      try {
        const own = await this.bindingRepo
          .getOwnBinding(spaceOf(identity), identity.sessionId, ownerOf(identity))
          .catch(() => null);
        if (own) return { state: "registered", teamId: own.teamId || null };
        const shared = await this.bindingRepo.getBinding(spaceOf(identity), identity.sessionId);
        // A bypass that names no user still counts, but its team does not.
        if (shared && sharedIsFor(shared, identity)) {
          return { state: "registered", teamId: (shared.userId && shared.teamId) || null };
        }
      } catch {
        // A failed read counts as a miss.
      }
    }
    return { state: "none" };
  }

  // ── Recovery layer ──────────────────────────────────────────────────────────

  /**
   * Get session state, or attempt recovery from L2b binding if hot cache missed.
   *
   * Returns undefined when the session should be treated as truly new
   * (caller then invokes handleSessionInit to pop the form).
   *
   * Recovery chain: L1 → L2a → L2b (kernel fetch) → history-scan fallback.
   */
  async getOrRecover(
    keyId: string,
    identity: SessionIdentity,
    ctx: RecoveryContext,
  ): Promise<SessionInitState | undefined> {
    // Step 1: L1
    //
    // ⚠ Terminal 状态（`initialized`，含 `bypassed`）L1 才权威 —— 一旦定型
    // 不会再改；pending_* 状态**不能**在 L1 命中就短路，否则会踩到多节点跨
    // pod 陈旧读 bug（2026-07-14）：
    //   turn-1 打 pod A → 写 L1(A)=pending_asset_confirm + L2a
    //   turn-2 打 pod B → L2a probe 读到 pending_asset_confirm → advance 到
    //                     pending_agent_select → 写 L1(B) + L2a
    //   turn-3 又打 pod A → L1(A) 仍然是 pending_asset_confirm（pod 间无
    //                       cache-invalidation 通知）→ 若这里短路就用陈旧
    //                       state 去处理 turn-3 的 agent 答复 → extract 拿
    //                       "agent 选项文本" 去 asset_confirm 分支 →
    //                       unrecognized → session bypass → 请求原样透传给
    //                       LLM（用户观感：不选 task 就走了）。
    //
    // 修法：pending_* 无论 L1 是否命中，都必须走 probeL2a 拿权威值；probeL2a
    // 内部会 promote 覆盖 L1，之后 init.ts 的 `store.get(compositeKey)` 就能
    // 读到最新状态。L1 pending 命中作为 L2a 失败/miss 时的 last-resort fallback
    // 保留（见 Step 2 后的分支），保证同 pod 场景下 L2a 尚未落盘时不倒退。
    //
    // 代价：每轮多一次 storage GET（~50ms COS）。
    // 多节点无状态设计：L1 仅作为 L2a miss 时的降级 fallback（COS 抖动），
    // 不作为权威源。session-reset 可能在任意 pod 执行，L1 initialized 不可信。
    const l1 = this.read(identity);
    // 不对 initialized 做 L1 短路 —— 一律走 L2a 拿权威状态。

    // Step 2: L2a SessionRepo (Redis / SQLite / ProxyStorage) — full SessionInitState.
    // Startup `hydrateFromDb()` covers the single-node case, but in multi-node
    // deployments a session initialized on node A won't be in node B's L1.
    // Without this probe every such request falls through to L2b + a fresh
    // `metadataClient.getAgent/getTask` roundtrip, even though the full
    // agentDetail/taskDetail is sitting in the storage layer. Pending 状态也
    // 必须命中就返回 —— 见上面 Step 1 的多节点陈旧 L1 注释。
    if (this.repo) {
      const l2a = await this.probeL2a(keyId, identity);
      if (l2a) {
        // 只有 L1 存在**且**status 不同才算真"override stale L1"。相同 status
        // 只是 L2a 权威读回来复核一遍，属正常路径（pending_* 每轮都会走 L2a
        // probe），日志里没必要拉警报，之前的无条件 "override stale L1" 会误
        // 导观察者以为有一致性问题。
        const stale = l1 && l1.status !== l2a.status ? " (override stale L1)" : "";
        console.log(`[cache] session=${keyId} L2a hit → promote L1${stale}`);
        return this.tagRecoverySource(l2a, "l2a");
      }
    }

    // Step 2.5: L2a miss 时的 L1 降级兜底。
    //
    // L2a(COS) 抖动 / 短暂不可用时，继续走 L2b 只能拿到 binding（只在
    // initialized 写），最终 `tryHistoryScan` 无条件 bypass —— 反而更糟。
    // 这里回退到 L1 是 "宁可用略旧但可用的状态" 的 graceful degradation。
    //
    // zombie 已在 `this.read()` 内部 invalidate；L1 的 key 带 user，走到这里的 l1
    // 一定是 fresh + 本 user 的。
    if (l1) {
      this.markLastUser(identity, memoryKey(identity));
      console.log(`[cache] session=${keyId} L1 fallback (L2a miss, status=${l1.status})`);
      return this.tagRecoverySource(l1, "l1");
    }

    // Step 3: L2b Binding
    if (!this.bindingRepo) {
      console.log(`[cache] session=${keyId} miss (no bindingRepo) → history-scan`);
      const scanned = await this.tryHistoryScan(keyId, identity, ctx);
      return scanned ? this.tagRecoverySource(scanned, "history-scan") : undefined;
    }
    // The own record of this user first. The shared record holds the last user of the id, so it
    // counts only when `sharedIsFor` this request.
    const space = spaceOf(identity);
    const [own, shared] = await Promise.all([
      this.bindingRepo.getOwnBinding(space, identity.sessionId, ownerOf(identity)).catch(() => null),
      this.bindingRepo.getBinding(space, identity.sessionId).catch(() => null),
    ]);
    const binding = own ?? (shared && sharedIsFor(shared, identity) ? shared : null);
    if (!binding) {
      console.log(`[cache] session=${keyId} miss (no binding) → history-scan`);
      const scanned = await this.tryHistoryScan(keyId, identity, ctx);
      return scanned ? this.tagRecoverySource(scanned, "history-scan") : undefined;
    }
    console.log(`[cache] session=${keyId} L2b binding hit outcome=${binding.outcome} → rebuild`);

    // Async touch (refresh 30d TTL, don't await)
    if (own) void this.bindingRepo.touchOwnBinding(space, identity.sessionId, ownerOf(identity)).catch(() => {});
    if (shared?.userId === identity.userId) void this.bindingRepo.touchLastSeen(space, identity.sessionId).catch(() => {});

    // Step 3.1: bypassed outcome → construct bypass state
    if (binding.outcome === "bypassed") {
      const state: SessionInitState = {
        status: "initialized",
        keyId,
        startedAt: Date.now(),
        attemptCount: 0,
        bypassed: true,
        sessionInfo: null,
        agentDetail: null,
        taskDetail: null,
        userId: identity.userId,
        ...(binding.userId && binding.teamId ? { selectedTeamId: binding.teamId } : {}),
      };
      await this.write(identity, state);
      return this.tagRecoverySource(state, "l2b");
    }

    // Step 3.2: initialized outcome → rebuild via kernel
    const rebuilt = await this.rebuildFromBinding(keyId, identity, binding, ctx);
    // A rebuilt session is kept as the user's own record, and the shared record holds its last user.
    if (rebuilt && !rebuilt.bypassed) {
      // Without the task that the rebuild found to be gone.
      const kept = { ...binding, taskId: rebuilt.sessionInfo?.task_id };
      if (!own) {
        await this.guardBinding(identity, "keep", (repo) =>
          repo.keepOwnBinding(space, identity.sessionId, ownerOf(identity), kept));
      }
      if (shared?.userId !== identity.userId) await this.writeSharedBinding(identity, kept);
    }
    return rebuilt ? this.tagRecoverySource(rebuilt, "l2b") : undefined;
  }

  /**
   * L2a probe: read the full SessionInitState (agentDetail / taskDetail
   * included) from `SessionRepo` and, if valid, promote it back to L1.
   *
   * Returns undefined (caller should fall through to L2b) when:
   *   - the repo has no row for this key,
   *   - the stored userId disagrees with the current caller (cached identity
   *     no longer applies — same policy as L2b invalidation; row is dropped),
   *   - the row is a stale pending state past ttl (zombie session from a
   *     crashed node),
   *   - the underlying storage errored (degrade silently, same as elsewhere).
   *
   * Non-terminal statuses (`pending_*`) are ALSO returned so a form flow
   * started on node A can continue on node B.
   */
  private async probeL2a(
    keyId: string,
    identity: SessionIdentity,
  ): Promise<SessionInitState | undefined> {
    let row: SessionInitState | null;
    try {
      row = await this.repo!.getBySessionId(
        spaceOf(identity),
        identity.userId,
        identity.agentSource,
        identity.sessionId,
      );
    } catch (err) {
      // 诊断: probeL2a 报错时也 log，之前静默吞掉导致多节点 L2 miss 无迹可循
      console.log(
        `[cache] session=${keyId} L2a probe error space=${spaceOf(identity)} user=${identity.userId} src=${identity.agentSource} sid=${identity.sessionId}: ${(err as Error).message}`,
      );
      return undefined;
    }
    if (!row) {
      // 诊断: 打出实际用来查的 4 段, 方便对着 COS 里的 key 手工比对
      console.log(
        `[cache] session=${keyId} L2a miss space=${spaceOf(identity)} user=${identity.userId} src=${identity.agentSource} sid=${identity.sessionId}`,
      );
      return undefined;
    }

    // Zombie guard: pending forms past ttl are dropped (mirrors get()'s
    // in-memory ttl policy). Only pending — initialized sessions have no
    // ttl concept (users legitimately come back to old conversations).
    if (
      row.status !== "initialized" &&
      Date.now() - row.startedAt > this.ttlMs
    ) {
      console.log(
        `[session-recover] ${keyId} L2a pending expired (status=${row.status}, age=${Date.now() - row.startedAt}ms), invalidating`,
      );
      try {
        this.repo!.deleteBySessionId(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId);
      } catch {
        /* best-effort */
      }
      return undefined;
    }

    const storedUserId = row.userId ?? row.sessionInfo?.user_id;
    if (storedUserId && identity.userId && storedUserId !== identity.userId) {
      console.log(
        `[session-recover] ${keyId} L2a user mismatch (stored=${storedUserId}, current=${identity.userId}), invalidating`,
      );
      try {
        this.repo!.deleteBySessionId(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId);
      } catch {
        /* best-effort */
      }
      return undefined;
    }

    // Promote back to L1 so subsequent turns don't hit the repo at all.
    this.remember(identity, row.userId ? row : { ...row, userId: identity.userId });
    console.log(
      `[session-recover] ${keyId} L2a hit status=${row.status} (agent=${row.sessionInfo?.agent_id ?? "-"}, task=${row.sessionInfo?.task_id ?? "-"})`,
    );
    return row;
  }

  /** In-flight promise deduplication: same keyId → same rebuild promise. */
  private rebuildFromBinding(
    keyId: string,
    identity: SessionIdentity,
    binding: SessionBinding,
    ctx: RecoveryContext,
  ): Promise<SessionInitState | undefined> {
    const key = memoryKey(identity);
    const inFlight = this.recoveryInFlight.get(key);
    if (inFlight) return inFlight;
    const p = this.doRebuild(keyId, identity, binding, ctx)
      .finally(() => this.recoveryInFlight.delete(key));
    this.recoveryInFlight.set(key, p);
    return p;
  }

  private async doRebuild(
    keyId: string,
    identity: SessionIdentity,
    binding: SessionBinding,
    ctx: RecoveryContext,
  ): Promise<SessionInitState | undefined> {
    if (!ctx.metadataClient) {
      // No client → can't recover, degrade to one-shot bypass
      console.warn(`[session-recover] ${keyId} no metadataClient, one-shot bypass`);
      return {
        status: "initialized", keyId, startedAt: Date.now(),
        attemptCount: 0, bypassed: true,
        sessionInfo: null, agentDetail: null, taskDetail: null,
      };
    }

    // Step 4.2: fetch details in parallel
    const [agentR, taskR] = await Promise.allSettled([
      binding.agentId ? ctx.metadataClient.getAgent(binding.agentId) : Promise.resolve(null),
      binding.taskId ? ctx.metadataClient.getTask(binding.taskId) : Promise.resolve(null),
    ]);

    const isNotFound = (e: unknown): boolean =>
      typeof e === "object" && e !== null && (e as { notFound?: boolean }).notFound === true;

    let agentDetail: AgentDetail | null = null;
    let taskDetail: TaskDetail | null = null;
    let agentNotFound = false;
    let taskNotFound = false;
    let anyKernelError = false;

    if (agentR.status === "fulfilled") {
      if (agentR.value) {
        agentDetail = {
          id: agentR.value.agent_id,
          name: agentR.value.name,
          description: agentR.value.description ?? undefined,
          prompt: agentR.value.prompt ?? undefined,
        };
      }
    } else {
      if (isNotFound(agentR.reason)) agentNotFound = true;
      else anyKernelError = true;
    }
    if (taskR.status === "fulfilled") {
      if (taskR.value) {
        taskDetail = {
          id: taskR.value.task_id,
          name: taskR.value.title,
          description: taskR.value.description ?? undefined,
        };
      }
    } else {
      if (isNotFound(taskR.reason)) taskNotFound = true;
      else anyKernelError = true;
    }

    // Step 4.3: dispatch
    if (agentNotFound) {
      console.log(`[session-recover] ${keyId} agent ${binding.agentId} not found, deleting binding`);
      await this.forgetBinding(identity);
      return undefined;
    }
    if (anyKernelError) {
      console.warn(`[session-recover] ${keyId} kernel unavailable, one-shot bypass`);
      // Don't delete binding; return one-shot bypass to serve this request
      return {
        status: "initialized", keyId, startedAt: Date.now(),
        attemptCount: 0, bypassed: true,
        sessionInfo: null, agentDetail: null, taskDetail: null,
      };
    }
    if (taskNotFound) {
      console.log(`[session-recover] ${keyId} task ${binding.taskId} not found, keeping agent`);
      // Update binding to drop taskId
      await this.writeBinding(identity, { ...binding, userId: identity.userId, taskId: undefined });
      taskDetail = null;
    }

    // Step 4.4: construct rebuilt state
    // user_key / space_id 从 binding 恢复(2 段拍平后 binding 里也存了),
    // 让 bridge L2 fallthrough 恢复出的 SessionInfo 字段完整,memory-bridge
    // 恢复 chat_memory 检索时不再降级为 self-only。
    const sessionInfo: SessionInfo = {
      session_id: identity.sessionId,
      user_id: identity.userId,
      team_id: binding.teamId || "",
      agent_id: binding.agentId || "",
      task_id: taskDetail ? binding.taskId : undefined,
      user_key: binding.userKey,
      space_id: identity.spaceId,
      created_at: new Date().toISOString(),
    };

    const rebuilt: SessionInitState = {
      status: "initialized",
      keyId,
      startedAt: Date.now(),
      attemptCount: 0,
      bypassed: false,
      sessionInfo,
      userId: identity.userId,
      agentDetail,
      taskDetail,
    };

    // Step 4.5: write back to L1 + L2a
    this.remember(identity, rebuilt);
    // await write-through 与 SessionStore.set 保持一致契约（见其头注释）：
    // 让恢复出的 rebuilt 状态在返回前已落 L2a，避免同 session 后续轮次
    // 若又打到别的 pod 时再走一次 rebuildFromBinding 的开销。
    // 防御性 catch 见 `set()` 头注释。
    if (this.repo) {
      try {
        await this.repo.upsert(spaceOf(identity), identity.userId, identity.agentSource, identity.sessionId, rebuilt);
      } catch (err) {
        console.warn(
          `[session-recover] L2a upsert failed for ${keyId} during rebuild: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    console.log(`[session-recover] ${keyId} rebuilt from binding (agent=${binding.agentId}, task=${binding.taskId ?? "-"})`);

    return rebuilt;
  }

  /**
   * Last-resort fallback: when L2b binding is also missing but the conversation
   * has multiple user messages, scan the history for session-init form envelopes
   * to determine whether this was a bypassed session or had chosen agent/task.
   *
   * - 0-1 user messages + no assistant/tool → truly new
   * - has form markers → attempt to extract agent/task from them
   * - has history but no markers → one-shot bypass (don't re-pop the form)
   */
  private async tryHistoryScan(
    keyId: string,
    identity: SessionIdentity,
    ctx: RecoveryContext,
  ): Promise<SessionInitState | undefined> {
    // Header-identity agents (e.g. Pi) carry identity in request headers, not
    // interactive picker forms — so their history has no form markers and the
    // scan below would unconditionally bypass them. When the caller already
    // parsed a preset identity from headers, defer to handleSessionInit (the
    // headerAutoSelect path) by returning undefined instead of bypassing.
    if (ctx.presetIdentity) {
      console.log(
        `[session-recover] ${keyId} preset identity present → defer to handleSessionInit (skip history-scan)`,
      );
      return undefined;
    }
    const messages = ctx.messages ?? [];
    if (messages.length === 0) return undefined;

    // Count user messages and check for assistant/tool existence.
    // dsh (deepseek-harness) 首帧 body 里塞 3 条**非用户输入**的 role=user 元数据:
    //   - <system-reminder> 工作区指令
    //   - "Current runtime context." 快照
    //   - <available_skills> 列表
    // 若原样计数 userCount>1 会把 dsh 首帧误判为"有历史",触发 markerless
    // one-shot bypass,session-init form 永远不弹。这里跳过 dsh 元数据 user 消息,
    // 只计"真用户输入"。见 docs/dsh-recon/2026-08-14-dsh-capture-analysis.md §2.3。
    let userCount = 0;
    let hasAssistantOrTool = false;
    for (const m of messages) {
      const role = (m.role as string) ?? "";
      if (role === "assistant" || role === "tool") {
        hasAssistantOrTool = true;
        continue;
      }
      if (role !== "user") continue;
      // dsh 元数据签名:content 是 str 且以已知锚点开头(dsh 内部固定文本)。
      // 只在有明确签名时跳过,避免误伤客户端真用户输入。
      const c = (m as { content?: unknown }).content;
      if (typeof c === "string") {
        if (
          c.startsWith("<system-reminder>") ||
          isDshRuntimeContextSnapshot(c) ||
          c.startsWith("<system-reminder>\nA skill is a reusable")
        ) {
          continue;
        }
      }
      userCount++;
    }

    // Truly fresh: only one user message, no conversation yet
    if (userCount <= 1 && !hasAssistantOrTool) return undefined;

    // Has conversation history — try to scan for form envelope
    let foundBypass = false;
    let foundAgentId: string | undefined;
    let foundTaskId: string | undefined;

    for (const m of messages) {
      if (m.role !== "assistant") continue;
      const content = m.content;
      if (typeof content !== "string") {
        // Anthropic: content array
        if (Array.isArray(content)) {
          for (const block of content as any[]) {
            if (block.type !== "tool_use") continue;
            if (typeof block.name !== "string") continue;
            // Look for AskUserQuestion with our session-init prefix
            if ((block.id as string)?.startsWith?.("toolu_cc_session_init_")) {
              const input = block.input as Record<string, unknown> | undefined;
              const question = (input?.question as string) ?? "";
              const options = input?.options as string[] | undefined;
              if (question.includes("关联") || question.includes("资产")) {
                // asset_confirm form — check if the next user message said "否"
                continue; // defer to extractAssetConfirm logic via bypass detection
              }
              if (options?.includes("否，本次不关联") || options?.includes("跳过") || question.includes("SKIP")) {
                foundBypass = true;
              }
              if (question.includes("agent") || question.includes("Agent")) {
                for (const o of options ?? []) {
                  const m = o.match(/^(.+)\s\(([^)]+)\)$/);
                  if (m) foundAgentId = m[2];
                }
              }
            }
          }
        }
        continue;
      }
      // CodeBuddy: <question_answer> XML in string content
      if (!content.includes("<question_answer")) continue;
      // Check for asset_confirm bypass markers in the assistant form message
      if (content.includes("否，本次不关联") || content.includes("本次不关联")) {
        foundBypass = true;
      }
      // Extract agent_id from <question_item id="agent">
      const agentIdMatch = content.match(/<question_item\s+id="agent"[^>]*>[^<]*<\/question_item>/);
      if (agentIdMatch) {
        const valueMatch = agentIdMatch[0].match(/<value>([^<]+)<\/value>/);
        if (valueMatch) foundAgentId = valueMatch[1];
      }
    }

    if (!foundAgentId) {
      // 无论是"历史里选了否"还是"完全没有 form marker"，只要无法恢复 agent
      // 身份就视为未初始化 → 返回 undefined 让上层走 session-init 弹表单。
      // 与 mem:session-reset 语义对齐：session 未 initialized = 必须 init。
      console.log(`[session-recover] ${keyId} history scan → no agent marker, treating as uninitialized`);
      return undefined;
    }

    // Found agent_id in history — try kernel rebuild (same as L2b hit path)
    console.log(`[session-recover] ${keyId} history scan → agent=${foundAgentId} found in form, attempting rebuild`);
    const binding: SessionBinding = {
      outcome: "initialized",
      userId: identity.userId,
      agentId: foundAgentId,
      taskId: foundTaskId,
    };
    return this.rebuildFromBinding(keyId, identity, binding, ctx);
  }
}

/** Global singleton (reset on process restart). */
let _store: SessionStore | null = null;

export function getSessionStore(): SessionStore {
  if (!_store) {
    let repo: SessionRepo | undefined;
    try {
      repo = getSessionRepo();
    } catch (err) {
      console.warn(
        "[session-db] session repo unavailable, running memory-only:",
        err instanceof Error ? err.message : String(err),
      );
    }
    _store = new SessionStore(DEFAULT_TTL_MS, repo);
    void _store.hydrateFromDb();
  }
  return _store;
}

/** Reset the singleton — tests only. */
export function __resetSessionStoreForTests(): void {
  _store = null;
}
