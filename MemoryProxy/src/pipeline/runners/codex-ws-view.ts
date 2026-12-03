/**
 * The conversation of a Codex WebSocket, as the client holds it.
 *
 * A continuation (`previous_response_id`) carries only the new items. The stages of the runner decide
 * on the whole conversation (hook gate, turn number, archive), so the bridge keeps what it has seen:
 * the input of each request and the output items of each response. Items are kept as the raw JSON text
 * they arrived as, with a running character count; the whole view is never re-serialized.
 *
 * The memory is bounded twice: one socket may hold at most `socketCapChars`, and all sockets together
 * at most `budgetChars`. Over the budget, the view of the least recently used socket is dropped. A
 * dropped view is never guessed: the next continuation of that socket is answered with
 * `previous_response_not_found`, and the full request that Codex then sends builds a complete view.
 */

export interface ViewLimits {
  /** Characters (2 bytes each in memory) that all views may hold together. */
  budgetChars: number;
  /** Characters that one view may hold. */
  socketCapChars: number;
}

/** 256 MB of memory for all sockets, 16 MB for one. */
export const DEFAULT_VIEW_LIMITS: ViewLimits = { budgetChars: 128 * 1024 * 1024, socketCapChars: 8 * 1024 * 1024 };

export class ConversationView {
  /** Raw JSON text of each item; null when the view is missing, dropped or over the cap. */
  items: string[] | null = [];
  chars = 0;
  /** Id of the last response that completed on this socket (local or provider); a continuation must name it. */
  lastResponseId: string | null = null;

  constructor(private readonly owner: ConversationViews) {}

  /** The view for a stage decision, or null when it is not usable. Counts as a use for the LRU order. */
  read(): string[] | null {
    this.owner.touch(this);
    return this.items;
  }

  /** A full request starts the view anew. */
  replace(items: string[], responseId: string | null): void {
    this.owner.release(this, false);
    this.items = [];
    this.chars = 0;
    this.lastResponseId = responseId;
    this.add(items);
  }

  /** The new input and the output of a completed response join the view. */
  add(items: string[]): void {
    if (this.items === null) return;
    let added = 0;
    for (const item of items) added += item.length;
    this.items.push(...items);
    this.chars += added;
    this.owner.account(this, added);
  }

  /** Drop the items; the socket must send a full request next. */
  drop(): void {
    this.owner.release(this, false);
    this.items = null;
    this.chars = 0;
  }

  close(): void {
    this.owner.release(this, true);
    this.items = null;
    this.chars = 0;
  }
}

export class ConversationViews {
  private readonly views = new Set<ConversationView>(); // insertion order = least recently used first
  private total = 0;

  constructor(readonly limits: ViewLimits = DEFAULT_VIEW_LIMITS) {}

  create(): ConversationView {
    const view = new ConversationView(this);
    this.views.add(view);
    return view;
  }

  totalChars(): number {
    return this.total;
  }

  touch(view: ConversationView): void {
    if (!this.views.has(view)) return;
    this.views.delete(view);
    this.views.add(view);
  }

  /** @internal Called by a view after it grew by `added` characters. */
  account(view: ConversationView, added: number): void {
    this.total += added;
    this.touch(view);
    if (view.chars > this.limits.socketCapChars) {
      view.drop();
      return;
    }
    for (const other of this.views) {
      if (this.total <= this.limits.budgetChars) break;
      if (other !== view && other.items !== null) other.drop();
    }
    // One view alone cannot exceed the budget when the cap is below it; keep the guard for odd limits.
    if (this.total > this.limits.budgetChars) view.drop();
  }

  /** @internal Take the characters of a view out of the total. */
  release(view: ConversationView, forget: boolean): void {
    this.total -= view.chars;
    if (forget) this.views.delete(view);
  }
}
