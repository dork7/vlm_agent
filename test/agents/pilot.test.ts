import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEngine } from "../../src/agents/engine.ts";
import { loadPilot, preparePilot } from "../../src/agents/pilot.ts";
import { connectDatabase, type Database } from "../../src/db.ts";
import { buildServer } from "../../src/server.ts";
import { hashPassword } from "../../src/users.ts";
import { createAgentsStore, fixtureBot, fixtureDataset } from "./helpers.ts";

const alice = { _id: new ObjectId(), username: "alice", password: "synthetic-alice-password" };
const bob = { _id: new ObjectId(), username: "bob", password: "synthetic-bob-password" };
const auth = ({ username, password }: typeof alice) => ({
  authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
});

const pilotEnv = (id: string, root: string, { _id }: typeof alice) => ({
  AGENTS_PILOT_ID: id,
  AGENTS_PILOT_DATASET_ROOT: root,
  AGENTS_PILOT_OPERATOR_IDS: String(_id),
});

it("rejects partial pilot configuration and mismatched database names", () => {
  const env = pilotEnv("alpha", "/pilot", alice);
  expect(loadPilot({})).toBeUndefined();
  expect(() => loadPilot({ ...env, AGENTS_PILOT_OPERATOR_IDS: "" })).toThrow("ObjectIds");
  expect(() => loadPilot({ ...env, AGENTS_PILOT_ID: "nested/alpha" })).toThrow("AGENTS_PILOT_ID");
  expect(() => loadPilot({ ...env, AGENTS_PILOT_DATASET_ROOT: "./pilot" })).toThrow("absolute path");
  expect(() => loadPilot({ ...env, MONGODB_DB: "voice_notes_bot" })).toThrow("vlm_pilot_alpha");
});

