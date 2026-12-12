# Agent Memory

Shared memory and knowledge for coding agents, served through a proxy that every agent client
points at. This glossary covers the terms of the subscription account pool and the teams that own pools.

## Language

### People and clients

**Member**:
A person who uses Memory Hub and authenticates to the proxy with a user key.
_Avoid_: user account, account

**Client Type**:
The kind of coding agent client that sends requests through the proxy, such as `claude-code` or `codex`.
_Avoid_: agent (in pool context), agent source

**Device**:
One install of the Agent-Memory plugin on a computer of a Member, identified by its Device ID. It holds the logins of the Client Types installed there.

**Device ID**:
The id the plugin creates once per install. It stays the same when the Member logs in again and the Device Key changes; only a new install makes a new Device ID.
_Avoid_: key id, machine id

**Device Key**:
The key a Device uses to authenticate to Memory Core. It expires and is replaced on each login; it is not the identity of the Device.
_Avoid_: machine, client, host

**Agent**:
A team-defined worker in Memory Hub (for example Builder or Reviewer) that has its own memory and asset loadout.
_Avoid_: client, client type

**Team**:
The group of Members that owns Agents, assets and Subscription Pools. A Member can be in more than one Team.
_Avoid_: workspace, tenant

**Request Team**:
The Team whose Subscription Pool serves one request. It is the Team of the session of the request. When the session has no Team, it is the first Team of the Member, in the order that Memory Core lists them, that has a Subscription Pool for the Client Type with an account that can take a new session.
_Avoid_: active team, current team

### Subscription pool

**Subscription Account**:
One paid Claude or ChatGPT subscription login that the proxy uses, or that Memory Core pushes to a Device, on behalf of Members.
_Avoid_: account (alone), provider key, API key

**Subscription Pool**:
The set of Subscription Accounts of one Team that serves one Client Type in one Memory instance. A Team sees and uses only its own pools. A Team without a pool uses the normal upstream of the Client Type.
_Avoid_: account pool, key pool

**Credential Push**:
Memory Core sends the login of a Subscription Account from the Team's Subscription Pool to a Device, so the Client Type on that Device sends its requests to the provider itself instead of through the proxy.
_Avoid_: sync, distribution, assignment

**Device Binding**:
The link, kept by Memory Core, between one Member, one of the Member's Devices and the Subscription Account whose login Core pushes to that Device for one Client Type. The Device only holds the login; Core decides and remembers which Subscription Account each Device uses. A Device has at most one Device Binding per Client Type. One Subscription Account can be in many Device Bindings at once, of several Members. A Device Binding keeps its Subscription Account until that account is Exhausted or an admin makes an Account Switch; reaching the Threshold only stops new Device Bindings on it. A new Device Binding, and a Device Binding that moves off an Exhausted account, takes the not-Exhausted Subscription Account of the pool with the lowest usage (the highest used percentage over its Quota Windows).
_Avoid_: assignment, device account, sticky account

**Only me account**:
A Subscription Account that serves only the Member who added it (its owner). The owner sees and manages it; other Members and team admins do not see it, and no Device of another user gets it or its refresh token. The System Admin sees and manages it but does not get it on its own Devices. For the owner, an Only me account comes before every shared account of the pool, and a Member who is not an admin can add only Only me accounts. A running session keeps its account; the owner's idle Device moves to the Only me account at the next session. When the owner leaves the Team, Core deletes the owner's Only me accounts of that Team.
_Avoid_: private account, personal account

**Service member**:
A Member with the team role `service`, for background services such as a code review bot on a server. The Devices of a service member use any shared Subscription Account of the pool until it is Exhausted, take the accounts above their User limit first, never refresh a login (they run on a server address), cannot add accounts, and cannot use an Account Switch. A service member normally signs in with an API key only.
_Avoid_: bot user, robot account

**User limit**:
A percentage (50 to 100, default 100) on a shared Subscription Account. When the weekly usage of the account reaches it, Memory Core stops serving the account to Devices of users who are not service members, bound ones included, and only service members use it until it is Exhausted. Weekly usage means the Claude `seven_day` window, the Codex `secondary_window` and the highest Gemini window of Antigravity. It is separate from the Threshold, and an Only me account has none. A session that already runs keeps its account until it restarts.
_Avoid_: quota cap, reserve

**Session Binding**:
The link between one client session and the Subscription Account that serves it.
_Avoid_: sticky session, assignment

**Account Switch**:
A System Admin's or Team admin's own change of the Subscription Account in the Session Binding of the conversation they are in. After the change, the Session Binding behaves as usual: the pool still moves it when the account reaches its quota.
_Avoid_: pin, lock, sticky account

**Quota Window**:
One usage limit of a Subscription Account with its own used percentage and reset time, such as the 5-hour window, the 7-day window or a per-model weekly window.
_Avoid_: quota, rate limit (alone)

**Reset Credit**:
One grant from the provider that lets a Subscription Account clear its Quota Windows once, before the reset time, and that expires at a set time. A System Admin redeems it; nothing redeems it automatically.
_Avoid_: reset (as a verb on the account), free reset, token

**Threshold**:
The used percentage of a Quota Window at which a Subscription Account stops getting new Session Bindings. Each Subscription Account has its own Threshold, set by an admin of its Team. A System Admin sets only the start value that a new Subscription Account gets when its login gives none.
_Avoid_: limit, cap

**Exhausted**:
The state of a Subscription Account that the provider rejected with a usage-limit error, until the reset time of the Quota Window. The state is shared: a usage-limit error seen on a Device or through the proxy makes the Subscription Account Exhausted for both, and every Device Binding and Session Binding on it moves.
_Avoid_: blocked, banned

**Release**:
The return of an Exhausted Subscription Account to service at its reset time.
_Avoid_: unblock, reset (as a verb on the account)
