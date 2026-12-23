import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFile, readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { MongoServerError, ObjectId } from "mongodb";
import { fixtureBot, fixtureDataset, fixtureDir, mapping, provideFixturePhoto } from "./agents/helpers.ts";
import { datasetRevision, importDataset, parseDatasetText, searchListings } from "../src/agents/dataset.ts";
import { createAgents } from "../src/agents/index.ts";
import { createAgentsStore, ensureAgentsIndexes } from "../src/agents/types.ts";
import { buildServer } from "../src/server.ts";
import { hashPassword } from "../src/users.ts";
import { useMemoryMongo } from "./fakes/memory-mongo.ts";
import { loadPropertyVoiceApi, loadPropertyVoiceWorker, PROPERTY_VOICE_PATH } from "../src/properties/voice-config.ts";

const runtime = vi.hoisted(() => ({
  say: vi.fn(), start: vi.fn(), on: vi.fn(), session: vi.fn(), agent: vi.fn(),
}));
vi.mock("@livekit/agents", () => ({
  defineAgent: (definition: unknown) => definition,
  llm: { tool: (definition: unknown) => definition },
  voice: {
    Agent: class { constructor(options: unknown) { runtime.agent(options); } },
    AgentSession: class {
      constructor(options: unknown) { runtime.session(options); }
      say = runtime.say;
      start = runtime.start;
      on = runtime.on;
    },
    AgentSessionEventTypes: { Error: "error", Close: "close" },
  },
}));
vi.mock("@livekit/agents-plugin-openai", () => ({ LLM: class {} }));
vi.mock("@livekit/agents-plugin-silero", () => ({ VAD: { load: async () => "mock VAD" } }));
vi.mock("@livekit/rtc-node", () => ({ ParticipantKind: { SIP: 3 } }));
vi.mock("../src/voice/local-tts.ts", () => ({ LocalTts: class {} }));
vi.mock("../src/voice/whisper-stt.ts", () => ({ WhisperStt: class {} }));
import voiceAgent from "../src/voice/agent.ts";

const secret = "synthetic_shared_secret_for_test_cases";
const botId = new ObjectId();
const now = () => new Date("2026-12-31T12:00:00Z");
const room = "property-viewing-synthetic-call";
const auth = (user: string) => ({ authorization: `Basic ${Buffer.from(`${user}:fixture-pass`).toString("base64")}` });
const operator = auth("operator");
const worker = { authorization: `Bearer ${secret}` };
const followUp = "I couldn't verify a current match. A Property Agent can check availability for you.";

