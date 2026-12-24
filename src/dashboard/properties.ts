import type { FastifyPluginAsync, FastifyReply } from "fastify";
import type { UserDoc } from "../db.ts";
import { HOLD_LABELS, availableListing, datasetRevision, listedPhotoExists, rowHolds, mappedListingData, readInventorySnapshot, sourceRowKey, toListing, writeWorkspaceInventory } from "../agents/dataset.ts";
import { currentListingIds, transitionAppointment } from "../agents/appointments.ts";
import { APPOINTMENT_STATES, type AgentsStore, type DatasetDoc, type DatasetRowDoc } from "../agents/types.ts";
import type { ClientSession, WithId } from "mongodb";
import { formatDay, instantToWallClock, todayIn, wallClockToInstant } from "../time.ts";
import { field, notFound, parseId, render, type Form } from "./http.ts";

export const propertyRoutes: FastifyPluginAsync<{
  store: AgentsStore;
  timezoneOf(user: UserDoc): string;
  now(): Date;
  listingMaxAgeDays?: number;
  /** The Agents Dataset folder, used to check the photo files a Listing lists. */
  datasetDir?: string;
}> = async (app, { store, timezoneOf, now, listingMaxAgeDays, datasetDir }) => {
  const page = (reply: FastifyReply, view: string, data: Record<string, unknown>) =>
    render(reply, view, { workspace: true, activeSection: view === "property" ? "properties" : view, ...data });
  const editor = (reply: FastifyReply, dataset: WithId<DatasetDoc>, values: Record<string, string>, id: string | null, errors: Record<string, string> = {}, retired = false) =>
    page(reply, "property", { dataset, values, id, errors, retired, revision: datasetRevision(dataset), titleField: titleFieldOf(dataset) });
  const problem = (reply: FastifyReply, error: string) => page(reply, "workspace-error", { error });
  const mappedDataset = async (value: string, session?: ClientSession) => {
    const id = parseId(value);
    return id && await store.datasets.findOne({ _id: id, mapping: { $ne: null } }, { session });
  };

  app.setErrorHandler((error, request, reply) => {
    request.log.error("Property workspace request failed");
    const code = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 0;
    const status = code === 400 || code === 413 ? code : 503;
    return problem(reply.code(status), status === 503
      ? "The workspace is temporarily unavailable. Try again in a moment."
      : "The request was invalid or too large. Return to the workspace and try again.");
  });

  app.get<{ Querystring: { archived?: string; visibility?: string; q?: string; dataset?: string; page?: string; updated?: string } }>("/properties", async (request, reply) => {
    const visibility = request.query.visibility === "archived" ? "archived"
      : request.query.visibility === "all" || request.query.archived === "1" ? "all" : "active";
    const pageNumber = Number(request.query.page ?? 1);
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > 10_000) return problem(reply.code(400), "Choose a valid results page.");
    const search = String(request.query.q ?? "").trim().slice(0, 120);
    const pageSize = 24;
    const { datasets, dataset, properties, total } = await readInventorySnapshot(store, async (session) => {
      const datasets = await store.datasets.find({ mapping: { $ne: null } }, { session }).sort({ name: 1, _id: 1 }).toArray();
      const dataset = request.query.dataset ? datasets.find((d) => d._id.toHexString() === request.query.dataset) : datasets[0];
      if (!dataset) return { datasets, dataset, properties: [], total: 0 };
      const term = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const titleField = titleFieldOf(dataset);
      const searchQuery = { $or: [{ location: term }, { unitType: term }, ...(titleField ? [{ [`data.${titleField}`]: term }] : [])] };
      const archivedQuery = { $or: [{ archived: true }, { sourceRetired: true }] };
      const filters = [...(visibility === "archived" ? [archivedQuery] : []), ...(search ? [searchQuery] : [])];
      const query = { datasetId: dataset._id,
        ...(visibility === "active" ? availableListing : {}),
        ...(filters.length ? { $and: filters } : {}),
      };
      const rows = await store.rows.find(query, { session }).sort({ index: 1, _id: 1 }).skip((pageNumber - 1) * pageSize).limit(pageSize).toArray();
      const total = await store.rows.countDocuments(query, { session });
      const properties = rows.map((row) => ({ ...toListing(row, dataset.mapping),
        title: titleField ? row.data[titleField]?.trim() || row.location : row.location,
        archived: row.archived || row.sourceRetired, retired: row.sourceRetired,
        held: (row.holds ?? []).map((reason) => HOLD_LABELS[reason]), ref: row.sourceReference ?? row._id.toHexString().slice(-6),
      }));
      return { datasets, dataset, properties, total };
    });
    if (request.query.dataset && !dataset) return problem(reply.code(404), "That mapped dataset is unavailable.");
    const updated = request.query.updated;
    const notice = updated === "created" ? "Property added." : updated === "saved" ? "Property saved."
      : updated === "archived" ? "Property archived. It is hidden from customers." : updated === "restored" ? "Property restored." : "";
    return page(reply, "properties", { properties, dataset, datasets, total, pageNumber, pageSize, visibility, search, notice });
  });

  app.get<{ Querystring: { dataset?: string } }>("/properties/new", async (request, reply) => {
    const dataset = await mappedDataset(request.query.dataset ?? "");
    return dataset ? editor(reply, dataset, {}, null) : problem(reply.code(400), "Select a mapped dataset before adding a property.");
  });

  app.get<{ Params: { id: string } }>("/properties/:id", async (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return notFound(reply);
    const details = await readInventorySnapshot(store, async (session) => {
      const property = await store.rows.findOne({ _id: id }, { session });
      const dataset = property && await mappedDataset(String(property.datasetId), session);
      return property && dataset ? { property, dataset } : null;
    });
    return details ? editor(reply, details.dataset, details.property.data, String(id), {}, details.property.sourceRetired) : notFound(reply);
  });

  for (const url of ["/properties/new", "/properties/:id"]) {
    app.post<{ Params: { id?: string }; Body: Form }>(url, { bodyLimit: 65_536 }, async (request, reply) => {
      const id = request.params.id ? parseId(request.params.id) : null;
      const property = id && await store.rows.findOne({ _id: id });
      if (request.params.id && !property) return notFound(reply);
      if (property && property.sourceRetired) return problem(reply.code(409), "This Listing was withdrawn from the source file. Re-import it before editing.");
      const dataset = await mappedDataset(property ? String(property.datasetId) : field(request.body, "dataset"));
      if (!dataset?.mapping) return problem(reply.code(400), "Choose a mapped dataset.");
      if (field(request.body, "revision") !== datasetRevision(dataset)) {
        return problem(reply.code(409), "The dataset changed while this form was open. Reopen the property before editing.");
      }
      const data = Object.fromEntries(dataset.fields.map((name, index) => [name, field(request.body, `field${index}`)]));
      const mapping = dataset.mapping;
      const { location, unitType, price, images } = mappedListingData(data, mapping);
      const priceText = data[mapping.price] ?? "";
      const invalidImage = images.some((path) => !/^[\w./ -]+\.(?:png|jpe?g|webp|gif)$/i.test(path) ||
        path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "."));
      const errors = Object.fromEntries(Object.entries(data).filter(([, value]) => value.length > 1200)
        .map(([name]) => [name, "Use no more than 1,200 characters."]));
      if (!location || location.length > 200) errors[mapping.location] = "Enter a location with up to 200 characters.";
      if (!unitType || unitType.length > 100) errors[mapping.unit_type] = "Enter a unit type with up to 100 characters.";
      if (priceText && (price === null || price <= 0 || /-\s*\d/.test(priceText))) errors[mapping.price] = "Enter a positive rent, such as AED 9,500 / month.";
      if (invalidImage) errors[mapping.images] = "Use paths relative to the image folder, such as marina/front.jpg.";
      if (Object.keys(errors).length) return editor(reply.code(400), dataset, data, id?.toHexString() ?? null, errors);

      // Every save applies the import holds (#68), so an edit can release or add one.
      const missingPhoto = datasetDir === undefined
        // Without the Dataset folder the files cannot be checked, so an existing photo hold is kept.
        ? !!property?.holds?.includes("missing_photo")
        : (await Promise.all(images.map((image) => listedPhotoExists(datasetDir, image)))).includes(false);
      const holds = rowHolds(data, mapping, missingPhoto);
      const details = { data, location, unitType, price, images, workspaceManaged: true } satisfies Partial<DatasetRowDoc>;
      const saved = await writeWorkspaceInventory(store, dataset, async (session) => {
        if (property && id) {
          const sourceKey = property.sourceKey ?? (!property.workspaceManaged ? sourceRowKey(property.data) : undefined);
          const result = await store.rows.updateOne({ _id: id, datasetId: dataset._id, sourceRetired: { $ne: true } }, {
            $set: { ...details, ...(sourceKey ? { sourceKey } : {}), ...(holds.length ? { holds } : {}) },
            ...(holds.length ? {} : { $unset: { holds: "" } }),
          }, { session });
          return !!result.matchedCount;
        }
        await store.rows.insertOne({ ...details, ...(holds.length ? { holds } : {}), datasetId: dataset._id, index: 0 }, { session });
        return true;
      });
      if (!saved) return problem(reply.code(409), "The listing changed. Refresh Properties and try again.");
      return reply.redirect(`/properties?dataset=${dataset._id}&updated=${id ? "saved" : "created"}#workspace-notice`, 303);
    });
  }

  app.post<{ Params: { id: string }; Body: Form }>("/properties/:id/visibility", async (request, reply) => {
    const id = parseId(request.params.id);
    const action = field(request.body, "action");
    if (action !== "archive" && action !== "restore") return problem(reply.code(400), "Choose Archive or Restore.");
    const property = id && await store.rows.findOne({ _id: id });
    if (!property) return notFound(reply);
    if (property.sourceRetired) return problem(reply.code(409), "This Listing was withdrawn from the source file. Re-import it before restoring.");
    const dataset = await mappedDataset(String(property.datasetId));
    if (!dataset) return notFound(reply);
    const saved = await writeWorkspaceInventory(store, dataset, async (session) => {
      const filter = { _id: property._id, datasetId: dataset._id, sourceRetired: { $ne: true } };
      const current = await store.rows.findOne(filter, { session });
      if (!current) return null;
      const sourceKey = current.sourceKey ?? (!current.workspaceManaged ? sourceRowKey(current.data) : undefined);
      return store.rows.updateOne(filter, {
        $set: { archived: action === "archive", workspaceManaged: true, ...(sourceKey ? { sourceKey } : {}) },
      }, { session });
    });
    if (!saved?.matchedCount) return problem(reply.code(409), "The listing changed. Refresh Properties and try again.");
    const visibility = action === "archive" ? "archived" : "active";
    return reply.redirect(`/properties?dataset=${property.datasetId}&visibility=${visibility}&updated=${action === "archive" ? "archived" : "restored"}#workspace-notice`, 303);
  });

  app.get<{ Querystring: { month?: string; state?: string; updated?: string } }>("/appointments", async (request, reply) => {
    const timezone = timezoneOf(request.user);
    const at = now();
    const today = todayIn(at, timezone).date;
    const month = request.query.month ?? today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < "1900-01" || month > "2100-12") {
      return problem(reply.code(400), "Choose a month between January 1900 and December 2100.");
    }
    const first = new Date(`${month}-01T00:00:00Z`);
    const adjacent = (change: number) => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + change, 1));
    const previousMonth = adjacent(-1).toISOString().slice(0, 7);
    const nextMonth = adjacent(1).toISOString().slice(0, 7);
    const start = wallClockToInstant(`${month}-01`, "00:00", timezone);
    const end = wallClockToInstant(`${nextMonth}-01`, "00:00", timezone);
    const appointments = await store.appointments.find({ scheduledFor: { $gte: start, $lt: end } })
      .sort({ scheduledFor: 1, _id: 1 }).toArray();
    const state = APPOINTMENT_STATES.find((item) => item === request.query.state);
    const entries = appointments.filter((entry) => !state || entry.state === state)
      .map((entry) => ({ ...entry, ...instantToWallClock(entry.scheduledFor, timezone) }));
    const byDay = new Map<string, typeof entries>();
    for (const entry of entries) {
      const group = byDay.get(entry.date);
      if (group) group.push(entry);
      else byDay.set(entry.date, [entry]);
    }
    const notice = request.query.updated === "confirmed" ? "Appointment confirmed."
      : request.query.updated === "declined" ? "Appointment declined." : "";
    const days = Array.from({ length: new Date(+adjacent(1) - 86400_000).getUTCDate() }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, "0")}`;
      return { date, label: formatDay(date), number: i + 1, entries: byDay.get(date) ?? [] };
    });
    return page(reply, "appointments", {
      today, timezone, month, nextMonth, previousMonth, entries, days, notice, state, states: APPOINTMENT_STATES,
      availableListings: await currentListingIds(store, entries, listingMaxAgeDays, at),
      label: first.toLocaleDateString("en-GB", { timeZone: "UTC", month: "long", year: "numeric" }),
      firstColumn: (first.getUTCDay() + 6) % 7 + 1,
    });
  });

  app.post<{ Params: { id: string }; Body: Form }>("/appointments/:id/status", async (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return notFound(reply);
    const to = field(request.body, "status");
    if (to !== "confirmed" && to !== "declined") return problem(reply.code(400), "Choose Confirm or Decline.");
    const appointment = await store.appointments.findOne({ _id: id, "customer.channel": "sip" });
    if (!appointment) return notFound(reply);
    const result = await transitionAppointment(store, id, to, {}, now);
    if (!result.ok && result.reason === "slot-taken") return problem(reply.code(409), "Another viewing is already confirmed at this time. Decline this one or agree another time.");
    if (!result.ok) return problem(reply.code(409), "This appointment has changed. Reopen the calendar for its current status.");
    const month = instantToWallClock(appointment.scheduledFor, timezoneOf(request.user)).date.slice(0, 7);
    return reply.redirect(`/appointments?month=${month}&updated=${to}#workspace-notice`, 303);
  });
};

function titleFieldOf(dataset: DatasetDoc) {
  return dataset.fields.find((name) => /^(?:title|name|property[_ ]name|listing[_ ]title)$/i.test(name));
}
