/** What a text of the search must not name. */

/** A URL, an IP address, an email address or a ticket key: it points at one machine, person or ticket. */
const PRIVATE = /https?:\/\/|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?<![\w.+-])[\w.+-]+@[\w-]+\.\w+|\b[a-z]{2,6}-\d{1,5}\b/gi;
/** Public terms that have the form of a ticket key. */
const PUBLIC_TERM = /^(utf|sha|http|gpt|iso|rfc|es|md|base|round|phase|step|top|pre|p)-\d+$/i;
/** Public products. A description of a kind of work that names one is about a tool, and does not match other tasks. */
const PRODUCTS = /\b(paseo|plane|agent-?memory|ocr|hub|gitlab|github|k3s|komodo|rancher|argo|antigravity|codex|sonnet|haiku|claude|jira|vault)\b/gi;

// A path inside a project may be named. A path from the root of a machine may not. A path from a leading slash that is not
// clearly a route may not either, because the text alone cannot tell it from a path of a machine.

/** A character that a path goes on from. */
const IN_PATH = String.raw`[\p{L}\p{N}_.~@#$%+*\-/\\\])}]`;
/** What a text writes before a path although it ends with such a character: "\n", "\u000a", "%3A", a terminal colour. */
const WRITTEN_BREAK = String.raw`\\(?:[nrtfvb]|u[0-9a-f]{4}|x[0-9a-f]{2}|[0-7]{1,3})|%(?:25)*[0-9a-f]{2}|\[[0-9;]*[mK]`;
/** A path starts where the character before it is no character of a path, or is the end of a written break. */
const START = String.raw`(?:(?<!${IN_PATH})|(?<=${WRITTEN_BREAK}))`;
/** A mark at the start of a word: of a diff line, of italic, of bold, or the "@" that names a file in a prompt. */
const AFTER_MARK = String.raw`(?<=${START}(?:[+\-@]|\*{1,2}|_{1,2}))`;
const atStart = (source: string) => new RegExp(START + source, "giu");
/** A path of a machine may also follow a mark. */
const ofMachine = (source: string) => new RegExp(`(?:${START}|${AFTER_MARK})${source}`, "giu");

/** A usual root folder of a machine with something after it. A glob that begins "**\/home/" is taken for one too. */
const ROOT_FOLDER = ofMachine(String.raw`\/+(?:Users|home|srv|data|etc|opt|var|tmp|usr|root|mnt|app|workspace|private|Library|Applications|System|Volumes)\/`);
/** A folder of a machine by its mark or its variable: "~/", "~name/", "$HOME/", "%APPDATA%\", "$env:USERPROFILE\". */
const HOME_MARK = ofMachine(
  String.raw`(?:~(?:[\p{L}_][\p{L}\p{N}_.-]*)?[\\/]|\$\{?HOME\}?[\\/]|%USERPROFILE%|(?:%[a-z_]\w*(?:\(x86\))?%|\$\{?env:[a-z_]\w*(?:\(x86\))?\}?)(?=[\\/]))`,
);
/** A Windows drive, also with its colon or backslash written as "%3A" or "%5C". */
const DRIVE = new RegExp(String.raw`(?:(?<![\p{L}\p{N}])|(?<=${WRITTEN_BREAK}))[a-z](?::|%3a)(?:[\\/]|%5c)`, "giu");
/** A network share, as it is or with each backslash written twice. */
const SHARE = /\\\\[\p{L}\p{N}_.$-]+\\[\p{L}\p{N}_.$-]|\\{4}[\p{L}\p{N}_.$-]{2,}\\{2}[\p{L}\p{N}_.$-]/gu;
/** A home folder from a leading backslash. */
const BACKSLASH_HOME = ofMachine(String.raw`\\+(?:Users|home)\\+`);
/** A relative path that climbs straight into a home folder. An import such as "../users/user.service.ts" is lost with it. */
const CLIMB_HOME = ofMachine(String.raw`(?:\.[\\/])?(?:\.\.[\\/])+(?:Users|home)[\\/]`);
/** Two or more parts from a leading slash; the group is the first part. */
const SLASH_PATH = atStart(String.raw`\/+([\p{L}\p{N}_.@{}$%+-]+)\/+[\p{L}\p{N}_.@{}$%+\-\[\]:*(~#=&!]`);
/** A first part that makes such a path a route of an API. */
const ROUTE_PART = /^(?:api|v\d+)$/i;
/** A flag such as "-I" that is written against its path. */
const FLAG = /(?<![\p{L}\p{N}_./~-])-[a-z](?=[\\/])/giu;
/** A web address as it is written. It is named as an address, so its path is not a second finding. */
const WEB_ADDRESS = /https?:\/\/[^\s"'`<>()[\]]*/gi;
/** A slash written as JSON or as a web address writes it: "\/", "\u002F", "%2F". */
const WRITTEN_SLASH = /(?<!\\)\\+(?:\/|u002f)|%(?:25)*2f/gi;

export interface PrivatePath {
  /** The start of the path as it stands in the text. */
  name: string;
  at: number;
  /** "machine": from the root of a machine. "unclear": from a leading slash, and not clearly a route. */
  why: "machine" | "unclear";
}

/** The paths of a text that it may not name, in the order of the text. */
export function privatePaths(text: string): PrivatePath[] {
  // What is replaced keeps its length, so that every position stays that of the text.
  const blank = (found: string) => " ".repeat(found.length);
  const slashes = (found: string) => "/".repeat(found.length);
  const plain = text.replace(WEB_ADDRESS, blank).replace(WRITTEN_SLASH, slashes).replace(FLAG, blank);
  const machine = [ROOT_FOLDER, HOME_MARK, DRIVE, SHARE, BACKSLASH_HOME, CLIMB_HOME].flatMap((pattern) =>
    Array.from(plain.matchAll(pattern), (m): PrivatePath => ({ name: m[0], at: m.index, why: "machine" })),
  );
  const known = new Set(machine.map((path) => path.at));
  const unclear = Array.from(plain.matchAll(SLASH_PATH))
    .filter((m) => !ROUTE_PART.test(m[1]!) && !known.has(m.index))
    .map((m): PrivatePath => ({ name: m[0], at: m.index, why: "unclear" }));
  return [...machine, ...unclear].sort((a, b) => a.at - b.at);
}

export function internalNames(text: string): string[] {
  const words = Array.from(text.matchAll(PRIVATE), (m) => ({ name: m[0], at: m.index })).filter((w) => !PUBLIC_TERM.test(w.name));
  return [...new Set([...words, ...privatePaths(text)].sort((a, b) => a.at - b.at).map((w) => w.name))];
}

export const productNames = (text: string): string[] => [...new Set(Array.from(text.matchAll(PRODUCTS), (m) => m[0]))];
