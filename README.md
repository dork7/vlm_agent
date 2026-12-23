# vlm_agent

Voice Notes Bot: turns Voice Messages and typed messages sent to a bot into Notes, Tasks and Inventory answers. See `.scratch/voice-notes-bot/spec.md`, `GLOSSARY.md` and `docs/adr/`.

## Running it

Requires Node.js 24.7+, and for Voice Messages ffmpeg, whisper.cpp and an English whisper model:

```sh
brew install ffmpeg whisper-cpp
mkdir -p models && curl -L -o models/ggml-small.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin
```

```sh
npm install          # install
npm run typecheck    # typecheck
npm test             # test suite (downloads a MongoDB binary on first run)
npm run test:slow    # the real Transcriber on a sample; skips what isn't installed
cp .env.example .env # then fill it in
npm start            # start the app (Telegram long polling + Fastify)
```

Startup fails with a message naming any missing required environment variable. With no Users in the database, it creates the first admin from `ADMIN_USERNAME`, `ADMIN_PASSWORD` and `ADMIN_TELEGRAM_ID` (your numeric Telegram user ID). The username and password default to `admin` / `changeme` when unset; startup prints a warning while the default password is in use, so set your own before the app is reachable by anyone else.

The dashboard at http://127.0.0.1:3000/tasks opens as the first admin in loopback preview. A non-loopback `HOST` requires HTTP Basic login. Set `DASHBOARD_REQUIRE_LOGIN=true` when exposing a loopback listener through a reverse proxy. Use HTTPS and change the default admin password before exposing it. Talk, Agents, Properties and Appointments require explicit credentials even on loopback.

## Agents pilot

An Agents pilot limits Agents, Properties, Appointments, Runs and Talk to named operators and isolates its MongoDB and Dataset storage. To set one up:

1. Set `AGENTS_PILOT_ID`, `AGENTS_PILOT_DATASET_ROOT` (absolute physical path) and either leave `MONGODB_DB` unset or set it to `vlm_pilot_<id>`.
2. Provision each operator offline as an admin User in the pilot database, then list their IDs in `AGENTS_PILOT_OPERATOR_IDS`.
3. Restart and verify over HTTPS: anonymous requests get `401` and unlisted admins get `403`.

Full steps, including provisioning and revocation, are in [Agents pilot setup](docs/agents-pilot-setup.md).

## Task Assignment pilot

New Owners on the hosted pilot sign in at `/assign/login` after an administrator adds their email to the comma-separated `ASSIGN_ALLOWED_EMAILS` setting and redeploys the service. The first successful magic-link login creates the account. An empty allowlist closes new signup. Existing Owners retain access, so review accounts already in the pilot database before launch. Removing an email from the allowlist only withdraws approval to create a new account.

1. On the hosted service set `NODE_ENV=production`, `PUBLIC_URL` to the external HTTPS origin, and `ASSIGN_JWT_SECRET` to an independent secret of at least 32 characters. Set `SIGNUP_MODE=allowlist` or leave it unset. Replace any old `SIGNUP_MODE=open` setting before deploying. Supply `RESEND_API_KEY` and `MAIL_FROM` with a verified sender, and configure `ASSIGN_TRUST_PROXY` for the actual ingress if the app sits behind a trusted proxy.
2. After deploying, use designated test addresses to verify that an approved address receives a usable link and a new, unapproved address receives the same page without mail or an account. Check that two clients behind hosted ingress use separate throttle buckets.

Loopback development defaults to open signup when the public origin and bind address are both loopback and `NODE_ENV` is outside production. For the optional no-login preview, set `ASSIGN_NO_LOGIN=true` and open the exact loopback `PUBLIC_URL`.

Per-Owner caps on Tasks, Lists and People are deferred while the pilot gathers usage data. Each week, the pilot operator uses read-only MongoDB access to count live rows by `ownerId` in `ta_tasks`, `ta_lists` and `ta_people`. Filter on `deletedAt: { $exists: false }` and split Tasks by `kind` to distinguish Templates from List copies. Record the distributions, highest Owner counts and total collection storage trends without exporting email addresses or task content. Use those trends to revisit caps after the pilot. The per-List task limit, pagination and retention still apply.

## Voice page (optional)

A User can talk with a voice assistant on the dashboard's **Voice** page. It runs on LiveKit and models on this machine: whisper.cpp hears, and an OpenAI-compatible server such as LocalAI thinks (`VOICE_LLM_MODEL`) and speaks (`VOICE_TTS_MODEL`). What is said there is not saved as Notes or Tasks (ADR 0009).

