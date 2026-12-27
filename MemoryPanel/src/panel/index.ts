import type { Server, ServerResponse } from 'node:http';
import { serve } from '@hono/node-server';
import { loadPanelConfig } from './config/panel-config.js';
import { buildPanelApp } from './http/app.js';
import { buildPanelDeps } from './panel-deps.js';
import { ensureKnowledgeLlmBindings } from './startup/ensure-knowledge-llm-binding.js';

/** Longest wait for the requests in flight. It must fit in the grace period of the pod. */
const STOP_LIMIT_MS = 10_000;

export function main(): void {
  const config = loadPanelConfig();
  const deps = buildPanelDeps(config);
  const app = buildPanelApp(deps);

  const server = serve(
    { fetch: app.fetch, hostname: config.server.host, port: config.server.port },
    (info) => {
      deps.logger.info('panel listening', {
        url: `http://${config.server.host}:${info.port}`,
        mode: 'stateless',
        metadataApi: '/api/v1/meta/*',
        instancesConfig: config.metadataInstancesConfig,
      });
    },
  ) as Server;

  // During the stop each answer closes its connection, so a kept-alive client moves to the new pod.
  let stopping = false;
  const inFlight = new Set<ServerResponse>();
  server.prependListener('request', (_req, res) => {
    if (stopping) res.shouldKeepAlive = false;
    inFlight.add(res);
    res.on('close', () => inFlight.delete(res));
  });

  // Start hooks run after the server listens; a failing hook degrades its extension only.
  void deps.extensions?.start();

  // Best-effort: ensure per-instance knowledge-service LLM bindings (design 009 §4.2).
  // Non-blocking; failures are logged and left for manual recovery.
  if (config.knowledgeLlmBinding.sync) {
    void ensureKnowledgeLlmBindings(
      deps.instanceRegistry.listAll(),
      {
        knowledgeBaseUrl: config.knowledge.baseUrl,
        knowledgeAuthToken: config.knowledge.authToken,
        proxyBaseUrl: config.knowledgeLlmBinding.proxyBaseUrl,
        timeoutMs: config.knowledge.timeoutMs,
      },
      deps.logger,
    );
  }

  // API 调用审计初始化（建表 + schema 自愈 + 启动定时刷盘）。非阻塞，失败只 warn。
  // 建完表后异步跑 user_id 回填，用 telemetry_meta 表版本号防重跑。
  void (async () => {
    await deps.apiCallTelemetry.initialize();
    await deps.apiCallTelemetry.runBackfillIfNeeded(deps.userIdResolver);
  })();

  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    deps.logger.info('panel shutting down');
    for (const res of inFlight) res.shouldKeepAlive = false;
    // close() ends the idle connections at once; the limit ends those that still have a request.
    const limit = setTimeout(() => server.closeAllConnections(), STOP_LIMIT_MS);
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(limit);
    await deps.extensions?.stop();
    await deps.apiCallTelemetry.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
