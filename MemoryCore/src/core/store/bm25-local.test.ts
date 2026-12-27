import { BM25Encoder } from "@tencentdb-agent-memory/tcvdb-text";
import { describe, expect, it, vi } from "vitest";
import { createBM25Encoder } from "./bm25-local.js";

describe("createBM25Encoder", () => {
  it("loads the dictionaries of a language one time in a process, whoever asks", () => {
    const load = vi.spyOn(BM25Encoder, "default");
    // The core and the store pool each make their own encoder at start.
    const first = createBM25Encoder({ enabled: true, language: "zh" })!;
    const second = createBM25Encoder({ enabled: true, language: "zh" })!;
    expect(load).toHaveBeenCalledTimes(1);
    expect(second.encodeQueries(["shared dictionaries"])).toEqual(first.encodeQueries(["shared dictionaries"]));
    createBM25Encoder({ enabled: true, language: "en" });
    expect(load).toHaveBeenCalledTimes(2);
  });
});
