import { beforeEach, vi } from "vitest";
import { runSkillJudgeSettingContract } from "./skill-judge-setting.service.contract.js";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

const logLines: string[] = [];
vi.mock("../../core/report/log.js", () => {
  const rec = (level: string) => (message: string, data?: unknown) => {
    logLines.push(JSON.stringify({ level, message, data }));
  };
  return { log: { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error") } };
});
beforeEach(() => {
  logLines.length = 0;
});

runSkillJudgeSettingContract(
  "sqlite",
  async () => new SqliteMetadataStore(":memory:"),
  async (store) => {
    await store.close();
  },
  () => logLines,
);
