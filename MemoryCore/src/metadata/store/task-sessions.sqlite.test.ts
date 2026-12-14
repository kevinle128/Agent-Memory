import { runTaskSessionsContract } from "./task-sessions.contract.js";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

runTaskSessionsContract(
  "sqlite",
  async () => new SqliteMetadataStore(":memory:"),
  async (store) => {
    await store.close();
  },
);
