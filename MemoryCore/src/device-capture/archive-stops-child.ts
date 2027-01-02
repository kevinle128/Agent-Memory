import { diskObjects, watch, type Point } from "./archive-stops-disk.js";
import { rig } from "./sessions-test-support.js";

const [dir, host, now, stop] = process.argv.slice(2);
const h = rig(dir!);
let count = 0;
const point: Point = (_, pending) => {
  if (!pending && ++count === Number(stop)) process.kill(process.pid, "SIGKILL");
};
h.now = Number(now);
h.archive = { objects: diskObjects(dir!, point).objects, prefix: "area", move: true, expiry: true };
h.sender = { send: async () => ({ outcome: "sent" }) };
h.connection = { host: host!, publicKey: "pk", secretKey: "sk" };
h.open(true, { conversations: true, conversationExport: true, sessionArchive: true });
watch(h, point);
await h.service["archive"]!.run();
throw new Error("The move ended before the stop");
