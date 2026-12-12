---
status: accepted
---

# Service members and the User limit keep a share of each account for background services

Background services, for example the code review bot on the VTC host, use the Subscription Pool as a Device. They
share the weekly quota of the accounts with the users. When the users use all of it, the services stop. A team
admin can now set a User limit on each shared account, and a Member can have the role `service`.

## Decisions

- **Role.** `TeamRole` gains `service`. A team admin or the System Admin sets it in `team-member/add` and
  `team-member/update-role`. The role does not change how a user signs in; a service user is normally made with
  an API key and has no SSO identity.
- **User limit.** The account row has `user_limit_pct` (integer 50 to 100, default 100). It is a separate setting
  from the Threshold: the Threshold only keeps new bindings off a full account, the User limit stops users on
  the account altogether. A team admin or the System Admin sets it through `account/update` (`invalid_user_limit`
  for a value out of range). An "Only me" account has none: the update is refused with `permission_denied`, and the view
  shows 100 and `user_limit_reached: false`.
- **What is measured.** One helper, `weeklyUserUsagePct`, reads the weekly usage: the Claude shared `seven_day`
  window (per-model weekly windows do not count), the Codex `secondary_window`, and for Antigravity the highest
  of its Gemini windows. A window past its reset counts as 0. A limit of 100 never blocks, because an account at
  100 percent is Exhausted and the Exhausted rule already stops everybody. The public view adds `user_limit_pct`,
  `user_usage_pct` and `user_limit_reached`.
- **Selection for users.** For a user who is not a service member, an account at or above its limit is not usable:
  a new binding does not take it, a move already pending to it is dropped, and an Account Switch to it is refused
  with `account_user_limit`. A Device with no account yet that finds none usable gets `assign-none` with the
  earliest reset time, which now includes the reset of the weekly window behind a limit.
- **A bound Device on an account at its limit.** A sweep (next to the one for Exhausted accounts) moves it: to an
  account under the limit when one is usable; else to the Exhausted account of the pool and owner rules that frees
  up first, pushed with the normal `use` and login, so the provider refuses the user with its own quota error;
  else it keeps its account and nothing is sent (accepted, because the plugin ignores an unsolicited
  `assign-none`). A Device parked on an Exhausted account is not moved by the Exhausted sweep, so it does not
  move back to the account at its limit. It moves on when an account under the limit is usable. A service Device
  is never parked.
- **Selection for service members.** A service Device uses an account until it is Exhausted, whatever its limit,
  and a new choice takes the accounts above their limit first (inside each group the old order holds), so the
  share of the users stays free. A bound service Device is not moved.
- **No refresh.** The refresh candidates leave out the Devices of service members, and a `need-refresh` from a
  service Device starts nothing. With no other Device online, no refresh happens; a normal Device is online in
  practice. The service Device gets the new login when another Device refreshes it.
- **No account adding, no Account Switch.** A service member cannot start or complete a login (`permission_denied`), and
  is not an admin, so it cannot use an Account Switch. Only me accounts of other users stay owner-only.
- **Running sessions.** A CLI session that runs when its account crosses the limit keeps the account until it
  restarts. The login cannot be taken back from a running process.

## Consequences

- Back up the production SQLite file before the deploy. `user_limit_pct` is added by an idempotent `ALTER TABLE`
  with a CHECK from 50 to 100; an older Core ignores the column. Existing accounts get 100, so nothing changes
  until an admin sets a limit.
- A rollback to a Core without this rule serves every account to every user again, and a `service` role is
  rejected by an older schema check.
- After the deploy, make the user of the OCR host plugin a service member of its team.
- When only service Devices are online, a due login refresh waits for the next normal Device.
- The User limit applies only to Device logins. MemoryProxy does not read `user_limit_pct`, so a request that goes
  through the proxy pool can still use an account above its limit. The proxy pool is off in the deploy
  (`POOL_VIA_PROXY_DISABLED=true`); turn it on only after the proxy selector learns the same rule.
- A user who owns an Only me account and becomes a service member keeps the account, but no Device of theirs
  refreshes it, so its login expires. Remove or share the account before the role change.
