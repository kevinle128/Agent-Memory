/** A project skill that the inventory of the machine does not list: its uses still lead to a suggestion. */

import { describe, expect, it } from "vitest";
import { createSkillHarness, skillMd } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { resolver } from "../gateway/skill-load-handlers.js";
import { cleanups } from "../skill-suggestions/run-test-support.js";
import { batch, claudeCall, mark, T0, userText } from "../skill-suggestions/test-support.js";
import { createGroupTable } from "./group-store.js";
import { improveSkill, startSkillImprove } from "./improve-skill.js";
import { fakeSource, judged, reply, RUNTIME } from "./test-support.js";

const TEAM = "team-1";
const NAME = "notes";
const BODY = "1. Run `make build`.\n2. Run the tests.";
const MACHINE = "machine-a";
const WHO = { userId: "user-a", deviceId: deviceIdOf("user-a", MACHINE) };
const WORKSPACE = "/work/repo";
const DIR = `${WORKSPACE}/.claude/skills/${NAME}`;

describe("a project skill with no inventory row", () => {
  it("gets the author call and a suggestion after enough judged uses", async () => {
    const h = judged();
    createGroupTable(h.store.connection());
    const skills = createSkillHarness({ mode: "chat", coreOptions: { now: () => h.clock.now } });
    cleanups.push(() => skills.dispose());
    const source = fakeSource();
    source.answering = (r) => reply(r, r.test ? "OK" : JSON.stringify({
      result: "change", kind: "outdated_command", reason: "Lệnh build đã đổi tên.", uses: ["U1", "U2", "U3"], edits: [{ old: "`make build`", new: "`make all`" }],
    }));

    const content = skillMd(NAME, BODY);
    const { skill_id } = await skills.core.receiveSyncedSkill({
      user_id: WHO.userId, team_id: TEAM, machine_id: MACHINE, harness: "claude", root_kind: "claude_project",
      relative_path: `ws-${skillTextSha(WORKSPACE).slice(0, 12)}/${NAME}/SKILL.md`,
      folder_hash: teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]),
      files: [{ path: "SKILL.md", content, encoding: "utf-8" }],
    }, { ownerOf: async () => WHO.userId, listOf: async () => [] });
    const asset = { owner_user_id: WHO.userId, visibility: "private" };

    const resolve = resolver(skills.core, TEAM, async () => asset.owner_user_id, async () => asset.owner_user_id);
    const deps = {
      capture: h.store,
      team: async () => ({ on: true, wasOn: () => true }),
      skills: async () => ({ core: skills.core, resolve, asset: async () => asset }),
      fetch: source.fetch,
      now: () => h.clock.now,
      log: { info: () => undefined, warn: () => undefined },
      keep: () => undefined,
    };
    const worker = startSkillImprove(true, { ...deps, models: async () => ({ author: { state: "ready" as const } }), runtime: async () => RUNTIME, judge: improveSkill(deps) })!;
    cleanups.push(() => worker.stop());

    const db = h.store.connection();
    for (let n = 1; n <= 3; n++) {
      const agent = `ag${n}`;
      const seq = n * 100;
      const step = { id: `c${n}`, name: "Skill", input: { skill: NAME } };
      const first = userText(`write the notes ${"abc"[n - 1]!.repeat(5)}`);
      const rows = [
        ...claudeCall(seq, agent, [first], { tool: step }, {}, T0 + n),
        ...claudeCall(seq + 3, agent, [first, { role: "assistant", content: [{ type: "tool_use", ...step }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: step.id, content: "ok" }, { type: "text", text: `Base directory for this skill: ${DIR}\n\n${BODY}` }] }], { text: "Done." }, {}, T0 + n + 10),
      ];
      await h.ingest(batch(`b-${n}`, seq, seq + 5, rows, [mark(`t-${n}`, agent, seq + 5, { ended_at: h.clock.now })], `s${n}`), WHO);
      await h.due();
      const row = db.prepare("SELECT id, session_id, turn_id FROM skill_use_judgements WHERE turn_id = ? AND replaced_at IS NULL").get(`t-${n}`) as { id: number };
      const turn = (await h.store.sessionTurns(WHO.userId, `sess-${agent}`, 0, Number.MAX_SAFE_INTEGER)).find((t) => t.turnId === `t-${n}`)!;
      const call = h.store.itemsOf(turn).find((i) => i.type === "tool_call")!;
      const cited = { key: `${turn.deviceId}/${turn.streamId}/${call.id}`, deviceId: turn.deviceId, streamId: turn.streamId, turnId: turn.turnId };
      db.prepare("UPDATE skill_use_judgements SET status = 'judged', goal = 'yes', follow = 'broken', note = ?, problem_step = ?, problem_text = 'no such command', evidence = ?, judged_at = ? WHERE id = ?")
        .run(`note ${n}`, JSON.stringify({ id: "S1", line: "1. Run `make build`." }), JSON.stringify([cited]), h.clock.now, row.id);
      db.prepare("INSERT INTO skill_problem_links (judgement_id, group_id, status, next_at, at) VALUES (?, 1, 'grouped', 0, ?)").run(row.id, h.clock.now);
    }
    h.clock.now += 60 * 60_000;
    await worker.runDue();

    expect(db.prepare("SELECT status, reason FROM skill_improvements ORDER BY judgement_id").all().map((r) => (r as { reason: string }).reason)).not.toContain("not_covered");
    expect(source.asked()).toHaveLength(1);
    expect((await skills.core.listProposals({ team_id: TEAM })).items).toMatchObject([{ skill_id, status: "pending" }]);
  });
});
