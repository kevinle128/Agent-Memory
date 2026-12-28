import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WaitingRoom } from "./waiting-room.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const out: string[] = [];
function hold(room: WaitingRoom, name: string) {
  const client = new EventEmitter();
  room.hold({ enter: () => void out.push(`in ${name}`), refuse: () => void out.push(`no ${name}`) }, client);
  return client;
}
beforeEach(() => void (out.length = 0));

describe("waiting room", () => {
  it("lets the held requests go in their order of arrival, each one time", () => {
    const room = new WaitingRoom();
    for (const n of ["a", "b", "c"]) hold(room, n);
    expect(out).toEqual([]);
    room.open();
    room.open();
    vi.advanceTimersByTime(60_000);
    expect(out).toEqual(["in a", "in b", "in c"]);
  });

  it("refuses a request after 10 s and keeps the younger ones", () => {
    const room = new WaitingRoom();
    hold(room, "a");
    vi.advanceTimersByTime(4_000);
    hold(room, "b");
    vi.advanceTimersByTime(5_999);
    expect(out).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(out).toEqual(["no a"]);
    room.open();
    expect(out).toEqual(["no a", "in b"]);
  });

  it("holds 1,000 requests and refuses the next one at once", () => {
    const room = new WaitingRoom();
    for (let i = 0; i < 1_000; i++) hold(room, String(i));
    expect(out).toEqual([]);
    hold(room, "more");
    expect(out).toEqual(["no more"]);
    room.open();
    expect(out).toHaveLength(1_001);
  });

  it("drops a request whose client went away, and gives its place to another", () => {
    const room = new WaitingRoom();
    const gone = hold(room, "gone");
    hold(room, "stays");
    gone.emit("close");
    room.open();
    vi.advanceTimersByTime(60_000);
    expect(out).toEqual(["in stays"]);
  });

  it("refuses all that wait, in their order", () => {
    const room = new WaitingRoom();
    hold(room, "a");
    hold(room, "b");
    room.refuseAll();
    vi.advanceTimersByTime(60_000);
    room.open();
    expect(out).toEqual(["no a", "no b"]);
  });
});
