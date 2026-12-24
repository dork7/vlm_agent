import { existsSync } from "node:fs";
import { ConfigError, DEFAULT_ADMIN, loadConfig } from "./config.ts";
import { createCore } from "./core/core.ts";
import { backfillReminderMarkers, deliverByChannel } from "./core/reminders.ts";
import { connectDatabase } from "./db.ts";
import { createInventoryClient } from "./inventory/client.ts";
import { loadSeedItems } from "./inventory/items.ts";
import { createOpenRouter } from "./llm/openrouter.ts";
import { buildServer } from "./server.ts";
import { createWhisperTranscriber } from "./transcriber/transcriber.ts";
import { startReminderScheduler } from "./reminder-scheduler.ts";
import { createTelegramBot, sendTelegramReminder, telegramWebhookHandler } from "./telegram/adapter.ts";
import { ensureFirstAdmin, verifyPassword } from "./users.ts";
import { createTts } from "./realtime/tts.ts";
import { loadLiveKitConfig } from "./voice/config.ts";
import { loadAssignConfig } from "./assign/config.ts";
import { consoleMailer, resendMailer } from "./assign/mailer.ts";
import { createAgents } from "./agents/index.ts";
import { loadPilot, preparePilot } from "./agents/pilot.ts";
import { dashboardCredentialsRequired } from "./dashboard/auth.ts";
import { loadPropertyVoiceApi } from "./properties/voice-config.ts";

