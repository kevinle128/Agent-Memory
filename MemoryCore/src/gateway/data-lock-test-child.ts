/** A process that takes the data lock of the folder in argv, says when it has it, and holds it until its input ends. */

import { acquireDataLock } from "./data-lock.js";

process.stdout.write("asking\n");
const lock = await acquireDataLock(process.argv[2]!);
process.stdout.write(`locked ${Date.now()}\n`);
process.stdin.on("end", () => {
  lock!.release();
  process.stdout.write(`released ${Date.now()}\n`);
});
process.stdin.resume();
