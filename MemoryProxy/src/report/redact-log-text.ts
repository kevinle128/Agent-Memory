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

/** The same rule for each text value of a set of log attributes, at each depth. A value that points back is kept out. */
export function redactLogAttrs<T extends object>(attrs: T, parents = new Set<object>()): T {
  parents.add(attrs);
  const clean = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return redactLogText(value);
    if (parents.has(value)) return "[circular]";
    if (Array.isArray(value)) {
      parents.add(value);
      const items = value.map(clean);
      parents.delete(value);
      return items;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null ? redactLogAttrs(value, parents) : value;
  };
  const out = Object.fromEntries(Object.entries(attrs).map(([name, value]) => [name, clean(value)])) as T;
  parents.delete(attrs);
  return out;
}

/** Cleans first and cuts then, so that a cut can not leave the start of a secret. A large text is cut to ten previews before. */
export function previewLogText(text: string, max: number): string {
  return redactLogText(text.slice(0, max * 10)).slice(0, max);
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
