import { describe, expect, it } from 'vitest';
import { Bot } from 'grammy';
import { ObjectId } from 'mongodb';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { confirmListings, createAgentsStore, fixtureBot, fixtureDataset, fixtureDir } from './helpers.ts';
import { ensureAgentsIndexes, type AgentsStore, type AppointmentDoc, type TakeoverActor } from '../../src/agents/types.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { createBotManager } from '../../src/agents/telegram.ts';
import { createTakeover, detectTakeoverTrigger, DEFAULT_ACK_DEADLINE_MS } from '../../src/agents/takeover.ts';
import type { AgentLlm, AgentLlmReply } from '../../src/agents/llm.ts';

// Synthetic data only: chat 101 is a made-up Customer, 77 the linked Property Agent (A1), A2 a second, non-admin agent.
const CUSTOMER = 101;
const AGENT_ID = 77;
const A1: TakeoverActor = { kind: 'property-agent', id: String(AGENT_ID), name: 'Agent One', admin: false };
const A2: TakeoverActor = { kind: 'operator', id: 'a2', name: 'Agent Two', admin: false };
const ADMIN: TakeoverActor = { kind: 'operator', id: 'admin', name: 'Admin', admin: true };

/** A clock the test moves by hand. */
function fakeClock(start = '2026-11-28T10:00:00Z') {
  let at = new Date(start).getTime();
  return { now: () => new Date(at), advance: (ms: number) => { at += ms; } };
}

/** grammY with its transport replaced: every Bot API call is recorded and none leaves the process. */
function fakeTransport() {
  const bot = new Bot('123456:abcdefghij');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Homes', username: 'homes_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as never;
  const calls: Array<{ method: string; payload: any }> = [];
  let next = 1000;
  /** Runs before a call is answered, so a test can change state mid-flow. */
  let onCall: (method: string, payload: any) => Promise<void> = async () => {};
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    await onCall(method, payload);
    const p = payload as Record<string, any>;
    if (method === 'sendMessage') return { ok: true, result: { message_id: next++, date: 0, chat: { id: p.chat_id, type: 'private', first_name: 'Test' }, text: p.text } } as never;
    return { ok: true, result: true } as never;
  });
  const from = (id: number) => ({ id, is_bot: false, first_name: 'Test' });
  const chat = (id: number) => ({ id, type: 'private', first_name: 'Test' });
  return {
    bot, calls,
    beforeCall: (hook: (method: string, payload: any) => Promise<void>) => { onCall = hook; },
    /** Calls that reached the Customer's chat. */
    toCustomer: () => calls.filter((c) => String(c.payload?.chat_id) === String(CUSTOMER)),
    toAgent: () => calls.filter((c) => String(c.payload?.chat_id) === String(AGENT_ID)),
    message: (id: number, text: string) => bot.handleUpdate({ update_id: ++next, message: { message_id: ++next, date: 0, chat: chat(id), from: from(id), text } } as never),
    press: (id: number, data: string) => bot.handleUpdate({ update_id: ++next, callback_query: { id: String(++next), from: from(id), chat_instance: 'a', data, message: { message_id: 6, date: 0, chat: chat(id), text: 'Button' } } } as never),
    photo: (id: number, fileId: string, caption?: string) => bot.handleUpdate({ update_id: ++next, message: { message_id: ++next, date: 0, chat: chat(id), from: from(id), photo: [{ file_id: fileId, file_unique_id: fileId, width: 10, height: 10 }], ...(caption ? { caption } : {}) } } as never),
    location: (id: number) => bot.handleUpdate({ update_id: ++next, message: { message_id: ++next, date: 0, chat: chat(id), from: from(id), location: { latitude: 25.1, longitude: 55.2 } } } as never),
  };
}

