import { describe, expect, it } from "vitest";
import { ConversationViews } from "../codex-ws-view.js";

const item = (n: number): string => `{"n":${n}}`;
const big = (chars: number): string => `"${"x".repeat(chars - 2)}"`;

describe("ConversationViews", () => {
  it("counts the characters of the raw item texts, and only once per replace", () => {
    const views = new ConversationViews({ budgetChars: 1000, socketCapChars: 500 });
    const view = views.create();
    view.replace([big(100), big(50)], "r1");
    expect(view.chars).toBe(150);
    expect(views.totalChars()).toBe(150);
    view.add([big(30)]);
    expect(views.totalChars()).toBe(180);
    view.replace([big(10)], "r2");
    expect(views.totalChars()).toBe(10);
    expect(view.lastResponseId).toBe("r2");
  });

  it("keeps the items as the text they arrived as", () => {
    const views = new ConversationViews();
    const view = views.create();
    const raw = '{ "a" : 1.0 , "b":"\\u00e9" }';
    view.replace([raw], null);
    expect(view.read()).toEqual([raw]);
  });

  it("drops a view that grows over the cap of one socket", () => {
    const views = new ConversationViews({ budgetChars: 10_000, socketCapChars: 300 });
    const view = views.create();
    view.replace([big(200)], "r1");
    view.add([big(200)]);
    expect(view.read()).toBeNull();
    expect(views.totalChars()).toBe(0);
    // A full request builds a whole view again.
    view.replace([big(100)], "r2");
    expect(view.read()).toHaveLength(1);
  });

  it("drops the least recently used view first when all views together are over the budget", () => {
    const views = new ConversationViews({ budgetChars: 500, socketCapChars: 400 });
    const a = views.create();
    const b = views.create();
    const c = views.create();
    a.replace([big(200)], "a");
    b.replace([big(200)], "b");
    a.read(); // a is used more recently than b
    c.replace([big(200)], "c");
    expect(b.read()).toBeNull();
    expect(a.read()).not.toBeNull();
    expect(c.read()).not.toBeNull();
    expect(views.totalChars()).toBe(400);
  });

  it("gives the memory of a closed socket back", () => {
    const views = new ConversationViews();
    const view = views.create();
    view.replace([item(1), item(2)], null);
    view.close();
    expect(views.totalChars()).toBe(0);
  });
});
