# Agent slot hold follow-ups: 30-minute windows, phone booking, purge, legacy holder

2026-12-24 · [Issue #92](https://github.com/dork7/vlm_agent/issues/92) (from #90 / #88). Points 1–4 only; point 5 (multi-bot agents) waits on an owner decision.

## What changed

1. **Overlap.** A confirmed viewing holds its whole 30-minute window (`DEFAULT_VIEWING_MINUTES`). Holder checks (`slotHolderFilter`, `agentSlotTaken`) match any holding viewing whose start is less than 30 minutes away, so 14:45 clashes with 14:30 but 15:00 does not. Confirming and accepting a reschedule also set `heldMinutes`, one instant per minute of the window, and the new unique partial index `agent_slot_window_unique` on `{ botId, heldMinutes }` settles races between overlapping (not only identical) confirmations. `heldSlot` and its index stay as they were.
2. **Phone booking.** `request_viewing` in `src/properties/voice-api.ts` checks held slots before creating the request and returns `422 { error: "slot_taken", message }`. The voice agent's instructions tell it to ask the caller for another time.
3. **Purge.** De-identifying an Appointment `$unset`s `heldSlot` and `heldMinutes`, and holder checks skip rows with `purgedAt`, so a purged but still confirmed viewing (including one confirmed before #88) no longer holds the slot.
4. **Legacy holder.** `book_appointment` loads every overlapping holder. If one is the Customer's own row for this Listing and time, the request is answered as a repeat, even when another Customer's legacy double-confirmed row holds the same slot.

## Decisions

- Minute buckets instead of a start-instant key: two overlapping windows always share a minute, so the index is exact for minute-aligned times. A phone time with seconds can cover 31 minutes and may be refused by the index next to a viewing that only touches its edge; the pre-check still lets exact neighbours through.
- Rows confirmed under #88 have `heldSlot` but no `heldMinutes`; they still block through the state-based pre-check.
- Cancel is still absent (K2). When it lands it must `$unset` both `heldSlot` and `heldMinutes`.
- Point 5 is left out pending the owner decision.

## Tests

New `test/agents/agent-slot-followups.test.ts`, all six failing before the change:
- window refusal at 14:45 and 14:01 around a held 14:30; 14:00 and 15:00 still confirm;
- five rounds of racing 14:30/14:45 confirmations, exactly one wins;
- engine booking at 18:45 Dubai refused, 19:00 accepted; reschedule into the window refused; a move within its own window accepted;
- SIP request in a held window refused with `slot_taken`, nothing created, free time books;
- purge clears `heldSlot`/`heldMinutes` and frees the slot, including a pre-#88 confirmed row;
- the Customer's own repeat beside a legacy double-confirmed row returns "already exists"; a third Customer is refused.

## Follow-up: release holds on rows purged before #94

A viewing purged while #90 was live kept `heldSlot`. The holder pre-check skips purged rows, so no visible viewing held the slot, but `agent_slot_hold_unique` still refused a confirm at that instant. `ensureAgentsIndexes` now unsets `heldSlot` and `heldMinutes` on every row with `purgedAt` at startup. It is idempotent and matches nothing once the rows are clean. Test: `startup releases holds on viewings purged before #92` in `test/agents/agent-slot-followups.test.ts`, which failed before the change (the confirm was refused and `heldSlot` stayed). Point 5 of #92 still waits on the owner.
