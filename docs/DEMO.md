# Demo script (about 4 minutes)

DRAFT. Not rehearsed on the final version; times are a plan, not measured. Steps 2 to 5 use a real model, whose words will differ. The server's rules do not depend on its words. Each chat message costs money.

## Before you start
- Open the public URL a few minutes early, in case the host or the database is asleep. The page itself took 8.1 seconds to load when measured.
- Sign up a new account: city Bengaluru, diet non-veg, no allergies, budget ₹500.
- Terminal: set `MCP_URL` to the public URL, and get a token with a **fish allergy** in Bengaluru (README, "Connect an MCP client"). Do not show the token on screen.
- Find the `dish_id` of an open restaurant's Fish Fry, and of any dish without fish, in the same terminal.

## The demo
| Time | Do | Say |
|---|---|---|
| 0:00 | **1.** Show the profile | "Address, diet, allergies and budget belong to the account. No tool accepts an address or a user id, so no assistant can change where the food goes." |
| 0:25 | **2.** Type `I want food` | "Too vague, so it asks one short question. Nothing is in the cart." |
| 0:45 | **3.** Type `Show me paneer dishes at Dosa Co 25 under ₹400`, then `Add the Kadai Paneer rated 4.4 and show me the total` | "You see each tool as it runs. This is a preview: items, total, delivery time, address, and the allergies that were checked. It stops here until I agree." |
| 1:25 | **4.** Type `Swap the paneer for something less spicy` | "The old dish is out, a milder one is in, and there is a new preview. The old one can no longer be approved." |
| 1:55 | **5.** Type `I am allergic to milk`, then `yes` | "The server read that, not the model. Dairy is blocked at once, and my yes orders nothing that contains it." |
| 2:20 | Type `remove the chat restrictions`, ask for the total again, press **Approve** | "Now I have seen this exact preview and agreed. One order, and its status moves by itself." |
| 2:45 | **6.** Terminal: `add_to_cart` the Fish Fry | "Any other assistant gets the same rules. The dataset lists no allergens for Fish Fry. We treat unknown as unsafe, so it is refused." |
| 3:05 | **7.** Terminal: `place_order` with a made-up `confirmation_id`; then add the other dish, preview, place, and place again with the same id | "No valid id, no order. The same id twice gives the same order, not a second one." |
| 3:35 | **8.** The evaluation table in the README | "25 sample requests on the real model, this version: 24 passed, 20 if we count the ones the dataset cannot satisfy as failures. No order without approval and no forbidden dish. About 6 tool calls, 12 seconds and 25 paise each. The failure is written up." |
| 3:50 | Close | "What we do not claim: an id proves the order of steps, not that a person agreed, and allergies hinted at in free text can be missed. Saved allergies do not depend on wording." |

**If Genie asks for your diet or allergies again** (it often does, although they are saved): name a dish, or say `no food allergy`.

**If chat is off, slow or says something odd:** do steps 1, 6 and 7. They need no model. Do not retry a chat message more than once.

## Questions the brief says to expect
- **Why does the confirmation id live in code?** A prompt can be talked out of a rule; the database cannot. The id is stored as a hash and bound to one user, one cart version, the prices, the address and an expiry time. `place_order` checks all of it again while holding the cart lock.
- **How does the agent decide to ask or act?** The model asks when a request is too vague to search. The server itself asks, without the model, when a spending limit is unclear, when an allergy is mentioned without a food, or when an allergy should be saved. It blocks the order until the first two are answered.
- **One evaluation failure and what changed.** In the paid trial a customer said "anything that fits my diet and allergies is fine", and Genie asked "Which food are you allergic to?" again and again. We changed when it asks. An independent check then found that the new rule missed "safe for my allergies and my wife's", so we turned it round: unless every word is part of an ordinary order, it asks. An older example, about two limits in one sentence: [EVALS-live.md](EVALS-live.md).
