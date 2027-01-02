/** Whether a session opened a file of a skill. No database here: the caller gives the items of its turns. */

import { BODY_MAX } from "../core/skill/skill-format.js";
import { printsFile } from "../device-capture/skill-loads.js";
import type { TimelineItem } from "../device-capture/timeline.js";

export type FileState = "Opened" | "Not opened" | "Not known";

const LONG_LINE = 50;
const PART = 262_144;
const STEP_WORK = 4_000_000;
/** A helper has its own calls, which are not in the items of the session. */
const HELPERS = new Set(["Agent", "Task", "Workflow", "SendMessage", "spawn_agent", "send_input"]);
const BRACE_LIST = /\{[^{}"]*,[^{}"]*\}/;
const ESCAPES: Record<string, string> = { n: "\n", r: "", t: "\t", '"': '"', "\\": "\\" };

function* normalParts(raw: string): Generator<string> {
  const escape = /\r|\\(u[0-9a-fA-F]{4}|[nrt"\\])/g;
  let part = "";
  let from = 0;
  for (let at = 0; at < raw.length; ) {
    const found = escape.exec(raw);
    const end = found?.index ?? raw.length;
    while (end - at > PART - part.length) {
      const take = PART - part.length;
      yield part + raw.slice(at, at + take);
      at += take;
      from = at;
      part = "";
    }
    part += raw.slice(at, end);
    if (!found) break;
    const code = found[1];
    if (code) part += code[0] === "u" ? String.fromCharCode(parseInt(code.slice(1), 16)).replace("\r", "") : ESCAPES[code];
    at = escape.lastIndex;
    if (part.length >= PART || at - from >= PART) {
      yield part;
      part = "";
      from = at;
    }
  }
  if (part) yield part;
}

// Also each line as it stands: a tool that prints JSON gives a backslash of the file back as one, not as a tab or a new line.
const longLines = (content: string): string[] =>
  [...new Set([[...normalParts(content)].join(""), content].flatMap((text) => text.split("\n")).map((line) => line.trim()).filter((line) => line.length >= LONG_LINE))];

export const searchedFiles = (files: readonly { path: string; content: string }[]) =>
  files.map(({ path, content }) => {
    const tooLong = content.length > BODY_MAX;
    const lines = tooLong ? [] : longLines(content);
    return { path, name: path.slice(path.lastIndexOf("/") + 1), tooLong, lines, longest: lines.reduce((n, l) => Math.max(n, l.length), 0) };
  });

export const itemsComplete = (items: readonly TimelineItem[]): boolean =>
  items.length > 0 &&
  !items.some((i) => (i.type === "error" ? typeof i.status === "string" && !/^\d+$/.test(i.status) : i.type === "tool_call" && i.status === "pending"));

export function fileScan(files: ReturnType<typeof searchedFiles>) {
  const all = files.map((file) => ({ ...file, opened: false, doubt: !file.lines.length }));
  let helper = false;

  function* steps(items: readonly TimelineItem[]): Generator<void, void> {
    for (const call of items) {
      yield;
      if (call.type !== "tool_call") continue;
      if (HELPERS.has(call.name)) helper = true;
      const args = JSON.stringify(call.args) ?? "";
      yield;
      const braces = BRACE_LIST.test(args);
      for (const file of all) {
        const named = args.includes(file.name);
        if (file.opened || file.tooLong || !(named || braces)) continue;
        if (printsFile(call, file.path)) file.opened = true;
        else if (named) file.doubt = true;
        yield;
      }
      for (const text of [call.result, call.error]) {
        const open = all.filter((f) => !f.opened && !f.doubt);
        if (!text || !open.length) continue;
        const overlap = Math.max(...open.map((f) => f.longest));
        let tail = "";
        for (const part of normalParts(text)) {
          const searched = tail + part;
          tail = searched.slice(-overlap);
          yield;
          let work = 0;
          for (const file of open) {
            for (const line of file.lines) {
              if (file.doubt) break;
              if (searched.includes(line)) file.doubt = true;
              work += searched.length;
              if (work >= STEP_WORK) {
                work = 0;
                yield;
              }
            }
          }
        }
      }
    }
  }

  /** `complete` is false when a part of the session is not there or may not be read. In doubt: "Not known". */
  const states = (complete: boolean): Record<string, FileState> =>
    Object.fromEntries(all.map((f) => [f.path, f.opened ? "Opened" : f.doubt || helper || !complete ? "Not known" : "Not opened"]));

  return { steps, states };
}