describe("Agents pilot scope over HTTP", () => {
  let mongo: MongoMemoryReplSet;
  let root: string;
  const databases: Database[] = [];
  const servers: FastifyInstance[] = [];

  async function startPilot(id: string, operator: typeof alice, other: typeof alice) {
    const pilot = loadPilot(pilotEnv(id, root, operator))!;
    const database = await connectDatabase(mongo.getUri(), pilot.databaseName);
    databases.push(database);
    // Both identities are valid administrators. Only the allowlist confers access to this pilot.
    await database.users.insertMany([operator, other].map((user) => ({
      ...user, password: hashPassword(user.password), isAdmin: true, channelIdentities: [], createdAt: new Date(),
    })));
    await preparePilot(pilot, database);
    const store = createAgentsStore(database.db);
    const filename = `${id}-listings.csv`;
    const dataset = await fixtureDataset(store, pilot.datasetDir, filename);
    const bot = await fixtureBot(store, dataset._id);
    await store.bots.updateOne({ _id: bot._id }, { $set: { name: `${id} bot` } });
    await store.messages.insertOne({
      botId: bot._id, channel: "telegram", chatId: id, role: "customer", text: `${id} log`,
      listingIds: [], createdAt: new Date(),
    });
    const { insertedId: appointmentId } = await store.appointments.insertOne({
      botId: bot._id, listingId: new ObjectId(), listingSummary: `${id} viewing`,
      customer: { channel: "telegram", chatId: id, name: null },
      scheduledFor: new Date("2030-01-01T00:00:00Z"), state: "confirmed", agentNotifiedAt: null,
      locationPromptMessageId: null, createdAt: new Date(), decidedAt: null, locationSharedAt: null,
      delivery: { location: { status: "sending", attempts: 1, lastAttemptAt: new Date(0), deliveredAt: null, error: null } },
    });
    await mkdir(join(pilot.datasetDir, "images"));
    await writeFile(join(pilot.datasetDir, "images", `${id}.png`), `${id} image`);
    const engine = createEngine({ store, defaultTimezone: "UTC", llm: async () => ({ text: "test", toolCalls: [] }) });
    const options = {
      logger: false, pilot, inventory: { items: [], apiKey: "unused" },
      dashboard: { database, defaultTimezone: "UTC" },
      agents: { database, store, engine, datasetDir: pilot.datasetDir, defaultTimezone: "UTC" },
    };
    const server = buildServer(options);
    servers.push(server);
    await server.ready();
    return { server, pilot, store, database, filename, dataset, bot, appointmentId, options };
  }

  let alpha: Awaited<ReturnType<typeof startPilot>>;
  let beta: Awaited<ReturnType<typeof startPilot>>;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "agents-pilot-")));
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    alpha = await startPilot("alpha", alice, bob);
    beta = await startPilot("beta", bob, alice);
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await Promise.all(databases.map((database) => database.close()));
    await mongo?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const botUrl = (pilot: typeof alpha) => `/agents/bots/${pilot.bot._id}`;
  const datasetUrl = (pilot: typeof alpha) => `/agents/datasets/${pilot.dataset._id}`;
  const reconcileUrl = (pilot: typeof alpha) => `${botUrl(pilot)}/appointments/${pilot.appointmentId}/reconcile`;
  const post = (server: FastifyInstance, url: string, body: Record<string, string>, credentials = {}) => server.inject({
    method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", ...credentials },
    payload: new URLSearchParams(body).toString(),
  });

  it("challenges anonymous requests and refuses valid administrators outside the allowlist", async () => {
    const urls = [
      "/agents", botUrl(alpha), datasetUrl(alpha), `${botUrl(alpha)}/logs`,
      `${botUrl(alpha)}/appointments`, "/agents/files/images/alpha.png", "/properties", "/appointments", "/tasks",
    ];
    for (const url of urls) {
      const anonymous = await alpha.server.inject({ url });
      expect(anonymous.statusCode, url).toBe(401);
      expect(anonymous.headers["www-authenticate"]).toContain("Basic");
      expect((await alpha.server.inject({ url, headers: auth(bob) })).statusCode, url).toBe(403);
    }
    expect((await alpha.server.inject({ url: "/agents", headers: auth({ ...alice, password: "wrong" }) })).statusCode).toBe(401);
    expect((await alpha.server.inject({ url: "/users", headers: auth(alice) })).statusCode).toBe(404);
    const body = { name: "Denied edit", guide: "Denied guide" };
    expect((await post(alpha.server, botUrl(alpha), body)).statusCode).toBe(401);
    expect((await post(alpha.server, botUrl(alpha), body, auth(bob))).statusCode).toBe(403);
    expect((await post(alpha.server, `/appointments/${alpha.appointmentId}/status`, { state: "declined" }, auth(bob))).statusCode).toBe(403);
    expect((await alpha.store.bots.findOne({ _id: alpha.bot._id }))?.name).toBe("alpha bot");
  });

  it("restricts bot edits, Dataset access and direct log and Appointment URLs to each pilot", async () => {
    for (const [local, foreign, operator, label] of [
      [alpha, beta, alice, "alpha"], [beta, alpha, bob, "beta"],
    ] as const) {
      const headers = auth(operator);
      const read = (url: string) => local.server.inject({ url, headers });
      const index = await read("/agents");
      expect(index.statusCode).toBe(200);
      expect(index.body).toContain(`${label} bot`);
      expect(index.body).not.toContain(foreign.filename);
      expect((await read(`${botUrl(local)}/logs`)).body).toContain(`${label} log`);
      expect((await read(`${botUrl(local)}/appointments`)).body).toContain(`${label} viewing`);
      const dataset = await read(datasetUrl(local));
      expect(dataset.statusCode).toBe(200);
      expect(dataset.body).toContain(local.filename);
      const image = await read(`/agents/files/images/${label}.png`);
      expect(image.statusCode).toBe(200);
      expect(image.headers["cache-control"]).toBe("private, no-store");
      expect(image.body).toBe(`${label} image`);
      for (const url of [botUrl(foreign), datasetUrl(foreign), `${botUrl(foreign)}/logs`, `${botUrl(foreign)}/appointments`]) {
        expect((await read(url)).statusCode, url).toBe(404);
      }
      const edit = { name: `${label} revised bot`, datasetId: String(local.dataset._id) };
      expect((await post(local.server, botUrl(foreign), edit, headers)).statusCode).toBe(404);
      expect((await post(local.server, `${datasetUrl(foreign)}/delete`, {}, headers)).statusCode).toBe(404);
      expect((await post(local.server, botUrl(local), { ...edit, datasetId: String(foreign.dataset._id) }, headers)).statusCode).toBe(400);
      expect((await post(local.server, botUrl(local), edit, headers)).statusCode).toBe(303);
      expect((await local.store.bots.findOne({ _id: local.bot._id }))?.name).toBe(edit.name);
      const decision = { recipient: "location", outcome: "sent", attempt: "1" };
      expect((await post(local.server, reconcileUrl(foreign), decision, headers)).statusCode).toBe(404);
      expect((await post(local.server, `${botUrl(local)}/appointments/${foreign.appointmentId}/reconcile`, decision, headers)).headers.location).toContain("delivery=unavailable");
    }
    const decision = { recipient: "location", outcome: "sent", attempt: "1" };
    expect((await post(alpha.server, reconcileUrl(alpha), decision, auth(bob))).statusCode).toBe(403);
    expect((await alpha.store.appointments.findOne({ _id: alpha.appointmentId }))?.delivery?.location?.status).toBe("sending");
    expect((await beta.store.appointments.findOne({ _id: beta.appointmentId }))?.delivery?.location?.status).toBe("sending");
    expect((await post(alpha.server, reconcileUrl(alpha), decision, auth(alice))).headers.location).toContain("delivery=reconciled");
    expect((await alpha.store.appointments.findOne({ _id: alpha.appointmentId }))?.delivery?.location?.status).toBe("sent");
  });

  it("keeps Dataset reads and uploads inside the pilot directory", async () => {
    const outside = join(beta.pilot.datasetDir, beta.filename);
    const original = await readFile(outside, "utf8");
    await symlink(outside, join(alpha.pilot.datasetDir, "linked.csv"));
    await symlink(join(beta.pilot.datasetDir, "images", "beta.png"), join(alpha.pilot.datasetDir, "images", "linked.png"));
    const headers = auth(alice);
    const form = await alpha.server.inject({ url: "/agents/datasets/new", headers });
    expect(form.statusCode).toBe(200);
    expect(form.body).toContain(alpha.filename);
    expect(form.body).not.toContain(beta.filename);
    expect(form.body).not.toContain("linked.csv");
    expect((await alpha.server.inject({ url: "/agents/files/images/beta.png", headers })).statusCode).toBe(404);
    expect((await alpha.server.inject({ url: "/agents/files/images/linked.png", headers })).statusCode).toBe(404);
    expect((await post(alpha.server, "/agents/datasets", { existing: "linked.csv" }, headers)).statusCode).toBe(400);
    expect((await post(alpha.server, "/agents/datasets", { filename: "linked.csv", content: "area,type\nFake,Studio" }, headers)).statusCode).toBe(400);
    expect(await readFile(outside, "utf8")).toBe(original);
  });

  it("fails startup with unprovisioned operators or mismatched storage", async () => {
    const unknown = loadPilot(pilotEnv("alpha", root, { ...alice, _id: new ObjectId() }))!;
    await expect(preparePilot(unknown, alpha.database)).rejects.toThrow("Provision every");
    await expect(preparePilot(alpha.pilot, beta.database)).rejects.toThrow("configured pilot database");
    expect(() => buildServer({ ...alpha.options, agents: beta.options.agents })).toThrow("configured pilot database");
  });
});
