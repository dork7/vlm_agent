// Dev harness: the real /agents console, engine and Telegram handlers, with a FAKE Telegram.
// No Telegram token is used or contacted. The LLM is real (OpenRouter) unless MOCK_LLM=1.
// Run: npx tsx --env-file-if-exists=.env scripts/agents-mock.ts   then open http://127.0.0.1:4100/mock-telegram
import { basename, resolve } from "node:path";
import { existsSync, createReadStream } from "node:fs";
import { Bot } from "grammy";
import { connectDatabase } from "../src/db.ts";
import { buildServer } from "../src/server.ts";
import { createEngine } from "../src/agents/engine.ts";
import { createAgentLlm } from "../src/agents/llm.ts";
import type { AgentLlm } from "../src/agents/llm.ts";
import { createBotManager } from "../src/agents/telegram.ts";
import { createAgentsStore, ensureAgentsIndexes } from "../src/agents/types.ts";
import { seedSampleData } from "../src/agents/sample.ts";
import { hashPassword } from "../src/users.ts";

const PORT = Number(process.env.MOCK_PORT ?? 4100);
const DEFAULT_TZ = process.env.DEFAULT_TIMEZONE ?? "Asia/Dubai";
const datasetDir = resolve(process.env.DATASET_DIR?.trim() || "dataset");
const CUSTOMER_ID = 5001;
const AGENT_ID = 77;

type Msg = { id: number; chat: number; from: "bot" | "user"; text?: string; photos?: string[]; location?: { lat: number; lon: number }; buttons?: Array<{ text: string; data: string }>; replyButtons?: Array<{ text: string; location: boolean }> };
const log: Msg[] = [];
const uploaded = new Map<string, Uint8Array>();
let nextId = 100;

function record(method: string, p: Record<string, any>): number {
  const id = nextId++;
  const files = (m: any) => { const f = m?.fileData; return typeof f === "string" ? [basename(f)] : []; };
  const buttons = (p.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => ({ text: b.text, data: b.callback_data }));
  const replyButtons = (p.reply_markup?.keyboard ?? []).flat().map((b: any) => ({ text: b.text, location: !!b.request_location }));
  if (method === "sendMessage") log.push({ id, chat: p.chat_id, from: "bot", text: p.text, buttons, replyButtons });
  else if (method === "sendPhoto") log.push({ id, chat: p.chat_id, from: "bot", text: p.caption, photos: files(p.photo) });
  else if (method === "sendMediaGroup") log.push({ id, chat: p.chat_id, from: "bot", text: p.media?.[0]?.caption, photos: (p.media ?? []).flatMap((m: any) => files(m.media)) });
  else if (method === "sendLocation") log.push({ id, chat: p.chat_id, from: "bot", location: { lat: p.latitude, lon: p.longitude } });
  return id;
}

function fakeBot(token: string): Bot {
  const bot = new Bot(token.includes(":") ? token : "1:fake");
  bot.botInfo = { id: 1, is_bot: true, first_name: "Mock", username: "mock_homes_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as never;
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as Record<string, any>;
    const id = record(method, p);
    if (method === "sendMessage") return { ok: true, result: { message_id: id, date: 0, chat: { id: p.chat_id, type: "private" }, text: p.text } } as never;
    return { ok: true, result: true } as never;
  });
  return bot;
}

