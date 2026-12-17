# 16: One-tap "Share location" option in the Property Agent's chat window

**Status:** done

**Blocked by:** 11

**What to build:** Today, after a confirm, the Property Agent is asked to share the apartment's location and has to reply to the prompt with a pin from the attachment menu. Add a clear "Share location" option right in the chat window, shown with the prompt, so the agent can send the location in one tap.

## Design notes

- Telegram: attach a reply keyboard to the location prompt with a **📍 Share location** button (`request_location`). The keyboard is removed after the pin arrives, or when the Appointment is cancelled or declined. The agent can still use the normal attachment menu to pick a different spot on the map, which is needed when they are not at the apartment.
- Caveat: the button sends the agent's current position, which is only the apartment if they are there. The prompt should say so ("Tap the button if you are at the apartment, or attach a pin of the exact spot"), and the bot echoes the pin back to the agent with a Yes / Send again choice before relaying it to the Customer.
- Matching: a reply-keyboard pin does not reply to a specific message, so match it by the agent's chat: the oldest `confirmed` Appointment awaiting a location. When several are waiting, prompt for them one at a time and say which Listing and time each pin is for, so a pin never goes to the wrong Customer.
- WhatsApp later: the same prompt maps to the Cloud API `location_request_message`, which shows a Send location button. No engine change; only the adapter renders it.
- Still true: nothing is sent to the Customer before the confirmation, and a pin for an unconfirmed or already shared Appointment is ignored.

## Open questions for the Owner

1. Is "send current location" acceptable by default, or should the bot always ask the agent to check the pin first (proposed default: always echo and confirm)?
2. Should the Property Agent be able to type an address or a map link as a fallback? Proposed default: out of scope here.

## Acceptance criteria

- [x] The location prompt shows a Share location button in the chat window, with no need to open the attachment menu.
- [x] A pin sent with the button or from the attachment menu goes to the correct waiting Appointment, including when several are waiting.
- [x] The agent sees the pin echoed with a confirm / resend choice before it reaches the Customer; the Customer gets it only after that.
- [x] The button disappears once the pin is accepted or the Appointment is no longer waiting.
- [x] Pins for unconfirmed or already shared Appointments are not relayed.
- [x] Covered by tests with a fake Telegram client and the `scripts/agents-mock.ts` harness (add a Share location option next to the existing button there).
