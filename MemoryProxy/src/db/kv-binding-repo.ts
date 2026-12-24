/**
 * KvBindingRepo —— BindingRepo backed by ProxyStorage.
 *
 * 见 docs/design/2026-08-03-binding-flatten.md:
 *   - Key 路径拍平:`nottl/<spaceId>/<sessionId>/binding.json`
 *   - JSON 内部字段扩到 `userId/teamId/agentId/taskId/agentSource/userKey`,
 *     让 bridge 只凭 (spaceId, sessionId) 就能反查回完整身份
 *
 * `touchLastSeen` / `putBinding` 是 read-modify-write，走 `mutateJSON`：sqlite 后端是一个
 * IMMEDIATE 事务，两个 pod（滚动更新重叠期）并发时不会互相覆盖对方的改动。
 */
import type { BindingOwner, BindingRepo, SessionBinding } from "./binding-repo.js";
import type { ProxyStorage } from "../storage/proxy-storage.js";
import { mutateJSON } from "../storage/mutate-json.js";
import { sessionBindingDirOf, sessionDirOf } from "../storage/key-utils.js";

function keyOf(spaceId: string, sessionId: string): string {
  const sp = spaceId || "_default";
  return `${sessionBindingDirOf("nottl", sp, sessionId)}binding.json`;
}

/**
 * Own record: `nottl/<spaceId>/<userId>/<agentSource>/<sessionId>/own-binding.json`. Throws on a part
 * that no key may hold. The name is not `binding.json`: records of an earlier key form, which are not
 * read, have that name in the same folders.
 */
function ownKeyOf(spaceId: string, sessionId: string, owner: BindingOwner): string {
  return `${sessionDirOf("nottl", spaceId || "_default", owner.userId, owner.agentSource, sessionId)}own-binding.json`;
}

interface StoredBinding {
  outcome: "initialized" | "bypassed";
  userId?: string;
  teamId?: string;
  agentId?: string;
  taskId?: string;
  agentSource?: string;
  userKey?: string;
  created_at: number;
  last_seen: number;
}

export class KvBindingRepo implements BindingRepo {
  constructor(private readonly storage: ProxyStorage) {}

  async getBinding(spaceId: string, sessionId: string): Promise<SessionBinding | null> {
    return this.read(() => keyOf(spaceId, sessionId));
  }

  async putBinding(spaceId: string, sessionId: string, binding: SessionBinding): Promise<void> {
    await this.write("putBinding", () => keyOf(spaceId, sessionId), (key) => this.replace(key, binding));
  }

  async getOwnBinding(spaceId: string, sessionId: string, owner: BindingOwner): Promise<SessionBinding | null> {
    return this.read(() => ownKeyOf(spaceId, sessionId, owner));
  }

  async putOwnBinding(spaceId: string, sessionId: string, owner: BindingOwner, binding: SessionBinding): Promise<void> {
    await this.write("putOwnBinding", () => ownKeyOf(spaceId, sessionId, owner), (key) => this.replace(key, binding));
  }

  async keepOwnBinding(spaceId: string, sessionId: string, owner: BindingOwner, binding: SessionBinding): Promise<void> {
    // "Put if absent" is one step in each backend; the lock of `mutateJSON` is not one outside SQLite.
    await this.write("keepOwnBinding", () => ownKeyOf(spaceId, sessionId, owner), async (key) => {
      const now = Date.now();
      await this.storage.putJSONIfAbsent(key, { ...binding, created_at: now, last_seen: now });
    });
  }

  async deleteOwnBinding(spaceId: string, sessionId: string, owner: BindingOwner): Promise<void> {
    await this.write("deleteOwnBinding", () => ownKeyOf(spaceId, sessionId, owner), (key) =>
      mutateJSON<StoredBinding>(this.storage, key, () => null));
  }

  async touchOwnBinding(spaceId: string, sessionId: string, owner: BindingOwner): Promise<void> {
    await this.write("touchOwnBinding", () => ownKeyOf(spaceId, sessionId, owner), (key) => this.touch(key));
  }

  private async read(keyFor: () => string): Promise<SessionBinding | null> {
    try {
      const raw = await this.storage.getJSON<StoredBinding>(keyFor());
      if (!raw) return null;
      return {
        outcome: raw.outcome ?? "initialized",
        userId: raw.userId,
        teamId: raw.teamId,
        agentId: raw.agentId,
        taskId: raw.taskId,
        agentSource: raw.agentSource,
        userKey: raw.userKey,
      };
    } catch {
      return null;
    }
  }

  /** A failed write is logged and stops no request. The record holds the user key, so it is not logged. */
  private async write(operation: string, keyFor: () => string, run: (key: string) => Promise<unknown>): Promise<void> {
    let key = "";
    try {
      key = keyFor();
      await run(key);
    } catch (err: any) {
      // 见 KvSessionRepo.upsert 的日志说明:失败必打日志,成功不打
      console.warn(
        `[kv-binding] ${operation} FAIL key=${key}: ` +
          `${err?.statusCode ?? ""} ${err?.code ?? ""} ${err?.message ?? String(err)}`,
      );
    }
  }

  private replace(key: string, binding: SessionBinding): Promise<void> {
    return mutateJSON<StoredBinding>(this.storage, key, (existing) => {
      const now = Date.now();
      return {
        outcome: binding.outcome,
        userId: binding.userId,
        teamId: binding.teamId,
        agentId: binding.agentId,
        taskId: binding.taskId,
        agentSource: binding.agentSource,
        userKey: binding.userKey,
        // Preserve `created_at` on overwrite(与 Redis HSET 语义等价:不会重置 created_at)
        created_at: existing?.created_at || now,
        last_seen: now,
      };
    });
  }

  /** Changes only `last_seen`; a team or agent change written by another pod is kept. */
  private touch(key: string): Promise<void> {
    return mutateJSON<StoredBinding>(this.storage, key, (cur) => (cur ? { ...cur, last_seen: Date.now() } : undefined));
  }

  async deleteBinding(spaceId: string, sessionId: string): Promise<void> {
    // Through the same lock/transaction as the updates: a touch that is still pending must not write the binding back.
    await mutateJSON<StoredBinding>(this.storage, keyOf(spaceId, sessionId), () => null).catch(() => { /* silent */ });
  }

  async touchLastSeen(spaceId: string, sessionId: string): Promise<void> {
    await this.write("touchLastSeen", () => keyOf(spaceId, sessionId), (key) => this.touch(key));
  }
}
