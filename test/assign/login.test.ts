import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { assignRoutes } from "../../src/assign/index.ts";
import type { Mail } from "../../src/assign/mailer.ts";
import { loadAssignConfig } from "../../src/assign/config.ts";

describe("Task assignment login", () => {
  let mongo: MongoMemoryServer;
  let client: MongoClient;
  let app: ReturnType<typeof Fastify>;
  let now: Date;
  const mail: Mail[] = [];
  const config = loadAssignConfig({ PUBLIC_URL: "http://assign.test", RESEND_API_KEY: "re_fixture", MAIL_FROM: "test@assign.test", ASSIGN_JWT_SECRET: "x".repeat(32) })!;
  beforeAll(async () => { mongo = await MongoMemoryServer.create(); client = await MongoClient.connect(mongo.getUri()); });
  beforeEach(async () => {
    now = new Date("2026-11-12T09:00:00Z"); mail.length = 0;
    app = Fastify({ logger: false });
    await app.register(assignRoutes, { db: client.db(`assign_${crypto.randomUUID()}`), config, mailer: { send: async (m: Mail) => { mail.push(m); } }, now: () => now });
    await app.ready();
  });
  afterEach(async () => { await app.close(); });
  afterAll(async () => { await client?.close(); await mongo?.stop(); });
  const post = async (url: string, form: Record<string, string>, cookie = "") => {
    const initial = await app.inject({ method: "GET", url: "/assign/login" });
    const csrf = (initial.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_csrf="))!.split(";")[0]!;
    const token = csrf.slice("ta_csrf=".length);
    return app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${csrf}${cookie ? `; ${cookie}` : ""}` }, payload: new URLSearchParams({ ...form, csrf: token }).toString() });
  };
  it("keeps a preview GET harmless and accepts the token once", async () => {
    await post("/assign/login", { email: "Sara@Example.com" });
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe("sara@example.com");
    const link = mail[0]!.text.match(/http:\/\/\S+/)![0]!;
    const path = new URL(link).pathname + new URL(link).search;
    expect((await app.inject({ method: "GET", url: path })).body).toContain("Log in");
    expect((await app.inject({ method: "GET", url: path })).body).toContain("Log in");
    const token = new URL(link).searchParams.get("token")!;
    const login = await post("/assign/auth", { token });
    expect(login.statusCode).toBe(303);
    const access = (login.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_access="))!.split(";")[0]!;
    expect((await app.inject({ method: "GET", url: "/assign", headers: { cookie: access } })).statusCode).toBe(200);
    expect((await post("/assign/auth", { token })).statusCode).toBe(400);
  });
  it("expires links and gives the same response under rate limits", async () => {
    const first = await post("/assign/login", { email: "one@example.com" });
    for (let i = 0; i < 6; i++) expect((await post("/assign/login", { email: "one@example.com" })).body).toBe(first.body);
    expect(mail).toHaveLength(5);
    const token = new URL(mail[0]!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    now = new Date(now.getTime() + 900_001);
    expect((await post("/assign/auth", { token })).statusCode).toBe(400);
  });
  it("renews parallel requests and revokes a reused rotated token after grace", async () => {
    await post("/assign/login", { email: "owner@example.com" });
    const token = new URL(mail[0]!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    const login = await post("/assign/auth", { token });
    const cookies = (login.headers["set-cookie"] as string[]).map(x => x.split(";")[0]!).filter(x => x.startsWith("ta_access=") || x.startsWith("ta_refresh=")).join("; ");
    await post("/assign/login", { email: "owner@example.com" });
    const secondToken = new URL(mail.at(-1)!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    const secondLogin = await post("/assign/auth", { token: secondToken });
    const secondCookies = (secondLogin.headers["set-cookie"] as string[]).map(x => x.split(";")[0]!).filter(x => x.startsWith("ta_access=") || x.startsWith("ta_refresh=")).join("; ");
    now = new Date(now.getTime() + 901_000);
    const stream = await app.inject({ method: "GET", url: "/assign/events", headers: { cookie: cookies } });
    expect(stream.body).toContain("event: reauthenticate");
    expect([stream.headers["set-cookie"] || []].flat().some((cookie) => cookie.startsWith("ta_refresh="))).toBe(false);
    const [one, two] = await Promise.all([app.inject({ method: "GET", url: "/assign", headers: { cookie: cookies } }), app.inject({ method: "GET", url: "/assign", headers: { cookie: cookies } })]);
    expect(one.statusCode).toBe(200); expect(two.statusCode).toBe(200);
    const replacement = (one.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_refresh="))!.split(";")[0]!;
    expect((two.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_refresh="))?.split(";")[0]).toBe(replacement);
    now = new Date(now.getTime() + 31_000);
    expect((await app.inject({ method: "GET", url: "/assign", headers: { cookie: cookies } })).statusCode).toBe(302);
    expect((await app.inject({ method: "GET", url: "/assign", headers: { cookie: replacement } })).statusCode).toBe(302);
    expect((await app.inject({ method: "GET", url: "/assign", headers: { cookie: secondCookies } })).statusCode).toBe(200);
  });
  it("expires a continuously refreshed session at the absolute age limit", async () => {
    const startedAt = now.getTime();
    await post("/assign/login", { email: "absolute@example.com" });
    const token = new URL(mail.at(-1)!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    const login = await post("/assign/auth", { token });
    const refresh = (response: typeof login) => [response.headers["set-cookie"] ?? []].flat()
      .find((cookie) => cookie.startsWith("ta_refresh="))?.split(";")[0];
    let cookie = refresh(login);
    for (const day of [25, 50, 75, 89]) {
      now = new Date(startedAt + day * 86_400_000);
      const page = await app.inject({ url: "/assign", headers: { cookie } });
      expect(page.statusCode).toBe(200);
      cookie = refresh(page);
      expect(cookie).toBeDefined();
    }
    now = new Date(startedAt + 90 * 86_400_000);
    expect((await app.inject({ url: "/assign", headers: { cookie } })).statusCode).toBe(302);
  });

  it("rejects a matching but unsigned CSRF cookie and submitted token", async () => {
    const forged = "a".repeat(32) + "." + "b".repeat(43);
    const result = await app.inject({
      method: "POST", url: "/assign/login",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: `ta_csrf=${forged}` },
      payload: new URLSearchParams({ email: "csrf@example.com", csrf: forged }).toString(),
    });
    expect(result.statusCode).toBe(403);
    expect(mail).toHaveLength(0);
  });

  it("requires fresh email verification before setting a first password", async () => {
    await post("/assign/login", { email: "stale-magic@example.com" });
    const token = new URL(mail.at(-1)!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    const login = await post("/assign/auth", { token });
    const cookies = [login.headers["set-cookie"] ?? []].flat().map((header) => header.split(";")[0]!)
      .filter((cookie) => cookie.startsWith("ta_access=") || cookie.startsWith("ta_refresh=")).join("; ");
    now = new Date(now.getTime() + 11 * 60_000);
    const result = await post("/assign/password-offer", { password: "long-password" }, cookies);
    expect(result.statusCode).toBe(403);
    expect(mail).toHaveLength(1);
  });

  it("accepts only the newest unused email link", async () => {
    const latest = async () => {
      await post("/assign/login", { email: "newest@example.com" });
      const link = mail.at(-1)!.text.match(/http:\/\/\S+/)![0]!;
      return new URL(link).searchParams.get("token")!;
    };
    const old = await latest();
    const current = await latest();
    expect((await post("/assign/auth", { token: old })).statusCode).toBe(400);
    expect((await post("/assign/auth", { token: current })).statusCode).toBe(303);
  });
  it("offers a password, rate-limits guesses, and signs out everywhere", async () => {
    await post("/assign/login", { email: "owner@example.com" });
    const token = new URL(mail[0]!.text.match(/http:\/\/\S+/)![0]!).searchParams.get("token")!;
    const login = await post("/assign/auth", { token });
    const cookies = (login.headers["set-cookie"] as string[]).map(x => x.split(";")[0]!).filter(x => x.startsWith("ta_access=") || x.startsWith("ta_refresh=")).join("; ");
    expect(login.headers.location).toBe("/assign/password-offer");
    expect((await post("/assign/password-offer", { password: "short" }, cookies)).statusCode).toBe(400);
    expect((await post("/assign/password-offer", { password: "short" }, cookies)).body).toContain("at least 10 characters");
    expect((await post("/assign/password-offer", { password: "typed-then-skipped", skip: "1" }, cookies)).statusCode).toBe(303);
    expect((await post("/assign/password-login", { email: "owner@example.com", password: "typed-then-skipped" })).statusCode).toBe(400);
    expect((await post("/assign/password-offer", { password: "long-password" }, cookies)).statusCode).toBe(303);
    for (let i = 0; i < 4; i++) expect((await post("/assign/password-login", { email: "owner@example.com", password: "wrong" })).statusCode).toBe(400);
    expect((await post("/assign/password-login", { email: "owner@example.com", password: "wrong" })).statusCode).toBe(429);
    expect((await post("/assign/logout-all", {}, cookies)).statusCode).toBe(303);
    expect((await app.inject({ method: "GET", url: "/assign", headers: { cookie: cookies } })).statusCode).toBe(302);
  });
  it("shows login problems as pages with a way forward", async () => {
    const badEmail = await post("/assign/login", { email: "not-an-email" });
    expect(badEmail.statusCode).toBe(400);
    expect(badEmail.headers["content-type"]).toContain("text/html");
    expect(badEmail.body).toContain('role="alert"');
    expect(badEmail.body).toContain('value="not-an-email"');
    const expired = await post("/assign/auth", { token: "nope" });
    expect(expired.statusCode).toBe(400);
    expect(expired.body).toContain('href="/assign/login"');
    expect((await app.inject("/assign/login")).body).toMatch(/<label for="login-email">/);
  });
  it("keeps allowlist responses uniform and emails only allowed addresses", async () => {
    const sent: Mail[] = [];
    const restricted = Fastify({ logger: false });
    await restricted.register(assignRoutes, { db: client.db(`allow_${crypto.randomUUID()}`), config: { ...config, signupMode: "allowlist", allowedEmails: ["allowed@example.com"] }, mailer: { send: async (message: Mail) => { sent.push(message); } } });
    await restricted.ready();
    const csrfReply = await restricted.inject("/assign/login");
    const csrf = (csrfReply.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_csrf="))!.split(";")[0]!;
    const request = (email: string) => restricted.inject({ method: "POST", url: "/assign/login", headers: { cookie: csrf, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ email, csrf: csrf.slice(8) }).toString() });
    const allowed = await request("allowed@example.com"), denied = await request("denied@example.com");
    expect(allowed.statusCode).toBe(denied.statusCode);
    expect(allowed.body).toBe(denied.body);
    expect(sent.map(x => x.to)).toEqual(["allowed@example.com"]);
    await restricted.close();
  });
  it("offers system and manual appearance controls on auth and link pages", async () => {
    const login = await app.inject("/assign/login");
    const unavailable = await app.inject("/l/AbCd123456");
    for (const response of [login, unavailable]) {
      expect(response.body).toContain("prefers-color-scheme: light");
      expect(response.body).toContain('/assign/assets/theme.js');
      expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
      expect(response.body).toContain("--surface-1");
    }
    expect(unavailable.headers["x-robots-tag"]).toBe("noindex");
  });
  it("opens the local workspace without a login when explicitly enabled", async () => {
    const local = Fastify({ logger: false });
    const localConfig = loadAssignConfig({ ASSIGN_NO_LOGIN: "true", PORT: "4000" })!;
    await local.register(assignRoutes, { db: client.db(`local_${crypto.randomUUID()}`), config: localConfig, mailer: { send: async () => {} } });
    await local.ready();
    try {
      const host = { host: "127.0.0.1:4000" };
      expect((await local.inject({ url: "/assign", headers: { host: "elsewhere.example" } })).statusCode).toBe(403);
      const board = await local.inject({ url: "/assign", headers: host });
      expect(board.statusCode).toBe(200);
      expect(board.body).toContain("Board");
      expect(board.body).not.toContain('href="/assign/settings"');
      expect((await local.inject({ url: "/assign/login", headers: host })).headers.location).toBe("/assign");
      const cookie = (board.headers["set-cookie"] as string[]).find(x => x.startsWith("ta_csrf="))!.split(";")[0]!;
      const csrf = cookie.slice("ta_csrf=".length);
      const created = await local.inject({ method: "POST", url: "/assign/tasks", headers: { ...host, cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ title: "No login needed", csrf }).toString() });
      expect(created.statusCode).toBe(303);
      expect((await local.inject({ url: "/assign/tasks", headers: host })).body).toContain("No login needed");
    } finally { await local.close(); }
  });

});
