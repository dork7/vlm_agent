import type { FastifyInstance } from "fastify";
import { writeFile } from "node:fs/promises";
import fp from "fastify-plugin";
import websocket, { type WebSocket } from "@fastify/websocket";
import { createRealtimeAgent } from "./agent.ts";
import { authenticate, challenge, crossOrigin } from "../dashboard/auth.ts";
import { isPilotOperator, type Pilot } from "../agents/pilot.ts";
import type { ObjectId } from "mongodb";

/** One client's live voice session. */
type ClientSession = {
  socket: WebSocket;
  /** Audio chunks the client has sent since we last processed them. */
  chunks: Buffer[];
  /** Idle timer: reset on every chunk; when it fires, we process what we have. */
  idleTimer: NodeJS.Timeout | null;
};

/** How long of silence (no chunks) before we treat the person as done speaking. */
const IDLE_MS = 1_200;

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export type RealtimeOptions = {
  database: Parameters<typeof createRealtimeAgent>[0]["database"];
  llm: Parameters<typeof createRealtimeAgent>[0]["llm"];
  inventory: Parameters<typeof createRealtimeAgent>[0]["inventory"];
  transcriber: Parameters<typeof createRealtimeAgent>[0]["transcriber"];
  tts: Parameters<typeof createRealtimeAgent>[0]["tts"];
  defaultTimezone: string;
  /** The WebSocket path the browser connects to; the page itself is the dashboard's `GET /realtime`. */
  path?: string;
  pilot?: Pilot;
};

/** Mounts the realtime talking agent's WebSocket on `GET <path>`. */
export const realtimePlugin = fp<RealtimeOptions>(async (app, options) => {
  const { path = "/realtime/ws", pilot, ...agentDeps } = options;
  await app.register(websocket);
  const agent = createRealtimeAgent({
    ...agentDeps,
    now: () => new Date(),
  });

  /** Sessions keyed by socket, so each tab/conversation keeps its own audio buffer. */
  const sessions = new WeakMap<WebSocket, ClientSession>();

  const sessionOf = (socket: WebSocket): ClientSession => {
    let session = sessions.get(socket);
    if (!session) {
      session = { socket, chunks: [], idleTimer: null };
      sessions.set(socket, session);
    }
    return session;
  };

  const clearIdle = (session: ClientSession) => {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  };

  const processSession = async (session: ClientSession, ownerId: ObjectId) => {
    clearIdle(session);
    const audio = Buffer.concat(session.chunks);
    session.chunks = [];
    if (audio.length === 0) return;

    // A rough duration estimate so the Run record isn't completely blank.
    const durationSeconds = Math.max(1, Math.round(audio.length / 16_000));

    await agent.handleAudio(
      {
        durationSeconds,
        async download(toPath: string) {
          await writeFile(toPath, audio);
        },
      },
      async (event) => {
        if (session.socket.readyState !== 1) return;
        switch (event.type) {
          case "transcript":
          case "response":
          case "error": {
            const text = event.type === "error" ? event.message : event.text;
            session.socket.send(JSON.stringify({ type: event.type, text }));
            break;
          }
          case "audio": {
            session.socket.send(event.audio, { binary: true });
            break;
          }
        }
      },
      ownerId,
    );
  };

  app.get(path, {
    websocket: true,
    preValidation: async (request, reply) => {
      if (crossOrigin(request)) return reply.code(403).send();
      const user = await authenticate(options.database, request.headers.authorization);
      if (!user?._id) return challenge(reply);
      if (pilot && !isPilotOperator(user, pilot)) return reply.code(403).send();
      request.user = user;
    },
  }, (socket, request) => {
    const ownerId = request.user._id!;
    let bytes = 0;
    let busy = false;
    const runTurn = async (session: ClientSession) => {
      if (busy || bytes === 0) return;
      busy = true;
      bytes = 0;
      try {
        await processSession(session, ownerId);
      } catch (error) {
        app.log.error(error, "Realtime voice turn failed");
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: "error", text: "This turn could not finish. Try again." }));
      } finally {
        busy = false;
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: "turn_complete" }));
      }
    };
    socket.on("message", (data, isBinary) => {
      const session = sessionOf(socket);
      const message = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);

      if (busy) return;
      if (!isBinary) {
        if (message.toString("utf8").trim() === "end") {
          // The person finished speaking; process what we have.
          void runTurn(session);
        }
        return;
      }

      // Binary frame: more recorded audio.
      clearIdle(session);
      bytes += message.length;
      if (bytes > MAX_AUDIO_BYTES) {
        socket.close(1009, "Recording too large");
        return;
      }
      session.chunks.push(message);
      session.idleTimer = setTimeout(
        () => void runTurn(session),
        IDLE_MS,
      );
    });

    socket.on("close", () => {
      clearIdle(sessionOf(socket));
      sessions.delete(socket);
    });

    socket.on("error", () => {
      clearIdle(sessionOf(socket));
      sessions.delete(socket);
    });
  });

  app.log.info(`Realtime talking agent listening at ${path}`);
});
