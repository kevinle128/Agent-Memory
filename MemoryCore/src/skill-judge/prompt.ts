import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const file = new URL("./prompt-v3.3.md", import.meta.url);

/** The system prompt that judges a use. A new guide is a new file and a change of this constant. */
export const ACTIVE_PROMPT = { file, version: createHash("sha256").update(readFileSync(file, "utf8")).digest("hex").slice(0, 12) };
