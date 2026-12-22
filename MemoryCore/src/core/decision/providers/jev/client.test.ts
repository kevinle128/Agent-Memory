import { describe, expect, it, vi } from "vitest";
import { DecisionProviderError } from "../../types.js";
import { JevClient } from "./client.js";

const FAKE_KEY = "fake-test-key-0000000000";
const QUESTIONS = [{ id: "q1", instructions: "Pick one.", criteria: { a: null, b: null } }];

function stub(body: unknown, init: { status?: number; text?: string } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = vi.fn(async (url: string | URL | Request, reqInit?: RequestInit) => {
    calls.push({ url: String(url), init: reqInit ?? {} });
    const status = init.status ?? 200;
    return new Response(init.text ?? JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

function client(fetcher: typeof fetch) {
  return new JevClient(
    { endpoint: "https://jev.example.test/v1/systemone", apiKey: FAKE_KEY, model: "jev-latest", timeoutMs: 1000 },
    fetcher,
  );
}

describe("JevClient.askChoices answers", () => {
  it("copies the provider-reported model version onto every answer", async () => {
    const { fetcher } = stub({
      model: "jev-1.14.0",
      answers: {
        q1: { type: "choice", choice: "a", probabilities: { a: 0.8, b: 0.2 }, confidence: 0.8 },
        q2: { type: "choice", choice: "b" },
      },
    });
    const out = await client(fetcher).askChoices("state", QUESTIONS);
    expect(out.get("q1")?.model).toBe("jev-1.14.0");
    expect(out.get("q2")?.model).toBe("jev-1.14.0");
  });

  it.each([
    ["missing", undefined],
    ["a number", 14],
    ["an empty string", ""],
  ])("leaves model undefined when the response model is %s", async (_label, model) => {
    const { fetcher } = stub({ model, answers: { q1: { choice: "a" } } });
    const out = await client(fetcher).askChoices("state", QUESTIONS);
    expect(out.get("q1")?.model).toBeUndefined();
  });

  it("keeps parsing choice, probabilities and confidence", async () => {
    const { fetcher } = stub({
      model: "jev-1.14.0",
      answers: { q1: { choice: "a", probabilities: { a: 0.7, b: 0.3 }, confidence: 0.7 } },
    });
    const out = await client(fetcher).askChoices("state", QUESTIONS);
    expect(out.get("q1")).toMatchObject({
      id: "q1",
      choice: "a",
      probabilities: { a: 0.7, b: 0.3 },
      confidence: 0.7,
    });
  });
});

describe("JevClient.askChoices key handling", () => {
  it("sends the key only in the Authorization header", async () => {
    const { fetcher, calls } = stub({ answers: { q1: { choice: "a" } } });
    await client(fetcher).askChoices("state", QUESTIONS);
    const init = calls[0].init;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(String(init.body)).not.toContain(FAKE_KEY);
    expect(calls[0].url).not.toContain(FAKE_KEY);
  });

  it("never puts the key into a thrown error message", async () => {
    const { fetcher } = stub({}, { status: 401, text: "unauthorized" });
    const err = await client(fetcher)
      .askChoices("state", QUESTIONS)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecisionProviderError);
    expect((err as DecisionProviderError).status).toBe(401);
    expect((err as Error).message).not.toContain(FAKE_KEY);
  });
});
