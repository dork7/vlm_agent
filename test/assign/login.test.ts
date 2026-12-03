import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { assignRoutes } from "../../src/assign/index.ts";
import type { Mail } from "../../src/assign/mailer.ts";
import { loadAssignConfig } from "../../src/assign/config.ts";
import { PAGE_SIZE } from "../../src/assign/pagination.ts";
import { openAssignStore } from "../../src/assign/store.ts";

describe("Task assignment login", () => {
  let mongo: MongoMemoryServer;
  let client: MongoClient;
  let db: Db;
  let app: ReturnType<typeof Fastify>;
  let now: Date;
  const mail: Mail[] = [];
  const secret = "x".repeat(32);
  const config = loadAssignConfig({ PUBLIC_URL: "http://127.0.0.1", ASSIGN_JWT_SECRET: secret })!;
  const pilotConfig = loadAssignConfig({
    NODE_ENV: "production",
    PUBLIC_URL: "https://assign.test",
    ASSIGN_JWT_SECRET: secret,
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "test@assign.test",
    ASSIGN_ALLOWED_EMAILS: " ALLOWED@Example.com ",
  })!;
  async function startApp(appConfig = config) {
    app = Fastify({ logger: false });
    await app.register(assignRoutes, { db, config: appConfig, mailer: { send: async (m: Mail) => { mail.push(m); } }, now: () => now });
    await app.ready();
  }
  beforeAll(async () => { mongo = await MongoMemoryServer.create(); client = await MongoClient.connect(mongo.getUri()); });
  beforeEach(async () => {
    now = new Date("2026-11-12T09:00:00Z"); mail.length = 0;
    db = client.db(`assign_${crypto.randomUUID()}`);
    await startApp();
  });
  afterEach(async () => { await app.close(); });
  afterAll(async () => { await client?.close(); await mongo?.stop(); });
  const post = async (url: string, form: Record<string, string>, cookie = "") => {
    const initial = await app.inject({ method: "GET", url: "/assign/login" });
    const csrf = [initial.headers["set-cookie"] ?? []].flat()
      .find(value => value.startsWith("ta_csrf=") || value.startsWith("__Host-ta-csrf="))!.split(";")[0]!;
    const token = csrf.slice(csrf.indexOf("=") + 1);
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
  describe("hosted pilot", () => {
    const tokenFrom = (message: Mail) => new URL(message.text.replace(/^Log in: /, "")).searchParams.get("token")!;

    it("admits allowlisted signups and existing Owners while keeping login responses uniform", async () => {
      await post("/assign/login", { email: "denied@example.com" });
      const oldToken = tokenFrom(mail[0]!);
      mail.length = 0;
      await app.close();
      await startApp(pilotConfig);
      const store = await openAssignStore(db);
      await store.owners.insertOne({ email: "existing@example.com", createdAt: now, lastSeenEventId: 0 });

      const allowed = await post("/assign/login", { email: "Allowed@Example.com" });
      const denied = await post("/assign/login", { email: "denied@example.com" });
      const existing = await post("/assign/login", { email: "existing@example.com" });
      expect(allowed.statusCode).toBe(200);
      expect(denied.statusCode).toBe(allowed.statusCode);
      expect(denied.body).toBe(allowed.body);
      expect(existing.body).toBe(allowed.body);
      expect(mail.map(m => m.to)).toEqual(["allowed@example.com", "existing@example.com"]);

      expect((await post("/assign/auth", { token: oldToken })).statusCode).toBe(400);
      expect((await post("/assign/auth", { token: tokenFrom(mail[0]!) })).statusCode).toBe(303);
      expect((await post("/assign/auth", { token: tokenFrom(mail[1]!) })).statusCode).toBe(303);
      expect(await store.owners.findOne({ email: "allowed@example.com" })).toBeTruthy();
      expect(await store.owners.findOne({ email: "denied@example.com" })).toBeNull();
      expect(await store.owners.countDocuments()).toBe(2);
    });

    it("lets an Owner create Tasks, Lists and People beyond a single page", async () => {
      await app.close();
      await startApp(pilotConfig);
      await post("/assign/login", { email: "allowed@example.com" });
      const login = await post("/assign/auth", { token: tokenFrom(mail[0]!) });
      expect(login.statusCode).toBe(303);
      const cookie = [login.headers["set-cookie"] ?? []].flat().find(value => value.startsWith("ta_access="))!.split(";")[0]!;
      const store = await openAssignStore(db);
      const { _id: ownerId } = (await store.owners.findOne({ email: "allowed@example.com" }))!;

      for (let index = 0; index < PAGE_SIZE + 1; index++) {
        const title = `Pilot Task ${index}`;
        expect((await post("/assign/tasks", { title }, cookie)).statusCode).toBe(303);
        const task = (await store.tasks.findOne({ ownerId, kind: "template", title }))!;
        const list = { name: `Pilot List ${index}`, taskIds: task._id.toHexString(), person: `Pilot Person ${index}` };
        expect((await post("/assign/lists", list, cookie)).statusCode).toBe(303);
      }

      expect(await store.tasks.countDocuments({ ownerId, kind: "template" })).toBe(PAGE_SIZE + 1);
      expect(await store.lists.countDocuments({ ownerId })).toBe(PAGE_SIZE + 1);
      expect(await store.people.countDocuments({ ownerId })).toBe(PAGE_SIZE + 1);
    });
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
