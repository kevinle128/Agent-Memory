/**
 * Injectors swallow the failure of a Core or network call and return no block, so that one slow
 * service does not fail the whole request. A caller that keeps the injected text for a whole session
 * (the Codex prompt cache) must know that the text is incomplete: an injector reports it here, and
 * the caller reads `hookReport.degraded` after the pipeline ran.
 */

interface HookReport {
  failed: number;
  degraded?: number;
}

export function markDegraded(ctx: { metadata: { custom?: unknown } }): void {
  const report = (ctx.metadata.custom as { hookReport?: HookReport } | undefined)?.hookReport;
  if (report) report.degraded = (report.degraded ?? 0) + 1;
}
