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
import type { BindingRepo, SessionBinding } from "./binding-repo.js";
import type { ProxyStorage } from "../storage/proxy-storage.js";
import { mutateJSON } from "../storage/mutate-json.js";
import { sessionBindingDirOf } from "../storage/key-utils.js";

function keyOf(spaceId: string, sessionId: string): string {
  const sp = spaceId || "_default";
  return `${sessionBindingDirOf("nottl", sp, sessionId)}binding.json`;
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
    try {
      const raw = await this.storage.getJSON<StoredBinding>(keyOf(spaceId, sessionId));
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

  async putBinding(spaceId: string, sessionId: string, binding: SessionBinding): Promise<void> {
    const key = keyOf(spaceId, sessionId);
    try {
      await mutateJSON<StoredBinding>(this.storage, key, (existing) => {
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
    } catch (err: any) {
      // 见 KvSessionRepo.upsert 的日志说明:失败必打日志,成功不打
      console.warn(
        `[kv-binding] putBinding FAIL key=${key}: ` +
          `${err?.statusCode ?? ""} ${err?.code ?? ""} ${err?.message ?? String(err)}`,
      );
    }
  }

  async deleteBinding(spaceId: string, sessionId: string): Promise<void> {
    // Through the same lock/transaction as the updates: a touch that is still pending must not write the binding back.
    await mutateJSON<StoredBinding>(this.storage, keyOf(spaceId, sessionId), () => null).catch(() => { /* silent */ });
  }

  /** Changes only `last_seen`; a team or agent change written by another pod is kept. */
  async touchLastSeen(spaceId: string, sessionId: string): Promise<void> {
    await mutateJSON<StoredBinding>(this.storage, keyOf(spaceId, sessionId), (cur) =>
      cur ? { ...cur, last_seen: Date.now() } : undefined,
    ).catch(() => { /* silent */ });
  }
}
