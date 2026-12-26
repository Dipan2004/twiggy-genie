# Demo script (about 4 minutes)

DRAFT. The chat, steps 2 to 9, is the conversation that passed on the public site on the final version (2026-12-26 23:02 IST, once; `RELEASE_GATE.md`, "Public chat test"). The script as a whole has not been rehearsed, and its times are a plan, not measured. The chat uses a real model, whose words will differ. The server's rules do not depend on its words. Each chat message costs money.

## Before you start
- Open the public URL a few minutes early, in case the host or the database is asleep. The page itself took 8.1 seconds to load when measured.
- Sign up a new account: city **Hyderabad**, diet **veg**, no allergies, and **no budget** (the order is ₹572).
- Terminal: set `MCP_URL` to the public URL, and get a token with a **fish allergy** in Bengaluru (README, "Connect an MCP client"). Do not show the token on screen.
- Find the `dish_id` of an open restaurant's Fish Fry, and of any dish without fish, in the same terminal.

## The demo
| Time | Do | Say |
|---|---|---|
| 0:00 | **1.** Show the profile | "Address, diet, allergies and an optional budget belong to the account. No tool accepts an address or a user id, so no assistant can change where the food goes." |
| 0:15 | **2.** Type `Get me something nice` | "Too vague, so it asks one short question. Nothing is in the cart." |
| 0:25 | **3.** Type `Paneer, please`. When it asks which one: `Paneer Biryani (Special) from Masala Point 100` | "You see each tool as it runs. This is a preview: items, total, delivery time, address, and the allergies and diet that were checked. It stops here until I agree." |
| 0:55 | **4.** Type `Make it two` | "It knows what 'it' is. Two portions, a new preview, ₹572." |
| 1:10 | **5.** Type `Swap the paneer for something less spicy` | "The old dish is out, a milder one is in, and there is a new preview. The old one can no longer be approved." |
| 1:30 | **6.** Type `I'm allergic to peanuts` | "The server read that, not the model. Peanut is blocked from now on in this chat, and it asks whether to save it to my profile." |
| 1:50 | **7.** Type `don't save` | "My profile stays as it was. The allergy still holds in this chat." |
| 2:00 | **8.** Type `Show me the total` | "A new preview, and it lists the peanut allergy." |
| 2:15 | **9.** Type `Yes` | "Now I have seen this exact preview and agreed. One order, for the total I saw, and its status moves by itself." |
| 2:45 | **10.** Terminal: `add_to_cart` the Fish Fry | "Any other assistant gets the same rules. The dataset lists no allergens for Fish Fry. We treat unknown as unsafe, so it is refused." |
| 3:05 | **11.** Terminal: `place_order` with a made-up `confirmation_id`; then add the other dish, preview, place, and place again with the same id | "No valid id, no order. The same id twice gives the same order, not a second one." |
| 3:35 | **12.** The evaluation table in the README | "25 sample requests on the real model, this version: 24 passed, 20 if we count the ones the dataset cannot satisfy as failures. No order without approval and no forbidden dish. About 6 tool calls, 12 seconds and 25 paise each. The failure is written up." |
| 3:50 | Close | "What we do not claim: an id proves the order of steps, not that a person agreed, and allergies hinted at in free text can be missed. Saved allergies do not depend on wording." |

**Do not type `yes` right after step 6.** Genie has just asked whether to save the allergy, so a bare "yes" could mean the profile or the order. Answer `don't save` first, then ask for the total.

**If you typed anything else after the last preview:** a plain `Yes` no longer counts. Press **Approve**, or type `yes, place the order`.

**If the swap picks another dish or price:** go on. Read out the total on the card, and check it is the total of the order.

**If Genie asks for your diet or allergies again** (it often does, although they are saved): name a dish, or say `no food allergy`.

**If chat is off, slow or says something odd:** do steps 1, 10 and 11. They need no model. Do not retry a chat message more than once.

## Questions the brief says to expect
- **Why does the confirmation id live in code?** A prompt can be talked out of a rule; the database cannot. The id is stored as a hash and bound to one user, one cart version, the prices, the address and an expiry time. `place_order` checks all of it again while holding the cart lock.
- **How does the agent decide to ask or act?** The model asks when a request is too vague to search. The server itself asks, without the model, when a spending limit is unclear, when an allergy is mentioned without a food, or when an allergy should be saved. It blocks the order until the first two are answered.
- **One evaluation failure and what changed.** In the paid trial a customer said "anything that fits my diet and allergies is fine", and Genie asked "Which food are you allergic to?" again and again. We changed when it asks. An independent check then found that the new rule missed "safe for my allergies and my wife's", so we turned it round: unless every word is part of an ordinary order, it asks. An older example, about two limits in one sentence: [EVALS-live.md](EVALS-live.md).
