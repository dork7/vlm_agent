import { createHmac, randomBytes } from "node:crypto";
import type { Db } from "mongodb";
import type { ChatKey } from "./takeover.ts";

/**
 * Opt-out markers (#86): a purge removes the takeover record, so it first leaves one of these behind for every opted-out
 * chat. A marker is a salted hash of bot, channel and chat ID plus the time; it holds no message text and cannot be read
 * back into a chat ID without the salt. While a marker exists the chat stays suppressed, as if the opt-out were still on
 * its takeover record; an admin clearing the suppression removes it.
 */
export const OPT_OUT_MARKERS = "agentOptOutMarkers";
const SETTINGS = "agentSettings";
const SALT_ID = "opt-out-marker-salt";

export type OptOutMarkerDoc = { _id: string; at: Date };

const isDuplicateKey = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 11000;
const salts = new WeakMap<Db, Promise<string>>();

/** One random salt per database, created on first use and kept in the settings collection. */
function saltOf(db: Db): Promise<string> {
  let salt = salts.get(db);
  if (!salt) {
    salt = (async () => {
      const settings = db.collection<{ _id: string; value: string }>(SETTINGS);
      await settings.updateOne({ _id: SALT_ID }, { $setOnInsert: { value: randomBytes(32).toString("hex") } }, { upsert: true }).catch((error) => {
        if (!isDuplicateKey(error)) throw error;
      });
      const doc = await settings.findOne({ _id: SALT_ID });
      if (!doc) throw new Error("Opt-out marker salt is missing.");
      return doc.value;
    })();
    salt.catch(() => salts.delete(db));
    salts.set(db, salt);
  }
  return salt;
}

export async function markerId(db: Db, key: ChatKey): Promise<string> {
  return createHmac("sha256", await saltOf(db)).update(`${key.botId}\n${key.channel}\n${key.chatId}`).digest("hex");
}

const markers = (db: Db) => db.collection<OptOutMarkerDoc>(OPT_OUT_MARKERS);

/** Records that this chat opted out; keeps the earliest time if one is already recorded. */
export async function rememberOptOut(db: Db, key: ChatKey, at: Date): Promise<void> {
  try {
    await markers(db).updateOne({ _id: await markerId(db, key) }, { $setOnInsert: { at } }, { upsert: true });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
}

export async function findOptOut(db: Db, key: ChatKey): Promise<OptOutMarkerDoc | null> {
  return markers(db).findOne({ _id: await markerId(db, key) });
}

export async function forgetOptOut(db: Db, key: ChatKey): Promise<void> {
  await markers(db).deleteOne({ _id: await markerId(db, key) });
}
