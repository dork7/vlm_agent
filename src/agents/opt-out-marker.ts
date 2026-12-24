import { createHmac, randomBytes } from "node:crypto";
import type { Db } from "mongodb";
import type { ChatKey } from "./takeover.ts";

/**
 * Opt-out markers (#86): a purge removes the takeover record, so it first leaves one of these behind for every opted-out
 * chat. A marker is a keyed hash of bot, channel and chat ID plus the time; it holds no message text and cannot be read
 * back into a chat ID without the key. While a marker exists the chat stays suppressed, as if the opt-out were still on
 * its takeover record; an admin clearing the suppression removes it.
 *
 * The key is a deployment secret, OPT_OUT_MARKER_SECRET (#96), so reading the database alone is not enough to brute-force
 * a chat ID from a marker. Before #96 the key was a random salt stored in `agentSettings`; see
 * docs/agents-pilot-setup.md, "Opt-out marker secret", for moving an existing deployment over without losing an opt-out.
 */
export const OPT_OUT_MARKERS = "agentOptOutMarkers";
export const OPT_OUT_SECRET_ENV = "OPT_OUT_MARKER_SECRET";
/** Shortest secret accepted: 32 characters, such as the 64 hex characters of `openssl rand -hex 32`. */
export const MIN_OPT_OUT_SECRET_LENGTH = 32;
/** The value .env.example ships with; refused so a copied example file never becomes a real key. */
export const OPT_OUT_SECRET_PLACEHOLDER = "replace-with-output-of-openssl-rand-hex-32";
export const LEGACY_SETTINGS = "agentSettings";
export const LEGACY_SALT_ID = "opt-out-marker-salt";

export type OptOutMarkerDoc = { _id: string; at: Date };
export class OptOutSecretError extends Error {}

const isDuplicateKey = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 11000;
const keys = new WeakMap<Db, Promise<string>>();
const legacySettings = (db: Db) => db.collection<{ _id: string; value: string }>(LEGACY_SETTINGS);

/** Holds HMAC(key, VERIFIER_INPUT), never the key, so startup can tell whether a key matches the existing markers. */
export const KEY_CHECK_ID = "opt-out-marker-check";
const VERIFIER_INPUT = "opt-out-marker-check";
const verifierOf = (key: string) => createHmac("sha256", key).update(VERIFIER_INPUT).digest("hex");
const anyMarker = async (db: Db) => (await markers(db).countDocuments({}, { limit: 1 })) > 0;
const SEE_DOCS = `see docs/agents-pilot-setup.md, "Opt-out marker secret"`;

/**
 * Pre-#96 behaviour, kept for local development and tests only: one random salt per database, stored in settings.
 * A fresh salt is never created while markers exist (#96 verify): it would silently lift every kept opt-out.
 */
async function legacySalt(db: Db): Promise<string> {
  const settings = legacySettings(db);
  const existing = await settings.findOne({ _id: LEGACY_SALT_ID });
  if (existing) return existing.value;
  if (await anyMarker(db)) {
    throw new OptOutSecretError(`Opt-out markers exist but no key is available to read them. Set ${OPT_OUT_SECRET_ENV} to the key they were made with (${SEE_DOCS}).`);
  }
  await settings.updateOne({ _id: LEGACY_SALT_ID }, { $setOnInsert: { value: randomBytes(32).toString("hex") } }, { upsert: true }).catch((error) => {
    if (!isDuplicateKey(error)) throw error;
  });
  const doc = await settings.findOne({ _id: LEGACY_SALT_ID });
  if (!doc) throw new Error("Opt-out marker salt is missing.");
  return doc.value;
}

function keyOf(db: Db): Promise<string> {
  let key = keys.get(db);
  if (!key) {
    key = legacySalt(db);
    key.catch(() => keys.delete(db));
    keys.set(db, key);
  }
  return key;
}

export type OptOutSecretSource = "secret" | "migrated" | "legacy-salt";

