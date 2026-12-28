import { redactSecrets } from "../../src/core/report/llm-error-classifier.js";

/** The second scan, for the secret forms that Core `redactSecrets` does not know. */
const PATTERNS: [RegExp, string][] = [
  // A key that the export cut has no end line.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[redacted]"],
  [/\b(Bearer)\s+(?!\[redacted\])[\w.~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\b(?:AIza[\w-]{20,}|ya29\.[\w-]+|GOCSPX-[\w-]+)/g, "[redacted]"],
  [/\bsk-[\w-]{8,}/g, "[redacted]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,})/g, "[redacted]"],
  [/https:\/\/hooks\.slack\.com\/services\/[^\s"']+/g, "[redacted]"],
  [/(:\/\/[^/\s:@"']+:)(?!\[redacted\])[^@\s/"']+@/g, "$1[redacted]@"],
  // `NAME_TOKEN=value` and `"password": "value"`. A value of digits only is a count, not a secret.
  [/\b([\w-]*(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|account[_-]?key)[\w-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted\]|\d+(?![^\s"',;&]))[^\s"',;&]{6,}/gi, "$1$2[redacted]"],
];

/** The text without its secrets: each one is `[redacted]`. */
export const mask = (text: string): string => redactSecrets(PATTERNS.reduce((t, [pattern, to]) => t.replace(pattern, to), text));

/** A name that says secret, and the value after `=` or `:`. A type, a literal, a count of code and an author stay. */
const NAMED_SECRET = /\b([\w-]*(?:secret|token|passw(?:or)?d|_pass|pwd|passphrase|credential|api_?key|access_?key|private_?key|auth(?!or(?!iz)))[\w-]*\\?["']?\??\s*[=:]\s*\\?["']?)(?!\[|string\b|number\b|boolean\b|null\b|undefined\b|true\b|false\b|none\b|\d+\b)([^\s"'\\,;&()<>{}[\]$\ue000-\uf8ff]{2,})/gi;
/** An upper-case setting name that ends like a key or a password, as in a shell or an env file. */
const SETTING_SECRET = /\b([A-Z][A-Z0-9_]*_(?:KEY|PASS|PWD)\\?["']?=\\?["']?)(?!\[|\d+\b)([^\s"'\\,;&()<>{}[\]$\ue000-\uf8ff]{2,})/g;
/** The value that stays after the scheme word of an authorization header. */
const AUTHORIZATION = /(authorization["'\\]*\s*[:=]\s*["'\\]*(?:\[redacted\]|bearer|basic|token|apikey)["']?[ \t]+)(?!\[)([\w.~+/=-]{8,})/gi;
const SECRET_LINE = /key|token|secret|passw|credential|mật khẩu/i;
/** A long hex or base64-like value: a secret when its line names one. */
const LONG_VALUE = /(?<![\w+-])(?=[\w+-]*\d)(?=[\w+-]*[a-z])[\w+-]{16,}={0,2}/gi;

/**
 * Hides the escapes of a JSON or shell text from the masks: a mask would else take the `n` of a `\n` as the start of the
 * next word, which breaks the text and hides that word from a mask that looks for its start. Each escape becomes one
 * private-use character: a mask takes it whole or not at all, so the text stays one that parses.
 */
function withEscapesApart(text: string, masks: (text: string) => string): string {
  const escapes: Record<string, string> = {};
  let others = 0;
  const marked = text.replace(/\\(\\|[bfnrt]|u[0-9a-fA-F]{4})/g, (found, code: string) => {
    if (code === "\\") return found;
    // A line break has its own character, so that the masks that read line by line still see it.
    const at = code.length === 1 ? "nrtbf".indexOf(code) : 0x100 + others++;
    const escape = String.fromCharCode(0xe000 + at);
    escapes[escape] = found;
    return escape;
  });
  return masks(marked).replace(/[\ue000-\uf8ff]/g, (escape) => escapes[escape] ?? escape);
}

/**
 * The masks of a window of a local session: `mask`, then the values that only their name or their line shows to be
 * secret. Names, hosts and addresses stay.
 */
export const maskSecrets = (text: string): string =>
  withEscapesApart(text, (plain) =>
    mask(plain)
      .split(/(\n|\ue000)/)
      .map((line) => (SECRET_LINE.test(line) ? line.replace(LONG_VALUE, "[redacted]") : line))
      .join("")
      .replace(AUTHORIZATION, "$1[redacted]")
      .replace(NAMED_SECRET, "$1[redacted]")
      .replace(SETTING_SECRET, "$1[redacted]"),
  );

/** Every text of a value, masked. */
export function maskDeep(value: unknown, masked: (text: string) => string = mask): unknown {
  if (typeof value === "string") return masked(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, masked));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, masked)]));
}

/**
 * A grader can see the account email in its context, so no address of an answer reaches a run file. The mask reads the
 * JSON text of the answer, so it takes each escape whole: else the `n` of a `\n` before an address goes with the address
 * and the answer does not parse. An `@` written as `\u0040` counts.
 */
const EMAIL = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|[\p{L}\p{N}_.%+-]+(?:@|\\u0040)[\p{L}\p{N}_-]+(\.[\p{L}\p{N}_-]+)*\.\p{L}{2,}/gu;
export const maskEmails = (raw: string) => raw.replace(EMAIL, (found) => (found.startsWith("\\") ? found : "[email]"));

/** The name after a word such as "account": a gateway can name the account of a call that failed. */
const ACCOUNT = /\b((?:account|user|profile|connection|workspace|org)s?\b(?:\s*(?:name|id)\b)?\s*[:=#]?\s*)(?!(?:is|are|was|were|has|have|had|in|on|of|for|to|the|a|an|and|or|not|can|will)\b)(["'`][^"'`]*["'`]|[^\s"',;.)\]}]+)/gi;

/**
 * The message of a failed call, as a run file may hold it: no key, no address, no URL and no account name, cut at 300
 * characters.
 */
export function errorMessage(text: string, key?: string): string {
  const plain = key ? text.split(key).join("[key]") : text;
  return maskEmails(mask(plain.replace(/https?:\/\/[^\s"']+/g, "[url]")))
    .replace(ACCOUNT, (_, word: string) => `${word}[name]`)
    .slice(0, 300);
}
