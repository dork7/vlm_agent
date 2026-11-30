import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createOpenRouter } from "../src/llm/openrouter.ts";
import { buildServer } from "../src/server.ts";
import { hashPassword } from "../src/users.ts";
import { useMemoryMongo } from "./fakes/memory-mongo.ts";
import { toolCall, useFakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { unusedInventory } from "./fakes/unused.ts";

function basicAuth(username: string, password: string) {
  return { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
}

describe("realtime talking agent", () => {
  const database = useMemoryMongo();
  const openRouter = useFakeOpenRouter();
  let server: FastifyInstance;
  const heard: Buffer[] = [];

  beforeAll(async () => {
    server = buildServer({
      logger: false,
      inventory: { items: [], apiKey: "unused" },
      dashboard: { database: database(), defaultTimezone: "UTC" },
      realtime: {
        database: database(),
        llm: createOpenRouter({ baseUrl: openRouter.baseUrl, apiKey: "test", models: ["test/model"] }),
        inventory: unusedInventory,
        transcriber: {
          model: "fake",
          async transcribe(audio) {
            const dir = await mkdtemp(join(tmpdir(), "realtime-test-"));
            try {
              await audio.download(join(dir, "audio"));
              const recording = await readFile(join(dir, "audio"));
              heard.push(recording);
              if (recording.toString() === "synthetic note") return "A private note from Ana.";
            } finally {
              await rm(dir, { recursive: true, force: true });
            }
            throw new Error("could not transcribe");
          },
        },
        tts: { speak: async () => Buffer.from("fake spoken reply") },
        defaultTimezone: "UTC",
      },
    });
    await server.ready();
  });
  beforeEach(async () => {
    await database().users.insertOne({
      username: "ana",
      password: hashPassword("secret"),
      isAdmin: false,
      channelIdentities: [],
      createdAt: new Date(),
    });
  });
  afterAll(() => server.close());

  it("serves the Talk page inside the dashboard, linked from the nav", async () => {
    const page = await server.inject({ method: "GET", url: "/realtime", headers: basicAuth("ana", "secret") });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<a href="/realtime" aria-current="page">Talk</a>');
    expect(page.body).toContain('"/realtime/ws"');
  });

  it("sends the recorded audio to the agent when the client says it's done, and relays the agent's reply", async () => {
    const socket = await server.injectWS("/realtime/ws", { headers: basicAuth("ana", "secret") });
    const reply = new Promise<{ type: string; text: string }>((resolve) =>
      socket.once("message", (data) => resolve(JSON.parse(data.toString()))),
    );
    socket.send(Buffer.from("fake audio"));
    socket.send("end");

    expect(await reply).toEqual({ type: "error", text: "I didn't catch that. Could you say it again?" });
    expect(heard.at(-1)?.toString()).toBe("fake audio");
    socket.terminate();
  });

  it("rejects anonymous and cross-origin upgrades and saves a Talk note for the signed-in user", async () => {
    const headers = basicAuth("ana", "secret");
    await expect(server.injectWS("/realtime/ws")).rejects.toThrow("401");
    await expect(server.injectWS("/realtime/ws", { headers: { ...headers, origin: "https://other.example" } })).rejects.toThrow("403");
    openRouter.script("test/model", toolCall("save_note", { heading: "Ana’s voice note" }));
    const socket = await server.injectWS("/realtime/ws", { headers });
    try {
      const events: string[] = [];
      const done = new Promise<void>((resolve) => socket.on("message", (data, binary) => {
        if (binary) events.push("audio");
        else {
          const event = JSON.parse(data.toString());
          events.push(event.type);
          if (event.type === "turn_complete") resolve();
        }
      }));
      socket.send(Buffer.from("synthetic note"));
      socket.send("end");
      await done;
      expect(events).toEqual(["transcript", "response", "audio", "turn_complete"]);
      const page = await server.inject({ url: "/notes", headers });
      expect(page.body).toContain("Ana’s voice note");
      const other = await database().users.insertOne({
        username: "other", password: hashPassword("other"), isAdmin: false, channelIdentities: [], createdAt: new Date(),
      });
      expect(await database().notes.countDocuments({ ownerId: other.insertedId })).toBe(0);
      expect((await server.inject({ url: "/notes", headers: basicAuth("other", "other") })).body).not.toContain("Ana’s voice note");
    } finally {
      socket.terminate();
    }
  });
});
