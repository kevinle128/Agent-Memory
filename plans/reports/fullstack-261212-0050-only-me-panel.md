# Only me account, Panel part

Status: done, 1 commit on feat/only-me-subscription-account (not pushed).

## Files changed (all under MemoryPanel/)
- src/panel/api/meta-actions.ts: allow `team-member/update-role` through the meta proxy.
- scripts/generate-meta-openapi.ts: description text for the new action.
- web/src/lib/api/subscription-pool.ts: `owner_user_id` on the account, `only_me` on oauthComplete and updateAccount.
- web/src/lib/api/teams.ts: `membersApi.updateRole`.
- web/src/lib/subscription-pool-display.ts: `canAddAccount`, `onlyMeBox`, `isOnlyMeAccount`, `canManageAccount`, `canToggleOnlyMe`.
- web/src/lib/team-member-role.ts (new): `canChangeMemberRole`.
- web/src/pages/SubscriptionPoolPage/{index.tsx, components/AddAccountDialog.tsx, components/AccountTable.tsx}.
- web/src/components/team/MemberSection.tsx.
- web/src/i18n/{en-US,zh-CN}.ts (only these two Panel languages exist).
- tests/subscription-pool-display.test.ts, tests/subscription-pool-actions.test.ts, tests/team-member-role.test.ts (new).

## Behavior
- Add account button shows for any member who can view the pool. Dialog has an "Only me" box: ticked and locked for a plain member, off and free for an admin or System Admin. Re-login sends no `only_me`.
- Table: badge "Only me" on the caller's own owned rows, "Only <owner_name>" (falls back to the user id) on owned rows of other users, which only a System Admin receives. A non-manager manages only the rows the caller owns (threshold, check, enable, delete, credits, re-login); shared rows stay read-only. A System Admin manages every row but gets no only-me switch on another user's account (Core allows that change only for the owner). Admins also get a "Make only me / Make shared" action with a confirm.
- Members: admin or System Admin sees a member/admin select. Creator, self, reviewer and plain-member viewers see text. Confirm texts follow the mockup; success toast "<name> is now an admin / a member"; list refresh via `invalidateBackendCache`.

## Impact analysis
GitNexus runner missing: `.gitnexus` does not exist in this worktree, so no graph impact could be run. I used text search instead. `poolPermissions` has one caller (SubscriptionPoolPage/index.tsx) plus its test; I only added a field. `AccountTable`, `AddAccountDialog` and `MemberCard` each have one caller. `SubscriptionAccount` gains a required field, so any fixture of it needs `owner_user_id` (typecheck is clean). detect_changes was not run for the same reason.

## Checks (in MemoryPanel/)
- `npm ci` and `(cd web && npm ci)`: ok.
- `npx vitest run` on the three touched test files: 97 passed.
- `npm test`: 62 files, 848 tests passed (after the System Admin view change).
- `npm run typecheck`, `npm run build`, `(cd web && npm run build)`: clean. `web lint:check`: 0 errors, 35 existing warnings.

## Open concerns
- `docs/api/meta-api.openapi.yaml` is not regenerated: the generator adds 930 lines of unrelated actions that the committed file lacks. The new action is only in the generator text.
- Reviewer role has no select by design (mockup). A System Admin who is not a team member sees the select; Core must allow them (route spec says it does).
- Confirm text for "make only me" says other members will no longer see it; it does not promise device behavior, which belongs to Core.
- Core responses must include `owner_user_id`; if absent the badge and member management simply do not show.