describe("property workspace on standalone MongoDB", () => {
  const db = useMemoryMongo();

  it("creates, edits, archives and restores Listings after the driver wraps the transaction rejection", async () => {
    const store = createAgentsStore(db().db);
    const dataset = {
      _id: new ObjectId(), name: "Legacy", sourceFile: "legacy.csv", mapping,
      fields: Object.values(mapping), rowCount: 0, importedAt: now(), missingImages: [],
    };
    await store.datasets.insertOne(dataset);
    await db().users.insertOne({ username: "operator", password: hashPassword("fixture-pass"),
      isAdmin: true, timezone: "Asia/Dubai", channelIdentities: [], createdAt: now() });

    const rejectedWrite = db().db.client.withSession((session) => session.withTransaction(() =>
      store.datasets.updateOne({ _id: dataset._id }, { $set: { workspaceWriteId: new ObjectId() } }, { session }),
    ));
    await expect(rejectedWrite).rejects.toSatisfy((error: unknown) =>
      error instanceof MongoServerError && error.code === undefined && error.codeName === undefined &&
      error.originalError instanceof MongoServerError,
    );
    await expect(rejectedWrite).rejects.toMatchObject({
      message: "This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.",
      originalError: expect.objectContaining({
        code: 20,
        codeName: "IllegalOperation",
        message: "Transaction numbers are only allowed on a replica set member or mongos",
      }),
    });

    const app = buildServer({ logger: false, inventory: { items: [], apiKey: "test" },
      dashboard: { database: db(), defaultTimezone: "UTC", now } });
    const post = (url: string, fields: Record<string, string>) => app.inject({
      method: "POST", url, headers: { ...operator, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(fields).toString(),
    });
    const fields = { dataset: String(dataset._id), revision: datasetRevision(dataset),
      field0: "New Marina", field1: "studio", field2: "4800", field3: "", field4: "monthly" };
    try {
      expect((await post("/properties/new", fields)).statusCode).toBe(303);
      const [listing] = await searchListings(store, dataset._id, {});
      expect(listing).toMatchObject({ location: "New Marina", price: 4800 });
      expect((await post(`/properties/${listing!.id}`, { ...fields, field2: "5200" })).statusCode).toBe(303);
      expect((await post(`/properties/${listing!.id}/visibility`, { action: "archive" })).statusCode).toBe(303);
      expect(await searchListings(store, dataset._id, {})).toEqual([]);
      expect((await post(`/properties/${listing!.id}/visibility`, { action: "restore" })).statusCode).toBe(303);
      expect(await searchListings(store, dataset._id, {})).toMatchObject([{ id: listing!.id, price: 5200 }]);
    } finally {
      await app.close();
    }
  });
});

describe("property workspace and voice handoff", () => {
  const db = useMemoryMongo({ replicaSet: true });
  let store: ReturnType<typeof createAgentsStore>;
  let app: FastifyInstance;
  let fixtures: Awaited<ReturnType<typeof fixtureDir>>;
  const post = (url: string, fields: Record<string, string>, headers = operator) => app.inject({
    method: "POST", url, headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(fields).toString(),
  });

  beforeAll(async () => {
    store = createAgentsStore(db().db);
    await ensureAgentsIndexes(store);
    fixtures = await fixtureDir();
    app = buildServer({
      logger: false, inventory: { items: [], apiKey: "test" },
      dashboard: { database: db(), defaultTimezone: "UTC", now, voice: { url: "ws://localhost:7880", apiKey: "fixture", apiSecret: "fixture" } },
      agents: {
        database: db(), store, datasetDir: fixtures.dir, defaultTimezone: "Asia/Dubai", now,
        engine: { handleMessage: async () => ({ text: "", listings: [] }), resetChat: async () => {} },
      },
      propertyVoice: { config: { botId: botId.toHexString(), secret }, store, defaultTimezone: "Asia/Dubai", now },
    });
    await app.ready();
  });
  beforeEach(async () => {
    for (const username of ["operator", "other"]) {
      await db().users.insertOne({
        username, password: hashPassword("fixture-pass"), isAdmin: username === "operator",
        timezone: "Asia/Dubai", channelIdentities: [], createdAt: now(),
      });
    }
  });
  afterAll(async () => {
    await app?.close();
    await fixtures?.cleanup();
  });

  it("requires operator login, blocks cross-origin changes and shows empty and invalid states", async () => {
    expect((await app.inject("/properties")).statusCode).toBe(401);
    const ordinary = await app.inject({ url: "/tasks", headers: auth("other") });
    expect(ordinary.body).not.toContain('href="/properties"');
    expect(ordinary.body).not.toContain('href="/appointments"');
    expect((await app.inject({ url: "/properties", headers: auth("other") })).statusCode).toBe(403);
    expect((await app.inject({ url: "/appointments", headers: auth("other") })).statusCode).toBe(403);
    expect((await app.inject({ url: "/properties", headers: operator })).body).toContain("No mapped datasets");
    expect((await app.inject({ url: "/appointments", headers: operator })).body).toContain("No appointment requests");
    expect((await app.inject({ url: "/appointments?month=2026-14", headers: operator })).statusCode).toBe(400);
    expect((await post("/properties/new", {}, { ...operator, ...{ "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
  });

  it("reprojects workspace additions and edits after remapping without losing identity or archive flags", async () => {
    await fixtures.write("remap.csv", "ref,title,area,type,rent,photos,terms\nREF-1,Harbour Court,Old Marina,studio,5000,,monthly\nREF-2,Meadow Tower,Old Downtown,2BHK,7000,,yearly");
    const initialMapping = { location: "area", unit_type: "type", price: "rent", images: "photos", payment: "terms" };
    const dataset = await importDataset({ store, datasetDir: fixtures.dir, sourceFile: "remap.csv", mapping: initialMapping, referenceField: "ref", now });
    const harbour = (await store.rows.findOne({ datasetId: dataset._id, sourceReference: "REF-1" }))!;
    const meadow = (await store.rows.findOne({ datasetId: dataset._id, sourceReference: "REF-2" }))!;
    const fields = { dataset: String(dataset._id), revision: datasetRevision(dataset),
      field0: "REF-1", field1: "Authored Harbour", field2: "Authored Old Marina", field3: "studio", field4: "5000", field5: "", field6: "monthly" };
    expect((await post(`/properties/${harbour._id}`, fields)).statusCode).toBe(303);
    expect((await post("/properties/new", { ...fields, field0: "MANUAL", field1: "Manual Harbour", field2: "Manual Old Marina" })).statusCode).toBe(303);
    expect((await post(`/properties/${meadow._id}/visibility`, { action: "archive" })).statusCode).toBe(303);
    const manual = (await store.rows.findOne({ datasetId: dataset._id, index: 0 }))!;
    const assigned = await fixtureBot(store, dataset._id);
    await store.bots.updateOne({ _id: assigned._id }, { $set: { name: "Remap fixture" } });
    const { _id, ...botData } = assigned;
    await store.bots.insertOne({ _id: botId, ...botData });
    const mapped = await post(`/agents/datasets/${dataset._id}/mapping`, { ...initialMapping, location: "title", reference_field: "ref" });
    expect(mapped.statusCode).toBe(303);
    expect((await post(`/properties/${harbour._id}`, fields)).statusCode).toBe(409);
    expect(await store.rows.findOne({ _id: harbour._id })).toMatchObject({ location: "Authored Harbour", sourceReference: "REF-1", data: { area: "Authored Old Marina" } });
    expect(await store.rows.findOne({ _id: manual._id })).toMatchObject({ location: "Manual Harbour", data: { area: "Manual Old Marina" } });
    expect(await store.rows.findOne({ _id: meadow._id })).toMatchObject({ location: "Meadow Tower", archived: true });
    const voiceSearch = (search: string) => app.inject({ method: "POST", url: PROPERTY_VOICE_PATH, headers: worker,
      payload: { room, action: "find_properties", search } });
    expect((await voiceSearch("Old Marina")).json()).toEqual({ properties: [], followUp });
    expect((await voiceSearch("Authored Harbour")).json()).toMatchObject({ properties: [{ id: String(harbour._id), location: "Authored Harbour" }] });
    const page = await app.inject({ url: `/properties?dataset=${dataset._id}&q=Manual+Harbour`, headers: operator });
    expect(page.body).toContain("Manual Harbour");
    // Narrow screens: filter cells and selects may shrink below their intrinsic width instead of overflowing (#50).
    expect(page.body).toContain(".workspace form.property-filters > div, .workspace form.property-filters select { min-width: 0; }");
    expect(page.body).toMatch(/@media \(max-width: 600px\)[\s\S]*form\.property-filters > :first-child \{ grid-column: 1 \/ -1; \}/);
    for (const url of ["/agents", "/agents/bots/new", `/agents/datasets/${dataset._id}`]) {
      expect((await app.inject({ url, headers: operator })).body).toContain('href="/voice"');
    }
    await store.appointments.insertOne({
      botId, listingId: harbour._id, listingSummary: "Original Harbour snapshot",
      customer: { channel: "telegram", chatId: "synthetic", name: "Fixture Customer" },
      scheduledFor: new Date("2027-01-01T08:00:00Z"), state: "confirmed", agentNotifiedAt: now(),
      locationPromptMessageId: null, createdAt: now(), decidedAt: now(), locationSharedAt: null,
    });
    await fixtures.write("remap.csv", "ref,title,area,type,rent,photos,terms\nREF-2,Meadow Tower,Old Downtown,2BHK,7000,,yearly");
    await importDataset({ store, datasetDir: fixtures.dir, sourceFile: "remap.csv", datasetId: dataset._id, now });
    expect((await voiceSearch("Authored Harbour")).json()).toEqual({ properties: [], followUp });
    expect((await voiceSearch("Manual Harbour")).json()).toMatchObject({ properties: [{ id: String(manual._id) }] });
    expect((await app.inject({ method: "POST", url: PROPERTY_VOICE_PATH, headers: worker, payload: {
      room, action: "request_viewing", propertyId: String(harbour._id), customer: "New customer",
      startsAt: "2027-01-02T08:00:00Z",
    } })).statusCode).toBe(422);
    expect(await store.appointments.countDocuments({ listingId: harbour._id })).toBe(1);
    const withdrawn = await app.inject({ url: `/properties/${harbour._id}`, headers: operator });
    expect(withdrawn.body).toContain("withdrawn from the source file");
    expect((await post(`/properties/${harbour._id}/visibility`, { action: "restore" })).statusCode).toBe(409);
    const archivedPage = await app.inject({ url: `/properties?dataset=${dataset._id}&q=Authored+Harbour&visibility=archived`, headers: operator });
    expect(archivedPage.body).toContain("Withdrawn");
    const archive = await app.inject({ url: "/appointments?month=2027-01", headers: operator });
    expect(archive.body).toContain("Original Harbour snapshot");
    expect(archive.body).toContain("Archived or unavailable");

    await fixtures.write("remap.csv", "ref,title,area,type,rent,photos,terms\nREF-1,Harbour Court,Old Marina,studio,5000,,monthly");
    await importDataset({ store, datasetDir: fixtures.dir, sourceFile: "remap.csv", datasetId: dataset._id, now });
    expect((await voiceSearch("Authored Harbour")).json()).toMatchObject({ properties: [{ id: String(harbour._id) }] });
    await fixtures.write("remap.csv", "ref,title,area,type,rent,photos,terms\nREF-1,Harbour Court,Old Marina,studio,5000,,monthly\nREF-2,Meadow Tower,Old Downtown,2BHK,7000,,yearly");
    await importDataset({ store, datasetDir: fixtures.dir, sourceFile: "remap.csv", datasetId: dataset._id, now });
    expect((await voiceSearch("Meadow Tower")).json()).toEqual({ properties: [], followUp });
    expect(await store.rows.findOne({ _id: meadow._id })).toMatchObject({ archived: true });
  });

  it("creates, edits, archives and restores shared Dataset Listings", async () => {
    const dataset = await fixtureDataset(store, fixtures.dir);
    const row = (await store.rows.findOne({ datasetId: dataset._id, index: 1 }))!;
    const fields = { dataset: String(dataset._id), revision: datasetRevision(dataset),
      field0: "New Marina", field1: "2 bed", field2: "AED 4800", field3: "", field4: "monthly" };
    expect((await app.inject({ url: `/properties/${row._id}`, headers: operator })).body).toContain("AED 5,500");
    const invalid = await post("/properties/new", { ...fields, field3: "../private.jpg" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain("New Marina");
    expect(invalid.body).toContain('href="#property-field-3"');
    expect(invalid.body).toContain('aria-invalid="true"');
    expect((await post(`/properties/${row._id}`, fields)).statusCode).toBe(303);
    expect((await post("/properties/new", { ...fields, field0: "New synthetic listing" })).statusCode).toBe(303);
    expect((await post(`/properties/${row._id}/visibility`, { action: "archive" })).statusCode).toBe(303);
    expect(await searchListings(store, dataset._id, { location: "Marina" })).toEqual([]);
    expect((await app.inject({ url: "/properties?archived=1", headers: operator })).body).toContain("New Marina");
    await importDataset({ store, datasetDir: fixtures.dir, sourceFile: dataset.sourceFile, datasetId: dataset._id });
    expect(await store.rows.countDocuments({ datasetId: dataset._id })).toBe(3);
    expect(await searchListings(store, dataset._id, { location: "Marina" })).toEqual([]);
    expect((await post(`/properties/${row._id}/visibility`, { action: "restore" })).statusCode).toBe(303);
    expect(await searchListings(store, dataset._id, { location: "Marina" }))
      .toMatchObject([{ id: String(row._id), location: "New Marina", price: 4800 }]);
  });

  it("keeps a synthetic export's active property ID and old viewing snapshot through refresh", async () => {
    const exportFile = new URL("../docs/market/fixtures/synthetic-brokerage-export.csv", import.meta.url);
    const { records } = parseDatasetText(await readFile(exportFile, "utf8"), exportFile.pathname);
    const marina = records.find((row) => row.external_id === "SYN-001")!;
    const creek = records.find((row) => row.external_id === "SYN-002")!;
    const sourceFile = "reference-refresh.json";
    const write = (rows: Record<string, string>[]) => fixtures.write(sourceFile, JSON.stringify(rows));
    const fields = {
      location: "community", unit_type: "bedrooms", price: "asking_rent", images: "photo_files", payment: "lease_terms",
    };
    // The export lists this shipped photo; without it the import holds both rows (#68).
    await copyFile(new URL("../dataset/images/listing1-a.png", import.meta.url), `${fixtures.dir}/images/listing1-a.png`);
    await write([marina, creek]);
    const dataset = await importDataset({ store, datasetDir: fixtures.dir, sourceFile, mapping: fields, now });
    const bot = await fixtureBot(store, dataset._id);
    const { _id, ...botData } = bot;
    await store.bots.insertOne({ _id: botId, ...botData });
    const invoke = (payload: object) => app.inject({
      method: "POST", url: PROPERTY_VOICE_PATH, headers: worker, payload: { room, ...payload },
    });
    const findMarina = () => invoke({ action: "find_properties", search: "Synthetic Marina" });
    const { id: propertyId } = (await findMarina()).json().properties[0];
    const booked = await invoke({
      action: "request_viewing", propertyId, customer: "Fixture Customer", startsAt: "2027-01-02T08:00:00Z",
    });
    expect(booked.statusCode).toBe(200);
    const appointment = await store.appointments.findOne({ listingId: new ObjectId(propertyId) });
    expect(appointment).toMatchObject({ listingSummary: "studio in Synthetic Marina" });

    const repriced = { ...marina, asking_rent: "AED 3,900 / month" };
    await write([creek, repriced]);
    const mappingResponse = await post(`/agents/datasets/${dataset._id}/mapping`, { ...fields, reference_field: "external_id" });
    expect(mappingResponse.statusCode).toBe(303);
    expect(await store.rows.findOne({ _id: new ObjectId(propertyId) }))
      .toMatchObject({ index: 2, sourceReference: "SYN-001", price: 3900 });
    expect((await findMarina()).json()).toMatchObject({ properties: [{ id: propertyId }] });
    const propertyPath = `/properties/${propertyId}`;
    expect((await app.inject({ url: propertyPath, headers: operator })).body).toContain("AED 3,900 / month");
    const calendar = () => app.inject({ url: "/appointments?month=2027-01", headers: operator });
    const botAppointments = () => app.inject({ url: `/agents/bots/${botId}/appointments`, headers: operator });
    expect((await calendar()).body).toContain(`href="${propertyPath}">studio in Synthetic Marina</a>`);

    await write([creek, { ...repriced, status: "withdrawn" }]);
    const refresh = await post(`/agents/datasets/${dataset._id}/reimport`, {});
    expect(refresh.statusCode).toBe(303);
    expect((await findMarina()).json()).toEqual({ properties: [], followUp });
    const archivedCalendar = await calendar();
    for (const page of [archivedCalendar, await botAppointments()]) {
      expect(page.body).toContain("studio in Synthetic Marina");
      expect(page.body).toContain("Archived or unavailable");
    }
    expect(archivedCalendar.body).not.toContain(`href="${propertyPath}"`);
    expect(await store.appointments.findOne({ _id: appointment!._id })).toEqual(appointment);
  });

  it("filters properties and gives confirmation after a visibility change", async () => {
    const dataset = await fixtureDataset(store, fixtures.dir);
    const mar = (await store.rows.findOne({ datasetId: dataset._id, index: 1 }))!;
    const get = (url: string) => app.inject({ url, headers: operator });
    const filtered = await get(`/properties?dataset=${dataset._id}&q=marina`);
    expect(filtered.body).toContain("Marina");
    expect(filtered.body).not.toContain("Downtown");
    expect((await get(`/properties?dataset=${dataset._id}&q=%5Bunmatched`)).body).toContain("No matching properties");
    const archived = await post(`/properties/${mar._id}/visibility`, { action: "archive" });
    expect(archived.statusCode).toBe(303);
    const archivedPage = await get(String(archived.headers.location).split("#")[0]!);
    expect(archivedPage.body).toContain("Property archived. It is hidden from customers.");
    expect(archivedPage.body).toContain("Restore Marina");
    expect(archivedPage.body).not.toContain("Downtown");
  });

  it("applies the pilot freshness limit to SIP lookups, viewing requests and both Appointment views", async () => {
    const sourceFile = "voice-freshness.csv";
    await fixtures.write(sourceFile, [
      "area,type,rent,photos,terms,status,updated_at",
      "Marina,studio,5000,,monthly,active,2026-12-30T12:00:00Z",
      "Park,studio,4000,,monthly,active,2026-12-29T08:00:00Z",
      "Creek,studio,3000,,monthly,withdrawn,2026-12-31T08:00:00Z",
    ].join("\n"));
    const dataset = await importDataset({ store, datasetDir: fixtures.dir, sourceFile, mapping, now });
    const bot = await fixtureBot(store, dataset._id);
    const [current, stale, withdrawn] = await store.rows.find({ datasetId: dataset._id }).sort({ index: 1 }).toArray();
    const listingPolicy = { listingMaxAgeDays: 1 };
    let clock = new Date("2026-12-30T08:00:00Z");
    const pilotNow = () => clock;
    const agents = await createAgents({
      database: db(), datasetDir: fixtures.dir, defaultTimezone: "UTC", ...listingPolicy,
      openRouter: { apiKey: "test", baseUrl: "https://example.test", models: [] },
    });
    const pilot = buildServer({ logger: false, inventory: { items: [], apiKey: "test" },
      dashboard: { database: db(), defaultTimezone: "UTC", now: pilotNow, ...listingPolicy },
      agents: { ...agents.routes, now: pilotNow },
      propertyVoice: { config: { botId: String(bot._id), secret }, store, defaultTimezone: "UTC", now: pilotNow, ...listingPolicy },
    });
    const invoke = (payload: object) => pilot.inject({ method: "POST", url: PROPERTY_VOICE_PATH, headers: worker, payload: { room, ...payload } });
    const book = (propertyId: ObjectId, startsAt = "2027-01-01T10:00:00Z") => invoke({
      action: "request_viewing", propertyId: String(propertyId), customer: "Synthetic Caller", startsAt,
    });
    try {
      const olderRequest = await book(stale!._id, "2027-01-01T09:00:00Z");
      expect(olderRequest.statusCode).toBe(200);
      const olderAppointmentId = new ObjectId(olderRequest.json().id);
      const snapshot = await store.appointments.findOne({ _id: olderAppointmentId });
      expect(snapshot).toMatchObject({ listingSummary: "studio in Park" });
      clock = now();
      expect((await invoke({ action: "find_properties", search: "" })).json()).toMatchObject({ properties: [{ id: String(current!._id) }] });
      expect((await invoke({ action: "find_properties", search: "Park" })).json()).toEqual({ properties: [], followUp });
      for (const row of [stale!, withdrawn!]) {
        const response = await book(row._id);
        expect(response.statusCode).toBe(422);
        expect(response.json()).toEqual({ error: "unavailable_property_or_time", followUp });
      }
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
      const request = await book(current!._id);
      expect(request.json()).toMatchObject({ status: "requested" });
      const calendar = await pilot.inject({ url: "/appointments?month=2027-01", headers: operator });
      const botAppointments = await pilot.inject({ url: `/agents/bots/${bot._id}/appointments`, headers: operator });
      expect(calendar.statusCode).toBe(200);
      expect(calendar.body).toContain(`href="/properties/${current!._id}">studio in Marina</a>`);
      expect(calendar.body).toMatch(/studio in Park<\/strong>\s*<small>Archived or unavailable<\/small>/);
      expect(calendar.body).not.toContain(`href="/properties/${stale!._id}"`);
      expect(botAppointments.statusCode).toBe(200);
      expect(botAppointments.body).toContain("<td>studio in Marina</td>");
      expect(botAppointments.body).toContain("<td>studio in Park <small>Archived or unavailable</small></td>");
      expect(await store.appointments.findOne({ _id: olderAppointmentId })).toEqual(snapshot);
      await store.rows.updateOne({ _id: current!._id }, { $set: { "data.status": "withdrawn" } });
      expect((await book(current!._id)).json()).toEqual(request.json());
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(2);
    } finally { await pilot.close(); }
  });

  it("routes the mock SIP participant to registered tools and displays its requests with existing Telegram records", async () => {
    await provideFixturePhoto(fixtures.dir);
    const dataset = await fixtureDataset(store, fixtures.dir);
    const bot = await fixtureBot(store, dataset._id);
    const { _id, ...botData } = bot;
    await store.bots.insertOne({ _id: botId, ...botData });
    const outside = await fixtureDataset(store, fixtures.dir, "other.csv");
    const foreignRow = (await store.rows.findOne({ datasetId: outside._id }))!;
    const listing = (await store.rows.findOne({ datasetId: dataset._id, index: 1 }))!;
    const request = { room, action: "request_viewing", propertyId: listing._id.toHexString(), customer: "Synthetic Caller",
      startsAt: "2027-01-01T02:30:00+04:00" };
    const invoke = (payload: object, headers = worker) => app.inject({ method: "POST", url: PROPERTY_VOICE_PATH, headers, payload });
    expect((await invoke(request, { authorization: "Bearer wrong" })).statusCode).toBe(401);
    expect((await invoke({ ...request, room: "voice-browser-room" })).statusCode).toBe(400);
    expect((await invoke({ ...request, startsAt: "2027-02-30T10:00:00+04:00" })).statusCode).toBe(400);
    expect((await invoke({ ...request, propertyId: String(foreignRow._id) })).statusCode).toBe(422);

    const env = {
      LIVEKIT_URL: "wss://example.test", LIVEKIT_API_KEY: "synthetic", LIVEKIT_API_SECRET: "synthetic",
      VOICE_LLM_MODEL: "test-llm", VOICE_TTS_MODEL: "test-tts", VOICE_AGENT_MODE: "property",
      PROPERTY_VOICE_API_URL: "https://example.test", PROPERTY_VOICE_SIP_TRUNK: "ST_fixture",
      PROPERTY_VOICE_SECRET: secret, PROPERTY_VOICE_BOT_ID: botId.toHexString(),
    };
    expect(loadPropertyVoiceApi(env)?.botId).toBe(botId.toHexString());
    expect(loadPropertyVoiceWorker(env)?.trunkId).toBe("ST_fixture");
    expect(() => loadPropertyVoiceWorker({ ...env, PROPERTY_VOICE_API_URL: "http://example.test" })).toThrow("HTTPS");
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fetchMock = vi.fn(async (url: URL, options: RequestInit) => {
      const response = await app.inject({
        method: "POST", url: url.pathname, headers: Object.fromEntries(new Headers(options.headers)),
        payload: String(options.body),
      });
      return new Response(response.body, { status: response.statusCode });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = (trunk: string, kind = 3, name = room) => ({
      room: { name }, proc: { userData: { vad: "fake VAD" } },
      connect: vi.fn(), shutdown: vi.fn(),
      waitForParticipant: async () => ({ kind, identity: "participant", attributes: { "sip.trunkID": trunk } }),
    });
    const entry = (context: ReturnType<typeof ctx>) => voiceAgent.entry(context as never);
    try {
      const wrong = ctx("ST_other");
      await entry(wrong);
      expect(wrong.shutdown).toHaveBeenCalledOnce();
      const browser = ctx("ST_fixture", 0);
      await entry(browser);
      expect(browser.shutdown).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      await entry(ctx("ST_fixture"));
      expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ inputOptions: { participantIdentity: "participant" } }));
      expect(runtime.on.mock.calls.map(([event]) => event)).toEqual(["error", "close"]);
      const { instructions, tools } = runtime.agent.mock.calls.at(-1)![0];
      expect(instructions).toContain("Asia/Dubai");
      expect(Object.keys(tools)).toEqual(["find_properties", "request_viewing"]);
      expect(await tools.find_properties.execute({ search: "Marina" })).toMatchObject({ properties: [{ id: String(listing._id), priceText: "AED 5,500" }] });
      const data = { propertyId: request.propertyId, customer: request.customer, startsAt: request.startsAt };
      const [a, b] = await Promise.all([tools.request_viewing.execute(data), tools.request_viewing.execute(data)]);
      expect(a).toEqual({ id: expect.any(String), status: "requested", startsAt: "2026-12-31T22:30:00.000Z" });
      expect(b).toEqual(a);
      expect(await store.appointments.countDocuments()).toBe(1);
      fetchMock.mockRejectedValueOnce(new Error("synthetic network outage"));
      expect(await tools.request_viewing.execute(data)).toEqual({ error: "unavailable" });

      const { insertedId: telegram } = await store.appointments.insertOne({
        botId, listingId: listing._id, listingSummary: "Existing appointment", customer: { channel: "telegram", chatId: "fixture", name: "Synthetic Telegram" },
        scheduledFor: new Date("2027-01-01T09:00:00Z"), state: "location-shared", agentNotifiedAt: now(),
        locationPromptMessageId: 1, createdAt: now(), decidedAt: now(), locationSharedAt: now(),
      });
      const calendar = await app.inject({ url: "/appointments?month=2027-01", headers: operator });
      expect(calendar.statusCode).toBe(200);
      for (const text of [ "Asia/Dubai", "02:30", "13:00", "Synthetic Caller", "Existing appointment", "Location shared", "Requested" ]) {
        expect(calendar.body).toContain(text);
      }
      const pending = await app.inject({ url: "/appointments?month=2027-01&state=requested", headers: operator });
      expect(pending.body).toContain("Synthetic Caller");
      expect(pending.body).not.toContain("Synthetic Telegram");
      expect(pending.body).toContain("2027-02&amp;state=requested");
      expect((await post(`/appointments/${telegram}/status`, { status: "declined" })).statusCode).toBe(404);
      expect((await post(`/appointments/${a.id}/status`, { status: "confirmed" })).statusCode).toBe(303);
      const botCalendar = await app.inject({ url: `/agents/bots/${botId}/appointments`, headers: operator });
      expect(botCalendar.body).toContain("Telegram viewing requests require a linked Property Agent.");
      expect(botCalendar.body).toContain("Synthetic Caller (Phone)");
      expect(botCalendar.body).toContain("Phone requests are managed in");
      expect(botCalendar.body).not.toContain("customers cannot book");
      const botPage = await app.inject({ url: `/agents/bots/${botId}`, headers: operator });
      expect(botPage.body).toContain("Telegram viewing requests require a linked Property Agent.");
      expect(botPage.body).not.toContain("customers cannot book");
      expect((await post(`/appointments/${a.id}/status`, { status: "declined" })).statusCode).toBe(409);
      expect((await app.inject({ url: "/appointments?month=2026-12", headers: operator })).body).not.toContain("Synthetic Caller");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
