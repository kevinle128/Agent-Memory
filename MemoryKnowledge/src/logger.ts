import { redactLogText } from "./redact-log-text.js";

/**
 * Logger — simple leveled logging module
 */

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const LOG_LEVEL = (process.env.LOG_LEVEL || "debug") as Level;

function ts() {
  return new Date().toISOString().replace("T", " ").slice(0, 23);
}

function shouldLog(level: Level) {
  return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[LOG_LEVEL];
}

function format(level: Level, tag: string, msg: string, data?: unknown) {
  const prefix = `${ts()} [${level.toUpperCase().padEnd(5)}] [${tag}]`;
  let text = msg;
  try {
    if (data !== undefined) text = `${msg} ${JSON.stringify(data, null, 0)}`;
  } catch {
    text = `${msg} [data that can not be written]`;
  }
  // Here, so that each line is covered, also an error text of git that repeats an address.
  return `${prefix} ${redactLogText(text)}`;
}

export function createLogger(tag: string) {
  return {
    debug(msg: string, data?: unknown) {
      if (shouldLog("debug")) console.log(format("debug", tag, msg, data));
    },
    info(msg: string, data?: unknown) {
      if (shouldLog("info")) console.log(format("info", tag, msg, data));
    },
    warn(msg: string, data?: unknown) {
      if (shouldLog("warn")) console.warn(format("warn", tag, msg, data));
    },
    error(msg: string, data?: unknown) {
      if (shouldLog("error")) console.error(format("error", tag, msg, data));
    },
  };
}

export const log = createLogger("app");
