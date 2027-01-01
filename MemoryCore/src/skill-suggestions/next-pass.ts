/**
 * One queue for the pauses of all long loops of the analysis. Node runs every waiting `setImmediate` callback in one pass of
 * the event loop, before it takes a new request, so several runs would hold Core one after the other.
 */

let last: Promise<void> = Promise.resolve();

/** Lets one waiting run go on in each pass of the event loop. */
export const nextPass = (): Promise<void> => (last = last.then(() => new Promise<void>((go) => setImmediate(go))));