async function main() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error("Set MONGODB_URI (for example mongodb://localhost:27017).");
  const database = await connectDatabase(uri, process.env.MOCK_DB ?? "agents_mock");
  const store = createAgentsStore(database.db);
  await ensureAgentsIndexes(store);
  await seedSampleData(store, datasetDir, {});
  // The console opens as the first User when no credentials are sent; this DB is separate from the real app.
  if (!(await database.users.findOne({}))) {
    await database.users.insertOne({ username: "mock-admin", password: hashPassword("mock"), isAdmin: true, channelIdentities: [], createdAt: new Date() } as never);
  }

  const mockLlm = process.env.MOCK_LLM === "1";
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!mockLlm && !apiKey) throw new Error("Set OPENROUTER_API_KEY, or MOCK_LLM=1 for a canned reply.");
  const llm: AgentLlm = mockLlm
    ? async ({ messages }) => {
        const last = messages.at(-1)!;
        if (last.role === "tool") {
          const result = JSON.parse(last.content) as { note?: string; error?: string; count?: number };
          return { text: result.error ?? result.note ?? (result.count === 0 ? "No exact match." : "Here is an option."), toolCalls: [] };
        }
        const text = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const request = String(text);
        const history = messages.map((m) => typeof m.content === "string" ? m.content : "").join("\n");
        const date = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
        if (/reschedul|move (?:my|the) viewing/i.test(request)) {
          const id = /Appointments: ([0-9a-f]{24}):/.exec(history)?.[1];
          if (!id) return { text: "Which confirmed viewing would you like to move?", toolCalls: [] };
          return { text: null, toolCalls: [{ id: "r1", name: "request_reschedule", arguments: JSON.stringify({ appointment_id: id, date, time: "15:00" }) }] };
        }
        if (/book|viewing/i.test(request)) {
          const id = /id ([0-9a-f]{24})/.exec(history)?.[1];
          if (!id) return { text: "Choose a Listing first.", toolCalls: [] };
          return { text: null, toolCalls: [{ id: "b1", name: "book_appointment", arguments: JSON.stringify({ listing_id: id, date, time: "17:00" }) }] };
        }
        if (/marina|downtown|business bay|jvc|palm/i.test(request)) {
          const location = /(marina|downtown|business bay|jvc|palm)/i.exec(request)?.[1];
          const unit_type = /(studio|[12]\s*(?:bed|bhk|br))/i.exec(request)?.[1];
          return { text: null, toolCalls: [{ id: "s1", name: "search_listings", arguments: JSON.stringify({ location, unit_type }) }] };
        }
        return { text: "Tell me an area and unit type, for example 2 bed near Marina.", toolCalls: [] };
      }
    : createAgentLlm({
        apiKey: apiKey!,
        baseUrl: process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1",
        models: (process.env.OPENROUTER_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean),
      });

  const holder: { current?: ReturnType<typeof createBotManager> } = {};
  const engine = createEngine({
    store, llm, defaultTimezone: DEFAULT_TZ,
    hooks: { appointmentRequested: (a, b) => holder.current!.notifyAppointment(a, b), rescheduleRequested: (a, b) => holder.current!.notifyAppointment(a, b) },
  });
  const bots = new Map<string, Bot>();
  const manager = createBotManager({
    store, engine, datasetDir, defaultTimezone: DEFAULT_TZ,
    downloadPhoto: async (fileId) => { const data = uploaded.get(fileId); if (!data) throw new Error("Photo not found"); return data; },
    createBot: (token) => { const b = fakeBot(token); bots.set(token, b); return b; },
    launch: async () => undefined,
  });
  holder.current = manager;

  const server = buildServer({ logger: false, inventory: { items: [], apiKey: "x" }, agents: { database, store, engine, manager, datasetDir, defaultTimezone: DEFAULT_TZ } });

  const activeBot = async () => {
    const doc = await store.bots.findOne({});
    if (!doc || !manager.isRunning(doc._id)) return null;
    return bots.get(doc.token) ?? null;
  };
  const chatOf = (who: string) => (who === "agent" ? AGENT_ID : CUSTOMER_ID);
  const from = (id: number) => ({ id, is_bot: false, first_name: id === AGENT_ID ? "Agent" : "Customer" });
  const chatObj = (id: number) => ({ id, type: "private", first_name: from(id).first_name });

  server.get("/mock/state", async () => ({ log, running: !!(await activeBot()) }));
  server.get("/mock/img/:name", async (req, reply) => {
    const file = resolve(datasetDir, "images", basename((req.params as { name: string }).name));
    if (!existsSync(file)) return reply.code(404).send();
    return reply.type("image/png").send(createReadStream(file));
  });
  server.post("/mock/send", async (req, reply) => {
    const { who, text } = req.body as { who: string; text: string };
    const bot = await activeBot();
    if (!bot) return reply.code(409).send({ error: "Start the bot in /agents first." });
    const chat = chatOf(who);
    log.push({ id: nextId++, chat, from: "user", text });
    await bot.handleUpdate({ update_id: nextId++, message: { message_id: nextId++, date: 0, chat: chatObj(chat), from: from(chat), text, ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}) } } as never);
    return { ok: true };
  });
  server.post("/mock/press", async (req, reply) => {
    const { who, data } = req.body as { who: string; data: string };
    const bot = await activeBot();
    if (!bot) return reply.code(409).send({ error: "Start the bot in /agents first." });
    const chat = chatOf(who);
    await bot.handleUpdate({ update_id: nextId++, callback_query: { id: String(nextId++), from: from(chat), chat_instance: "x", data, message: { message_id: 5, date: 0, chat: chatObj(chat), text: "Request" } } } as never);
    return { ok: true };
  });
  server.post("/mock/location", async (req, reply) => {
    const bot = await activeBot();
    if (!bot) return reply.code(409).send({ error: "Start the bot in /agents first." });
    const prompt = [...log].reverse().find((m) => m.chat === AGENT_ID && m.from === "bot" && m.replyButtons?.some((b) => b.location));
    if (!prompt) return reply.code(409).send({ error: "No location request yet: confirm an appointment first." });
    log.push({ id: nextId++, chat: AGENT_ID, from: "user", location: { lat: 25.08, lon: 55.14 } });
    await bot.handleUpdate({ update_id: nextId++, message: { message_id: nextId++, date: 0, chat: chatObj(AGENT_ID), from: from(AGENT_ID), location: { latitude: 25.08, longitude: 55.14 } } } as never);
    return { ok: true };
  });
  server.post("/mock/photo", async (req, reply) => {
    const bot = await activeBot();
    if (!bot) return reply.code(409).send({ error: "Start the bot in /agents first." });
    const body = req.body as { data: string };
    const bytes = Buffer.from(body.data.split(",").at(-1) ?? "", "base64");
    if (!bytes.length || bytes.length > 20_000_000) return reply.code(400).send({ error: "Choose a photo under 20 MB." });
    const fileId = `mock-${nextId++}`;
    uploaded.set(fileId, bytes);
    log.push({ id: nextId++, chat: AGENT_ID, from: "user", text: "📷 Photo" });
    await bot.handleUpdate({ update_id: nextId++, message: { message_id: nextId++, date: 0, chat: chatObj(AGENT_ID), from: from(AGENT_ID), photo: [{ file_id: fileId, file_unique_id: fileId, width: 100, height: 100, file_size: bytes.length }] } } as never);
    return { ok: true };
  });
  server.get("/mock-telegram", async (_req, reply) => reply.type("text/html").send(PAGE));

  await server.listen({ port: PORT, host: "127.0.0.1" });
  console.log(`Fake Telegram harness on http://127.0.0.1:${PORT}/mock-telegram  (console: /agents, db: ${process.env.MOCK_DB ?? "agents_mock"}, llm: ${mockLlm ? "mock" : "OpenRouter"})`);
}

