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
One paid Claude or ChatGPT subscription login that the proxy uses on behalf of Members.
_Avoid_: account (alone), provider key, API key

**Subscription Pool**:
The set of Subscription Accounts of one Team that serves one Client Type in one Memory instance. A Team sees and uses only its own pools. A Team without a pool uses the normal upstream of the Client Type.
_Avoid_: account pool, key pool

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
The state of a Subscription Account that the provider rejected with a usage-limit error, until the reset time of the Quota Window.
_Avoid_: blocked, banned

**Release**:
The return of an Exhausted Subscription Account to service at its reset time.
_Avoid_: unblock, reset (as a verb on the account)
