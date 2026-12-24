import { MIN_OPT_OUT_SECRET_LENGTH, OPT_OUT_SECRET_ENV, OPT_OUT_SECRET_PLACEHOLDER } from "./agents/opt-out-marker.ts";
import { isValidTimezone } from "./time.ts";

export type Config = {
  port: number;
  /** Interface the server listens on; 127.0.0.1 unless something outside must reach it, such as Telegram's webhook. */
  host: string;
  dashboardRequireLogin: boolean;
  defaultTimezone: string;
  markdownDir: string;
  listingMaxAgeDays?: number;
  /** Age-based cleanup of Agent Bot customer data (#71); unset means off. No retention period is decided in code. */
  customerDataRetentionDays?: number;
  /** Agent Bots takeover acknowledgement deadline (#67), from TAKEOVER_ACK_MINUTES; 5 minutes when unset. */
  takeoverAckDeadlineMs?: number;
  /** Key for opt-out markers (#96), from OPT_OUT_MARKER_SECRET; required when NODE_ENV=production. */
  optOutMarkerSecret?: string;
  production: boolean;
  telegram: { botToken: string; mode: TelegramMode };
  mongo: { uri: string; dbName: string };
  /** With `local`, an OpenAI-compatible server on this machine whose models are tried after every OpenRouter one. */
  openRouter: { apiKey: string; baseUrl: string; models: string[]; local?: { baseUrl: string } };
  /** The Inventory API the model's tools call over HTTP (ADR 0002), and the key this app's own one accepts. */
  inventory: { baseUrl: string; apiKey: string };
  transcriber: { ffmpegPath: string; whisperPath: string; modelPath: string };
  realtime: {
    /** Local TTS command, e.g. `say` (macOS) or `espeak-ng`/`piper`. `{input}` and `{output}` are replaced with temp file paths. */
    ttsCommand: string;
    ttsArgs: string[];
  };
  firstAdmin: { username: string; password: string; telegramId: string };
};

/** How Telegram updates reach the bot: long polling, or Telegram posting them to a public HTTPS URL. */
export type TelegramMode =
  | { kind: "polling" }
  | { kind: "webhook"; url: string; path: string; secretToken: string };

const REQUIRED = [
  "TELEGRAM_BOT_TOKEN",
  "MONGODB_URI",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODELS",
  "ADMIN_TELEGRAM_ID",
  "INVENTORY_API_KEY",
] as const;

export class ConfigError extends Error {}

