import type { Db } from "mongodb";
import type { FastifyPluginAsync } from "fastify";
import type { AssignConfig } from "./config.ts";
import type { Mailer } from "./mailer.ts";
import { openAssignStore } from "./store.ts";
import { createRateLimiter } from "./rate-limit.ts";
import { registerAuth } from "./auth.ts";
import { registerWorkflow } from "./workflow.ts";
import { registerSse } from "./sse.ts";
import { purgeOld } from "./housekeeping.ts";
import { readFile } from "node:fs/promises";
import { csrfToken, validCsrf } from "./csrf.ts";
import { parseCookies, setCookie } from "./http.ts";
export type AssignOptions = { db: Db; config: AssignConfig; mailer: Mailer; now?: () => Date };
export const assignRoutes: FastifyPluginAsync<AssignOptions> = async (app, options) => {
  app.addHook("onRoute", route => { if (route.url.startsWith("/l/") || route.url === "/assign/auth") route.logLevel = "silent"; });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    const form: Record<string, string | string[]> = Object.create(null);
    for (const [key, value] of new URLSearchParams(String(body))) {
      const old = form[key]; form[key] = old === undefined ? value : [...(Array.isArray(old) ? old : [old]), value];
    }
    done(null, form);
  });
  const now = options.now || (() => new Date());
  const ctx = { store: await openAssignStore(options.db), config: options.config, mailer: options.mailer, now, limiter: createRateLimiter(now), log: app.log };
  const csrfCookieName = options.config.secureCookies ? "__Host-ta-csrf" : "ta_csrf";
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url ?? "";
    reply.headers({
      "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      ...(options.config.secureCookies ? { "strict-transport-security": "max-age=31536000" } : {}),
    });
    if (options.config.noLogin && request.headers.host !== new URL(options.config.publicUrl).host) return reply.code(403).send("This preview is available at its configured local origin.");
    if (route.startsWith("/l/") && !ctx.limiter.allow(`link:${request.ip}`, 60, 60_000)) return reply.code(429).send("Try again later.");
    if (!route.startsWith("/assign") || route.startsWith("/assign/assets/")) return;
    const cookies = parseCookies(request.headers.cookie);
    const csrfCookie = cookies[csrfCookieName];
    const token = csrfToken(request, csrfCookie, options.config.jwtSecret);
    if (csrfCookie !== token) setCookie(reply, csrfCookieName, token, { path: options.config.secureCookies ? "/" : "/assign", secure: options.config.secureCookies, maxAge: 30 * 86_400 });
  });
  app.addHook("preHandler", async (request, reply) => {
    if (!request.routeOptions.url?.startsWith("/assign") || ["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const cookie = parseCookies(request.headers.cookie)[csrfCookieName];
    const form = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
    const submitted = request.headers["x-csrf-token"] || form.csrf;
    if (!validCsrf(request, cookie, submitted)) return reply.code(403).send("Invalid CSRF token.");
  });
  for (const asset of ["theme", "page", "live", "board"]) {
    const javascript = await readFile(new URL(`./assets/${asset}.js`, import.meta.url), "utf8");
    app.get(`/assign/assets/${asset}.js`, async (_request, reply) =>
      reply.type("text/javascript; charset=utf-8").send(javascript));
  }
  registerAuth(app, ctx);
  registerWorkflow(app, ctx);
  registerSse(app, ctx);
  void purgeOld(ctx).catch(error => app.log.error(error, "Task assignment purge failed"));
  const timer = setInterval(() => { void purgeOld(ctx).catch(error => app.log.error(error, "Task assignment purge failed")); }, 86_400_000);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
};
