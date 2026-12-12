---
status: approved 2026-12-12
---

# Make the pool and member UI match the approved mockups

Mockups (the UI contract):
- `plans/261212-0034-subscription-only-me-account/mockup-member-role.html` (member role control)
- `plans/261212-0811-service-role-user-quota-limit/mockup.html` (user limit, service role)

## Requested (each item names its source)

### Remove (not in a mockup, not requested; user 2026-12-12 "fix các thứ nằm ngoài mockup")
1. Panel: the row action "Make only me" / "Make shared", its confirm dialog, its toasts, the i18n keys
   (en-US, zh-CN), `canToggleOnlyMe`, the `onToggleOnlyMe` prop and handler, and their tests.
2. Core: the `only_me` field of `account/update` (schema, service logic that changes the owner, Panel API
   client type), its tests, and its lines in `docs/adr/0005-only-me-subscription-account.md`,
   `MemoryCore/v3-api-memorycore-doc.md` and `CONTEXT.md` if present. `only_me` on account add stays
   (requested).

### Match the mockup exactly (user 2026-12-12 "Theo đúng mockup")
3. Add the missing hint in the member role select (member-role mockup).
4. Every text, layout and element in the mockup scenes is used as drawn, even where it reads differently
   from today's code. Known gaps (check all scenes, not only these):
   - Promote/demote confirm descriptions: the mockup bullet lists.
   - Member card line for service: "API key only · never refreshes".
   - Make-service / from-service confirm texts as in the mockup.
   - Add Member service hint as in the mockup.
   - User limit caption when reached: "Users stopped · N% kept for services".
   - Created user key: the "role: service" line inside the key block, as drawn.
   Provide zh-CN for every changed en-US text.

### Keep (user decisions 2026-12-12)
- The "Only me" / "Only <name>" tag and `owner_name` ("Only me - ok thêm").
- Hidden "Check now" on accounts in login error, hidden Re-login for service members, the user limit
  tooltip, saved toast and validation message (not selected for removal).

## Proposals
None.

## Verification
- Panel `npm test`, `tsc --noEmit`; Core vitest for `src/metadata` and `src/device-logins`.
- Element-by-element check of each mockup scene against the built components, reported as a table.