/** An LLM that answers plainly, counting calls; `hold()` makes the next call wait until released (a pending bot reply). */
function scriptedLlm() {
  let calls = 0;
  let gate: { release: () => void; started: Promise<void> } | null = null;
  let markStarted: () => void = () => {};
  const llm: AgentLlm = async () => {
    calls++;
    if (gate) {
      const held = gate;
      gate = null;
      markStarted();
      await new Promise<void>((resolve) => { held.release = resolve; });
    }
    return { text: 'Here is an automated answer.', toolCalls: [] } satisfies AgentLlmReply;
  };
  return {
    llm,
    calls: () => calls,
    hold() {
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const held = { release: () => {}, started };
      gate = held;
      return held;
    },
  };
}

async function setup(store: AgentsStore, datasetDir: string, datasetId: ObjectId | null = null) {
  await ensureAgentsIndexes(store);
  const clock = fakeClock();
  const doc = await fixtureBot(store, datasetId, AGENT_ID);
  await store.bots.updateOne({ _id: doc._id }, { $set: { 'propertyAgent.name': 'Agent One' } });
  const tg = fakeTransport();
  const model = scriptedLlm();
  const takeover = createTakeover({ store, now: clock.now, ackDeadlineMs: DEFAULT_ACK_DEADLINE_MS });
  const manager: { current?: ReturnType<typeof createBotManager> } = {};
  const engine = createEngine({
    store, llm: model.llm, defaultTimezone: 'UTC', now: clock.now, takeover,
    hooks: { takeoverRaised: (t, trigger, bot) => manager.current!.notifyTakeover(t, trigger, bot) },
  });
  manager.current = createBotManager({ store, engine, datasetDir, defaultTimezone: 'UTC', now: clock.now, takeover, createBot: () => tg.bot, launch: async () => {} });
  await manager.current.start(doc._id);
  const key = { botId: doc._id, channel: 'telegram', chatId: String(CUSTOMER) };
  const logs = () => store.messages.find({ botId: doc._id, chatId: String(CUSTOMER) }).sort({ createdAt: 1, _id: 1 }).toArray();
  return { clock, doc, tg, model, takeover, manager: manager.current, engine, key, logs };
}

describe('takeover triggers', () => {
  it('detects H1 requests for a person and H4 opt-outs without catching ordinary chat', () => {
    for (const text of ['Can a person call me?', 'could someone call me please', 'I want to speak to a human', 'Can I talk to a real agent?', 'please have an agent call me', 'Call me back please', 'Can the agent call me tomorrow?', 'Can I speak to the owner?', "Don't text me, call me", 'do not message me, phone me tomorrow', 'I need a human', 'I want a real person', 'Human please']) {
      expect(detectTakeoverTrigger(text), text).toBe('human-request');
    }
    for (const text of ['Stop messaging me', 'STOP', 'please stop texting me', "Don't contact me again", 'unsubscribe', 'Leave me alone. Can a person call me?', 'Please stop sending me listings', 'stop sending listings', "Don't text me"]) {
      expect(detectTakeoverTrigger(text), text).toBe('opt-out');
    }
    for (const text of ['2 bed in Marina', 'Show another', 'I like this one', 'Is there a bus stop nearby?', 'Can I see it tomorrow at 10?', 'What does the agent fee cover?', 'Can the owner lower the rent?', 'Does the price stop at 5000?', 'Is the building pet friendly for humans and dogs?']) {
      expect(detectTakeoverTrigger(text), text).toBeNull();
    }
  });
});

