/**
 * Requests that arrive before Core has the data wait here, unread, and go on in their order of arrival. A request waits only a
 * short time and only so many wait: a caller that gets no answer in time can try again, and the memory of the process stays small.
 */

import type { EventEmitter } from "node:events";

const HELD_MS = 10_000;
const HELD_MAX = 1_000;

export interface Held {
  enter(): void;
  refuse(): void;
}

export class WaitingRoom {
  /** In the order of arrival. */
  private readonly held = new Map<Held, ReturnType<typeof setTimeout>>();

  /** `client` closes when the caller goes away; its request is then dropped. */
  hold(request: Held, client: EventEmitter): void {
    if (this.held.size >= HELD_MAX) return request.refuse();
    this.held.set(request, setTimeout(() => this.take(request) && request.refuse(), HELD_MS));
    client.once("close", () => this.take(request));
  }

  open(): void {
    for (const request of [...this.held.keys()]) if (this.take(request)) request.enter();
  }

  refuseAll(): void {
    for (const request of [...this.held.keys()]) if (this.take(request)) request.refuse();
  }

  private take(request: Held): boolean {
    clearTimeout(this.held.get(request));
    return this.held.delete(request);
  }
}
