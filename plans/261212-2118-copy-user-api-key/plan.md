---
status: approved 2026-12-12 (mockup approved: "ok lên plan rồi cho sonnet cook đi")
---

# System Admin copies a user's API key from the member card

Mockup (the UI contract): `mockup.html` in this folder. Scenes 1-3.

## Requested (each item names its source)

1. Panel, Team → Members: a "📋 Copy API key" button on the card of a member whose role is `service`, shown only
   when the viewer is the System Admin (user: "trên member có nút copy api key", "chỉ hiển cho system admin",
   "chỉ hiện copy key cho user là service"; mockup scene 1). Cards of admin, member and reviewer have no button.
2. Click copies the full key to the clipboard and shows the toast "API key of <user> copied". The key value is
   never shown on screen (mockup scene 1 note).
3. A user with no active key: the button is disabled with the tooltip "No active API key" (mockup scene 1).
4. Team admins and members see the card as today (mockup scene 2).
5. Key choice: the newest key that is still valid (not revoked, not expired). The default flag plays no part
   (user 2026-12-12: "copy key hiện tại mới nhất và đang validate").
6. Core: new route `/v3/meta/user-key/reveal` `{ user_id }` → `{ key_id, key_value }`, System Admin only
   (`permission_denied` for anyone else); refuses a user who is not a `service` member of any team
   (`permission_denied`); refuses the key of another System Admin, as the current key rules do;
   `user_key_not_found` (404) when the user has no active key. Key lists stay masked (mockup scene 3).
   Add the route to the Panel meta-action allowlist if the Panel proxies meta calls through one.
7. i18n en-US and zh-CN for the new texts. API doc `MemoryCore/v3-api-memorycore-doc.md`.

## Proposals
None. (Logging each copy was proposed and declined by the user.)

## Verification
- Core: tests for the route (System Admin ok, team admin/member refused, other System Admin's key refused,
  default vs newest active, revoked/expired skipped, no active key → 404).
- Panel: tests for the visibility rule and the copy call; `npm test`, `tsc --noEmit`.
- Element-by-element check of the built member card against mockup scenes 1-2.
