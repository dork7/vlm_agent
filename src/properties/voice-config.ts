import { ConfigError } from "../config.ts";

type Env = Record<string, string | undefined>;
export const PROPERTY_AGENT_NAME = "property-viewings";
export const PROPERTY_ROOM_PREFIX = "property-viewing-";
export const PROPERTY_VOICE_PATH = "/internal/property-voice";
export type PropertyVoiceApiConfig = { secret: string; botId: string };
export type PropertyVoiceWorkerConfig = { secret: string; apiUrl: string; trunkId: string };

function value(env: Env, key: string) {
  return env[key]?.trim() || "";
}

function sharedSecret(env: Env): string {
  const secret = value(env, "PROPERTY_VOICE_SECRET");
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) {
    throw new ConfigError("PROPERTY_VOICE_SECRET must be a shared base64url secret of at least 32 characters.");
  }
  return secret;
}

export function loadPropertyVoiceApi(env: Env): PropertyVoiceApiConfig | null {
  const botId = value(env, "PROPERTY_VOICE_BOT_ID");
  if (!botId) {
    if (value(env, "PROPERTY_VOICE_SECRET")) throw new ConfigError("Set PROPERTY_VOICE_BOT_ID to enable the property voice API.");
    return null;
  }
  if (!/^[0-9a-f]{24}$/i.test(botId)) throw new ConfigError("PROPERTY_VOICE_BOT_ID must be the ID of an Agent Bot.");
  return { botId, secret: sharedSecret(env) };
}

export function loadPropertyVoiceWorker(env: Env): PropertyVoiceWorkerConfig | null {
  const mode = value(env, "VOICE_AGENT_MODE") || "browser";
  if (mode === "browser") return null;
  if (mode !== "property") throw new ConfigError("VOICE_AGENT_MODE must be browser or property.");
  const apiUrl = value(env, "PROPERTY_VOICE_API_URL");
  const trunkId = value(env, "PROPERTY_VOICE_SIP_TRUNK");
  let url: URL;
  try {
    url = new URL(apiUrl);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
      throw new Error();
    }
  } catch {
    throw new ConfigError("PROPERTY_VOICE_API_URL must be an HTTPS origin or a loopback HTTP origin.");
  }
  if (!trunkId) throw new ConfigError("PROPERTY_VOICE_SIP_TRUNK must identify the inbound LiveKit trunk.");
  return { apiUrl: url.origin, trunkId, secret: sharedSecret(env) };
}

export function propertyCallAllowed(config: PropertyVoiceWorkerConfig, call: { sip: boolean; trunkId?: string; room: string }) {
  return call.sip && call.trunkId === config.trunkId && isPropertyRoom(call.room);
}

export function isPropertyRoom(room: string) {
  return room.startsWith(PROPERTY_ROOM_PREFIX) && room.length <= 192 && room.length > PROPERTY_ROOM_PREFIX.length;
}
