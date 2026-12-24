# Voice Notes Bot

A bot that turns a person's spoken voice messages into Notes, Tasks and Inventory answers, reachable through any Channel.

## Language

**Channel**:
A messaging service through which people talk to the bot, such as Telegram, WhatsApp or an MCP client.
_Avoid_: Platform, integration, transport, bot

**User**:
A person with an account who may use the bot and the dashboard, independent of any Channel.
_Avoid_: Member, account, customer, Telegram user

**Channel Identity**:
A User's ID on one particular Channel, which is how the bot recognises who sent a message.
_Avoid_: Telegram ID, handle, external account

**Voice Message**:
An audio message a person sends to the bot through a Channel.
_Avoid_: Recording, audio, memo, voice note

**Transcript**:
The verbatim written text of what was said in a Voice Message.
_Avoid_: Transcription, text, note

## What a Voice Message asks for

Every Transcript is understood as exactly one of the following.

**Note**:
Something the person wants remembered, kept for later reading.
_Avoid_: Memo, entry, idea

**Task**:
Something the person intends to do later, kept as an open to-do.
_Avoid_: Todo, reminder, action item

**Query**:
A request to look up information held in an Inventory, answered with a reply.
_Avoid_: Request, question, lookup

**Command**:
A request to change information held in an Inventory. Not supported yet.
_Avoid_: Action, update, write

**Research**:
A request to find something out that isn't in the Inventory, answered from the web and the person's own Notes and Tasks, with the sources it drew on.
_Avoid_: Search, lookup, web query

**Heading**:
A short AI-written line naming the most important point of a Note or Task.
_Avoid_: Title, subject, summary

**Description**:
The AI-written detail of what a Task involves, beneath its Heading.
_Avoid_: Body, details, notes

**Reminder**:
A message the bot sends a User, on the Channel a Task came from, when that Task falls due.
_Avoid_: Notification, alert, ping

**Clarification**:
The bot asking the person whether an unclear Voice Message is a Note, Task or Query.
_Avoid_: Disambiguation, prompt, follow-up

**Voice Assistant**:
The AI a User talks with out loud on the dashboard's Voice page. A conversation, not a Channel: nothing said to it becomes a Note, Task or Query.
_Avoid_: Voice agent (except for its worker process), voice bot, call

## Observability

**Run**:
One pass of one inbound message (typed text, Voice Message, or Clarification answer) through the bot, from arrival to the final reply, including every stage and failure along the way.
_Avoid_: Job, trace, execution, request

## Inventory

**Inventory**:
The stock of items, with their quantities, that the bot can look up on the person's behalf.
_Avoid_: Stock, catalogue, warehouse

## Task assignment (separate module)

These terms belong to the Task assignment module in `src/assign/` only; it shares no data with the bot's Users, Notes or Tasks.

**Owner**:
A person with a Task assignment account (email login) and a private workspace. Not the same as a bot User.
_Avoid_: User, admin, manager

**Assigned Task**:
One thing to do in an Owner's workspace: a title, tags, an optional instruction, an optional Deadline, one Note, and a status of open, blocked or done. Called "Task" inside the module.
_Avoid_: Job, item, to-do

**Note**:
The single free-text field on an Assigned Task where the Owner or Assignee says anything about it, including what is blocking it. Replaces the former separate blocked reason. Not the same as a bot Note.
_Avoid_: Blocked reason, comment, reason

**Deadline**:
The optional date and time by which an Assigned Task should be done; when only a date is given, the time is the end of that day.
_Avoid_: Due date, due time, expiry

**List**:
A named group of an Owner's Assigned Tasks; each Task in a List is a copy that belongs to that List only (see ADR 0007).
_Avoid_: Checklist, group, project

**Template**:
A Task in no List, never assigned; putting it in a List makes a copy there, and the Template stays reusable.
_Avoid_: Master task, prototype task, group

**Additional Task**:
An Assigned Task added to a List after that List was assigned; Tasks added before assignment are not. Shown with an "Additional task" tag.
_Avoid_: New task, late task, extra task

**Removed Task**:
A Task taken out of an assigned List, or deleted, after assignment; the Assignee still sees its title marked "Removed", with nothing to act on.
_Avoid_: Deleted task, cancelled task

**Person**:
Someone an Owner gives Lists to, known only by a name; never has an account.
_Avoid_: Contact, worker, member

**Assignee**:
A Person while using an Assignment's link page.
_Avoid_: Guest, viewer

**Assignment**:
One List given to one Person, with its own unguessable, revocable link.
_Avoid_: Share, invite, link

**Board**:
The Owner's overview of who is doing what, with the activity feed.
_Avoid_: Dashboard, overview

## Agent Bots (real estate and other Dataset-driven chat)

**Agent Bot**:
A configured, runnable Telegram bot with its own token, Dataset, Persona and Conversation Guide, managed at `/agents`.
_Avoid_: Agent, chatbot

**Dataset**:
The imported rows an Agent Bot answers from, with a mapping of which field is location, unit type, price, images and payment.
_Avoid_: Database, inventory (Inventory already means something else)

**Listing**:
One Dataset row shown to a Customer, with photos, price and payment options.
_Avoid_: Property, row, item

**Held Listing**:
A Dataset row the import keeps out of customer search, cards and booking because its price does not parse to a number, its lease terms are empty, or a listed photo file is missing. It stays visible in the Properties workspace with its reason until the source file or a workspace edit fixes it.
_Avoid_: Rejected row (rejected rows are not stored at all)

**Conversation Guide**:
The Markdown file describing how an Agent Bot talks and what it asks; the model follows it freely.
_Avoid_: Script, prompt, flow

**Persona**:
An Agent Bot's tone, language, model, temperature and maximum results per reply.
_Avoid_: Settings, character

**Customer**:
The person asking about a Listing or requesting a viewing, over chat or by phone.
_Avoid_: User (a User has a dashboard account), lead

**Property Agent**:
The person who hosts viewings for an Agent Bot, links to it with a one-time code, and confirms Appointments.
_Avoid_: Agent alone, broker, host

**Appointment**:
A Customer's requested viewing of one Listing at a date and time, in a state: requested, confirmed, declined, location-shared or reschedule-requested. Telegram Appointments are decided by the linked Property Agent, who can share the viewing location after confirmation and accept or decline a reschedule request. Phone Appointments are decided by a workspace operator.
_Avoid_: Booking, viewing, meeting

**Shortlist**:
The Listings already shown to a Customer during a search, available for that Customer to choose before requesting a viewing.

**Reschedule request**:
A Customer's proposed new time for a confirmed Appointment. The existing time remains in force until the Property Agent confirms the change.

**Chat Listing**:
A Listing the linked Property Agent added by chatting with the bot. It is saved only after the Property Agent confirms the summary, and it stays in the Dataset when the Dataset is re-imported.

**Takeover**:
A person owning one Customer chat while the Agent Bot is paused there. It starts when a Customer asks for a person, when a named operator or the linked Property Agent claims the chat, or when the Customer opts out. Automation returns only when the owner or an admin explicitly resumes it.
_Avoid_: Handoff alone, bot stop (stopping an Agent Bot pauses every chat)

**Opt-out**:
A Customer's request to stop automated messages, recorded as suppression on their chat. Only an admin who records renewed permission can lift it, and automation still needs an explicit resume. A purge keeps it as an opt-out marker, a keyed hash of the bot, channel and chat ID with no message text, so the chat stays suppressed if the Customer writes again. The key is the deployment secret `OPT_OUT_MARKER_SECRET`, not stored in the database (#96).
