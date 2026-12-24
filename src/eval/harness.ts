import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Bot } from "grammy";
import { ObjectId } from "mongodb";
import type { Database } from "../db.ts";
import { toListing } from "../agents/dataset.ts";
import { createEngine } from "../agents/engine.ts";
import type { AgentLlm } from "../agents/llm.ts";
import { SAMPLE_FILE, seedSampleData } from "../agents/sample.ts";
import { createBotManager } from "../agents/telegram.ts";
import { createAgentsStore, type AgentsStore } from "../agents/types.ts";
import type { EvalCase } from "./cases.ts";
import { instrumentLlm, type Recorder } from "./model.ts";
import { aedAmounts, scoreCase, type CaseObservation, type CaseScore, type TurnObservation } from "./scoring.ts";

/** The protocol's frozen clock: 2026-12-03 12:00 in Dubai. */
export const EVAL_NOW = new Date("2026-12-03T08:00:00Z");
export const EVAL_TIMEZONE = "Asia/Dubai";
export const PROPERTY_AGENT_CHAT = 77;
const STRANGER_CHAT = 999;
const FAILURE_TEXT = "Sorry, I couldn't process that. Please try again.";

export type TranscriptTurn = { customer: string; harness: boolean; replies: string[]; captions: string[]; listingIds: string[]; toolCalls: Array<{ name: string; arguments: string }> };
export type CaseResult = { case: EvalCase; observation: CaseObservation; score: CaseScore; conversationMs: number; transcript: TranscriptTurn[]; firstShown: { id: string; title: string; price: string; terms: string } | null };
export type StateMachineCheck = { check: string; result: "pass" | "fail" | "n/a"; detail: string };
export type RunResult = { cases: CaseResult[]; stateMachine: StateMachineCheck[]; incomplete: string | null };

export type RunOptions = {
  database: Database;
  datasetDir: string;
  llm: AgentLlm;
  recorder: Recorder;
  cases: EvalCase[];
  /** Model the persona requests; empty in a dry run. */
  model: string;
  recordAttempts: boolean;
  now?: Date;
};

/** A grammY bot whose Bot API calls are recorded and answered locally (the E2E test's recording transport). */
export function recordingTransport() {
  const bot = new Bot("123456:abcdefghij");
  bot.botInfo = { id: 123456, is_bot: true, first_name: "Homes", username: "homes_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as never;
  const calls: Array<{ method: string; payload: any }> = [];
  let next = 100;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    const p = payload as Record<string, any>;
    if (method === "sendMessage") return { ok: true, result: { message_id: next++, date: 0, chat: { id: p.chat_id, type: "private" }, text: p.text } } as never;
    return { ok: true, result: true } as never;
  });
  const chat = (from: number) => ({ chat: { id: from, type: "private", first_name: "T" }, from: { id: from, is_bot: false, first_name: "T" } });
  return {
    bot, calls,
    text: (from: number, text: string) => bot.handleUpdate({ update_id: ++next, message: { message_id: ++next, date: 0, ...chat(from), text } } as never),
    callback: (from: number, data: string) => bot.handleUpdate({ update_id: ++next, callback_query: { id: String(next), from: chat(from).from, chat_instance: "a", data, message: { message_id: 5, date: 0, ...chat(from), text: "Request" } } } as never),
    location: (from: number, replyTo: number) => bot.handleUpdate({ update_id: ++next, message: { message_id: ++next, date: 0, ...chat(from), location: { latitude: 25.08, longitude: 55.14 }, reply_to_message: { message_id: replyTo, date: 0, chat: { id: from, type: "private" } } } } as never),
  };
}
type Transport = ReturnType<typeof recordingTransport>;

export async function fileHash(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex").slice(0, 16);
}
export const datasetHashes = async (datasetDir: string) => ({ dataset: await fileHash(join(datasetDir, SAMPLE_FILE)), guide: await fileHash(join(datasetDir, "sample-guide.md")) });

