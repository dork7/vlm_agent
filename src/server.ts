import Fastify, { type FastifyInstance, type RouteHandlerMethod } from "fastify";
import { dashboardRoutes, type DashboardOptions } from "./dashboard/dashboard.ts";
import { inventoryRoutes, type InventoryApiOptions } from "./inventory/api.ts";
import { realtimePlugin, type RealtimeOptions } from "./realtime/websocket.ts";
import { assignRoutes, type AssignOptions } from "./assign/index.ts";
import { agentsRoutes, type AgentsOptions } from "./agents/http.ts";
import { propertyVoiceRoutes } from "./properties/voice-api.ts";
import type { AgentsStore } from "./agents/types.ts";
import type { PropertyVoiceApiConfig } from "./properties/voice-config.ts";

export function buildServer(options: {
  logger?: boolean;
  inventory: InventoryApiOptions;
  /** Present in webhook mode: the route a Channel posts its updates to. */
  webhook?: { path: string; handler: RouteHandlerMethod };
  /** The Users' web dashboard, opening as the first admin without a login. */
  dashboard?: DashboardOptions;
  /** The realtime talking agent's local TTS and AI deps. */
  realtime?: RealtimeOptions;
  assign?: AssignOptions;
  /** The Agent Bots console, under /agents. */
  agents?: AgentsOptions;
  propertyVoice?: { config: PropertyVoiceApiConfig; store: AgentsStore; defaultTimezone: string; now?: () => Date };
}): FastifyInstance {
  const proxy = options.assign?.config.trustProxy ?? false;
  const trustProxy = typeof proxy === "number" ? (_address: string, hop: number) => hop < proxy : proxy;
  const server = Fastify({ trustProxy, logger: options.logger === false ? false : {
    serializers: { req: (request) => ({ method: request.method, url: request.url?.replace(/\/l\/[A-Za-z0-9]{10}/g, "/l/[redacted]").replace(/([?&]token=)[^&]+/g, "$1[redacted]") }) },
  } });
  server.decorate("agentsPage", options.agents !== undefined);
  server.get("/health", async () => ({ status: "ok" }));
  server.register(inventoryRoutes, { prefix: "/inventory", ...options.inventory });
  if (options.webhook) server.post(options.webhook.path, options.webhook.handler);
  if (options.dashboard) server.register(dashboardRoutes, options.dashboard);
  if (options.realtime) server.register(realtimePlugin, options.realtime);
  if (options.assign) server.register(assignRoutes, options.assign);
  if (options.agents) server.register(agentsRoutes, { prefix: "/agents", ...options.agents, voicePage: options.dashboard?.voice !== undefined });
  if (options.propertyVoice) server.register(propertyVoiceRoutes, options.propertyVoice);
  return server;
}
