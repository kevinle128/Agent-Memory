import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const file = new URL("./prompt-v3.5.md", import.meta.url);

/** What the model reads of a use. A change of it changes the version, as a change of the prompt file does. */
const PACKET_FORM = "each skill with its own text; whole reports and the brief; marks for each cut; the left-out items before and after the load; whether thoughts are recorded";

/** The system prompt that judges a use. A new guide is a new file and a change of this constant. */
export const ACTIVE_PROMPT = { file, version: createHash("sha256").update(readFileSync(file, "utf8")).update(PACKET_FORM).digest("hex").slice(0, 12) };
