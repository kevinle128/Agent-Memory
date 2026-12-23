/** Removes from a log text each secret that shows by its form or its name. Linear in the length of the text. */
const NAMES = "password|token|secret|credential|authorization|bearer|(?:api|user)[_-]?key|key[_-]?(?:value|prefix|masked)|granted[_-]?by[_-]?key";
const RULES: Array<[RegExp, string]> = [
  [/((?:https?|s?ftps?|wss?|rediss?|mongodb(?:\+srv)?|amqps?|postgres(?:ql)?):\/\/)[^\/\s"'?#]*@/gi, "$1"],
  [/(?<![A-Za-z])(bearer|basic) +[^\s"',;}\\<>]+/gi, "$1 [redacted]"],
  [/(?<![A-Za-z0-9-])(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_.-]+)/g, "[redacted]"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]"],
  [new RegExp(`((?:${NAMES}|[?&]key)=)[^\\s&"',;#}<>\\\\]+`, "gi"), "$1[redacted]"],
  [new RegExp(`(\\\\{0,4}["'][\\w-]{0,40}?(?:${NAMES})\\\\{0,4}["']\\s*:\\s*\\\\{0,4}["'])[^"'\\\\]+`, "gi"), "$1[redacted]"],
];

/** A value that is no text is returned as it is. */
export function redactLogText<T>(text: T): T {
  return typeof text === "string" ? RULES.reduce((out, [form, safe]) => out.replace(form, safe), text as string) as T : text;
}

/** Cleans first and cuts then, so that a cut can not leave the start of a secret. A large text is cut to ten previews before. */
export function previewLogText(text: string, max: number): string {
  return redactLogText(text.slice(0, max * 10)).slice(0, max);
}

/** The same rule for each text value of a set of log attributes. */
export function redactLogAttrs<T extends object>(attrs: T): T {
  return Object.fromEntries(Object.entries(attrs).map(([name, value]) => [name, redactLogText(value)])) as T;
}

/** The text of a caught value, for a line that does not go through a logger. Never throws. */
export function errorLogText(err: unknown): string {
  try {
    if (!(err instanceof Error)) return redactLogText(String(typeof err === "object" ? JSON.stringify(err) : err));
    const cause = err.cause === undefined ? "" : ` cause: ${errorLogText(err.cause)}`;
    return redactLogText(`${err.stack ?? err.message}${cause}`);
  } catch {
    return "[unprintable]";
  }
}

/** A copy of an error with its message, stack and causes cleaned. A cause that points back ends the chain. */
export function redactLogError(err: Error, seen = new Set<unknown>()): Error {
  seen.add(err);
  const copy = Object.assign(new Error(redactLogText(err.message)), { name: err.name });
  if (err.stack !== undefined) copy.stack = redactLogText(err.stack);
  const { cause } = err;
  if (cause instanceof Error) { if (!seen.has(cause)) copy.cause = redactLogError(cause, seen); }
  else if (cause !== undefined) copy.cause = redactLogText(String(cause));
  return copy;
}
