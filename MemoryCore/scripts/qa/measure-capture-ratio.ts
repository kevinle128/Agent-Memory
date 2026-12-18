/**
 * Measures how well the stored capture rows compress: reads a recorder queue folder (seg-*.jsonl, one row JSON per line) and
 * prints the total row JSON bytes and the total gzip bytes, each row compressed alone as Core stores it. Sizes only, no content.
 *
 *   npx tsx scripts/qa/measure-capture-ratio.ts <queue dir>
 */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const dir = process.argv[2];
if (!dir) throw new Error("usage: measure-capture-ratio.ts <queue dir>");

let rows = 0;
let json = 0;
let gz = 0;
for (const name of readdirSync(dir).filter((n) => /^seg-.*\.jsonl$/.test(n)).sort()) {
  for (const line of readFileSync(path.join(dir, name), "utf8").split("\n")) {
    if (!line.trim()) continue;
    rows += 1;
    json += Buffer.byteLength(line);
    gz += gzipSync(line, { level: 6 }).length;
  }
}
if (rows === 0) throw new Error(`no rows under ${dir}`);
console.log(JSON.stringify({ rows, jsonBytes: json, gzipBytes: gz, ratio: Number((json / gz).toFixed(2)) }));
