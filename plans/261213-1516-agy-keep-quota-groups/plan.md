---
status: approved 2026-12-13 ("đúng rồi, nó hiển thị theo nhóm mà")
---

# Keep the Antigravity quota groups when the group call fails

## Problem (verified 2026-12-13)
- Backups of `metadata.db` at 03:17, 18:20 and 21:55 on 2026-12-12 store the Antigravity account `sacc-yj3sd1gfzy`
  with group windows (`group_label` "Gemini Models", weekly 100 %, reset 2026-12-14 18:27 +07). The Panel shows
  one column per group.
- Now it stores 13 per-model `quota` windows at 0 %, so the Panel shows a long per-model list with wrong numbers.
- `MemoryCore/src/subscription-pool/providers/antigravity.ts` `fetchUsage` (~line 469-490):
  `quotaSummary(...).catch(() => null)` drops the error silently, and `grouped.length > 0 ? grouped :
  parseAntigravityUsage(models)` then falls back to per-model windows. No commit since before #81 changed this code
  or the Panel rendering; the cause of the failing group call is unknown because nothing is logged.

## Requested
1. Log why the group call failed: when `quotaSummary` throws, or returns no group, log one warn line with the
   account id and the error message or "no groups" (HTTP status and the provider's error text, truncated). Never
   log a token or a request body.
2. Keep the last group reading: when the group call fails or returns no group, and the account's stored usage
   already has group windows (`group_label` set) whose weekly reset is not past, keep those stored group windows
   instead of switching to per-model windows. Only when there is no stored group reading (new account, or all
   stored group windows are past their reset) fall back to per-model windows as today.
   Where this rule lives: the caller that has the stored account (the usage refresh in the subscription pool
   service), or pass the previous windows into the adapter; pick the smaller change and say which.
3. Tests: group call throws → previous groups kept and a warn logged; group call returns no group → same; no
   previous groups → per-model fallback; previous groups past reset → per-model fallback; group call ok → new
   groups replace old.

## Proposals
None.

## Not in scope
No Panel change. No change to how groups are parsed when the call works.
