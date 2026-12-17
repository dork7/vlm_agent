# 18: Renumber the Voice Assistant ADR to 0007

**What to build:** PR #4 left two ADRs numbered 0006: `0006-task-assignment-as-separate-module-on-mongodb.md` (from `main`) and `0006-voice-assistant-on-livekit-with-local-models.md` (from the Voice branch). Give the Voice Assistant ADR the next available number and update its references. ADR 0007 is already Task templates and ADR 0008 is Agent Bots, so the next available number is 0009.

**Blocked by:** none

**Status:** done

- [x] `docs/adr/` has exactly one file for each number.
- [x] The Voice Assistant references say ADR 0009: `README.md` (Voice page section) and `.scratch/voice-notes-bot/issues/15-voice-assistant-on-livekit.md`.
- [x] The Task assignment references (`.scratch/task-assignment/spec.md`, `plan.md`) still say ADR 0006.
- [x] Outside this ticket, references to ADR 0006 refer to Task assignment.
