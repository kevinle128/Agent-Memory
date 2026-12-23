/**
 * A helper agent does the same work as the agent that started it, so both count as one session. Capture has no parent field:
 * the parent is the session whose create-agent call got the helper's agent id back.
 */

import type { TimelineItem } from "../device-capture/timeline.js";

/** The tools that start an agent, with the one field of their reply that holds its id. An id anywhere else is only text. */
const CREATE_AGENT: [name: RegExp, childId: (reply: any) => unknown][] = [
  [/^mcp__paseo__create_agent$/, (reply) => reply.agentId],
  [/(^|__)slp_seat_create$/, (reply) => reply.result?.agentId],
];

/** The agent ids of the helpers that the calls of these items started. A failed call and a reply that is not JSON name none. */
export function childAgents(items: readonly TimelineItem[]): string[] {
  const children = new Set<string>();
  for (const item of items) {
    if (item.type !== "tool_call" || item.result === undefined) continue;
    const childId = CREATE_AGENT.find(([name]) => name.test(item.name))?.[1];
    if (!childId) continue;
    try {
      const id = childId(JSON.parse(item.result));
      if (typeof id === "string" && id) children.add(id);
    } catch {
      // Not JSON, or JSON with no object in it: no link.
    }
  }
  return [...children];
}
