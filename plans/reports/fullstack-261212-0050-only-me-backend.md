# Only me account: backend report

## Files changed
- Core store: `MemoryCore/src/metadata/types.ts`, `store/interface.ts`, `store/sqlite-adapter.ts`, `store/mongodb-adapter.ts` (owner_user_id column and field, updateTeamMemberRole).
- Core service and routes: `service/metadata-service.ts`, `router/v3-meta-router.ts`, `router/v3-meta-schemas.ts`.
- Device logins: `pool-accounts.ts`, `store.ts` (manual column), `assignment.ts` (own-first, preferOwn), `service.ts` (preferOwn call points, holder filter, owned-account reconcile), `test-gateway.ts`.
- Tests: `assignment.test.ts`, `coordinator.test.ts`, new `only-me-account.test.ts`, store contracts (`subscription-account`, `metadata-store`, `subscription-pool-team-scope`), `sqlite-upstream-restart.test.ts`, `timer-plan.test.ts` (new field), `subscription-pool.service.test.ts` (see concerns).
- Docs: `docs/adr/0005-only-me-subscription-account.md`, `CONTEXT.md`, `MemoryCore/v3-api-memorycore-doc.md`.
- MemoryProxy: no change. Fail closed is done in Core: `listSubscriptionAccountsInternal` leaves out owned accounts (test in team-scope contract).

## Impact analysis
No `.gitnexus` index or runner exists in this worktree, so `impact` could not run. I used text search for callers of every edited symbol instead (not a graph result; treat as unresolved per repo rule). Widest edits: `serves`/`listAccountsOf` (callers: service.ts, coordinator.ts, assignment.ts), `requireTeamPoolAccount` (all account routes), `toPublicSubscriptionAccount` (adds two fields to every account view). Risk is HIGH for these by reach; covered by tests.

## API contract
- `account/oauth-start {team_id, provider}`: any active member (or System Admin). Same response as before.
- `account/oauth-complete {team_id, provider, state, code?|redirect_url?, display_name?, threshold_pct?, only_me?: boolean}`: any active member. `only_me` is forced true when the caller is not a team admin and not System Admin. Response: account view plus `created`. New row: `owner_user_id` = caller when only_me. Re-login keeps the owner. Re-login of another user's owned provider account: 404 account_not_found (System Admin excepted); member re-login of a shared account: 403 permission_denied.
- `account/update {account_id, ..., only_me?: boolean}`: needs reach to the account (see below). `only_me:true` on shared and `only_me:false` on owned need team admin or System Admin (else 403 permission_denied); true sets owner = caller, false sets null; equal state is a no-op.
- `status {team_id, provider?}`: accounts = shared + caller's own; System Admin gets all. Each account has `owner_user_id` (null for shared; caller id on own account; owner id for System Admin) and `owner_name` (username, System Admin only, else null). Another user's id is never shown to non-System Admin.
- Reach (`requireTeamPoolAccount`): owned account is reachable by its owner (active member) and the System Admin (view and manage); team admins and others get 404 account_not_found. check-all, check-usage, redeem responses leave out accounts the caller cannot see (check-all still checks every account, counts only visible ones).
- `/v3/meta/team-member/update-role {team_id, user_id, role: "admin"|"member"}` returns the TeamMember. Active team admin or System Admin (need not be a member). 403 for team owner ("cannot change team owner role"), own role ("cannot change your own role"), non-admin; 404 member_not_found for a user who is not an active member; unknown role 400.
- Selection stays owner-only: serves/listAccountsOf/refresh candidates/Account Switch never give an owned account to another user, System Admin included.

## Tests
- `cd MemoryCore && npx vitest run src/device-logins src/metadata src/subscription-pool`: all pass except `metadata-store.mongo.test.ts` (see concerns). Earlier full run of metadata+subscription-pool passed except two member-mutation cases, now updated.
- `MemoryProxy: npm test`: 7 failures in 4 files (better-sqlite3 missing on Node 24, antigravity hook script, codex-injection-degraded); no Proxy file was changed, so they are unrelated. Proxy `npm run typecheck` has existing errors in test files.
- Core typecheck: no `tsc` script; I compared errors of a metadata/device-logins/subscription-pool project before and after: no new errors (many pre-existing).

## Concerns
- Changed an existing test: `subscription-pool.service.test.ts` listed oauth-start and oauth-complete as "member is refused"; the spec makes them open to members, so those two rows were removed and covered by new contract tests.
- `metadata-store.mongo.test.ts` fails in the large run (needs a local mongod; slow). Run alone it shows no error or failure line, so the large-run failure looks like a load timeout.
- GitNexus impact and detect_changes could not run (no index).
- Moves rely on the first session count after connect; a plugin that never sends session counts is never moved to its own account.
