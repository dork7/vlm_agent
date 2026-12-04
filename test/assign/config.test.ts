import { describe, expect, it, vi } from "vitest";
import { buildServer } from "../../src/server.ts";
import { AssignConfigError, loadAssignConfig } from "../../src/assign/config.ts";
import { consoleMailer, resendMailer } from "../../src/assign/mailer.ts";
import { createRateLimiter } from "../../src/assign/rate-limit.ts";
import { useMemoryMongo } from "../fakes/memory-mongo.ts";

describe("Task assignment configuration and mail delivery", () => {
  it("leaves the module off without both settings", async () => {
    expect(loadAssignConfig({})).toBeNull();
    expect(loadAssignConfig({ PUBLIC_URL: "https://tasks.example" })).toBeNull();
    const server = buildServer({ logger: false, inventory: { items: [], apiKey: "test" } });
    expect((await server.inject("/assign")).statusCode).toBe(404);
    await server.close();
  });
  it("validates the secret, sign-up mode, sender and origin", () => {
    const env = { PUBLIC_URL: "https://tasks.example/", ASSIGN_JWT_SECRET: "x".repeat(32), RESEND_API_KEY: "re_test", MAIL_FROM: "login@example.com" };
    expect(loadAssignConfig(env)?.secureCookies).toBe(true);
    expect(() => loadAssignConfig({ ...env, ASSIGN_JWT_SECRET: "short" })).toThrow(AssignConfigError);
    expect(() => loadAssignConfig({ ...env, SIGNUP_MODE: "closed" })).toThrow(AssignConfigError);
    expect(() => loadAssignConfig({ ...env, MAIL_FROM: "" })).toThrow(/MAIL_FROM/);
    expect(() => loadAssignConfig({ ...env, RESEND_API_KEY: "" })).toThrow(/non-loopback/);
    expect(() => loadAssignConfig({ ...env, PUBLIC_URL: "javascript:bad" })).toThrow(AssignConfigError);
  });
  it("limits the no-login mode to loopback", () => {
    expect(loadAssignConfig({ ASSIGN_NO_LOGIN: "true", PORT: "4000" })?.publicUrl).toBe("http://127.0.0.1:4000");
    expect(() => loadAssignConfig({ ASSIGN_NO_LOGIN: "true", PUBLIC_URL: "https://tasks.example" })).toThrow(/local-only/);
    expect(() => loadAssignConfig({ ASSIGN_NO_LOGIN: "true", HOST: "0.0.0.0" })).toThrow(/local-only/);
    expect(() => loadAssignConfig({ ASSIGN_NO_LOGIN: "true", NODE_ENV: "production" })).toThrow(/local-only/);
  });
  it("defaults production and hosted deployments to allowlisted signup", () => {
    const local = { PUBLIC_URL: "http://127.0.0.1", ASSIGN_JWT_SECRET: "x".repeat(32) };
    const production = { ...local, NODE_ENV: "production" };
    const hosted = { ...local, PUBLIC_URL: "https://tasks.example", RESEND_API_KEY: "re_test", MAIL_FROM: "login@example.com" };
    const exposed = { ...local, HOST: "0.0.0.0" };
    for (const env of [production, hosted, exposed]) {
      expect(loadAssignConfig(env)).toMatchObject({ signupMode: "allowlist", allowedEmails: [] });
      expect(loadAssignConfig({ ...env, SIGNUP_MODE: " " })?.signupMode).toBe("allowlist");
      expect(() => loadAssignConfig({ ...env, SIGNUP_MODE: "open" })).toThrow(/requires local development/);
    }
    expect(loadAssignConfig(local)?.signupMode).toBe("open");
    expect(loadAssignConfig({ ...local, HOST: "" })?.signupMode).toBe("open");
    expect(loadAssignConfig({ ...local, SIGNUP_MODE: "open" })?.signupMode).toBe("open");
    expect(loadAssignConfig({ ...local, SIGNUP_MODE: "allowlist" })?.signupMode).toBe("allowlist");
  });
  it("validates explicit trusted proxy hops or CIDR ranges and bounds rate-limit memory", () => {
    const env = { PUBLIC_URL: "http://127.0.0.1", ASSIGN_JWT_SECRET: "x".repeat(32) };
    expect(loadAssignConfig({ ...env, ASSIGN_TRUST_PROXY: "2" })?.trustProxy).toBe(2);
    expect(loadAssignConfig({ ...env, ASSIGN_TRUST_PROXY: "192.0.2.4, 2001:db8::/32" })?.trustProxy).toEqual(["192.0.2.4", "2001:db8::/32"]);
    expect(() => loadAssignConfig({ ...env, ASSIGN_TRUST_PROXY: "true" })).toThrow(/ASSIGN_TRUST_PROXY/);
    let time = new Date(0);
    const limiter = createRateLimiter(() => time, 2);
    expect(limiter.allow("first", 1, 100)).toBe(true);
    expect(limiter.allow("first", 1, 100)).toBe(false);
    expect(limiter.allow("second", 1, 100)).toBe(true);
    expect(limiter.allow("third", 1, 100)).toBe(false);
    time = new Date(60_000);
    expect(limiter.allow("third", 1, 100)).toBe(true);
  });
  it("passes the link to Resend and prints it in console mode", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const message = { to: "owner@example.com", subject: "Log in", text: "http://tasks.example/assign/auth?token=secret" };
    await resendMailer("re_test", "Task App <login@example.com>").send(message);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect((options?.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    expect(String(options?.body)).toContain(message.text);
    expect(String(options?.body)).toContain("Task App <login@example.com>");
    fetchMock.mockRestore();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await consoleMailer().send(message);
    expect(log).toHaveBeenCalledWith(message.text);
    log.mockRestore();
  });
});

describe("Assignment proxy trust at the server boundary", () => {
  const database = useMemoryMongo();

  it("separates clients behind one hop and ignores earlier forwarded addresses", async () => {
    const config = loadAssignConfig({
      PUBLIC_URL: "http://127.0.0.1", ASSIGN_JWT_SECRET: "x".repeat(32), ASSIGN_TRUST_PROXY: "1",
    })!;
    const server = buildServer({
      logger: false, inventory: { items: [], apiKey: "test" },
      assign: { db: database().db, config, mailer: { send: async () => {} }, now: () => new Date(0) },
    });
    const request = (client: string, untrusted: string) => server.inject({
      url: "/l/AbCd123456", remoteAddress: "192.0.2.10",
      headers: { "x-forwarded-for": `${untrusted}, ${client}` },
    });
    try {
      for (let index = 1; index <= 60; index++) {
        expect((await request("198.51.100.10", `203.0.113.${index}`)).statusCode).toBe(200);
      }
      expect((await request("198.51.100.10", "203.0.113.61")).statusCode).toBe(429);
      expect((await request("198.51.100.11", "203.0.113.61")).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});
