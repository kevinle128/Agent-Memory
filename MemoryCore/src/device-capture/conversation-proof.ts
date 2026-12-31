/**
 * One hash over all that Langfuse must hold of a conversation before Core may delete its text: the text, and of each call
 * its number, its ranges with the own bytes, and the hashes of its request and of its answer. Core makes it from its own
 * rows and from what Langfuse answers; only equal hashes prove the text.
 */

import { hash } from "node:crypto";

export interface ProvedCall {
  n: number;
  /** The JSON of the ranges. */
  ranges: string;
  sha256: string;
  answerSha256: string;
}

export const conversationProof = (text: Buffer, calls: ProvedCall[]): string =>
  hash("sha256", JSON.stringify([hash("sha256", text, "hex"), calls.map((c) => [c.n, c.ranges, c.sha256, c.answerSha256])]), "hex");
