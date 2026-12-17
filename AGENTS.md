## Agent skills

### Issue tracker

Issues are tracked as local markdown files under `.scratch/<feature>/` (for now; GitHub later). See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the default triage labels, recorded as a `Status:` line in each issue file: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.



**Task delegation**

You can also talk to codex, and launch codex agent with instructions to do a specific task if required. Tell codex the you can communicate with you using a chat file.   
chat file should be inside a folder with /comms and history should be maintained session wise with a description of task inside it at top so that any agent can refer to in case if required in future



**WorkLog**

For every new feature added or done create a log history file to maintain logs.


## Use Codex for independent tasks

Hand a task to Codex when it can be done on its own, with no side effects on anything else in flight.

Independent means: it touches its own files or a clearly separate area, needs no decision from the current session while it runs, and nothing else depends on it finishing first.

No side effects means: it works in its own git worktree on its own branch, does not edit files another task is editing, and does not merge, push, or change shared state (main, the running server on port 4173, shared config, other agents' files).

Do not delegate work that overlaps with uncommitted changes in the main checkout, needs back-and-forth design decisions, or must land in a particular order with other tasks. Do those in the current session.

Give Codex a ticket or a written spec as the brief, the branch/worktree name, and the chat file path. It commits on its branch only; the current session reviews and merges.

Run independent Codex tasks in parallel when they do not share files.

Tell Codex it can communicate with you through a chat file.

- Chat files live in the `comms/` folder at the repo root.
- Keep history per session: one file per session, e.g. `comms/<YYYY-MM-DD>-<short-task-slug>.md`.
- Put a description of the task at the top of each chat file so any agent can refer to it later.
- Append to the file rather than rewriting it; label each message with its author (claude / codex).