async function main() {
  let config, livekit, propertyVoice, pilot;
  try {
    config = loadConfig(process.env);
    pilot = loadPilot(process.env);
    livekit = loadLiveKitConfig(process.env);
    propertyVoice = loadPropertyVoiceApi(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  if (!existsSync(config.transcriber.modelPath)) {
    console.error(
      `No whisper model at WHISPER_MODEL_PATH (${config.transcriber.modelPath}). ` +
        "Download one as shown in .env.example, or point WHISPER_MODEL_PATH at it.",
    );
    process.exit(1);
  }

  const database = await connectDatabase(config.mongo.uri, pilot?.databaseName ?? config.mongo.dbName);
  const assignConfig = loadAssignConfig(process.env);
  if (assignConfig?.noLogin) console.warn("Task assignment is running in local no-login preview mode.");
  const requireCredentials = pilot !== undefined || config.dashboardRequireLogin || dashboardCredentialsRequired(config.host);
  if (requireCredentials) {
    const admins = await database.users.find({ isAdmin: true }).toArray();
    if ((!pilot && !admins.length && config.firstAdmin.password === DEFAULT_ADMIN.password) ||
        admins.some((admin) => verifyPassword(admin, DEFAULT_ADMIN.password))) {
      console.error(pilot
        ? "Replace the default password on every administrator in the pilot database before startup."
        : "Set a strong ADMIN_PASSWORD for a new database, or change the existing default admin password in local preview before exposing the dashboard.");
      await database.close();
      process.exit(1);
    }
  } else if (config.firstAdmin.password === DEFAULT_ADMIN.password) {
    console.warn(
      `ADMIN_PASSWORD is not set, so a new first admin gets the default password "${DEFAULT_ADMIN.password}". ` +
        "Set ADMIN_PASSWORD, or change the password on the local Users page.",
    );
  }
  try {
    if (pilot) await preparePilot(pilot, database);
    else await ensureFirstAdmin(database, { ...config.firstAdmin, timezone: config.defaultTimezone });
  } catch (error) {
    await database.close();
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  // Before the first Reminder check, so Tasks saved before Reminders existed don't all get one at once.
  const backfill = await backfillReminderMarkers(database, config.defaultTimezone, new Date());
  if (backfill.markedReminded + backfill.leftToRemind > 0) {
    console.log(
      `Reminder migration: ${backfill.markedReminded} Tasks already due marked reminded, ` +
        `${backfill.leftToRemind} left to remind when due`,
    );
  }

  const tts = createTts({
    command: config.realtime.ttsCommand,
    args: config.realtime.ttsArgs,
    ffmpegPath: config.transcriber.ffmpegPath,
  });

  const core = createCore({
    database,
    llm: createOpenRouter(config.openRouter),
    inventory: createInventoryClient(config.inventory),
    transcriber: createWhisperTranscriber(config.transcriber),
    defaultTimezone: config.defaultTimezone,
    markdownDir: config.markdownDir,
  });
  const listingPolicy = config.listingMaxAgeDays === undefined ? {} : { listingMaxAgeDays: config.listingMaxAgeDays };
  const datasetDir = pilot?.datasetDir ?? (process.env.DATASET_DIR?.trim() || "./dataset");
  const agents = await createAgents({
    database,
    openRouter: config.openRouter,
    defaultTimezone: config.defaultTimezone,
    datasetDir,
    ...listingPolicy,
    ...(config.customerDataRetentionDays ? { customerDataRetentionDays: config.customerDataRetentionDays } : {}),
    ...(config.takeoverAckDeadlineMs !== undefined ? { takeoverAckDeadlineMs: config.takeoverAckDeadlineMs } : {}),
    ...(config.optOutMarkerSecret ? { optOutMarkerSecret: config.optOutMarkerSecret } : {}),
    production: config.production,
  });
  const bot = createTelegramBot(config.telegram.botToken, core);
  try {
    await bot.init();
  } catch (error) {
    console.error("Telegram rejected TELEGRAM_BOT_TOKEN:", error instanceof Error ? error.message : error);
    await database.close();
    process.exit(1);
  }
  const { mode } = config.telegram;
  const server = buildServer({
    ...(pilot ? { pilot } : {}),
    ...(propertyVoice ? { propertyVoice: { config: propertyVoice, store: agents.store, defaultTimezone: config.defaultTimezone, ...listingPolicy } } : {}),
    inventory: { items: loadSeedItems(), apiKey: config.inventory.apiKey },
    dashboard: {
      database,
      defaultTimezone: config.defaultTimezone,
      ...listingPolicy,
      datasetDir,
      requireCredentials,
      markdownDir: config.markdownDir,
      ...(livekit ? { voice: livekit } : {}),
    },
    realtime: {
      database,
      llm: createOpenRouter(config.openRouter),
      inventory: createInventoryClient(config.inventory),
      transcriber: createWhisperTranscriber(config.transcriber),
      tts,
      defaultTimezone: config.defaultTimezone,
    },
    agents: agents.routes,
    ...(assignConfig ? { assign: { db: database.db, config: assignConfig, mailer: assignConfig.resend ? resendMailer(assignConfig.resend.apiKey, assignConfig.resend.from) : consoleMailer() } } : {}),
    ...(mode.kind === "webhook"
      ? { webhook: { path: mode.path, handler: telegramWebhookHandler(bot, mode.secretToken) } }
      : {}),
  });

  // Each Channel's adapter renders the Reminders addressed to it; only Telegram exists so far.
  const stopReminders = startReminderScheduler(
    core,
    deliverByChannel({ telegram: (reminder) => sendTelegramReminder(bot, reminder) }),
  );

  // #67: unacknowledged takeover requests are escalated to the Property Agent; chats stay paused.
  const escalation = setInterval(() => { void agents.manager.escalateOverdue().catch((error) => server.log.error(error, "Takeover escalation failed")); }, 30_000);
  escalation.unref();

  const shutdown = async () => {
    clearInterval(escalation);
    agents.stopCleanup();
    stopReminders();
    await agents.manager.stopAll();
    // In webhook mode the webhook stays registered, so Telegram keeps updates until the bot is back.
    if (mode.kind === "polling") await bot.stop();
    await server.close();
    await database.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await server.listen({ port: config.port, host: config.host });
  await agents.manager.startAll();

  if (mode.kind === "webhook") {
    await bot.api.setWebhook(mode.url, { secret_token: mode.secretToken });
    server.log.info(`Telegram bot @${bot.botInfo.username} receiving updates at ${mode.url}`);
    return;
  }
  // Long polling, which first removes any registered webhook; resolves only when the bot stops.
  bot
    .start({ onStart: (me) => server.log.info(`Telegram bot @${me.username} polling`) })
    .catch((error) => {
      server.log.error(error, "Telegram polling stopped");
      process.exit(1);
    });
}

await main();