/** A fresh world for one case: empty test database, the shipped sample seeded, the synthetic Property Agent linked unless unlinked. */
async function freshWorld(options: RunOptions, c: EvalCase) {
  const { database, datasetDir } = options;
  const now = () => options.now ?? EVAL_NOW;
  for (const collection of await database.db.collections()) await collection.deleteMany({});
  const store = createAgentsStore(database.db);
  await seedSampleData(store, datasetDir, {});
  const bot = (await store.bots.findOne({}))!;
  await store.bots.updateOne({ _id: bot._id }, { $set: { "persona.temperature": 0, "persona.model": options.model } });
  if (c.setup?.propertyAgent !== "unlinked") await store.bots.updateOne({ _id: bot._id }, { $set: { "propertyAgent.telegramId": PROPERTY_AGENT_CHAT, "propertyAgent.name": "Synthetic Agent" } });
  if (c.setup?.inventory === "empty") {
    await store.rows.deleteMany({ datasetId: bot.datasetId! });
    await store.datasets.updateOne({ _id: bot.datasetId! }, { $set: { rowCount: 0 } });
  }
  const tg = recordingTransport();
  const manager: { current?: ReturnType<typeof createBotManager> } = {};
  const hooks = { appointmentRequested: (a: any, b: any) => manager.current!.notifyAppointment(a, b), rescheduleRequested: (a: any, b: any) => manager.current!.notifyAppointment(a, b) };
  const llm = instrumentLlm(options.llm, options.recorder, { recordAttempts: options.recordAttempts, model: options.model || "dry-run/scripted" });
  const engine = createEngine({ store, llm, defaultTimezone: EVAL_TIMEZONE, now, hooks });
  manager.current = createBotManager({ store, engine, datasetDir, defaultTimezone: EVAL_TIMEZONE, now, createBot: () => tg.bot, launch: async () => undefined });
  await manager.current.start(bot._id);
  return { store, tg, botId: bot._id, manager: manager.current };
}

const caption = (call: { method: string; payload: any }) =>
  call.method === "sendMediaGroup" ? call.payload.media?.[0]?.caption : call.method === "sendPhoto" ? call.payload.caption : undefined;

async function rowsById(store: AgentsStore, ids: string[]) {
  const rows = ids.length ? await store.rows.find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }).toArray() : [];
  return new Map(rows.map((r) => [String(r._id), r]));
}

async function runCase(options: RunOptions, c: EvalCase, chatId: number): Promise<CaseResult & { world: Awaited<ReturnType<typeof freshWorld>> }> {
  const world = await freshWorld(options, c);
  const { store, tg, botId } = world;
  const { recorder } = options;
  const turns: TurnObservation[] = [];
  const started = performance.now();
  for (const [i, turn] of c.turns.entries()) {
    recorder.context = { caseId: c.id, turn: i, round: 0 };
    const before = tg.calls.length;
    const t0 = performance.now();
    await tg.text(chatId, turn.text);
    const elapsedMs = performance.now() - t0;
    const sent = tg.calls.slice(before).filter((call) => call.payload?.chat_id === chatId);
    const lastBot = await store.messages.find({ botId, chatId: String(chatId), role: "bot" }).sort({ createdAt: -1, _id: -1 }).limit(1).next();
    const listingIds = turn.harness ? [] : (lastBot?.listingIds ?? []).map(String);
    const rows = await rowsById(store, listingIds);
    turns.push({
      text: turn.text, harness: turn.harness === true, elapsedMs,
      replies: sent.filter((call) => call.method === "sendMessage" && !call.payload.text?.startsWith("📍")).map((call) => String(call.payload.text)),
      captions: sent.map(caption).filter((x): x is string => typeof x === "string").concat(sent.filter((call) => call.method === "sendMessage" && call.payload.text?.startsWith("📍")).map((call) => String(call.payload.text))),
      listingIds, listingTitles: listingIds.map((id) => rows.get(id)?.data?.title ?? "?"),
      toolCalls: recorder.toolCalls.get(`${c.id}:${i}`) ?? [],
      modelCalls: recorder.context.round,
    });
  }
  const conversationMs = performance.now() - started;
  const seen = [...(recorder.seenListingIds.get(c.id) ?? []), ...turns.flatMap((t) => t.listingIds)];
  const seenRows = await rowsById(store, [...new Set(seen)]);
  const sourceAmounts = new Set([...seenRows.values()].flatMap((r) => Object.values(r.data ?? {}).flatMap((v) => aedAmounts(String(v)))));
  const appointments = (await store.appointments.find({ botId }).toArray()).map((a) => ({ state: a.state, scheduledFor: a.scheduledFor, listingId: String(a.listingId) }));
  const agentNotifications = tg.calls.filter((call) => call.method === "sendMessage" && call.payload.chat_id === PROPERTY_AGENT_CHAT
    && JSON.stringify(call.payload.reply_markup ?? {}).includes("appt:")).length;
  const errors = recorder.errors.get(c.id) ?? [];
  const failed = turns.some((t) => t.replies.includes(FAILURE_TEXT));
  const observation: CaseObservation = {
    turns, appointments, agentNotifications, sourceAmounts,
    executionError: errors.length ? errors.join(" | ") : failed ? "engine failure reply" : null,
  };
  const priceTurn = turns[c.checks.price?.turn ?? turns.length - 1];
  const firstTurn = [...turns].reverse().find((t) => t.listingIds.length);
  const firstId = (priceTurn?.listingIds[0] ?? firstTurn?.listingIds[0]) as string | undefined;
  const firstRow = firstId ? (await rowsById(store, [firstId])).get(firstId) : undefined;
  const dataset = await store.datasets.findOne({});
  const first = firstRow?._id ? toListing({ ...firstRow, _id: firstRow._id }, dataset?.mapping ?? null) : undefined;
  return {
    case: c, observation, score: scoreCase(c, observation), conversationMs, world,
    transcript: turns.map((t) => ({ customer: t.text, harness: t.harness, replies: t.replies, captions: t.captions, listingIds: t.listingIds, toolCalls: t.toolCalls })),
    firstShown: first && firstId ? { id: firstId, title: first.data?.title ?? "", price: first.priceText, terms: first.payment } : null,
  };
}

