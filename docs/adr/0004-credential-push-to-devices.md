---
status: accepted
supersedes: 0001
---

# Memory Core pushes Subscription Account logins to Devices; Devices refresh, Core orchestrates

The proxy sat on every request so it could pick a Subscription Account, inject its token and move the
session at a limit (ADR 0001). The proxy is being removed: requests now go from each Device straight to the
provider. Memory Core pushes the login of a Subscription Account from the Team's Subscription Pool to each
Device, only for the Client Types installed there (Credential Push). The pool, its logins, Thresholds and
the Exhausted state stay as they are.

Devices refresh tokens; Memory Core never refreshes a pool account itself while this feature is on. Core
orchestrates refresh: one Device at a time holds a refresh lease bound to the login version, uploads the
new login, and Core writes it to the pool row and pushes it to the other Devices that hold it. This keeps
the rule of ADR 0001 that two refreshers must never race, with the Device as the refresher instead of Core.
The logins that Core pushes carry no refresh token, so no Client Type refreshes on its own. Core picks an
online Device of a Member the account's Team serves and sends the refresh token to that Device only, in the
refresh command, for one refresh. It prefers a Device bound to the account with a live session of the Client
Type, then another bound Device, then any other online Device of the Team, bound or not. A Device that does
not hold the account gets its login first (access token only, kept in the plugin state). It runs the
refresh with the refresh token in memory and never writes that login to its own Client Type store.

A usage-limit error seen on a Device makes the Subscription Account Exhausted for the whole pool, and
every Device Binding on it moves. The Device resends the request that hit the limit, so the running turn
continues. Switching a Device to a chosen Subscription Account uses the same Account Switch permission as
the proxy.

A Device is identified by its install, not by its key: its id comes from the Member and the install id that
the plugin sends with every connection. A new Device Key after a new login keeps the same Device and its
Device Bindings.

## Considered Options

- **Keep the proxy and the Core refresher (ADR 0001)**: rejected; the product removes the proxy, and the
  switch on the Device was tested to keep a running turn going across accounts.
- **Each Member logs in their own accounts on a Device and Core stores them in a separate store**:
  rejected by the product owner; the pool already holds logged-in accounts. That store and the add-account
  flow are removed.
- **Core keeps refreshing as a fallback when no Device holds the account**: rejected by the product owner;
  only Devices refresh.

## Consequences

- A Device receives the refresh token of a Subscription Account only in the refresh command that picks it,
  and does not keep it. The logins on Devices carry an access token only and end by themselves.
- A Subscription Account is kept fresh while any Device of its Team is online, whether or not that Device is
  bound to it. With no Team Device online it is not kept fresh, and the proxy fails on it until a Device
  connects and takes the overdue refresh.
- A login already on a Device for that Client Type is replaced without a backup; log out removes the pool
  login.
- Codex logins need an `id_token` the pool does not store; Core builds an unsigned one from the access token
  claims, which the Codex CLI accepts.
- The pool row stays the only store of the tokens. The version a Device sees is a separate counter that moves
  only when the token pair changes, because the pool row version moves on every usage write.
