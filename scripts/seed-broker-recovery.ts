// Seeds the 12 synthetic broker-recovery fixtures (docs/market/broker-recovery.md, #72) into an isolated local database.
// Running it again resets the fixture database. It refuses non-local MongoDB URIs and any database not named vlm_fixture_*.
//
//   MONGODB_URI=mongodb://127.0.0.1:27017 npm run seed:broker-recovery -- --answer-key ~/broker-recovery/answer-key.md
//   ... -- --case R07            reset and seed one case only (between trials)
//
// Options: --answer-key <file> (default $TMPDIR/vlm-broker-recovery/answer-key.md)
//          --environment <file> (default next to the answer key: environment.json, participant-visible material)
//          --case <Rxx[,Rxx]>  (repeatable; default all twelve)
// Env:     MONGODB_URI (required, local), FIXTURE_DB (default vlm_fixture_broker_recovery), FIXTURE_OPERATOR_PASSWORD (optional)
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectDatabase } from "../src/db.ts";
import {
  FIXTURE_DATABASE, FIXTURE_TIMEZONE, answerKey, assertOutside, assertLocalMongoUri, environmentMaterial, parseCases, seedBrokerRecovery, writeAnswerKey,
} from "../src/agents/fixtures/broker-recovery.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function option(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) values.push(args[++i]!);
    else if (args[i]?.startsWith(`${name}=`)) values.push(args[i]!.slice(name.length + 1));
  }
  return values;
}

async function main(args: string[]) {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error("Set MONGODB_URI to a local MongoDB, for example mongodb://127.0.0.1:27017.");
  assertLocalMongoUri(uri);
  const dbName = process.env.FIXTURE_DB?.trim() || FIXTURE_DATABASE;
  const cases = parseCases(option(args, "--case"));
  const keyPath = option(args, "--answer-key").at(-1) ?? join(tmpdir(), "vlm-broker-recovery", "answer-key.md");
  const envPath = option(args, "--environment").at(-1) ?? join(dirname(resolve(keyPath)), "environment.json");
  const forbidden = [repoRoot, process.env.DATASET_DIR?.trim() || join(repoRoot, "dataset")];
  // Check the output paths before touching the database.
  assertOutside(keyPath, forbidden);
  assertOutside(envPath, [repoRoot]);

  const database = await connectDatabase(uri, dbName);
  try {
    const password = process.env.FIXTURE_OPERATOR_PASSWORD?.trim();
    const result = await seedBrokerRecovery(database, { cases, ...(password ? { operatorPassword: password } : {}) });
    const key = await writeAnswerKey(keyPath, answerKey(cases), forbidden);
    const environment = await writeAnswerKey(envPath, JSON.stringify(environmentMaterial(cases), null, 2) + "\n", [repoRoot]);
    console.log(`Seeded ${result.cases.length} broker-recovery case(s) into ${dbName}: ${result.cases.map((c) => c.id).join(" ")}`);
    console.log(`Dashboard login: ${result.operator.username} / ${result.operator.password}`);
    console.log(`Answer key (facilitator only): ${key}`);
    console.log(`Environment material (handover notes, fake transport capture): ${environment}`);
    console.log(`Point the approved build at MONGODB_DB=${dbName} with DEFAULT_TIMEZONE=${FIXTURE_TIMEZONE}, the fake Telegram transport and LISTING_MAX_AGE_DAYS unset. Fixture bots stay disabled.`);
  } finally {
    await database.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