```sh
brew install livekit
livekit-server --dev      # local LiveKit server on ws://localhost:7880 (key "devkey", secret "secret")
npm run voice-agent       # the voice agent, in its own terminal (voice-agent:dev for verbose logs)
npm start                 # the app; set the LIVEKIT_ and VOICE_ variables in .env first
```

Then open http://127.0.0.1:3000/voice and press **Start talking**. Browsers allow the microphone only on `localhost`/`127.0.0.1` or over HTTPS; to reach the page from another machine, serve both the app and LiveKit (`wss://`) over HTTPS.

## Agent Bots: real estate on Telegram (optional)

Agent Bots answer customers on Telegram from a Dataset you import, following a Markdown Conversation Guide. They are managed in the web console at `/agents` (same login as the dashboard).

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token. Start the app (`npm start`). On a fresh database a **Sample Real Estate Bot** and a **Sample listings** Dataset (from `dataset/sample-listings.csv`, images in `dataset/images/`) are created for you (only when there are no bots yet; set `AGENT_SAMPLE_BOT_TOKEN` to pre-fill the token).
2. Open `http://localhost:<PORT>/agents`, open the sample bot, paste your token, and **Save**, then **Start**. A bad token shows an error and does not stop the app.
3. Try it without Telegram in the **Test chat** box on the bot page ("2 bed near marina"), or message the bot on Telegram. The bot shows one Listing at a time. Choose **Show another** or **I like this one**, confirm the choice, then give a viewing date and time.
4. To take bookings, click **New link code** on the bot page and send `/link CODE` to the bot from the Property Agent's Telegram account. Until a Property Agent is linked, booking is unavailable. Once linked, the Property Agent gets Confirm/Decline buttons. After confirming, they can tap **📍 Share location** while at the apartment or attach an exact pin from the map. They check the pin with **Yes, share** before the Customer receives it.
5. Customers can ask in free text to move a confirmed viewing. The Property Agent sees the old and proposed times together and confirms or declines; the old time remains until a change is confirmed.
6. The linked Property Agent can send `/addproperty` to add a Listing. Answer the Dataset field questions, send 1–6 photos, type `/done`, then choose **Save**, **Edit field** or **Cancel**. `/cancel` discards an unfinished draft. Chat Listings appear in search and the Dataset page immediately.
7. Your own data: **New Dataset**, upload a CSV or JSON file (or drop it in `dataset/`), map the location, unit type, price, images and payment fields, and check the missing-images report. Edit the bot's Conversation Guide in the console; changes apply to the next message.

Set `DATASET_DIR` to use another folder. Chat logs and Appointments are on each bot's page.

For a local Telegram simulation, set `MONGODB_URI` to a local MongoDB, run `MOCK_LLM=1 npx tsx scripts/agents-mock.ts`, then open `http://127.0.0.1:4100/mock-telegram`. Start the sample bot from `/agents` and use the Customer and Property Agent panes; no Telegram or OpenRouter calls are made in mock mode.

## Property workspace

Sign in as a dashboard administrator. Open **Properties** to choose a mapped Dataset and add, edit, archive or restore its Listings. Archived Listings are excluded from customer search and booking. Workspace edits and archives survive re-import of the same source row. The source Dataset remains the place to manage bulk imports and field mapping.

Map an optional **Stable Listing reference** in the Dataset to the brokerage column that identifies each Listing. Every source row must have a unique, non-empty reference. Imports preserve the Listing ID when a referenced row changes price or position. Without a reference, unchanged source records keep their IDs. Withdrawn source rows remain archived for history. Re-import a Dataset if it was previously remapped with an older build and its workspace row still reflects the old mapping.

On standalone MongoDB, the workspace can add, edit, archive or restore one Listing at a time in an existing mapped Dataset. It retries the Listing write without a transaction only when the server rejects the transaction before accepting the Dataset marker update. On a replica set or Atlas, the Listing mutation and the Dataset revision check run in the same transaction.

Dataset imports and re-imports require a transaction-capable MongoDB deployment, such as Atlas or a local replica set. Publication commits the mapped Dataset and its Listings together. An interrupted transaction leaves the previous inventory available. If another import publishes first, reload the Dataset and retry with the intended file. A standalone database can serve existing Listings and Appointments and returns a configuration error for imports. [MongoDB transaction requirements](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/)

