import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api } from "grammy";
import type { ObjectId } from "mongodb";
import { insideFolder, mappedListingData, parsePrice, writeWorkspaceInventory } from "./dataset.ts";
import { FIELD_ROLES, type AgentBotDoc, type AgentsStore, type DatasetDoc, type DatasetRowDoc, type Listing, type ListingDraftDoc } from "./types.ts";
import { formatListingRent } from "./quotes.ts";

/** Fetches a Telegram photo's bytes by file id. */
export type DownloadPhoto = (fileId: string, token: string, api: Pick<Api, "getFile">) => Promise<Uint8Array>;

/** One message to the Property Agent: plain text, text with the draft's buttons, or the draft shown as a Listing card. */
export type DraftStep = { text: string; buttons?: boolean } | { card: Listing };

const MAX_PHOTOS = 6;
const MAX_PHOTO_BYTES = 20_000_000;
const MAX_VALUE = 1200;
// Filled in by code so a chat Listing is current under the pilot freshness rules.
const AUTO_FIELDS = new Set(["status", "updated_at"]);
const START = /^(?:\/addproperty(?:@\w+)?|(?:i want to |i'd like to |please )?add a (?:new )?(?:property|listing))[.!]?$/i;
const CANCEL = /^\/cancel(?:@\w+)?$/i;
const SKIP = /^\/skip(?:@\w+)?$/i;
const DONE = /^\/done(?:@\w+)?$/i;
const UNIT_TYPE = /^(?:studio|[1-9]BHK)$/;

const defaultDownload: DownloadPhoto = async (fileId, token, api) => {
  const file = await api.getFile(fileId);
  if (!file.file_path) throw new Error("Telegram did not return a file path.");
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok) throw new Error(`Photo download failed with ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
};

function roleOf(dataset: DatasetDoc, field: string) {
  return FIELD_ROLES.find((role) => dataset.mapping?.[role] === field);
}

/** Fields asked for in order: the four required roles, then every other field as optional. Images come last, as photos. */
export function draftFields(dataset: DatasetDoc): string[] {
  const mapping = dataset.mapping;
  if (!mapping) return [];
  const required = [mapping.location, mapping.unit_type, mapping.price, mapping.payment];
  const optional = dataset.fields.filter((field) => !roleOf(dataset, field) && !AUTO_FIELDS.has(field));
  return [...new Set([...required, ...optional])];
}

/** The problem with an answer, or null when it can be stored. */
function checkValue(dataset: DatasetDoc, field: string, value: string): string | null {
  const role = roleOf(dataset, field);
  if (value.length > MAX_VALUE) return "Use no more than 1,200 characters.";
  if (role && !value) return `${field} is required.`;
  if (role === "location" && value.length > 200) return "Enter a location with up to 200 characters.";
  if (role === "price") {
    const price = parsePrice(value);
    if (price === null || price <= 0 || /-\s*\d/.test(value)) return "Enter a positive rent containing a number, such as AED 9,500 / month.";
  }
  if (role === "unit_type" && !UNIT_TYPE.test(mappedListingData({ [field]: value }, { ...dataset.mapping!, unit_type: field }).unitType)) {
    return "Enter a unit type such as studio, 1BHK or 2BHK.";
  }
  return null;
}

function draftListing(draft: ListingDraftDoc, dataset: DatasetDoc): Listing {
  const mapping = dataset.mapping!;
  const data = { ...draft.data, [mapping.images]: draft.images.join("|") };
  const mapped = mappedListingData(data, mapping);
  return {
    id: "draft", location: mapped.location, unitType: mapped.unitType, price: mapped.price,
    priceText: formatListingRent(data[mapping.price] ?? ""), payment: data[mapping.payment] ?? "", images: mapped.images, data,
  };
}

/** The Property Agent's add-a-Listing conversation (ticket 14): code asks and checks each field, and nothing is written to the Dataset before Save. */
export function createListingDrafts(options: { store: AgentsStore; botId: ObjectId; datasetDir: string; downloadPhoto?: DownloadPhoto; now?: () => Date }) {
  const { store, botId, datasetDir, now = () => new Date() } = options;
  const download = options.downloadPhoto ?? defaultDownload;
  const key = (agentId: number) => ({ botId, agentId });
  const isAgent = (bot: AgentBotDoc, agentId: number) => bot.propertyAgent.telegramId !== null && bot.propertyAgent.telegramId === agentId;

  const ask = (draft: ListingDraftDoc, dataset: DatasetDoc): DraftStep => {
    const field = draftFields(dataset)[draft.fieldIndex];
    if (field) return { text: `Enter ${field}${roleOf(dataset, field) ? "" : " (or /skip)"}. Type /cancel to stop.` };
    return { text: `Send 1 to ${MAX_PHOTOS} Listing photos, then type /done.` };
  };
  const summary = (draft: ListingDraftDoc, dataset: DatasetDoc): DraftStep[] => {
    const optional = Object.entries(draft.data).filter(([field, value]) => !roleOf(dataset, field) && value).map(([field, value]) => `${field}: ${value}`);
    return [
      { card: draftListing(draft, dataset) },
      { text: `This is how customers will see the Listing.${optional.length ? `\nOther details: ${optional.join(", ")}` : ""}\nSave it, edit a field or cancel.`, buttons: true },
    ];
  };
  const discardPhotos = async (draft: ListingDraftDoc) => {
    for (const image of draft.images) {
      const path = insideFolder(datasetDir, image);
      if (path) await unlink(path).catch(() => undefined);
    }
  };
  const cancel = async (draft: ListingDraftDoc): Promise<DraftStep[]> => {
    await store.listingDrafts.deleteOne(key(draft.agentId));
    await discardPhotos(draft);
    return [{ text: "Listing draft cancelled. Nothing was saved." }];
  };
  const draftDataset = async (bot: AgentBotDoc, draft: ListingDraftDoc) => {
    const dataset = await store.datasets.findOne({ _id: draft.datasetId });
    return dataset?.mapping && bot.datasetId?.equals(draft.datasetId) ? dataset : null;
  };

  return {
    /** Returns the replies for a draft message, or null when the text is not part of a draft and goes to the engine. */
    async handleText(bot: AgentBotDoc, agentId: number, text: string): Promise<DraftStep[] | null> {
      const draft = await store.listingDrafts.findOne(key(agentId));
      if (START.test(text)) {
        if (!isAgent(bot, agentId)) return [{ text: "Adding Listings is only available to this bot's Property Agent." }];
        const dataset = bot.datasetId ? await store.datasets.findOne({ _id: bot.datasetId }) : null;
        if (!dataset?.mapping) return [{ text: "Connect a mapped Dataset to this bot in the console before adding Listings." }];
        if (draft && draft.datasetId.equals(dataset._id)) {
          return [{ text: "Resuming your Listing draft." }, ...(draft.stage === "summary" ? summary(draft, dataset) : [ask(draft, dataset)])];
        }
        if (draft) await cancel(draft);
        const fresh: ListingDraftDoc = { botId, agentId, datasetId: dataset._id, fieldIndex: 0, data: {}, images: [], stage: "fields" };
        await store.listingDrafts.insertOne(fresh);
        return [{ text: "Let's add a Listing. I'll ask for each detail in turn." }, ask(fresh, dataset)];
      }
      if (!draft) return null;
      if (CANCEL.test(text)) return cancel(draft);
      const dataset = isAgent(bot, agentId) ? await draftDataset(bot, draft) : null;
      if (!dataset) {
        await cancel(draft);
        return [{ text: "This Listing draft is no longer valid, so it was discarded. Start again with /addproperty." }];
      }
      const mapping = dataset.mapping!;
      if (draft.stage === "edit") {
        const field = dataset.fields.find((name) => name.toLowerCase() === text.toLowerCase() && !AUTO_FIELDS.has(name));
        if (!field) return [{ text: `Choose a field: ${dataset.fields.filter((name) => !AUTO_FIELDS.has(name)).join(", ")}` }];
        if (field === mapping.images) {
          await discardPhotos(draft);
          await store.listingDrafts.updateOne(key(agentId), { $set: { images: [], stage: "photos" }, $unset: { editingField: "" } });
          return [{ text: `Send 1 to ${MAX_PHOTOS} replacement photos, then type /done.` }];
        }
        await store.listingDrafts.updateOne(key(agentId), { $set: { stage: "summary", editingField: field } });
        return [{ text: `Enter a new value for ${field}${roleOf(dataset, field) ? "" : " (or /skip to clear it)"}.` }];
      }
      if (draft.stage === "summary" && draft.editingField) {
        const field = draft.editingField;
        const value = SKIP.test(text) ? "" : text.trim();
        const problem = checkValue(dataset, field, value);
        if (problem) return [{ text: problem }];
        const updated = { ...draft, data: { ...draft.data, [field]: value } };
        await store.listingDrafts.updateOne(key(agentId), { $set: { data: updated.data }, $unset: { editingField: "" } });
        return summary(updated, dataset);
      }
      if (draft.stage === "photos") {
        if (!DONE.test(text)) return [{ text: "Send a photo, type /done to review, or /cancel." }];
        if (!draft.images.length) return [{ text: "Send at least one photo before /done." }];
        await store.listingDrafts.updateOne(key(agentId), { $set: { stage: "summary" } });
        return summary(draft, dataset);
      }
      if (draft.stage === "summary") return [{ text: "Use Save, Edit field or Cancel below the summary." }];

      const fields = draftFields(dataset);
      const field = fields[draft.fieldIndex];
      if (!field) {
        await store.listingDrafts.updateOne(key(agentId), { $set: { stage: "photos" } });
        return [ask(draft, dataset)];
      }
      const skipping = SKIP.test(text);
      if (skipping && roleOf(dataset, field)) return [{ text: `${field} is required.` }];
      const value = skipping ? "" : text.trim();
      const problem = checkValue(dataset, field, value);
      if (problem) return [{ text: problem }];
      const next: ListingDraftDoc = { ...draft, data: { ...draft.data, [field]: value }, fieldIndex: draft.fieldIndex + 1 };
      next.stage = next.fieldIndex >= fields.length ? "photos" : "fields";
      await store.listingDrafts.updateOne(key(agentId), { $set: { data: next.data, fieldIndex: next.fieldIndex, stage: next.stage } });
      return [ask(next, dataset)];
    },

    /** Saves a photo for a draft that is collecting photos; anything else is explained and nothing is stored. */
    async handlePhoto(bot: AgentBotDoc, agentId: number, fileId: string, api: Pick<Api, "getFile">): Promise<DraftStep[]> {
      const draft = await store.listingDrafts.findOne(key(agentId));
      if (!isAgent(bot, agentId) || !draft || draft.stage !== "photos") {
        return [{ text: isAgent(bot, agentId) ? "Start /addproperty before sending Listing photos." : "Sorry, I can't use photos here." }];
      }
      if (draft.images.length >= MAX_PHOTOS) return [{ text: `${MAX_PHOTOS} photos is the limit. Type /done to review.` }];
      let bytes: Uint8Array;
      try {
        bytes = await download(fileId, bot.token, api);
      } catch {
        return [{ text: "I couldn't download that photo. Please send it again." }];
      }
      // Telegram re-encodes photos as JPEG; anything else is not a photo.
      if (bytes.length < 4 || bytes.length > MAX_PHOTO_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
        return [{ text: "That doesn't look like a photo. Please send it as a Telegram photo." }];
      }
      const image = `images/chat-${randomUUID()}.jpg`;
      await mkdir(join(datasetDir, "images"), { recursive: true });
      await writeFile(join(datasetDir, image), bytes);
      const saved = await store.listingDrafts.updateOne({ ...key(agentId), stage: "photos", [`images.${MAX_PHOTOS - 1}`]: { $exists: false } }, { $push: { images: image } });
      if (!saved.modifiedCount) {
        await unlink(join(datasetDir, image)).catch(() => undefined);
        return [{ text: `${MAX_PHOTOS} photos is the limit. Type /done to review.` }];
      }
      return [{ text: `Photo ${draft.images.length + 1} saved. Send another or type /done.` }];
    },

    /** Save, Edit field or Cancel under the summary. */
    async handleButton(bot: AgentBotDoc, agentId: number, action: string): Promise<{ notice?: string; steps: DraftStep[] }> {
      const draft = await store.listingDrafts.findOne(key(agentId));
      if (!isAgent(bot, agentId) || !draft) return { notice: "No active Listing draft.", steps: [] };
      if (action === "cancel") return { notice: "Cancelled", steps: await cancel(draft) };
      const dataset = await draftDataset(bot, draft);
      if (!dataset) return { notice: "Draft discarded", steps: await cancel(draft) };
      if (draft.stage !== "summary") return { notice: "Finish the draft first.", steps: [] };
      if (action === "edit") {
        await store.listingDrafts.updateOne(key(agentId), { $set: { stage: "edit" }, $unset: { editingField: "" } });
        return { steps: [{ text: `Which field? ${dataset.fields.filter((name) => !AUTO_FIELDS.has(name)).join(", ")}` }] };
      }
      if (action !== "save") return { notice: "Unknown action.", steps: [] };
      const mapping = dataset.mapping!;
      const problems = draftFields(dataset).map((field) => checkValue(dataset, field, draft.data[field] ?? "")).filter(Boolean);
      if (problems.length || !draft.images.length || draft.images.length > MAX_PHOTOS) {
        return { notice: "The draft needs correcting before Save.", steps: [{ text: `${problems[0] ?? "Add 1 to 6 photos."} Use Edit field to fix it.` }] };
      }
      const data: Record<string, string> = { ...draft.data, [mapping.images]: draft.images.join("|") };
      if (dataset.fields.includes("status") && !data.status) data.status = "active";
      if (dataset.fields.includes("updated_at")) data.updated_at = now().toISOString();
      const row: DatasetRowDoc = { datasetId: dataset._id, index: 0, data, ...mappedListingData(data, mapping), workspaceManaged: true, source: "chat" };
      const saved = await writeWorkspaceInventory(store, dataset, async (session) => {
        await store.rows.insertOne(row, session ? { session } : {});
        return true;
      });
      if (!saved) return { notice: "The Dataset changed. Tap Save again.", steps: [] };
      await store.listingDrafts.deleteOne(key(agentId));
      return { notice: "Saved", steps: [{ text: "Listing saved. Customers can find it in search now." }] };
    },
  };
}
