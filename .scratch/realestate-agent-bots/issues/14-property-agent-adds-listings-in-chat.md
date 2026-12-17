# 14: Property Agent adds a Listing from inside the bot

**Status:** done

**Blocked by:** 01, 05, 10

**What to build:** The linked Property Agent can add a new Listing to the bot's Dataset by chatting with the bot on Telegram, without using the web console. The bot asks for every required piece of information one question at a time, shows a summary, and saves the Listing only after the Property Agent confirms. The new Listing is searchable by Customers straight away.

## Design notes

- Start with `/addproperty` (or free text like "I want to add a new property"). Only the Property Agent linked to this bot can do it; a Customer or stranger is told it is not available and nothing is written.
- The questions come from the bot's Dataset field mapping, so any dataset layout works. Required: `location`, `unit_type`, `price`, `payment` options, and at least one image. Any other Dataset fields are asked for after those, and can be skipped when optional.
- The flow is a code-driven slot-filling conversation with saved progress per chat (survives a restart), not a free LLM chat. Code validates each answer (price is a number, unit type is one of the known values or normalized by the existing unit-type helper, image is a real photo). The LLM may help normalise free text but never writes to the Dataset itself.
- Photos: the Property Agent sends them as Telegram photos. The bot downloads each one and saves it to `dataset/images/`, then references it by relative path in the images field, like imported rows.
- Before saving the bot shows a summary card, exactly as a Customer would see it, with Save / Edit field / Cancel buttons. `/cancel` works at any step.
- Saved rows are tagged with the Dataset id like imported rows, and appear in the console Dataset page and in search without a restart.

## Open questions for the Owner

1. Which fields beyond the five mapped roles are mandatory? Proposed default: only the mapped roles, everything else optional.
2. Minimum and maximum images per Listing? Proposed default: 1 to 6.
3. Editing or removing a Listing from chat: out of scope for this ticket, proposed as a follow-up.
4. Should the console mark rows added through the bot (source = "chat")? Proposed default: yes.

## Acceptance criteria

- [x] Only the linked Property Agent can start the flow; others are refused and nothing is saved.
- [x] The bot asks for each required field in turn, re-asks on invalid input with a clear message, and allows skipping optional fields.
- [x] Photos sent in chat are stored under `dataset/images/` and linked to the new row.
- [x] A summary with Save / Edit / Cancel is shown, and nothing is written before Save.
- [x] The saved Listing appears in the console and in Customer search immediately, with price and payment lines taken from the stored values.
- [x] Interrupted flows resume or can be cancelled; a half-finished flow never creates a row.
- [x] Covered by tests with a fake Telegram client, including photo handling and an invalid price.
