---
status: approved 2026-12-12 (mockup approved: "ok")
---

# Show the subscription plan of each pool account

Mockup (the UI contract): `mockup.html` in this folder.

## Requested (each item names its source)

1. Panel, Subscription Pool, Account column: a small plan badge right after the account email, for every
   viewer of the pool (user: "claude code có hiển thị được type subscription của tài khoản không" → "ok làm đi";
   mockup scene 1). No new column.
2. Labels and colors as in the mockup: Max 20x / Max 5x (purple), Pro (blue), Ultra (amber), Plus (green).
   No plan data → no badge (mockup scene 1, last row).
3. Mapping (mockup scene 2):
   - Claude: `claude_max` + tier containing `max_20x` → "Max 20x"; tier containing `max_5x` → "Max 5x";
     `claude_pro` → "Pro".
   - Antigravity: tier containing `ultra` → "Ultra"; containing `pro` → "Pro".
   - Codex: the ChatGPT plan (Plus, Pro, Team, ...) read from the Codex login data Core already holds
     (check what the stored Codex login exposes, e.g. the plan claim in the id token); not readable → no badge.
     Store it in the existing `plan` field the way the other providers do. Never return a token.
   - Any other value: no badge.
4. Core: the public account view returns `plan` (the stored type and tier). Data Core already stores.
5. i18n en-US and zh-CN if the labels go through i18n.
6. Same design for Claude, Codex and Antigravity (user 2026-12-12: "đồng bộ design với codex, agy"; mockup scene
   1 shows the name as the email only). Today Core appends the plan to the name of Codex ("<email> plus",
   `providers/codex.ts` identityFromIdToken) and Antigravity ("<email> (Ultra)", `providers/antigravity.ts`
   antigravityAccountLabel) accounts. Stop that: the account label is the email only; the plan goes to the `plan`
   field (Codex: `chatgpt_plan_type` from the id token; Antigravity: the tier it already reads).
7. Existing rows: an idempotent startup step (SQLite and Mongo) removes the plan suffix from `display_name` and
   `account_label` only where the stored value equals the auto-built label (email + " " + plan, or
   email + " (" + label + ")"); a name an admin typed is left as is. It also fills `plan` for those rows from the
   removed suffix when `plan` is empty. Back up `metadata.db` before the deploy.

## Proposals
None.

## Verification
- Core tests: `plan` in the public view; Codex plan parsing (with and without the claim).
- Panel tests for the label mapping; `npm test`, `tsc --noEmit`.
- Element-by-element check of the Account cell against the mockup.
