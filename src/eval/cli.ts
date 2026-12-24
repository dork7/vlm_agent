import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectDatabase } from "../db.ts";
import { FIXED_CASES } from "./cases.ts";
import { evaluate } from "./run.ts";

/**
 * `npm run eval:agents [-- --cases 01,02]`: replays the fixed cases against a disposable in-memory MongoDB and writes the
 * capture sheet to eval-out/<run id>/ (git-ignored). Dry run unless OPENROUTER_API_KEY, EVAL_SPEND_CAP and EVAL_MODEL are set.
 * MongoMemoryReplSet may download its MongoDB binary on first use. That happens here, before the harness blocks fetch.
 */
async function main() {
  const flag = process.argv.indexOf("--cases");
  const only = flag > 0 ? process.argv[flag + 1]?.split(",").map((s) => s.trim().padStart(2, "0")) : undefined;
  const cases = only ? FIXED_CASES.filter((c) => only.includes(c.id)) : FIXED_CASES;
  let appSha = "unknown";
  try { appSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a checkout */ }
  const server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = await connectDatabase(server.getUri(), "eval");
  try {
    const result = await evaluate({ database, datasetDir: resolve("dataset"), env: process.env, cases, appSha, outDir: resolve("eval-out") });
    const rows = result.run.cases;
    console.log(`Mode: ${result.info.mode}`);
    for (const r of rows) console.log(`${r.case.id} ${r.score.disposition.padEnd(9)} price=${r.score.scores.price} tools=${r.score.scores.tools} noResults=${r.score.scores.noResults} pending=${r.score.scores.pending}${r.score.reasons.length ? `  ${r.score.reasons.join(" | ")}` : ""}`);
    for (const s of result.run.stateMachine) console.log(`state machine: ${s.check} ${s.result} (${s.detail})`);
    console.log(`Completed ${rows.filter((r) => r.score.disposition === "completed").length}/${rows.length}. Capture sheet: eval-out/${result.info.runId}/`);
    if (result.run.incomplete) console.log(`Incomplete: ${result.run.incomplete}`);
    if (result.blockedCalls.length) console.log(`Refused ${result.blockedCalls.length} network calls during the dry run.`);
  } finally {
    await database.close();
    await server.stop();
  }
}

await main();
