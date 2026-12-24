import type { Database } from "./../db.ts";
import { createEngine } from "./engine.ts";
import { createAgentLlm, type AgentLlm } from "./llm.ts";
import { createBotManager } from "./telegram.ts";
import { createAgentsStore, ensureAgentsIndexes } from "./types.ts";
import { seedSampleData } from "./sample.ts";
import { scheduleRetentionCleanup } from "./purge.ts";
import { createTakeover } from "./takeover.ts";
import { prepareOptOutSecret } from "./opt-out-marker.ts";
import type { AgentsOptions } from "./http.ts";

/** Builds the Agent Bots module: its store, engine, Telegram manager and the options for the `/agents` console. */
export async function createAgents(options: {
  database: Database;
  openRouter: { apiKey: string; baseUrl: string; models: string[] };
  defaultTimezone: string;
  listingMaxAgeDays?: number;
  /** Age-based customer data cleanup; off unless set (#71). */
  customerDataRetentionDays?: number;
  datasetDir: string;
  llm?: AgentLlm;
  /** How long a takeover request may wait for a named person before it is escalated (#67); 5 minutes by default. */
  takeoverAckDeadlineMs?: number;
  /** Opt-out marker key (#96); without it, production startup fails and development keeps the stored salt. */
  optOutMarkerSecret?: string;
  production?: boolean;
}) {
  const store = createAgentsStore(options.database.db);
  await ensureAgentsIndexes(store);
  const keySource = await prepareOptOutSecret(store.db, { secret: options.optOutMarkerSecret, production: options.production ?? false });
  if (keySource === "legacy-salt") console.warn("OPT_OUT_MARKER_SECRET is not set: opt-out markers use the salt stored in the database. Set it before production.");
  if (keySource === "migrated") console.info("Opt-out marker salt moved to OPT_OUT_MARKER_SECRET; the stored copy was deleted.");
  const manager: { current?: ReturnType<typeof createBotManager> } = {};
  const takeover = createTakeover({ store, ...(options.takeoverAckDeadlineMs !== undefined ? { ackDeadlineMs: options.takeoverAckDeadlineMs } : {}) });
  const engine = createEngine({
    store,
    llm: options.llm ?? createAgentLlm(options.openRouter),
    defaultTimezone: options.defaultTimezone,
    takeover,
    ...(options.listingMaxAgeDays !== undefined ? { listingMaxAgeDays: options.listingMaxAgeDays } : {}),
    hooks: {
      appointmentRequested: (appointment, bot) => manager.current?.notifyAppointment(appointment, bot) ?? Promise.resolve(),
      rescheduleRequested: (appointment, bot) => manager.current?.notifyAppointment(appointment, bot) ?? Promise.resolve(),
      takeoverRaised: (doc, trigger, bot) => manager.current?.notifyTakeover(doc, trigger, bot) ?? Promise.resolve(),
    },
  });
  manager.current = createBotManager({ store, engine, datasetDir: options.datasetDir, defaultTimezone: options.defaultTimezone, takeover });
  await seedSampleData(store, options.datasetDir);
  const stopCleanup = options.customerDataRetentionDays ? scheduleRetentionCleanup(store, options.customerDataRetentionDays) : () => {};
  const routes: AgentsOptions = {
    database: options.database, store, engine, manager: manager.current, takeover,
    datasetDir: options.datasetDir, defaultTimezone: options.defaultTimezone, listingMaxAgeDays: options.listingMaxAgeDays,
  };
  return { store, engine, manager: manager.current, routes, takeover, stopCleanup };
}