/** Used for the first admin when ADMIN_USERNAME or ADMIN_PASSWORD is unset. Startup warns while the password is in use. */
export const DEFAULT_ADMIN = { username: "admin", password: "changeme" } as const;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const value = (name: string) => env[name]?.trim() || undefined;

  const missing = REQUIRED.filter((name) => value(name) === undefined);
  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variables: ${missing.join(", ")}`);
  }
  const required = (name: (typeof REQUIRED)[number]) => value(name)!;

  const models = required("OPENROUTER_MODELS")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (models.length === 0) {
    throw new ConfigError("OPENROUTER_MODELS must list at least one model");
  }

  const port = Number(value("PORT") ?? 3000);
  if (!Number.isInteger(port) || port <= 0) {
    throw new ConfigError(`PORT must be a positive integer, got "${env.PORT}"`);
  }

  const defaultTimezone = value("DEFAULT_TIMEZONE") ?? "UTC";
  if (!isValidTimezone(defaultTimezone)) {
    throw new ConfigError(
      `DEFAULT_TIMEZONE must be an IANA timezone such as "Asia/Dubai", got "${defaultTimezone}"`,
    );
  }
  const login = value("DASHBOARD_REQUIRE_LOGIN") ?? "false";
  if (login !== "true" && login !== "false") throw new ConfigError("DASHBOARD_REQUIRE_LOGIN must be true or false.");
  const configuredAge = value("LISTING_MAX_AGE_DAYS");
  const listingMaxAgeDays = configuredAge ? Number(configuredAge) : undefined;
  if (configuredAge && (!/^\d+$/.test(configuredAge) || !Number.isSafeInteger(listingMaxAgeDays) || Number(listingMaxAgeDays) <= 0)) {
    throw new ConfigError("LISTING_MAX_AGE_DAYS must be a positive whole number of days.");
  }

  const configuredRetention = value("CUSTOMER_DATA_RETENTION_DAYS");
  const customerDataRetentionDays = configuredRetention ? Number(configuredRetention) : undefined;
  if (configuredRetention && (!/^\d+$/.test(configuredRetention) || !Number.isSafeInteger(customerDataRetentionDays) || Number(customerDataRetentionDays) <= 0)) {
    throw new ConfigError("CUSTOMER_DATA_RETENTION_DAYS must be a positive whole number of days.");
  }
  const ackMinutes = value("TAKEOVER_ACK_MINUTES");
  if (ackMinutes && (!/^\d+$/.test(ackMinutes) || Number(ackMinutes) <= 0 || Number(ackMinutes) > 24 * 60)) {
    throw new ConfigError("TAKEOVER_ACK_MINUTES must be a whole number of minutes from 1 to 1440.");
  }

  // #96: the opt-out marker key is a deployment secret, never stored in the database it protects.
  const production = value("NODE_ENV") === "production";
  const configuredSecret = value(OPT_OUT_SECRET_ENV);
  if (configuredSecret === OPT_OUT_SECRET_PLACEHOLDER && production) {
    throw new ConfigError(`${OPT_OUT_SECRET_ENV} is still the .env.example placeholder; generate one with: openssl rand -hex 32`);
  }
  // Outside production a copied .env.example works: the placeholder counts as unset and the stored salt is used.
  const optOutMarkerSecret = configuredSecret === OPT_OUT_SECRET_PLACEHOLDER ? undefined : configuredSecret;
  if (!optOutMarkerSecret && production) {
    throw new ConfigError(`${OPT_OUT_SECRET_ENV} is required in production; generate one with: openssl rand -hex 32 (see docs/agents-pilot-setup.md, "Opt-out marker secret").`);
  }
  if (optOutMarkerSecret && optOutMarkerSecret.length < MIN_OPT_OUT_SECRET_LENGTH) {
    throw new ConfigError(`${OPT_OUT_SECRET_ENV} must be at least ${MIN_OPT_OUT_SECRET_LENGTH} characters; generate one with: openssl rand -hex 32`);
  }

  return {
    port,
    production,
    ...(optOutMarkerSecret ? { optOutMarkerSecret } : {}),
    host: value("HOST") ?? "127.0.0.1",
    dashboardRequireLogin: login === "true",
    defaultTimezone,
    markdownDir: value("MARKDOWN_DIR") ?? "./markdown",
    ...(listingMaxAgeDays !== undefined ? { listingMaxAgeDays } : {}),
    ...(customerDataRetentionDays !== undefined ? { customerDataRetentionDays } : {}),
    ...(ackMinutes ? { takeoverAckDeadlineMs: Number(ackMinutes) * 60_000 } : {}),
    telegram: { botToken: required("TELEGRAM_BOT_TOKEN"), mode: telegramMode(value) },
    mongo: { uri: required("MONGODB_URI"), dbName: value("MONGODB_DB") ?? "voice_notes_bot" },
    openRouter: {
      apiKey: required("OPENROUTER_API_KEY"),
      baseUrl: value("OPENROUTER_BASE_URL") ?? "https://openrouter.ai/api/v1",
      models,
      ...(value("LOCAL_LLM_BASE_URL") ? { local: { baseUrl: value("LOCAL_LLM_BASE_URL")!.replace(/\/+$/, "") } } : {}),
    },
    inventory: {
      baseUrl: value("INVENTORY_BASE_URL") ?? `http://127.0.0.1:${port}/inventory`,
      apiKey: required("INVENTORY_API_KEY"),
    },
    transcriber: {
      ffmpegPath: value("FFMPEG_PATH") ?? "ffmpeg",
      whisperPath: value("WHISPER_CLI_PATH") ?? "whisper-cli",
      modelPath: value("WHISPER_MODEL_PATH") ?? "./models/ggml-small.en.bin",
    },
    realtime: {
      ttsCommand: value("TTS_COMMAND") ?? "say",
      // `say` needs to be told to read the text file and write the audio file; other tools are configured in full.
      ttsArgs: (value("TTS_ARGS") ?? ((value("TTS_COMMAND") ?? "say") === "say" ? "-f,{input},-o,{output}" : ""))
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean),
    },
    firstAdmin: {
      username: value("ADMIN_USERNAME") ?? DEFAULT_ADMIN.username,
      password: value("ADMIN_PASSWORD") ?? DEFAULT_ADMIN.password,
      telegramId: required("ADMIN_TELEGRAM_ID"),
    },
  };
}

function telegramMode(value: (name: string) => string | undefined): TelegramMode {
  const mode = value("BOT_MODE") ?? "polling";
  if (mode === "polling") return { kind: "polling" };
  if (mode !== "webhook") throw new ConfigError(`BOT_MODE must be "polling" or "webhook", got "${mode}"`);

  const missing = ["WEBHOOK_URL", "TELEGRAM_WEBHOOK_SECRET"].filter((name) => value(name) === undefined);
  if (missing.length > 0) throw new ConfigError(`BOT_MODE=webhook also needs: ${missing.join(", ")}`);
  const url = value("WEBHOOK_URL")!;
  const secretToken = value("TELEGRAM_WEBHOOK_SECRET")!;

  let path;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error();
    path = parsed.pathname;
  } catch {
    throw new ConfigError(`WEBHOOK_URL must be an https:// URL, got "${url}"`);
  }
  // Telegram's own rule for the secret it sends back in each webhook request.
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(secretToken)) {
    throw new ConfigError("TELEGRAM_WEBHOOK_SECRET may use only A-Z, a-z, 0-9, _ and -, up to 256 characters");
  }
  return { kind: "webhook", url, path, secretToken };
}
