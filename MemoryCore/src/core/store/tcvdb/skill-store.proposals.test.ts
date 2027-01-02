import { describe, expect, it } from "vitest";

import { TcvdbSkillStore } from "./skill-store.js";

describe("listProposals with a result version", () => {
  it("reads every page, as the collection cannot filter on it", async () => {
    const docs = Array.from({ length: 1200 }, (_, n) => ({ proposal_id: `prp-${n}`, result_version: n === 1199 ? 0 : 2 }));
    const store = {
      _proposalsReadyOrThrow: async () => {},
      _escape: (value: string) => value,
      _docToProposal: (doc: unknown) => doc,
      proposalsCollection: "proposals",
      client: {
        query: async (_name: string, q: { limit: number; offset: number }) => ({ documents: docs.slice(q.offset, q.offset + q.limit) }),
      },
    };

    const res = await TcvdbSkillStore.prototype.listProposals.call(store as never, { status: ["approved"], result_version: 0, limit: 1000 });

    expect(res).toEqual({ items: [docs[1199]], total: 1 });
  });
});
