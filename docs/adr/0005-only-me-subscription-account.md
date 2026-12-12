---
status: accepted
---

# A Subscription Account can be "Only me": it serves its owner and no one else

A Subscription Account of a Team's pool serves every Member of the Team ([ADR 0003](0003-team-scoped-subscription-pool.md),
[ADR 0004](0004-credential-push-to-devices.md)). Only an admin of the Team could add an account. A Member who has a
paid login of their own could not use it through Memory, and an admin who added a personal login shared it with
the whole Team. An account can now be "Only me": it belongs to the Member who added it (the owner), and it serves
only that Member.

## Decisions

- **Owner.** The account row has `owner_user_id`. Null means a shared account of the Team. An "Only me" account has
  the id of the user who completed its login with "Only me" on. The owner rule never reads the role of the owner. A
  new login of the same provider account keeps the owner. The owner changes only through `account/update`.
- **Who may add.** Any active Member of the Team may start and complete a login. The server forces "Only me" when
  the caller is not an admin of the Team and not the System Admin. Only an admin of the Team or the System Admin
  may add a shared account, or change an account between shared and "Only me" (`only_me` on `account/update`).
  Making a shared account "Only me" makes the caller the owner. Rights for an Account Switch do not change.
- **Who sees it.** The owner sees and manages the account. The System Admin sees and manages every account, as
  for every other pool, and the Panel shows its owner. A team admin and every other Member do not see it: a
  request that names it gets `account_not_found`, the same answer as for a missing id. The pool status gives
  each caller the shared accounts and the accounts the caller owns (all accounts for the System Admin). The row
  names an owner only to the owner and to the System Admin. Pool-wide actions (check all, team delete, pool on
  and off) still work on every account of the pool, but the counts and lists they return leave out the accounts
  the caller may not see.
- **Who gets it.** One rule, `serves(user, account)`, holds in the pool read of the device logins: the user is in
  the Team of the account, and the account is shared or the user's own. It covers the list of accounts of a user,
  Account Switch, the login push and the refresh candidates. The refresh token of an "Only me" account therefore
  goes only to an online Device of the owner. The System Admin is no exception: the Devices of the System Admin
  never get the account of another user, and an Account Switch to it is refused.
- **Selection.** For a Device of the owner, a new choice takes an own usable account first, and a shared account
  only when no own account is usable. "Usable" means not Exhausted, enabled and with a working login. The
  Threshold does not skip an own account. Inside each group the old order holds. A choice made by hand (Account
  Switch) stays until that account runs out; the binding keeps a `manual` mark for it, and an automatic move
  clears the mark.
- **Running sessions.** A running session keeps its account. Core moves an idle Device (no live session of the
  Client Type, no move pending, not a choice by hand) from a shared account to the own account. It checks this
  when the first session count after a connect arrives, when the count of a Client Type drops to zero, and on
  every sweep, which is how it learns that an own account was added, turned on or released from Exhausted.
  Before the first session count Core does not know whether the Device is busy, so it moves nothing.
- **When an account becomes "Only me".** The Devices of other users that were bound to it get a new choice, and
  the account is no longer pushed to them.
- **Proxy.** The proxy pool is off in the deploy. The internal list that Core gives the proxy leaves out
  "Only me" accounts, so the proxy cannot use one by mistake. The proxy has no owner rule.
- **Role of a member.** The new route `/v3/meta/team-member/update-role` lets an admin of the Team or the System
  Admin change a Member between `admin` and `member`. The team owner, the caller's own role and a user who is not
  an active Member are refused.

## Considered Options

- **Show owned accounts to team admins.** Rejected by the product owner. An admin would see the email and plan of
  a personal login, and could change or delete it. The System Admin keeps the view because it already has full
  power over every pool.
- **Let the owner rule read the role.** Rejected. A Member who becomes an admin keeps the "Only me" accounts they
  added; a demoted admin keeps theirs. The role decides only who may share.
- **Move a running session to the own account.** Rejected. A session keeps its account so the turn and the prompt
  cache stay. The Device moves at its next idle moment.
- **Skip an own account at its Threshold.** Rejected. The owner paid for it and no one else uses it, so the
  Threshold, which spreads load between Members, does not apply.
- **Teach the proxy the owner rule.** Rejected. The pool is off in the deploy; leaving the rows out of the internal
  list is the smallest change that fails closed.

## Consequences

- When an "Only me" account is disabled or needs a login and no Device of the owner is online, no one refreshes
  it. This follows from "only the owner gets it".
- When the owner is removed from the Team, Core deletes the owner's "Only me" accounts of that Team through the normal
  delete path, so the scheduler and the Devices are told. Shared accounts and the owner's accounts in other Teams stay.
- A provider account is unique in a pool. When one user owns a provider account, another user cannot add the same
  provider account to the Team. The login answers `account_not_found`.
- Back up the production SQLite file before the first deploy. The column `owner_user_id` is added by an idempotent
  `ALTER TABLE`, and `manual` is added to `device_login_assignments` the same way. An older Core ignores both columns.
- A rollback to a Core without this rule would serve "Only me" accounts to the whole Team. Before such a rollback,
  delete the owned accounts or make them shared on purpose.
- Accepted risk: a login of a provider account that another user already owns answers `account_not_found` after
  the login code is used. A user who holds that provider login therefore learns that it is in the pool.
- Accepted risk: a Device Binding switched by hand before this deploy counts as automatic, because the `manual`
  column defaults to 0. At the next idle point of its Device it can move to the owner's own account.
- The System Admin may view, edit, disable and delete an owned account, but may not make it shared; only the
  owner may. A user who is not an active member of the Team cannot own an account.
