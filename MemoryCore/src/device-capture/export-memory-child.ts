/**
 * A process that runs one export pass over a capture folder, for the tests of the memory that the export takes: the tests give
 * it a small heap. It prints the size and the hash of each body it was given to send.
 */

import { rig, sha } from "./sessions-test-support.js";

const bodies: { bytes: number; sha: string }[] = [];
const h = rig(process.argv[2]!);
h.sender = { send: async (json) => (bodies.push({ bytes: Buffer.byteLength(json), sha: sha(json) }), { outcome: "sent" }) };
h.open(false);
const started = performance.now();
await h.service.exportPass();
const ms = Math.round(performance.now() - started);
h.close();
console.log(`result=${JSON.stringify({ bodies, ms, maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024) })}`);
