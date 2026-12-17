# Worklog: Voice dashboard login wording

## 2026-11-30 — Ticket 19

- Checked the dashboard request hook and Voice token test: without credentials the dashboard uses the first admin; valid HTTP Basic credentials select another User; invalid explicit credentials return 401.
- Updated the default-password warning, Voice Assistant ADR, and dashboard comments to refer to the current dashboard User and the actual role of the password.
- Appended a dated correction to Voice Assistant ticket 15, preserving its original acceptance text as history. Marked ticket 19 done.
- Left ADR numbering unchanged. Ticket 18 proposes 0007 for the Voice Assistant, but 0007 already names Task templates; that conflict needs separate resolution.

## 2026-11-30 — Ticket 18

- Resolved the duplicate ADR 0006 number by renaming the Voice Assistant ADR to 0009; 0007 and 0008 were already assigned. Updated its README and historical ticket references, leaving Task assignment on ADR 0006.
