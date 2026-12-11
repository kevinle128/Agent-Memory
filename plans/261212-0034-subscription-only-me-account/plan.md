---
status: approved 2026-12-12
created: 2026-12-12
base: origin/master 3af087f9
---

# "Only me" Subscription Account

## Outcome

When a user adds a Subscription Account, the user can tick "Only me". An "Only me" account
serves only the user who added it (the owner), and only the owner sees it: other members, team
admins and the System Admin do not see it and never get it on their Devices. Any member may add an
"Only me" account; only an admin may add a shared account. The owner logic never reads the role. For the owner, Core gives the "Only me" account first and gives a shared
account of the pool only when no "Only me" account of the owner can serve.

## How it works today (verified on origin/master 3af087f9)

- The proxy no longer serves the pool in the deploy: `POOL_VIA_PROXY_DISABLED=true` and
  `MODEL_API_DISABLED=true` (`deploy/k8s/proxy.yaml:57-61`). Core pushes pool logins to Devices
  (`DEVICE_LOGINS_ENABLED=true`, `deploy/k8s/memory-core.yaml:82`; ADR 0004).
- Core picks the account for a Device in `AccountAssigner.assign`
  (`MemoryCore/src/device-logins/assignment.ts`). Order: a pending move; the account that the
  Device already uses while it is enabled and not Exhausted (the Threshold does not move a bound
  Device); else the lowest-usage usable account of the pool (below Threshold first, then lowest
  usage, then fewest bound Devices, then id).
- An Account Switch (`AccountAssigner.move`) is a manual pending move. It stays until the account
  is Exhausted, disabled or needs a login. Rights: System Admin or active team admin
  (`PoolAccounts.canSwitchAccounts`, `MemoryCore/src/device-logins/pool-accounts.ts`).
- The account list of a Member is `PoolAccounts.listAccountsOf(userId)` = every account of the
  enabled pool of the Member's team. `PoolAccounts.serves(userId, account)` = same team. Both
  have no owner concept.
- Refresh: Core sends the refresh token to one online Device. Candidates are bound Devices, then
  any online Device of a Member that `serves` covers (`coordinator.ts:205-215`). So today the
  refresh token of an account can go to the Device of any member of the team.
- Adding an account today: team admin or System Admin (`assertCanManageTeamPool`,
  `metadata-service.ts:2462`). Viewing the pool: any active member (`assertCanViewTeamPool`).
- Team member role: `team-member/add` upserts the role but refuses the caller and an unchanged
  role; no route changes a role; the Panel (`MemberSection.tsx`) shows the role as text only.
- The account row has no owner column (`meta_upstream_subscription_account`).

## Decisions (user-confirmed, 2026-12-12)

1. Selection order for a Device of user U, when a new selection is necessary:
   1. An account chosen by an Account Switch stays until that account runs out.
   2. Else, the "Only me" accounts of U.
   3. Else, the shared accounts of the pool.
2. A running session keeps its account. The owner moves to the "Only me" account at the next
   session: when the owner's Device has no live session of that Client Type and is on a shared
   account that was not chosen by hand, Core moves it to the owner's usable "Only me" account.
   This happens after an "Only me" account is added (or turned on, or released from Exhausted),
   and again each time the session count of the Device drops to zero or the Device connects.
3. Add rights: any active member of the team may add an account, but a member's account is always
   "Only me" (the server forces it; the Panel shows the box ticked and locked). Only a team admin
   or the System Admin may add a shared account. Account Switch rights do not change.
4. The owner of an "Only me" account is the user who adds it (completes the login with the box
   ticked). No owner rule reads the role of the owner.
5. "Runs out" = Exhausted (provider usage-limit error), the existing rule. The Threshold does not
   move the owner off an "Only me" account: an own account that is usable (enabled, working login,
   not Exhausted) is picked before any shared account, also when it is above its Threshold.
6. New: a team admin or the System Admin can change a member to admin and an admin to member in
   the Panel (Team → Members). See `mockup-member-role.html`. The team creator and the caller's
   own role cannot be changed there. New route `/v3/meta/team-member/update-role`.
7. Only the owner and the System Admin see and manage an "Only me" account. Team admins and
   other members get `account_not_found` for it. Visibility only: the System Admin's own Devices
   never get another user's "Only me" account. The System Admin may also edit, disable and delete
   it (user-confirmed 2026-12-12).

8. When the owner of an "Only me" account is removed from the team, Core deletes that owner's
   "Only me" accounts of that team (user-confirmed 2026-12-12).

## Change

### Core data

- Add `owner_user_id TEXT NULL` to `meta_upstream_subscription_account` (SQLite idempotent
  `ALTER TABLE`, MongoDB optional field). Null = shared.