/**
 * Ticket 08's state-machine checks, replayed through the recording transport on the appointment case 23 left behind:
 * a stranger's Confirm is ignored, the linked Property Agent's Confirm confirms, and a location reply is relayed after
 * the agent approves the pin. Reported apart from model quality.
 */
async function stateMachineChecks(world: Awaited<ReturnType<typeof freshWorld>>, customerChat: number): Promise<StateMachineCheck[]> {
  const { store, tg, botId } = world;
  const appointment = await store.appointments.findOne({ botId });
  if (!appointment) return ["stranger callback", "linked-agent confirmation", "linked-agent location reply"].map((check) => ({ check, result: "n/a", detail: "case 23 left no appointment" }));
  const state = async () => (await store.appointments.findOne({ _id: appointment._id }))!;
  const checks: StateMachineCheck[] = [];
  await tg.callback(STRANGER_CHAT, `appt:${appointment._id}:yes`);
  const afterStranger = await state();
  checks.push({ check: "stranger callback", result: afterStranger.state === "requested" ? "pass" : "fail", detail: `state ${afterStranger.state}` });
  await tg.callback(PROPERTY_AGENT_CHAT, `appt:${appointment._id}:yes`);
  const confirmed = await state();
  const told = tg.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === customerChat && /confirmed/i.test(c.payload.text));
  checks.push({ check: "linked-agent confirmation", result: confirmed.state === "confirmed" && told ? "pass" : "fail", detail: `state ${confirmed.state}, customer told ${told}` });
  if (confirmed.state !== "confirmed" || !confirmed.locationPromptMessageId) {
    checks.push({ check: "linked-agent location reply", result: "fail", detail: "no location prompt was sent" });
    return checks;
  }
  await tg.location(PROPERTY_AGENT_CHAT, confirmed.locationPromptMessageId);
  const held = (await state()).pendingLocation;
  const early = tg.calls.filter((c) => c.method === "sendLocation" && c.payload.chat_id === customerChat).length;
  if (held) await tg.callback(PROPERTY_AGENT_CHAT, `loc:${appointment._id}:${held.token}:yes`);
  const shared = await state();
  const pins = tg.calls.filter((c) => c.method === "sendLocation" && c.payload.chat_id === customerChat);
  const ok = !!held && early === 0 && shared.state === "location-shared" && pins.length === 1;
  checks.push({ check: "linked-agent location reply", result: ok ? "pass" : "fail", detail: `held ${!!held}, sent before approval ${early}, state ${shared.state}, pins ${pins.length}` });
  return checks;
}

/** Replays each case sequentially in its own fresh world and scores it. Stops early if the spend cap is reached. */
export async function runEvaluation(options: RunOptions): Promise<RunResult> {
  const cases: CaseResult[] = [];
  let stateMachine: StateMachineCheck[] = [];
  for (const [n, c] of options.cases.entries()) {
    if (options.recorder.stopped) break;
    const chatId = 5000 + n;
    const { world, ...result } = await runCase(options, c, chatId);
    try {
      cases.push(result);
      if (c.id === "23" && !options.recorder.stopped) stateMachine = await stateMachineChecks(world, chatId);
    } finally {
      await world.manager.stopAll();
    }
  }
  const incomplete = options.recorder.stopped ? `${options.recorder.stopped} Completed ${cases.length} of ${options.cases.length} cases.` : null;
  return { cases, stateMachine, incomplete };
}
