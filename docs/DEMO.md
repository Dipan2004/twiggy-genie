# Demo script (about 4 minutes)

DRAFT. Not rehearsed on the final version. Steps 2 to 5 use a real model, whose words will differ; the rules do not depend on it. Each chat message costs money. The site may need about a minute to wake up, so open it first.

**Before you start:** a new account with city Bengaluru, diet non-veg, no allergies, budget ₹500. Keep a terminal ready with step 6.

| # | Do | Point out |
|---|---|---|
| 1 | Open the public URL, sign in, show the profile | Address, diet, allergies and budget belong to the account. No tool can take an address or a user id |
| 2 | Type `I want food` | One short question back, and nothing in the cart |
| 3 | Type `Show me paneer dishes at Dosa Co 25 under ₹400`, then `Add the Kadai Paneer and show me the total` | Live tool activity; a preview with the items, total, delivery time and address. It stops there |
| 4 | Type `Swap the paneer for something less spicy` | The old dish is gone, a milder one is in, and the preview is new. The old preview can no longer be approved |
| 5 | Type `I am allergic to milk`, then `yes` | The server blocks dairy at once and says so; the yes places nothing that contains it. Say `remove the chat restrictions`, ask for the total and approve: the order is placed and its status updates |
| 6 | Terminal: get a test token with a fish allergy and call `get_menu`, `add_to_cart` for a Fish Fry (see "Connect an MCP client" in the README) | The dataset lists no allergens for Fish Fry; the server refuses it anyway |
| 7 | Same terminal: `place_order` with a made-up `confirmation_id` | Refused. Then preview and place for real: the same id a second time returns the same order, not a second one |
| 8 | Show the evaluation table in the README | Results: _to be filled in after the real-model run_ |

**If chat is off or slow:** do steps 1, 6 and 7. They need no model.

## Questions the brief says to expect
- **Why does the confirmation id live in code?** A prompt can be talked out of a rule; the database cannot. The id is stored as a hash and bound to one user, one cart version, the prices, the address and an expiry time. `place_order` checks all of it again while holding the cart lock.
- **How does the agent decide to ask or act?** The model asks when a request is too vague to search. The server itself asks, without the model, when a spending limit is unclear or an allergy should be saved, and blocks the order until the limit is answered.
- **One evaluation failure and what changed.** "Two of the ₹286 dish, under ₹400" was read as two competing limits and ended in a ₹572 preview without a limit. A dish's price no longer competes with a limit, and an unanswered limit question now blocks previews, approvals and orders. Details: [EVALS-live.md](EVALS-live.md).
