/**
 * Test helper: write a catalog item row the way an approval does, without staging bytes.
 * A request row is inserted directly (and removed again) so the compare-and-set rules of the row write can be tried
 * with any base version, including ones that insertTeamCatalogRequest would refuse.
 */

import type { DatabaseSync } from "node:sqlite";

import type { TeamCatalogRecord, TeamCatalogStore } from "../team-catalog.js";

let seeded = 0;

/** Returns true when the item row was written. */
export function seedTeamCatalogRow(
  db: DatabaseSync,
  store: TeamCatalogStore,
  row: TeamCatalogRecord,
  baseVersion = 0,
): boolean {
  seeded += 1;
  const requestId = `tcreq-seed-${seeded}`;
  db.prepare(
    `INSERT INTO team_catalog_requests (
       request_id, team_id, kind, name, description, content_hash, file_count, total_bytes, manifest_json,
       base_version, submitted_by, submitted_at_ms, status
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 'pending')`,
  ).run(
    requestId, row.team_id, row.kind, row.name, row.description, row.content_hash, row.file_count,
    row.total_bytes, baseVersion, row.updated_by, row.updated_at_ms,
  );
  try {
    return store.commitTeamCatalogApproval({
      item: row,
      advance: true,
      changes: [],
      request_id: requestId,
      decided_by: "seed-admin",
      decided_at_ms: row.updated_at_ms,
    }) === "ok";
  } finally {
    // The request row only carries the base version; leave no trace for the test to count.
    db.prepare("DELETE FROM team_catalog_requests WHERE request_id=?").run(requestId);
  }
}