describe('conversation-level human takeover', () => {
  const database = useMemoryMongo({ replicaSet: true });

  it('H1: pauses on "Can a person call me?", keeps inbound history, escalates on the fake clock and resumes only explicitly', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const t = await setup(store, f.dir);

      await t.tg.message(CUSTOMER, 'Can a person call me?');
      expect(t.tg.toCustomer()).toEqual([]);
      expect(t.model.calls()).toBe(0);
      const raised = await t.takeover.get(t.key);
      expect(raised).toMatchObject({ state: 'requested', owner: null, ackDueAt: new Date('2026-11-28T10:05:00Z') });
      // The duty agent hears about it, with a button bound to this revision.
      expect(t.tg.toAgent()).toHaveLength(1);
      expect(t.tg.toAgent()[0]!.payload.text).toContain('asked for a person');
      expect(t.tg.toAgent()[0]!.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe(`takeover:${CUSTOMER}:${raised!.revision}`);

      await t.tg.message(CUSTOMER, 'Hello? Anyone there?');
      expect(t.tg.toCustomer()).toEqual([]);
      expect(t.model.calls()).toBe(0);
      expect((await t.logs()).map((m) => [m.role, m.text])).toEqual([['customer', 'Can a person call me?'], ['customer', 'Hello? Anyone there?']]);

      // Acknowledgement deadline: nothing before it, escalation at it, and no background resume.
      t.clock.advance(DEFAULT_ACK_DEADLINE_MS - 1);
      expect(await t.manager.escalateOverdue()).toEqual([]);
      t.clock.advance(1);
      expect(await t.manager.escalateOverdue()).toHaveLength(1);
      expect(t.tg.toAgent().at(-1)!.payload.text).toContain('Nobody has taken over');
      expect(await t.manager.escalateOverdue()).toEqual([]);
      expect(await t.takeover.get(t.key)).toMatchObject({ state: 'requested', escalatedAt: t.clock.now() });
      expect(await t.takeover.isGated(t.key)).toBe(true);

      // A1 acknowledges by tapping the button, then explicitly resumes with a reason and revision.
      await t.tg.press(AGENT_ID, `takeover:${CUSTOMER}:${raised!.revision}`);
      const owned = await t.takeover.get(t.key);
      expect(owned).toMatchObject({ state: 'claimed', owner: { kind: 'property-agent', id: String(AGENT_ID) } });
      await t.tg.message(CUSTOMER, 'Still waiting');
      expect(t.tg.toCustomer()).toEqual([]);
      expect(t.model.calls()).toBe(0);

      await t.tg.message(AGENT_ID, `/resume ${CUSTOMER} ${owned!.revision} Called the customer; they want to keep browsing`);
      expect(t.tg.toAgent().at(-1)!.payload.text).toContain('Automation resumed');
      expect(t.tg.toCustomer()).toEqual([]);

      // Nothing queued during the pause is sent; one fresh message gets exactly one answer.
      await t.tg.message(CUSTOMER, 'Show me studios');
      expect(t.model.calls()).toBe(1);
      expect(t.tg.toCustomer().map((c) => c.method)).toEqual(['sendChatAction', 'sendMessage']);
      expect(t.tg.toCustomer()[1]!.payload.text).toBe('Here is an automated answer.');
      expect((await t.takeover.get(t.key))!.events.map((e) => e.type)).toEqual(['requested', 'escalated', 'claimed', 'resumed']);
    } finally { await f.cleanup(); }
  });

  it('H4: records suppression on "Stop messaging me" and blocks resume until an admin clears it', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const t = await setup(store, f.dir);
      await t.tg.message(CUSTOMER, 'Stop messaging me');
      expect(t.tg.toCustomer()).toEqual([]);
      expect(t.model.calls()).toBe(0);
      const opted = await t.takeover.get(t.key);
      expect(opted).toMatchObject({ state: 'requested', suppression: { text: 'Stop messaging me', at: t.clock.now() } });
      expect(t.tg.toAgent().at(-1)!.payload.text).toContain('Opt-out');

      const claimed = await t.takeover.claim(t.key, A1, opted!.revision);
      expect(claimed.ok).toBe(true);
      const rev = (await t.takeover.get(t.key))!.revision;
      expect(await t.takeover.resume(t.key, A1, { reason: 'They seem fine', revision: rev })).toMatchObject({ ok: false, reason: 'suppressed' });
      expect(await t.takeover.resume(t.key, ADMIN, { reason: 'Override', revision: rev })).toMatchObject({ ok: false, reason: 'suppressed' });
      expect(await t.takeover.clearSuppression(t.key, A1, { note: 'Customer said OK', revision: rev })).toMatchObject({ ok: false, reason: 'admin-only' });
      expect(await t.takeover.clearSuppression(t.key, ADMIN, { note: '  ', revision: rev })).toMatchObject({ ok: false, reason: 'note-required' });

      // A second opt-out keeps one suppression and does not reopen anything.
      await t.tg.message(CUSTOMER, 'unsubscribe');
      expect(t.tg.toCustomer()).toEqual([]);
      expect((await t.takeover.get(t.key))!.revision).toBe(rev);

      const cleared = await t.takeover.clearSuppression(t.key, ADMIN, { note: 'Customer renewed consent by phone (synthetic)', revision: rev });
      expect(cleared.ok).toBe(true);
      // Clearing is not resuming: the chat stays with A1 until an explicit resume.
      expect(await t.takeover.isGated(t.key)).toBe(true);
      await t.tg.message(CUSTOMER, 'ok you can message me again');
      expect(t.tg.toCustomer()).toEqual([]);
      const resumed = await t.takeover.resume(t.key, A1, { reason: 'Consent renewed', revision: (await t.takeover.get(t.key))!.revision });
      expect(resumed.ok).toBe(true);
      await t.tg.message(CUSTOMER, 'Any studios?');
      expect(t.tg.toCustomer().filter((c) => c.method === 'sendMessage')).toHaveLength(1);
      expect((await t.logs()).filter((m) => m.role === 'customer')).toHaveLength(4);
    } finally { await f.cleanup(); }
  });

  it('H5: a claim during a pending reply suppresses it and every armed card, notice and location send, without touching appointments', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const t = await setup(store, f.dir, dataset._id);
      const [listing] = await store.rows.find({ datasetId: dataset._id }).toArray();
      await confirmListings(store, t.doc._id, 'telegram', String(CUSTOMER), listing!._id);
      // Arm a viewing decision notice and a viewing-location send for this Customer.
      const pending = () => ({ status: 'pending' as const, attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
      const appointment = (state: AppointmentDoc['state'], at: string): AppointmentDoc => ({
        botId: t.doc._id, listingId: listing!._id, listingSummary: 'studio in Downtown', customer: { channel: 'telegram', chatId: String(CUSTOMER), name: null },
        scheduledFor: new Date(at), state, agentNotifiedAt: t.clock.now(), locationPromptMessageId: null, createdAt: t.clock.now(), decidedAt: null, locationSharedAt: null,
        delivery: { agent: pending(), decision: pending(), location: pending(), locationNotice: pending() },
      });
      const requested = (await store.appointments.insertOne(appointment('requested', '2026-12-01T12:00:00Z'))).insertedId;
      const confirmed = (await store.appointments.insertOne({ ...appointment('confirmed', '2026-12-02T12:00:00Z'), pendingLocation: { latitude: 25.1, longitude: 55.2, token: 'abcdefabcdef' } })).insertedId;
      const before = await store.appointments.find().sort({ _id: 1 }).toArray();

      // The bot is composing a reply when A1 claims the chat.
      const held = t.model.hold();
      const inFlight = t.tg.message(CUSTOMER, '2 bed in Marina');
      await held.started;
      const sentBeforeClaim = t.tg.toCustomer().length;
      expect(t.tg.toCustomer().map((c) => c.method)).toEqual(['sendChatAction']);
      const claim = await t.takeover.claim(t.key, A1);
      expect(claim.ok).toBe(true);
      // Claiming alone changes no Appointment state, confirmation or delivery record.
      expect(await store.appointments.find().sort({ _id: 1 }).toArray()).toEqual(before);
      held.release();
      await inFlight;
      expect(t.tg.toCustomer()).toHaveLength(sentBeforeClaim);
      expect((await t.logs()).map((m) => m.role)).toEqual(['customer']);

      // A second agent's stale click cannot take ownership or resume.
      await t.tg.press(AGENT_ID + 1, `takeover:${CUSTOMER}:0`);
      expect(await t.takeover.claim(t.key, A2, 0)).toMatchObject({ ok: false, reason: 'owned-by-other' });
      expect(await t.takeover.resume(t.key, A2, { reason: 'mine now', revision: claim.ok ? claim.takeover.revision : -1 })).toMatchObject({ ok: false, reason: 'not-owner' });
      expect((await t.takeover.get(t.key))!.owner).toMatchObject({ id: String(AGENT_ID) });

      // While gated: the Property Agent's decision and the held pin do not reach the Customer.
      await t.tg.press(AGENT_ID, `appt:${requested}:yes`);
      await t.tg.press(AGENT_ID, `loc:${confirmed}:abcdefabcdef:yes`);
      await t.tg.message(CUSTOMER, 'Show another');
      await t.tg.message(CUSTOMER, 'I like this one');
      expect(t.tg.toCustomer()).toHaveLength(sentBeforeClaim);
      expect(t.tg.calls.filter((c) => c.method === 'sendLocation' || c.method === 'sendPhoto' || c.method === 'sendMediaGroup')).toEqual([]);
      const afterPin = await store.appointments.findOne({ _id: confirmed });
      expect(afterPin).toMatchObject({ state: 'confirmed', delivery: { location: { status: 'pending' } }, pendingLocation: { token: 'abcdefabcdef' } });
      // The decision is the Property Agent's own action; its notice waits for a retry after resume.
      expect(await store.appointments.findOne({ _id: requested })).toMatchObject({ state: 'confirmed', delivery: { decision: { status: 'pending', attempts: 0 } } });
      expect(await t.manager.retryNotification(t.doc._id, requested, 'decision')).toBe('paused');
      expect(t.tg.toCustomer()).toHaveLength(sentBeforeClaim);
      // The bot cannot book a viewing for a gated chat either.
      expect(await store.appointments.countDocuments({ botId: t.doc._id })).toBe(2);
      expect((await t.logs()).map((m) => m.role)).toEqual(['customer', 'customer', 'customer']);
    } finally { await f.cleanup(); }
  });

  it('rejects stale and foreign claims and resumes only on an explicit, current, reasoned action by the owner or an admin', async () => {
    const store = createAgentsStore(database().db);
    await ensureAgentsIndexes(store);
    const clock = fakeClock();
    const takeover = createTakeover({ store, now: clock.now });
    const key = { botId: new ObjectId(), channel: 'telegram', chatId: '202' };

    expect(await takeover.isGated(key)).toBe(false);
    const first = await takeover.claim(key, A1, 0);
    expect(first).toMatchObject({ ok: true, alreadyOwned: false });
    const rev = (await takeover.get(key))!.revision;
    // Replaying the owner's own claim changes nothing.
    expect(await takeover.claim(key, A1, 0)).toMatchObject({ ok: true, alreadyOwned: true });
    expect((await takeover.get(key))!.revision).toBe(rev);
    // A2 cannot take it, with a stale or with the current revision.
    expect(await takeover.claim(key, A2, 0)).toMatchObject({ ok: false, reason: 'owned-by-other' });
    expect(await takeover.claim(key, A2, rev)).toMatchObject({ ok: false, reason: 'owned-by-other' });
    expect(await takeover.claim(key, A2)).toMatchObject({ ok: false, reason: 'owned-by-other' });
    expect(await takeover.resume(key, A2, { reason: 'Taking it', revision: rev })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await takeover.resume(key, A1, { reason: '', revision: rev })).toMatchObject({ ok: false, reason: 'reason-required' });
    expect(await takeover.resume(key, A1, { reason: 'Done', revision: rev - 1 })).toMatchObject({ ok: false, reason: 'stale' });
    expect(await takeover.isGated(key)).toBe(true);
    expect(await takeover.resume(key, A1, { reason: 'Customer handled', revision: rev })).toMatchObject({ ok: true, takeover: { state: 'automated', owner: null } });
    expect(await takeover.isGated(key)).toBe(false);
    // A second resume, or a click carrying the pre-resume revision, does nothing.
    expect(await takeover.resume(key, A1, { reason: 'Again', revision: rev + 1 })).toMatchObject({ ok: false, reason: 'not-paused' });
    expect(await takeover.claim(key, A2, rev)).toMatchObject({ ok: false, reason: 'stale' });
    expect(await takeover.isGated(key)).toBe(false);

    // An admin may resume a chat someone else owns.
    await takeover.claim(key, A2);
    const owned = (await takeover.get(key))!;
    expect(owned.owner).toMatchObject({ id: 'a2' });
    expect(await takeover.resume(key, ADMIN, { reason: 'Duty lead closed it', revision: owned.revision })).toMatchObject({ ok: true });
    const types = (await takeover.get(key))!.events.map((e) => e.type);
    expect(types).toEqual(['claimed', 'claim-rejected', 'claim-rejected', 'claim-rejected', 'resume-rejected', 'resume-rejected', 'resume-rejected', 'resumed', 'resume-rejected', 'claim-rejected', 'claimed', 'resumed']);
  });

  it('only the linked Property Agent can claim from Telegram; others fall through to the bot', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const t = await setup(store, f.dir);
      await t.tg.message(555, `/takeover ${CUSTOMER}`);
      expect(await t.takeover.isGated(t.key)).toBe(false);
      await t.tg.press(555, `takeover:${CUSTOMER}:0`);
      expect(await t.takeover.isGated(t.key)).toBe(false);
      await t.tg.message(AGENT_ID, `/takeover ${CUSTOMER}`);
      expect(await t.takeover.get(t.key)).toMatchObject({ state: 'claimed', owner: { kind: 'property-agent', id: String(AGENT_ID), name: 'Agent One' } });
      expect(t.tg.toAgent().at(-1)!.payload.text).toContain(`You now own chat ${CUSTOMER}`);
      await t.tg.message(AGENT_ID, `/resume ${CUSTOMER} 0 too early`);
      expect(t.tg.toAgent().at(-1)!.payload.text).toContain('changed since revision 0');
      expect(t.tg.toCustomer()).toEqual([]);
    } finally { await f.cleanup(); }
  });

  type Tg = ReturnType<typeof fakeTransport>;
  const gatedPaths: Array<[string, (tg: Tg) => Promise<unknown>, string]> = [
    ['a /link with a bad code', (tg) => tg.message(CUSTOMER, '/link WRONG1'), '/link WRONG1'],
    ['/addproperty', (tg) => tg.message(CUSTOMER, '/addproperty'), '/addproperty'],
    ['"add a new property"', (tg) => tg.message(CUSTOMER, 'add a new property'), 'add a new property'],
    ['a photo', (tg) => tg.photo(CUSTOMER, 'synthetic-photo', 'Is this the building?'), '[Photo] Is this the building?'],
    ['a location', (tg) => tg.location(CUSTOMER), '[Location]'],
  ];
  it.each(gatedPaths)('sends nothing to a gated Customer for %s and logs it in Chat Logs', async (_name, send, logged) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const t = await setup(store, f.dir, dataset._id);
      await store.bots.updateOne({ _id: t.doc._id }, { $set: { 'propertyAgent.linkCode': 'GOOD12', 'propertyAgent.linkCodeExpiresAt': new Date('2026-11-28T10:15:00Z') } });
      // Ungated, the path answers the Customer: that reply is what the gate must stop.
      await send(t.tg);
      expect(t.tg.toCustomer().filter((c) => c.method === 'sendMessage')).toHaveLength(1);
      await store.messages.deleteMany({});
      const before = t.tg.toCustomer().length;

      expect((await t.takeover.claim(t.key, A1)).ok).toBe(true);
      await send(t.tg);
      expect(t.tg.toCustomer()).toHaveLength(before);
      expect(t.model.calls()).toBe(0);
      expect((await t.logs()).map((m) => [m.role, m.text])).toEqual([['customer', logged]]);
    } finally { await f.cleanup(); }
  });

  it('still records an opt-out from a gated chat and leaves the Property Agent\'s own draft commands ungated', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const t = await setup(store, f.dir, dataset._id);
      expect((await t.takeover.claim(t.key, A1)).ok).toBe(true);
      await t.tg.message(CUSTOMER, 'Stop messaging me');
      expect((await t.takeover.get(t.key))!.suppression).toMatchObject({ text: 'Stop messaging me' });
      expect(t.tg.toCustomer()).toEqual([]);
      await t.tg.message(AGENT_ID, '/addproperty');
      expect(t.tg.toAgent().map((c) => c.payload.text)).toContain("Let's add a Listing. I'll ask for each detail in turn.");
    } finally { await f.cleanup(); }
  });

  it('logs button presses from a gated Customer, including forged draft: and takeover: data, and answers none of them', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const t = await setup(store, f.dir);
      expect((await t.takeover.claim(t.key, A1)).ok).toBe(true);
      const owned = (await t.takeover.get(t.key))!;
      const callsBefore = t.tg.calls.length;
      await t.tg.press(CUSTOMER, 'draft:save');
      await t.tg.press(CUSTOMER, `takeover:${CUSTOMER}:${owned.revision}`);
      await t.tg.press(CUSTOMER, 'choice:show_another');
      expect(t.tg.calls.slice(callsBefore)).toEqual([]);
      expect(t.model.calls()).toBe(0);
      expect((await t.logs()).map((m) => m.text)).toEqual(['[Button] draft:save', `[Button] takeover:${CUSTOMER}:${owned.revision}`, '[Button] Show another']);
      expect(await t.takeover.get(t.key)).toMatchObject({ revision: owned.revision, owner: { id: String(AGENT_ID) } });
    } finally { await f.cleanup(); }
  });

  it('does not send a viewing location when the chat is claimed between the gate check and the send', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const t = await setup(store, f.dir);
      const pending = () => ({ status: 'pending' as const, attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
      const confirmed = (await store.appointments.insertOne({
        botId: t.doc._id, listingId: new ObjectId(), listingSummary: 'studio in Downtown', customer: { channel: 'telegram', chatId: String(CUSTOMER), name: null },
        scheduledFor: new Date('2026-12-02T12:00:00Z'), state: 'confirmed', agentNotifiedAt: t.clock.now(), locationPromptMessageId: null, createdAt: t.clock.now(), decidedAt: t.clock.now(), locationSharedAt: null,
        delivery: { agent: pending(), decision: pending(), location: pending(), locationNotice: pending() }, pendingLocation: { latitude: 25.1, longitude: 55.2, token: 'abcdefabcdef' },
      })).insertedId;
      // A1 claims the chat the moment the bot acknowledges the "Yes, share" tap, after the first gate check.
      t.tg.beforeCall(async (method, payload) => {
        if (method === 'answerCallbackQuery' && payload.text === 'Sharing the location') await t.takeover.claim(t.key, A1);
      });
      await t.tg.press(AGENT_ID, `loc:${confirmed}:abcdefabcdef:yes`);
      expect(t.tg.calls.filter((c) => c.method === 'sendLocation')).toEqual([]);
      expect(t.tg.toCustomer()).toEqual([]);
      expect(t.tg.toAgent().at(-1)!.payload.text).toBe('This chat is with a person. The location was not sent.');
      expect(await store.appointments.findOne({ _id: confirmed })).toMatchObject({
        state: 'confirmed', pendingLocation: { token: 'abcdefabcdef' }, delivery: { location: { status: 'failed', error: 'Not sent: the chat was taken over by a person.' } },
      });
    } finally { await f.cleanup(); }
  });
});
