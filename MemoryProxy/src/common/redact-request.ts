/**
 * Removes credentials from a request body before a telemetry sink gets it.
 *
 * Top-level keys with a credential-like name are dropped. Known nested
 * credential fields are replaced with "[redacted]" (the key stays, so the shape
 * is still visible); see `scrubRequestCredentials`. Conversation content is
 * never touched. HTTP headers are not part of this payload.
 */

type Json = Record<string, unknown>;

/** Credential-like top-level key names. A request body does not carry these; this is a guard. */
const SENSITIVE_KEY = /(^|[_-])(api[_-]?key|apikey|authorization|secret|password|passwd|credentials?|access[_-]?token|auth[_-]?token|bearer)([_-]|$)/i;

const REDACTED = "[redacted]";

/**
 * Known nested credential fields of a request body.
 *
 * Confirmed in the vendor docs (platform.claude.com MCP connector, developers.openai.com MCP and connectors):
 *   - Anthropic Messages: `mcp_servers[].authorization_token` (OAuth token of the MCP server).
 *   - OpenAI Responses: `tools[]` of type `mcp`: `authorization` (OAuth access token; mandatory for
 *     connectors). The API does not store it, so every request carries it.
 * Not in the docs, but scrubbed as a guard because MCP clients and gateways add them:
 *   - `headers` of any tool definition or `mcp_servers[]` entry (values only; keys stay).
 *   - `authorization_token` and `authorization` of any tool definition or `mcp_servers[]` entry.
 * Not scrubbed: `server_url` (routing, no secret by contract) and all conversation content.
 */
const CREDENTIAL_FIELDS = ["authorization_token", "authorization"] as const;

function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function redactHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return REDACTED;
  return Object.fromEntries(Object.keys(headers).map((k) => [k, REDACTED]));
}

/** Copy of one tool or MCP server entry with its credentials replaced; the same object when it has none. */
function scrubEntry(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  let out: Json | undefined;
  for (const field of CREDENTIAL_FIELDS) {
    if (entry[field] !== undefined && entry[field] !== null) (out ??= { ...entry })[field] = REDACTED;
  }
  if (entry.headers !== undefined && entry.headers !== null) (out ??= { ...entry }).headers = redactHeaders(entry.headers);
  return out ?? entry;
}

function scrubList(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  let out: unknown[] | undefined;
  list.forEach((entry, i) => {
    const next = scrubEntry(entry);
    if (next !== entry) (out ??= [...list])[i] = next;
  });
  return out ?? list;
}

/**
 * Return the body with known nested credentials replaced by "[redacted]".
 * Copy on write: the argument (which the proxy forwards upstream) is never mutated.
 */
function scrubRequestCredentials<T extends Json>(body: T): T {
  let out: Json | undefined;
  for (const key of ["tools", "mcp_servers"] as const) {
    const next = scrubList(body[key]);
    if (next !== body[key]) (out ??= { ...body })[key] = next;
  }
  return (out ?? body) as T;
}

/**
 * Return the body with credential-like top-level keys dropped and known nested
 * credentials replaced by "[redacted]". The shape is otherwise kept, so it suits
 * a sink. Copy on write: the argument is never mutated.
 */
function redactRequestBody(body: Json): Json {
  const scrubbed = scrubRequestCredentials(body);
  if (!Object.keys(scrubbed).some((key) => SENSITIVE_KEY.test(key))) return scrubbed;
  return Object.fromEntries(Object.entries(scrubbed).filter(([key]) => !SENSITIVE_KEY.test(key)));
}

/**
 * Redact a request payload of unknown shape for a telemetry sink. An object is
 * redacted by `redactRequestBody`. Anything else (the raw text of a body that
 * did not parse) is never sent: a placeholder with its byte length replaces it,
 * because its secrets cannot be located.
 */
export function redactRequestPayload(payload: unknown): unknown {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    return redactRequestBody(payload as Json);
  }
  const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
  return `[unparsable request body: ${Buffer.byteLength(text)} bytes]`;
}
