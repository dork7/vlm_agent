import { PROPERTY_VOICE_PATH, type PropertyVoiceWorkerConfig } from "./voice-config.ts";

export function propertyVoiceClient(
  config: PropertyVoiceWorkerConfig,
  room: string,
  warn: (code: string) => void,
  send = fetch,
) {
  const invoke = async (action: string, fields: Record<string, string> = {}) => {
    try {
      const response = await send(new URL(PROPERTY_VOICE_PATH, config.apiUrl), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.secret}` },
        body: JSON.stringify({ ...fields, action, room }),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (response.ok || response.status === 400 || response.status === 422) return await response.json() as unknown;
      warn(`http_${response.status}`);
    } catch {
      warn("request_failed");
    }
    return { error: "unavailable" };
  };
  return {
    async context() {
      const result = await invoke("context");
      if (!result || typeof result !== "object" || !("timezone" in result) || typeof result.timezone !== "string"
          || !("today" in result) || typeof result.today !== "string") return null;
      return { timezone: result.timezone, today: result.today };
    },
    findProperties(search: string) {
      return invoke("find_properties", { search });
    },
    requestViewing(input: { propertyId: string; customer: string; startsAt: string }) {
      return invoke("request_viewing", input);
    },
  };
}
