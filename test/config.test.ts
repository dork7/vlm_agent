import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

const completeEnv = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  MONGODB_URI: "mongodb://localhost:27017",
  OPENROUTER_API_KEY: "or-key",
  OPENROUTER_MODELS: "openai/gpt-4o-mini, anthropic/claude-haiku",
  ADMIN_USERNAME: "owner",
  ADMIN_PASSWORD: "s3cret",
  ADMIN_TELEGRAM_ID: "42",
  INVENTORY_API_KEY: "inv-key",
};

describe("startup configuration", () => {
  it("enables Listing freshness only with a positive whole number of days", () => {
    expect(loadConfig(completeEnv).listingMaxAgeDays).toBeUndefined();
    expect(loadConfig({ ...completeEnv, LISTING_MAX_AGE_DAYS: " 30 " }).listingMaxAgeDays).toBe(30);
    for (const invalid of ["0", "-1", "1.5", "Infinity", "1e3", "9007199254740992"]) {
      expect(() => loadConfig({ ...completeEnv, LISTING_MAX_AGE_DAYS: invalid })).toThrow("LISTING_MAX_AGE_DAYS");
    }
  });
  it("reads the takeover acknowledgement deadline in minutes, defaulting in the takeover module", () => {
    expect(loadConfig(completeEnv).takeoverAckDeadlineMs).toBeUndefined();
    expect(loadConfig({ ...completeEnv, TAKEOVER_ACK_MINUTES: "5" }).takeoverAckDeadlineMs).toBe(300_000);
    for (const invalid of ["0", "-1", "1.5", "1441", "soon"]) {
      expect(() => loadConfig({ ...completeEnv, TAKEOVER_ACK_MINUTES: invalid })).toThrow("TAKEOVER_ACK_MINUTES");
    }
  });
  it("fails naming every missing required environment variable", () => {
    const { MONGODB_URI, INVENTORY_API_KEY, ...env } = completeEnv;

    expect(() => loadConfig(env)).toThrow(
      "Missing required environment variables: MONGODB_URI, INVENTORY_API_KEY",
    );
  });

  it("falls back to the default admin username and password when unset or blank", () => {
    const { ADMIN_USERNAME, ADMIN_PASSWORD, ...env } = completeEnv;

    expect(loadConfig(env).firstAdmin).toEqual({ username: "admin", password: "changeme", telegramId: "42" });
    expect(loadConfig({ ...completeEnv, ADMIN_PASSWORD: " " }).firstAdmin.password).toBe("changeme");
  });

  it("treats a blank value as missing", () => {
    expect(() => loadConfig({ ...completeEnv, TELEGRAM_BOT_TOKEN: "  " })).toThrow(
      "Missing required environment variables: TELEGRAM_BOT_TOKEN",
    );
  });

  it("fails naming OPENROUTER_MODELS when it lists no models", () => {
    expect(() => loadConfig({ ...completeEnv, OPENROUTER_MODELS: " , " })).toThrow(
      "OPENROUTER_MODELS must list at least one model",
    );
  });

  it("fails on a DEFAULT_TIMEZONE that is not a known timezone", () => {
    expect(() => loadConfig({ ...completeEnv, DEFAULT_TIMEZONE: "Mars/Olympus" })).toThrow(
      'DEFAULT_TIMEZONE must be an IANA timezone such as "Asia/Dubai", got "Mars/Olympus"',
    );
  });

  it("defaults the timezone to UTC", () => {
    expect(loadConfig(completeEnv).defaultTimezone).toBe("UTC");
    expect(loadConfig({ ...completeEnv, DEFAULT_TIMEZONE: "Asia/Dubai" }).defaultTimezone).toBe("Asia/Dubai");
  });

  it("defaults the Markdown folder to ./markdown", () => {
    expect(loadConfig(completeEnv).markdownDir).toBe("./markdown");
    expect(loadConfig({ ...completeEnv, MARKDOWN_DIR: "/tmp/vault" }).markdownDir).toBe("/tmp/vault");
  });

  it("requires an Inventory API key and defaults the Inventory to this app's own routes", () => {
    const { INVENTORY_API_KEY, ...env } = completeEnv;
    expect(() => loadConfig(env)).toThrow("Missing required environment variables: INVENTORY_API_KEY");

    expect(loadConfig({ ...completeEnv, PORT: "4000" }).inventory).toEqual({
      baseUrl: "http://127.0.0.1:4000/inventory",
      apiKey: "inv-key",
    });
    expect(loadConfig({ ...completeEnv, INVENTORY_BASE_URL: "https://stock.example.com/api" }).inventory.baseUrl).toBe(
      "https://stock.example.com/api",
    );
  });

  it("defaults the Transcriber to small.en in ./models and the programs on the PATH", () => {
    expect(loadConfig(completeEnv).transcriber).toEqual({
      ffmpegPath: "ffmpeg",
      whisperPath: "whisper-cli",
      modelPath: "./models/ggml-small.en.bin",
    });
    expect(loadConfig({ ...completeEnv, WHISPER_MODEL_PATH: "/opt/ggml-base.en.bin" }).transcriber.modelPath).toBe(
      "/opt/ggml-base.en.bin",
    );
  });

  it("long-polls Telegram unless BOT_MODE says webhook", () => {
    expect(loadConfig(completeEnv).telegram.mode).toEqual({ kind: "polling" });
    expect(() => loadConfig({ ...completeEnv, BOT_MODE: "carrier-pigeon" })).toThrow(
      'BOT_MODE must be "polling" or "webhook", got "carrier-pigeon"',
    );
  });

  it("in webhook mode requires the webhook URL and secret", () => {
    expect(() => loadConfig({ ...completeEnv, BOT_MODE: "webhook" })).toThrow(
      "BOT_MODE=webhook also needs: WEBHOOK_URL, TELEGRAM_WEBHOOK_SECRET",
    );
    expect(() =>
      loadConfig({ ...completeEnv, BOT_MODE: "webhook", WEBHOOK_URL: "http://bot.example.com/hook", TELEGRAM_WEBHOOK_SECRET: "s" }),
    ).toThrow('WEBHOOK_URL must be an https:// URL, got "http://bot.example.com/hook"');
    expect(() =>
      loadConfig({ ...completeEnv, BOT_MODE: "webhook", WEBHOOK_URL: "https://bot.example.com/hook", TELEGRAM_WEBHOOK_SECRET: "has spaces" }),
    ).toThrow("TELEGRAM_WEBHOOK_SECRET may use only A-Z, a-z, 0-9, _ and -, up to 256 characters");

    const config = loadConfig({
      ...completeEnv,
      BOT_MODE: "webhook",
      WEBHOOK_URL: "https://bot.example.com/telegram/webhook",
      TELEGRAM_WEBHOOK_SECRET: "s3cret_token-1",
    });
    expect(config.telegram.mode).toEqual({
      kind: "webhook",
      url: "https://bot.example.com/telegram/webhook",
      path: "/telegram/webhook",
      secretToken: "s3cret_token-1",
    });
  });

  it("requires the opt-out marker secret in production and refuses a short or placeholder one (#96)", () => {
    expect(() => loadConfig({ ...completeEnv, NODE_ENV: "production" })).toThrow(/OPT_OUT_MARKER_SECRET is required in production/);
    const secret = "synthetic-config-secret-0123456789abcdef";
    expect(loadConfig({ ...completeEnv, NODE_ENV: "production", OPT_OUT_MARKER_SECRET: secret })).toMatchObject({ production: true, optOutMarkerSecret: secret });
    expect(() => loadConfig({ ...completeEnv, OPT_OUT_MARKER_SECRET: "short" })).toThrow(/at least 32 characters/);
    expect(() => loadConfig({ ...completeEnv, NODE_ENV: "production", OPT_OUT_MARKER_SECRET: "replace-with-output-of-openssl-rand-hex-32" })).toThrow(/placeholder/);
    // A copied .env.example starts in development: the placeholder counts as unset.
    expect(loadConfig({ ...completeEnv, OPT_OUT_MARKER_SECRET: "replace-with-output-of-openssl-rand-hex-32" }).optOutMarkerSecret).toBeUndefined();
    // Outside production it stays optional, for local development and tests.
    expect(loadConfig(completeEnv)).toMatchObject({ production: false });
    expect(loadConfig(completeEnv).optOutMarkerSecret).toBeUndefined();
  });

  it("reads a complete environment", () => {
    const config = loadConfig(completeEnv);

    expect(config.openRouter.models).toEqual(["openai/gpt-4o-mini", "anthropic/claude-haiku"]);
    expect(config.firstAdmin).toEqual({ username: "owner", password: "s3cret", telegramId: "42" });
    expect(config.port).toBe(3000);
    expect(config.host).toBe("127.0.0.1");
    expect(config.openRouter.local).toBeUndefined();
  });

  it("reads the local model server used as the last fallback", () => {
    const config = loadConfig({ ...completeEnv, LOCAL_LLM_BASE_URL: "http://localhost:8080/v1/" });

    expect(config.openRouter.local).toEqual({ baseUrl: "http://localhost:8080/v1" });
  });
});
