import type { Logger } from "../types.js";
import { redactSecrets } from "../report/llm-error-classifier.js";

const MAX_LOG_ERROR_CHARS = 500;

/** Error text for a generation log: secrets removed, length bounded. */
export function generationLogErrorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, MAX_LOG_ERROR_CHARS);
}

export async function writeGenerationProvenanceBestEffort(params: {
  layer: "l1" | "l2" | "l3";
  logger?: Logger;
  writeLog: () => Promise<void>;
  writeRefs?: () => Promise<void>;
  /** Index from session to this run. */
  writeSessions?: () => Promise<void>;
}): Promise<void> {
  const { layer, logger, writeLog, writeRefs, writeSessions } = params;
  try {
    await writeLog();
  } catch (error) {
    logger?.warn?.(
      `[memory-generation-log] ${layer} log write failed; memory generation result is not changed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  for (const [name, write] of [["reference", writeRefs], ["session index", writeSessions]] as const) {
    if (!write) continue;
    try {
      await write();
    } catch (error) {
      logger?.warn?.(
        `[memory-generation-log] ${layer} ${name} write failed; memory generation remains successful: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