### Listing freshness

Customer search, new viewing requests on Telegram and by phone, and Listing availability in Appointment views use the same rules for the raw source columns `status` and `updated_at`.

- **`LISTING_MAX_AGE_DAYS` unset (default):** No age check applies. Rows with status `withdrawn` or `stale` are hidden, along with archived and source-withdrawn rows. Exports without these columns behave as before.
- **`LISTING_MAX_AGE_DAYS=<positive whole number>` (opt-in):** A Listing qualifies only when `status` is `active` and `updated_at` falls between now minus that many 24-hour days (inclusive) and now. The timestamp must look like `2026-12-01T09:30:00Z` or `2026-12-01T13:30:00.000+04:00`: an ISO 8601 date and time to the second, optional milliseconds, and `Z` or a `±HH:MM` offset. Rows with a missing, date-only, offset-less or future timestamp do not qualify.

**Human takeover.** A Customer chat pauses when the Customer asks for a person, opts out, or a named operator or the linked Property Agent takes it over. Paused chats get no automated replies, cards or notices, and resume only on an explicit action by the owner or an admin. `TAKEOVER_ACK_MINUTES` (1–1440, default 5) sets how long a request may wait to be claimed before it is escalated to the Property Agent. See [inbound-takeover.md](docs/market/inbound-takeover.md).

When nothing current matches, the customer is offered a Property Agent availability check. The phone API returns `422 unavailable_property_or_time` with a `followUp` message for a viewing on a Listing that is not current. On re-import, the incoming `status` and `updated_at` replace older values on Listings edited in the workspace.

Appointment history uses the saved Listing summary, viewing time and booking status. Both views calculate Listing availability when the page loads and show “Archived or unavailable” when the Listing is missing, archived, withdrawn, or fails the freshness rules. The dashboard calendar links the summary to the Property while its Listing qualifies.

Open **Appointments** for the monthly schedule in your dashboard timezone. It includes existing Telegram requests and new phone requests, with channel and status on each entry. Confirm or decline phone requests in the calendar. Telegram requests continue through the linked Property Agent's buttons and location relay.

### Customer data purge

Admins can open **Purge customer data** (`/agents/purge`) to remove one Customer's stored copies across every bot by channel and chat ID. A preview shows the counts first. Appointments are de-identified by default and can be deleted instead. The audit entry holds counts only. Optional age-based cleanup runs only when `CUSTOMER_DATA_RETENTION_DAYS` is set to a positive whole number of days; it is off by default. See [pilot-data-inventory.md](docs/market/pilot-data-inventory.md#synthetic-deletion-rehearsal-71).

### Inbound phone setup

1. In the web service environment, set `PROPERTY_VOICE_BOT_ID` to an existing Agent Bot ID with a mapped Dataset and set a random `PROPERTY_VOICE_SECRET` (for example, generate one with `openssl rand -hex 32`). Use the normal isolated Mongo database and `npm ci`. Startup adds the calendar and SIP deduplication indexes to the existing Appointment collection.
2. Provision an inbound LiveKit SIP trunk and an **individual** dispatch rule restricted to that trunk. Set the room prefix to `property-viewing-` and the named agent in the rule's room config to `property-viewings`. The browser **Voice** page continues to dispatch `voice-assistant` in separate rooms.
3. On the hosted voice worker set `VOICE_AGENT_MODE=property`, `PROPERTY_VOICE_SIP_TRUNK` to the trunk ID, `PROPERTY_VOICE_API_URL` to the HTTPS app origin, and the same `PROPERTY_VOICE_SECRET`. Set the LiveKit credentials and the normal Whisper, LLM and TTS options. The worker needs a Whisper executable and model and network access to the OpenAI-compatible LLM/TTS service. Start it with `npm run voice-agent` on the configured host. Retain a separate browser-mode worker if the browser Voice page is enabled.
4. For the hosted acceptance check, verify registration of both names where enabled, SIP dispatch from the intended trunk, a full audio turn with the chosen model's tool calling, one persisted viewing request, and the resulting calendar entry. Verify a tool API outage yields an honest failure and that the caller understands the request is pending. The workspace records phone decisions for manual follow-up. Automatic customer callbacks are outside this deployment.

[LiveKit dispatch configuration](https://docs.livekit.io/agents/server/agent-dispatch/) · [Inbound SIP setup](https://docs.livekit.io/telephony/accepting-calls/workflow-setup/)
