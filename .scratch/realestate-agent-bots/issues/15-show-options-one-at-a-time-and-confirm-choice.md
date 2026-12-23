# 15: Show options one at a time, confirm the choice, then offer the viewing

**Status:** done

**Blocked by:** 03, 05, 09

**What to build:** When several Listings match, the bot shows one option at a time instead of sending all cards together. After each option it sends a short message asking whether the Customer wants to see another. When the Customer picks one, the bot first confirms the choice ("So you would like X at Y, is that right?"), and only after the Customer says yes does it offer to book a viewing.

This changes the earlier behaviour in spec story 13 ("matching Listings with photos, price and payment options") from a batch of cards to a one-by-one flow.

## Design notes

- Search still runs through `search_listings(filters)` in code. The engine keeps the matched Listing ids as an ordered queue per chat, plus a shortlist of the options already shown. The Persona's "max results per reply" becomes the maximum number of options offered in the queue.
- After each card the bot sends a message such as "Want to see another option?" with buttons: **Show another**, **I like this one**. Free text works too ("next", "the second one", "cheaper"). A changed filter rebuilds the queue.
- When the queue runs out the bot says so and offers to widen the search or to pick from the ones already shown.
- Choosing an option: the Customer taps **I like this one** or says which one. The bot replies with a confirmation of the Listing (name, location, unit type, price, payment) with **Yes, that one** / **No, keep looking** buttons.
- Booking guard in code: `book_appointment` is refused unless the Customer has confirmed that Listing in this chat. The LLM cannot skip the confirmation. After the Customer confirms, the bot offers the viewing and asks for a date and time as today.
- Conversation Guide and sample guide are updated to describe the new steps. Prices and payment options still come only from the Dataset.
- The engine stays channel-neutral: it returns text, a Listing id to show and the suggested actions. The Telegram adapter renders the buttons. A later WhatsApp adapter can map the same actions to reply buttons (max 3).

## Open questions for the Owner

1. Maximum options per search before stopping? Proposed default: 5.
2. May the Customer change their mind after confirming a Listing (before booking)? Proposed default: yes, "show others" restarts the confirm step.
3. Should the first option come with the usual photo album, or only a single photo? Proposed default: keep the existing album.

## Acceptance criteria

- [x] A search with several matches sends exactly one Listing card, then a "show another?" prompt with buttons.
- [x] "Show another" (button or free text) sends the next unseen Listing; the queue never repeats a Listing already shown unless asked.
- [x] Choosing a Listing triggers a confirmation with Yes / No buttons; nothing is booked yet.
- [x] Only after Yes does the bot offer a viewing; `book_appointment` for an unconfirmed Listing is refused by code.
- [x] End of the queue is handled with a clear message and next steps.
- [x] Price and payment lines still come only from the Dataset (existing fidelity tests keep passing).
- [x] Sample Conversation Guide updated and covered by engine tests with a fake LLM plus a fake Telegram client test of the one-by-one flow.
