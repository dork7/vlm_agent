# Seed script for the 12 broker-recovery fixtures

2026-12-24 · [Issue #72](https://github.com/dork7/vlm_agent/issues/72) (from [#42](https://github.com/dork7/vlm_agent/issues/42))

## What changed

- `src/agents/fixtures/broker-recovery.ts` defines cases R01–R12 from `docs/market/broker-recovery.md` as data: channel, Appointment state, delivery markers, chat history, participant-visible environment notes, fake transport capture and the hidden answer. `seedBrokerRecovery` resets the fixture database and writes them.
- `scripts/seed-broker-recovery.ts` (`npm run seed:broker-recovery`) is the facilitator command. It prints the dashboard login and writes the answer key (mode 0600) and `environment.json`.
- The doc's run steps now reference the script, including `--case Rxx` for resets between trials.

## Decisions

- **One bot per case.** R11 needs `MAR-042` archived, while R10 and R12 need it as the only active stock. One shared bot can't hold both states, so each case gets its own disabled bot (`Broker recovery Rxx`) and a one-listing Dataset. All bots link to fictional Agent A. `/appointments` shows the nine seeded Appointments together. The per-bot views each show one case.
- **Missing notifications.** A notification is `missing` when there is no receipt and no `agentNotifiedAt`. R04's agent notice and R06's customer decision notice are seeded as one attempt (`sending`, 45–50 minutes before fixture time) with no delivery receipt. The current UI shows these as "Needs operator review", the visible prompt to verify delivery. A `sent` notice has a fake receipt in the transport capture and a `deliveredAt`, plus `agentNotifiedAt` for the agent notice.
- **R05 duplicates** are one Appointment with two `requestIds`, two agent delivery attempts and two copies in the fake capture.
- **Phone cases** (R01, R07, R11) have no delivery record. Their call transcript is stored as `sip` chat messages, so R07's "a broker agreed" appears in Chat Logs.
- **Safety.** The seed only accepts a local `mongodb://` URI and a database named `vlm_fixture_*`. If that database has documents and no `fixtureMeta` marker from this script, it refuses to run. It resets with `deleteMany`, never `dropDatabase`. Output paths are checked before the database is touched. The answer key must be outside the repo and the Dataset folder, because the console serves the Dataset folder at `/agents/files`.
- The listing has `status=active` and `updated_at` on the fixture day. With `LISTING_MAX_AGE_DAYS` set, it would go stale against the real clock, so the run steps say to leave it unset.

## Tests

- `test/agents/broker-recovery-fixtures.test.ts` (7 tests, in-memory MongoDB, `now` frozen at the fixture time) seeds all cases and checks:
  - the stored state per case
  - each case's `/appointments?month=2026-12` entry: label, channel, status pill, 18:30, archived marker and phone-only controls
  - each per-bot Appointments row (state, time, delivery labels) and Chat Logs
  - that no requested or unknown case is confirmed
  - that a rerun resets the data and `--case` seeds one case alone
  - the database and URI guards, and the answer-key location and mode
- A mutation check (R04 seeded as confirmed) fails 5 of the 7 tests.
- I ran the CLI against a throwaway local in-memory MongoDB. It seeded all 12 cases, reseeded R07 alone, and refused an answer key inside the repo.

## Verification fixes (review of 358567a)

- The URI and `vlm_fixture_` name are now checked in `connectFixtureDatabase`, before `connectDatabase` runs. Before this fix, a refused name such as `FIXTURE_DB=voice_notes_bot` had already been given six empty indexed collections by the time it was refused. A test now shows that a refused name never calls the connect function and leaves no database behind. Running the CLI against a throwaway local MongoDB confirms the same: no `voice_notes_bot` database is created.
- `writeAnswerKey` now runs `chmod 0600` on every write, not only when it creates the file. A test rewrites an existing 0644 key.
- `assertOutside` resolves symlinks with `realpath` for the target (its longest existing prefix) and for each forbidden root. A linked directory or a linked file can no longer place the key inside a forbidden folder.
- A mutation check (connect before validating, no chmod, no realpath) fails both new tests.

## Verification fix (re-verify of 10d1817)

- A dangling file symlink got through. `realpath` failed on it, the fallback joined the parent folder and the link name, `assertOutside` passed, and `writeFile` followed the link into the repo. Now:
  - `assertOutside` refuses any existing symlink at the target path.
  - `realPath` refuses a dangling link anywhere in the path.
  - `writeAnswerKey` opens the file with `O_NOFOLLOW`, so a link swapped in after the check is refused as well. It still sets 0600 on every write.
- A new test covers both outputs, the answer key and `environment.json`. For each, a dangling link pointing into the repo is refused, so is one pointing outside every forbidden folder, and the link target is never created. A dangling directory link is refused too. The test fails without the fix.
- Reviewer repro through the CLI: `--answer-key <dangling link to repo/x.md>` and `--environment <dangling link>` both exit 1 before connecting. No file appears in the repo and no fixture database is created.

## Verification fix (re-verify of c1194e7)

- A path typed in another letter case got through on case-insensitive APFS. The JS `realpathSync` keeps the case as typed, so `/TMP/...` or an upper-cased repo path did not match the forbidden folder as a string. `assertOutside` now refuses on any of three checks:
  - an existing ancestor of the target has the same device and inode as a forbidden folder (primary)
  - the native `realpathSync`, which returns the on-disk case, finds the target inside a forbidden folder
  - a case-folded path comparison matches, for forbidden folders that don't exist yet
- A new test uses upper-cased paths for the answer key, `environment.json` and `DATASET_DIR`, including a `DATASET_DIR` typed in another case. It fails with the old string comparison, and the identity check alone is enough to pass it.
- Reviewer repro through the CLI: an upper-cased repo path for `--answer-key` or `--environment`, and `DATASET_DIR=/TMP/BR72-DS` with the key in `/tmp/br72-ds`, all exit 1 before connecting. Nothing is written.
- After merging main (#88, one confirmed viewing per agent slot), the seeded confirmed and location-shared Appointments (R02, R06, R09) set `heldSlot` to the slot, the same value `transitionAppointment` now records. The `agent_slot_hold_unique` index is per bot, and each case has its own bot, so the cases don't collide.

## Verification fix (re-verify of 654c1a1)

- A hard link got through. `ln <repo>/README.md /tmp/out/key.md` passed the folder checks, because the hard link's folder is outside the repo. The `O_TRUNC` open then overwrote the shared inode, so the README received the answer key. `environment.json` had the same hole. Now:
  - `assertOutside` refuses an existing target with `nlink > 1`, and any existing target that is not a regular file.
  - `writeAnswerKey` writes a new temp file in the target folder (`O_CREAT|O_EXCL|O_NOFOLLOW`, 0600), runs `fsync`, re-checks, then renames it over the target. A rename replaces the directory entry, so a link added after the check is replaced, not written through. If the write fails, the temp file is removed.
- The fallback comparison for a forbidden folder that doesn't exist yet now applies `.normalize("NFC")` to both sides before case-folding.
- New tests:
  - Both outputs, hard-linked to a repo README, are refused even with no forbidden folders, and the README is unchanged.
  - An existing key is replaced with a new inode at 0600, with no temp file left behind.
  - The NFC and NFD spellings of a missing `DATASET_DIR` match in both directions.
  - Each test fails without its fix.
- Reviewer repro through the CLI: hard links to `README.md` for `--answer-key` and `--environment` exit 1 before connecting. The README hash is unchanged and no fixture database is created.