const PAGE = `<!doctype html><meta charset=utf-8><title>Fake Telegram</title>
<style>body{font:14px system-ui;margin:0;display:flex;height:100vh;background:#eee}section{flex:1;display:flex;flex-direction:column;border-right:1px solid #ccc;background:#fff}
h2{margin:0;padding:10px;background:#2481cc;color:#fff;font-size:15px}.log{flex:1;overflow:auto;padding:10px;background:#dfe8ee}
.m{max-width:80%;margin:6px 0;padding:8px 10px;border-radius:10px;white-space:pre-wrap;background:#fff}.u{margin-left:auto;background:#d7f7c2}
.m img{width:120px;margin:2px;border-radius:6px}button{margin:4px 4px 0 0;padding:6px 10px}form{display:flex;gap:6px;padding:8px}input{flex:1;padding:8px}
.bar{padding:6px 10px;background:#fff8d6}</style>
<div class=bar style="position:fixed;bottom:0;right:0;z-index:2" id=st></div>
<section><h2>Customer (id 5001)</h2><div class=log id=c></div><form onsubmit="return send('customer',this)"><input autocomplete=off placeholder="Message the bot"><button>Send</button></form></section>
<section><h2>Property Agent (id 77) &mdash; type /link CODE first</h2><div class=log id=a></div><form onsubmit="return send('agent',this)"><input autocomplete=off placeholder="/link CODE"><button>Send</button><button type=button onclick="loc()">Share location</button><label><input type=file accept="image/*" onchange="photo(this)" style="width:105px"></label></form></section>
<script>
const esc=s=>(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});if(!r.ok)alert((await r.json()).error||r.status)}
function send(who,f){const i=f.querySelector('input');if(i.value.trim())post('/mock/send',{who,text:i.value});i.value='';return false}
function loc(){post('/mock/location',{})}
function photo(input){const f=input.files?.[0];if(!f)return;const r=new FileReader();r.onload=()=>post('/mock/photo',{data:r.result});r.readAsDataURL(f);input.value=''}
function press(who,data){post('/mock/press',{who,data})}
function view(who,id,msgs){document.getElementById(id).innerHTML=msgs.map(m=>'<div class="m '+(m.from=='user'?'u':'')+'">'+(m.photos||[]).map(p=>'<img src="/mock/img/'+encodeURIComponent(p)+'">').join('')+esc(m.text)+(m.location?'📍 '+m.location.lat+', '+m.location.lon:'')+'<br>'+(m.buttons||[]).map(b=>'<button onclick="press(\\''+who+'\\',\\''+b.data+'\\')">'+esc(b.text)+'</button>').join('')+(m.replyButtons||[]).map(b=>b.location?'<button onclick="loc()">'+esc(b.text)+'</button>':'').join('')+'</div>').join('')}
async function tick(){try{const s=await (await fetch('/mock/state')).json();document.getElementById('st').textContent=s.running?'bot running':'bot NOT running: start it in /agents';
const keep=(id)=>{const e=document.getElementById(id);return e.scrollTop+e.clientHeight>=e.scrollHeight-40};const kc=keep('c'),ka=keep('a');
view('customer','c',s.log.filter(m=>m.chat==5001));view('agent','a',s.log.filter(m=>m.chat==77));
if(kc)c.scrollTop=1e9;if(ka)a.scrollTop=1e9}catch(e){}}
setInterval(tick,1000);tick();
</script>`;

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
