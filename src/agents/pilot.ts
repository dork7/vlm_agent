import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { ObjectId } from "mongodb";
import { ConfigError } from "../config.ts";
import type { Database, UserDoc } from "../db.ts";

export type Pilot = {
  databaseName: string;
  datasetDir: string;
  operatorIds: ReadonlySet<string>;
};

/** Each pilot deployment has one shared agency workspace and a fixed set of named operators. */
export function loadPilot(env: NodeJS.ProcessEnv): Pilot | undefined {
  const id = env.AGENTS_PILOT_ID?.trim();
  const root = env.AGENTS_PILOT_DATASET_ROOT?.trim();
  const operators = env.AGENTS_PILOT_OPERATOR_IDS?.trim();
  if (!id && !root && !operators) return;
  if (!id || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
    throw new ConfigError("AGENTS_PILOT_ID must be 1–32 lowercase letters, digits or hyphens, starting with a letter or digit.");
  }
  if (!root || !isAbsolute(root)) throw new ConfigError("AGENTS_PILOT_DATASET_ROOT must be an absolute path.");
  const operatorIds = operators?.split(",").map((value) => value.trim().toLowerCase());
  if (!operatorIds?.every((value) => /^[a-f0-9]{24}$/.test(value))) {
    throw new ConfigError("AGENTS_PILOT_OPERATOR_IDS must list one or more dashboard User ObjectIds.");
  }
  const databaseName = `vlm_pilot_${id}`;
  if (env.MONGODB_DB?.trim() && env.MONGODB_DB.trim() !== databaseName) {
    throw new ConfigError(`AGENTS_PILOT_ID requires MONGODB_DB to be unset or set to ${databaseName}.`);
  }
  return { databaseName, datasetDir: join(root, id), operatorIds: new Set(operatorIds) };
}

/** Complete pilot provisioning before starting any console or background workers. */
export async function preparePilot(pilot: Pilot, database: Database): Promise<void> {
  if (database.db.databaseName !== pilot.databaseName) throw new ConfigError("Connect to the configured pilot database.");
  const ids = Array.from(pilot.operatorIds, (id) => new ObjectId(id));
  const admins = await database.users.countDocuments({ _id: { $in: ids }, isAdmin: true });
  if (admins !== ids.length) {
    throw new ConfigError("Provision every AGENTS_PILOT_OPERATOR_IDS dashboard administrator in the pilot database before starting the pilot.");
  }
  await mkdir(pilot.datasetDir, { recursive: true, mode: 0o700 });
  const directory = await lstat(pilot.datasetDir);
  if (!directory.isDirectory() || await realpath(pilot.datasetDir) !== pilot.datasetDir) {
    throw new ConfigError("Use a physical AGENTS_PILOT_DATASET_ROOT and pilot Dataset directory without symlinks.");
  }
}

export function isPilotOperator(user: UserDoc, pilot: Pilot): boolean {
  return user.isAdmin && user._id !== undefined && pilot.operatorIds.has(String(user._id));
}