/**
 * Chooses the marker key for this database at startup (#96).
 * - With a secret: if the database still holds a pre-#96 salt, the secret must equal it while any marker exists (the
 *   documented migration), and the stored copy is then deleted.
 * - Without a secret: refused in production; elsewhere the stored salt is used as before, and none is created while
 *   markers exist.
 * Either way, the stored key check (an HMAC of a fixed string, not the key) must match the chosen key while markers
 * exist, so a mistyped, changed or dropped secret fails startup instead of silently lifting every kept opt-out.
 */
export async function prepareOptOutSecret(db: Db, options: { secret?: string | undefined; production?: boolean }): Promise<OptOutSecretSource> {
  let secret = options.secret?.trim() || undefined;
  if (secret === OPT_OUT_SECRET_PLACEHOLDER) {
    if (options.production) throw new OptOutSecretError(`${OPT_OUT_SECRET_ENV} is still the .env.example placeholder; generate one with: openssl rand -hex 32`);
    // A copied .env.example works in development, falling back to the stored salt.
    secret = undefined;
  }
  if (!secret && options.production) throw new OptOutSecretError(`${OPT_OUT_SECRET_ENV} is required in production (${SEE_DOCS}).`);
  if (secret && secret.length < MIN_OPT_OUT_SECRET_LENGTH) {
    throw new OptOutSecretError(`${OPT_OUT_SECRET_ENV} must be at least ${MIN_OPT_OUT_SECRET_LENGTH} characters; generate one with: openssl rand -hex 32`);
  }
  const settings = legacySettings(db);
  const [legacy, check, markersExist] = await Promise.all([settings.findOne({ _id: LEGACY_SALT_ID }), settings.findOne({ _id: KEY_CHECK_ID }), anyMarker(db)]);
  if (secret && legacy && legacy.value !== secret && markersExist) {
    throw new OptOutSecretError(
      `${OPT_OUT_SECRET_ENV} does not match the opt-out marker salt still stored in ${LEGACY_SETTINGS}, and opt-out markers exist. `
      + `Set ${OPT_OUT_SECRET_ENV} to the stored salt so existing opt-outs stay in force (${SEE_DOCS}).`,
    );
  }
  // Throws rather than create a salt while markers exist.
  const key = secret ?? (legacy ? legacy.value : await legacySalt(db));
  if (check && check.value !== verifierOf(key) && markersExist) {
    throw new OptOutSecretError(
      secret
        ? `${OPT_OUT_SECRET_ENV} does not match the key the existing opt-out markers were made with. Restore the previous value so kept opt-outs stay in force (${SEE_DOCS}).`
        : `Opt-out markers were made with ${OPT_OUT_SECRET_ENV}, which is not set. Set it to the previous value so kept opt-outs stay in force (${SEE_DOCS}).`,
    );
  }
  await settings.updateOne({ _id: KEY_CHECK_ID }, { $set: { value: verifierOf(key) } }, { upsert: true });
  let source: OptOutSecretSource = secret ? "secret" : "legacy-salt";
  if (secret && legacy) {
    // The key now lives only in the deployment secret.
    await settings.deleteOne({ _id: LEGACY_SALT_ID });
    if (legacy.value === secret) source = "migrated";
  }
  keys.set(db, Promise.resolve(key));
  return source;
}

const hmac = async (db: Db, text: string) => createHmac("sha256", await keyOf(db)).update(text).digest("hex");

export async function markerId(db: Db, key: ChatKey): Promise<string> {
  return hmac(db, `${key.botId}\n${key.channel}\n${key.chatId}`);
}

/**
 * Keyed reference to a purge subject, held only on an incomplete purge audit entry so a rerun can find and complete it
 * (#96). Domain-separated from marker IDs, which are per bot.
 */
export async function purgeSubjectRef(db: Db, subject: { channel: string; chatId: string }): Promise<string> {
  return hmac(db, `customer-purge\n${subject.channel}\n${subject.chatId}`);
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