- `oauth-start` / `oauth-complete`: an active member may call them. `only_me` is forced to true
  when the caller is not a team admin or System Admin. With `only_me`, `owner_user_id` = caller. A re-login keeps
  the owner. `account/update` accepts `only_me`: true on a shared account needs a team admin or
  System Admin and makes the caller the owner; false on an owned account needs the caller to be
  the owner and a team admin or System Admin (only admins may hold shared accounts).
- Back up the production SQLite file before the first deploy.

### Core device logins (the only selection path in the deploy)

- `LoginAccount.ownerUserId: string | null`, read in `PoolAccounts.toAccount`.
- `PoolAccounts.serves(userId, account)`: also require `ownerUserId === null || ownerUserId === userId`.
  This one change keeps an "Only me" account away from other members in the switch
  (`service.served`), and in refresh candidates (`coordinator.candidates`), so its refresh token
  goes only to a Device of the owner.
- `PoolAccounts.listAccountsOf(userId)`: drop accounts owned by another user.
- `AccountAssigner.lowestUsage` / `assign`: among usable accounts, pick from the user's own
  accounts first (usable = not Exhausted, so the Threshold does not skip them); only when none of
  them is usable, pick from the shared accounts. Inside each
  group the current rank stays (below Threshold first, lowest usage, fewest Devices, id).
  The pending-move and keep-bound steps do not change.
- `AccountAssigner.move`: unchanged logic; the filtered `listAccountsOf` hides other owners'
  accounts.
- Remember a manual choice after it is confirmed: add `manual INTEGER NOT NULL DEFAULT 0` to
  `device_login_assignments` (today only `device_login_moves` has it; `confirmMove` drops it).
  An automatic move clears it.
- New `AccountAssigner.preferOwn(deviceId, userId, tool)`: returns a move to the owner's best
  usable "Only me" account when the Device is on an account that is not the owner's, the binding is
  not manual, there is no pending move, and the Device has no live session of the tool
  (`DeviceRegistry.withSession` is empty for it). Else nothing.
- Call `preferOwn` (then `sendUse`) at: Device connect; `onSessions` when a tool goes from some
  sessions to none; after `oauth-complete` with `only_me`, after `only_me` or `enabled` is turned
  on, and after an own account is released from Exhausted (for each online Device of the owner).
  Core already learns these pool changes (it pushes logins after them); hook there.
- Effect: when an "Only me" account is disabled or needs login and no Device of the owner is
  online, nobody refreshes it. This follows from "only the owner gets it".

### Core Panel API

- Visibility (user-confirmed 2026-12-12): an "Only me" account is visible to its owner and to
  the System Admin. Team admins do not see it. `subscription-pool/status` returns, for the System
  Admin, every account with `owner_user_id` and `owner_name`; for any other caller, the shared
  accounts plus the caller's own.
- Rights on one owned account (`requireTeamPoolAccount`, view and manage): the owner and the
  System Admin. Any other caller, team admin included, gets `account_not_found`.
- Pool-wide admin actions (`check-all`, team delete, pool enable/disable) keep working on owned
  accounts without showing them (counts and lists returned to the caller leave them out).

### Panel

- `AddAccountDialog`: checkbox "Only me" ("Chỉ mình tôi"), off by default.
- `AccountTable`: "Only me" badge on the caller's own accounts; toggle in the edit action (owner).
- i18n keys in all Panel languages.

### Proxy

- The proxy pool is off in the deploy. Fail closed only: the proxy must not use an account with
  `owner_user_id` set for another user. Simplest: the internal snapshot for the proxy leaves out
  owned accounts. No new proxy selection logic. 

## Tests

- `assignment.test.ts`: own account first; shared when own accounts are Exhausted / disabled /
  need login; a Device with a live session on a shared account stays; the same Device moves to
  the own account when its session count drops to zero; a manual switch stays until Exhausted.
- `pool-accounts` / `coordinator.test.ts`: another member never gets the account in
  `listAccountsOf`, `serves`, refresh candidates.
- Store contract tests (SQLite and MongoDB) for the column; status API rights.
- All existing device-logins and pool tests pass.

## Docs

- ADR `docs/adr/0005-only-me-subscription-account.md`; `CONTEXT.md` glossary term.

## Deploy

- Skill `deploy-agent-memory` (K3s `common-dev`): Core, then Panel.

## Acceptance criteria

- A user adds an "Only me" account. Another member does not see it in the Panel, never gets it
  on a Device, and none of their Devices gets its refresh token.
- A new Device Binding of the owner takes the "Only me" account while it is usable.
- After a user adds an "Only me" account, that user's next session (Device with no live
  session) uses it; a session that is running at that time keeps its account.
- When it is Exhausted, the owner's Device moves to a shared account. After it is released, the
  running session stays on the shared account and the next session uses the "Only me" account.
- An Account Switch to a shared account stays until that account runs out.

## Resolved

- Proxy: the internal snapshot for the proxy leaves out owned accounts (fail closed). No proxy
  selection logic (user-confirmed 2026-12-12).
