---
status: approved 2026-12-12 (mockup ok, implement)
created: 2026-12-12
base: feat/only-me-subscription-account (PR #81); rebase on master after #81 merges
---

# Service role and User limit on Subscription Accounts

## Outcome

Background services (for example OCR review on the VTC host) keep a share of each account's weekly
quota. A team member can have the role `service`. Each shared Subscription Account gets a
"User limit (weekly)" percentage, default 100. When the weekly usage of an account reaches its
User limit, admins and members can no longer use it; only service members can, until the account is
Exhausted. Devices of service members never refresh account logins, because they run on a server IP.

Mockup: `mockup.html` (scenes 1, 2, 2b, 3, 4).

## How it works today (master + PR #81)

- Team roles: `admin | member | reviewer` (`v3-meta-schemas.ts:16`, `types.ts:18`). PR #81 adds
  `team-member/update-role` (admin and member only) and the role select on member cards.
- The Add Member dialog (`MemberSection.tsx`, `AddMemberDialog`) has a role select (member/admin);
  "Create new user" is shown only to the System Admin.
- Background services use the pool as a Device: the Agent-Memory plugin in the headless Paseo daemon on
  the VTC host pushes pool logins into the CLI files (`docs/ocr-review.md:107`).
- Core picks the account per Device in `AccountAssigner` (`device-logins/assignment.ts`); refresh goes
  to one online Device chosen in `RefreshCoordinator.candidates` (`coordinator.ts:205`), which today
  can be any team Device.
- Each account has a Threshold (`threshold_pct`, 50-100): it only stops new bindings.
- Quota windows: Claude `seven_day` (shared weekly) plus per-model weekly windows; Codex
  `secondary_window` (weekly, found by length); Antigravity has per-model `quota` windows only.

## Decisions (user-confirmed 2026-12-12)

1. `service` is a team role (admin / member / reviewer / service), set per team, by a team admin or
   the System Admin, in the Add Member dialog (new and existing user) and on member cards.
2. A Device of a service member is never chosen to refresh a login. When only service Devices are
   online, no refresh happens (a normal Device is always online in practice).
3. User limit and Threshold are separate features; neither changes the other.
4. User limit is measured on the weekly window: Claude shared `seven_day` only; Codex
   `secondary_window`; Antigravity: the highest usage of its Gemini model windows.
5. When every account is at or above the User limit (or Exhausted), a user gets "no account has
   quota" with the earliest reset, like the all-Exhausted case today.
6. Service members use any shared account of their team until it is Exhausted, and prefer accounts
   already above the User limit, to leave the user share for users.
7. A CLI session that is running when the account crosses the User limit keeps it until restart
   (accepted overshoot).
9. No account under the limit: push an Exhausted account if there is one (earliest reset first), else keep the above-limit account.
8. Default User limit 100 (users may use all). Set by a team admin or the System Admin.

## Defaults applied (not asked; say if wrong)

- "Only me" accounts have no User limit and service members cannot use them (owner only, as today).
- A service member cannot add accounts and cannot use Account Switch (not an admin).
- The role does not change how a user signs in; a service user is normally created with an API key
  (Create new user) and has no SSO identity.
- Valid User limit range: 50-100, like the Threshold.

## Change

### Core data and API
- `TeamRole` gains `service`; schemas of `team-member/add` and `team-member/update-role` accept it.
- `meta_upstream_subscription_account.user_limit_pct INTEGER NOT NULL DEFAULT 100` (SQLite idempotent
  ALTER with CHECK 50-100; Mongo optional, missing = 100). Exposed in status/account views;
  `account/update` accepts `user_limit_pct` (team admin or System Admin; refused on an owned account).
- One helper `weeklyUserUsagePct(account, now)` implementing decision 4, shared by Core
  device-logins and the Panel display data (Core returns `user_limit_reached` and `user_usage_pct`).
- `oauth-start` / `oauth-complete` refuse a service member (cannot add accounts).

### Core device-logins
- `LoginAccount.userLimitPct`; `PoolAccounts` learns the caller's team role (`roleOf(userId, teamId)`).
- Usable for a non-service user = today's rule AND weekly usage < User limit. For a service user =
  today's rule (until Exhausted).
- Selection for a service Device: accounts above the User limit first, then the others; inside each
  group today's rank.
- Move-off: the periodic sweep (like `moveOffExhausted`) moves non-service Devices off an account
  that reached its User limit, even a bound one. Manual Account Switch also yields (the account is not
  usable for the user). `assign-none` carries the earliest weekly reset.
- Refresh: `coordinator.candidates` skips Devices of service members. If no candidate remains, no
  refresh.

### Panel
- Pool table: column "User limit (weekly)" with input and Save (admins), purple marker on the weekly
  bar, status badge "Service only" when reached; hidden on owned accounts; Antigravity row measured
  on Gemini.
- Members: role select gains `service` (purple avatar, "API key only · never refreshes"), confirm
  texts from the mockup; Add Member dialog role select gains `service` with the purple hint; the
  created-key dialog shows the role.
- i18n en-US and zh-CN.

### Plugin message
- `/sub` text when nothing has quota: add "The rest of these accounts is kept for background
  services." Only if the plugin shows Core's reason text; otherwise no plugin change (check first).

## API contract (shared by Core and Panel)
- Team role enum: `admin | member | reviewer | service`. `team-member/add` and
  `team-member/update-role` accept `service` (update-role: `admin | member | service`).
- Subscription account public view adds: `user_limit_pct: number` (50-100, default 100),
  `user_usage_pct: number | null` (weekly usage used for the limit, decision 4),
  `user_limit_reached: boolean`. Owned (Only me) accounts return `user_limit_pct: 100`,
  `user_limit_reached: false`.
- `account/update` accepts optional `user_limit_pct` (integer 50-100). Error `invalid_user_limit`
  for out of range; `permission_denied` (403) for non-admin; refused on an owned account with `permission_denied`.
- `oauth-start` / `oauth-complete` by a service member: error `permission_denied`.

## Tests
- Usage helper per provider (Claude seven_day only, Codex secondary_window, agy Gemini max).
- Selection: user stops at the limit (new and bound Device), service continues to Exhausted and prefers
  above-limit accounts, all-above-limit gives none with reset, owned accounts unaffected.
- Refresh candidates never include a service Device; only-service online gives no refresh.
- Role rules: service settable by admin/System Admin; service cannot add accounts or switch.
- Store contract tests for the column; Panel display and member role tests.

## Docs and deploy
- ADR `docs/adr/0006-service-role-and-user-limit.md`, `CONTEXT.md` terms (Service member, User limit).
- Back up `metadata.db` before deploy (new column). Deploy via PR merge (skill deploy-agent-memory).
- After deploy: make the OCR host plugin's user a service member of its team.

## Acceptance criteria
- With User limit 80 on an account at 84% weekly: no admin/member Device uses it; the OCR Device does.
- An account under its limit serves users as before.
- No refresh request ever goes to a service Device.
- Admin can create a service user from Add Member and change roles on cards.

## Unresolved
- None blocking. Defaults above need a nod.
