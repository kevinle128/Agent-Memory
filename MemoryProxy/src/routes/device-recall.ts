/**
 * `POST /v1/devices/recall` — L1 recall for a device (the Paseo Agent-Memory plugin).
 *
 * The caller holds a device key, which is a user key of the owner. No proxy session is needed: the agent
 * is the user's default agent (the same rule as session init, `session/user-default.ts`), and the project
 * comes from the git fields in the body. The search, the project and score filter and the block format are
 * the ones of `/v3/hook/recall` (`runL1Recall`).
 *
 * The answer is 200 `{ "text": "<recall block>" }`, or 204 with no body for every case with nothing to
 * add: recall off, user not allowed, no default agent, no project, no hit, a search that failed or was
 * late. A bad key is 401 (503 when MemoryCore cannot answer) and a bad body is 400.
 */

import type { Context } from "hono";

import { verifyUserKey } from "../auth.js";
import { extractUserQueryText } from "../common/user-query-extractor.js";
import { writeRecallLog, type RecallLogRow } from "../db/hook-recall-log.js";
import { getMetadataClient } from "../meta/client.js";
import { authRejectionResponse, extractApiKeyFromContext } from "../pipeline/stages/auth.js";
import { buildProjectIdentity } from "../project-scope/project-key.js";
import { fetchTeamsAndAgents } from "../session/claude-code/init.js";
import { resolveUserSessionDefault } from "../session/user-default.js";
import type { ProxyConfig } from "../types.js";
import { runL1Recall } from "./hook-recall.js";

const TOOLS: ReadonlySet<string> = new Set(["claude", "codex", "agy"]);
const MAX_PROMPT = 20_000;
const MAX_QUERY = 2048;
const MAX_FIELD = 2048;

function optional(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" && value.length <= MAX_FIELD ? value : undefined;
}

export function createDeviceRecallHandler(config: ProxyConfig) {
  return async (c: Context): Promise<Response> => {
    const t0 = Date.now();
    const cfg = config.hookRecall;
    const apiKey = extractApiKeyFromContext(c);
    const spaceId = c.req.header("x-tdai-service-id")?.trim() || config.tdai?.serviceId || config.coreSkill.serviceId;
    const verify = await verifyUserKey(apiKey, spaceId);
    const denied = authRejectionResponse(c, { rejected: verify.rejected, unavailable: verify.unavailable, rejectReason: verify.rejectReason }, "hook");
    if (denied) return denied;
    const userId = verify.userId;

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const { tool, session_id: sessionId, prompt } = b;
    if (typeof tool !== "string" || !TOOLS.has(tool)) return c.json({ error: "invalid tool" }, 400);
    if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > 200) return c.json({ error: "invalid session_id" }, 400);
    if (typeof prompt !== "string" || prompt === "" || prompt.length > MAX_PROMPT) return c.json({ error: "invalid prompt" }, 400);
    const gitRemote = optional(b.git_remote);
    const gitToplevel = optional(b.git_toplevel);
    const deviceId = optional(b.device_id);
    if (gitRemote === undefined || gitToplevel === undefined || deviceId === undefined) return c.json({ error: "invalid project field" }, 400);

    const noContent = () => c.body(null, 204);
    if (!cfg?.enabled || !userId) return noContent();
    if (cfg.allowAgentIds.length === 0 && cfg.allowUserIds.length === 0) return noContent();
    const query = extractUserQueryText(prompt).trim().slice(0, MAX_QUERY);
    if (!query) return noContent();

    const project = buildProjectIdentity({ gitRemote, gitToplevel, deviceId: deviceId ?? "unknown" });
    if (!project.projectHash) return noContent();

    // The user's default agent. Any failure here means no recall; the turn never fails because of it.
    const compositeKey = `${tool}:${sessionId}`;
    let resolution;
    try {
      const metadataClient = getMetadataClient(config.coreSkill, spaceId, apiKey);
      const { teams } = await fetchTeamsAndAgents(userId, config.sessionInit, metadataClient);
      resolution = await resolveUserSessionDefault({
        userId,
        teams,
        metadataClient,
        compositeKey,
        defaultTaskId: config.sessionInit.defaultTaskId,
      });
    } catch (err) {
      console.warn(`[device-recall] default agent lookup failed user=${userId}: ${err instanceof Error ? err.message : String(err)}`);
      return noContent();
    }
    if (!resolution?.canRegister || !resolution.teamId || !resolution.agentId) return noContent();
    if (!cfg.allowUserIds.includes(userId) && !cfg.allowAgentIds.includes(resolution.agentId)) return noContent();

    const ids = {
      user_id: userId,
      team_id: resolution.teamId,
      agent_id: resolution.agentId,
      session_id: sessionId,
      task_id: resolution.taskId,
      user_key: apiKey,
      space_id: spaceId,
      composite_key: compositeKey,
    };
    const run = await runL1Recall(config, { ids, spaceId, agentSource: tool, sessionId, query, projectHash: project.projectHash, t0 });

    const row: RecallLogRow = {
      createdAt: t0,
      spaceId,
      teamId: ids.team_id,
      userId,
      agentId: ids.agent_id,
      agentSource: tool,
      client: tool,
      sessionId,
      projectHash: project.projectHash,
      projectLabel: project.projectLabel,
      query,
      outcome: run.outcome,
      candidates: [],
      injectedText: null,
      injectedCount: 0,
      tokens: 0,
      latencyMs: Date.now() - t0,
      error: null,
      ...run.extra,
    };
    setImmediate(() => writeRecallLog(config, row));
    console.log(`[device-recall] session=${sessionId} user=${userId} agent=${ids.agent_id} outcome=${run.outcome} latency=${row.latencyMs}ms`);
    return run.text === undefined ? noContent() : c.json({ text: run.text });
  };
}
