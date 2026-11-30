import type { FastifyPluginAsync, FastifyReply } from "fastify";
import type { UserDoc } from "../db.ts";
import { parsePrice, sourceRowKey, splitImages, toListing } from "../agents/dataset.ts";
import { normalizeUnitType } from "../agents/unit-type.ts";
import { transitionAppointment } from "../agents/appointments.ts";
import type { AgentsStore, DatasetDoc, DatasetRowDoc } from "../agents/types.ts";
import type { WithId } from "mongodb";
import { formatDay, instantToWallClock, todayIn, wallClockToInstant } from "../time.ts";
import { field, notFound, parseId, render, type Form } from "./http.ts";

export const propertyRoutes: FastifyPluginAsync<{
  store: AgentsStore;
  timezoneOf(user: UserDoc): string;
  now(): Date;
}> = async (app, { store, timezoneOf, now }) => {
  const page = (reply: FastifyReply, view: string, data: Record<string, unknown>) =>
    render(reply, view, { workspace: true, activeSection: view === "property" ? "properties" : view, ...data });
  const editor = (reply: FastifyReply, dataset: WithId<DatasetDoc>, values: Record<string, string>, id: string | null, error?: string) =>
    page(reply, "property", { dataset, values, id, error });
  const problem = (reply: FastifyReply, error: string) => page(reply, "workspace-error", { error });
  const mappedDataset = async (value: string) => {
    const id = parseId(value);
    return id && await store.datasets.findOne({ _id: id, mapping: { $ne: null } });
  };

  app.setErrorHandler((error, request, reply) => {
    request.log.error("Property workspace request failed");
    const code = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 0;
    const status = code === 400 || code === 413 ? code : 503;
    return problem(reply.code(status), status === 503
      ? "The workspace is temporarily unavailable. Try again in a moment."
      : "The request was invalid or too large. Return to the workspace and try again.");
  });

  app.get<{ Querystring: { archived?: string; dataset?: string; page?: string } }>("/properties", async (request, reply) => {
    const includeArchived = request.query.archived === "1";
    const datasets = await store.datasets.find({ mapping: { $ne: null } }).sort({ name: 1, _id: 1 }).toArray();
    const dataset = request.query.dataset ? datasets.find((d) => d._id.toHexString() === request.query.dataset) : datasets[0];
    if (request.query.dataset && !dataset) return problem(reply.code(404), "That mapped dataset is unavailable.");
    const pageNumber = Number(request.query.page ?? 1);
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > 10_000) return problem(reply.code(400), "Choose a valid results page.");
    const query = { datasetId: dataset?._id, ...(includeArchived ? {} : { archived: { $ne: true } }) };
    const pageSize = 24;
    const [rows, total] = dataset ? await Promise.all([
      store.rows.find(query).sort({ index: 1, _id: 1 }).skip((pageNumber - 1) * pageSize).limit(pageSize).toArray(),
      store.rows.countDocuments(query),
    ]) : [[], 0] as const;
    const properties = rows.map((row) => ({ ...toListing(row, dataset?.mapping ?? null), archived: row.archived }));
    return page(reply, "properties", { properties, dataset, datasets, total, pageNumber, pageSize, includeArchived });
  });

  app.get<{ Querystring: { dataset?: string } }>("/properties/new", async (request, reply) => {
    const dataset = await mappedDataset(request.query.dataset ?? "");
    return dataset ? editor(reply, dataset, {}, null) : problem(reply.code(400), "Select a mapped dataset before adding a property.");
  });

  app.get<{ Params: { id: string } }>("/properties/:id", async (request, reply) => {
    const id = parseId(request.params.id);
    const property = id && await store.rows.findOne({ _id: id });
    const dataset = property && await mappedDataset(String(property.datasetId));
    return property && dataset ? editor(reply, dataset, property.data, String(id)) : notFound(reply);
  });

  for (const url of ["/properties/new", "/properties/:id"]) {
    app.post<{ Params: { id?: string }; Body: Form }>(url, { bodyLimit: 65_536 }, async (request, reply) => {
      const id = request.params.id ? parseId(request.params.id) : null;
      const property = id && await store.rows.findOne({ _id: id });
      if (request.params.id && !property) return notFound(reply);
      const dataset = await mappedDataset(property ? String(property.datasetId) : field(request.body, "dataset"));
      if (!dataset?.mapping) return problem(reply.code(400), "Choose a mapped dataset.");
      if (field(request.body, "revision") !== dataset.importedAt.toISOString()) {
        return problem(reply.code(409), "The dataset changed while this form was open. Reopen the property before editing.");
      }
      const data = Object.fromEntries(dataset.fields.map((name, index) => [name, field(request.body, `field${index}`)]));
      const mapping = dataset.mapping;
      const location = data[mapping.location] ?? "";
      const unitType = normalizeUnitType(data[mapping.unit_type] ?? "");
      const priceText = data[mapping.price] ?? "";
      const price = parsePrice(priceText);
      const images = splitImages(data[mapping.images] ?? "");
      const invalidImage = images.some((path) => !/^[\w./ -]+\.(?:png|jpe?g|webp|gif)$/i.test(path) ||
        path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "."));
      if (!location || !unitType || location.length > 200 || unitType.length > 100 ||
          (priceText && (price === null || price <= 0 || /^-/.test(priceText))) ||
          Object.values(data).some((value) => value.length > 1200) || invalidImage) {
        return editor(reply.code(400), dataset, data, id?.toHexString() ?? null,
          "Enter a location and unit type. Optional rent must be positive and image paths must be relative to the dataset image folder.");
      }

      const details = { data, location, unitType, price, images, workspaceManaged: true } satisfies Partial<DatasetRowDoc>;
      if (property && id) {
        const sourceKey = property.sourceKey ?? (!property.workspaceManaged ? sourceRowKey(property.data) : undefined);
        const saved = await store.rows.updateOne({ _id: id, datasetId: dataset._id }, {
          $set: { ...details, ...(sourceKey ? { sourceKey } : {}) },
        });
        if (!saved.matchedCount) return notFound(reply);
      } else {
        await store.rows.insertOne({ ...details, datasetId: dataset._id, index: 0 });
      }
      return reply.redirect(`/properties?dataset=${dataset._id}`, 303);
    });
  }

  app.post<{ Params: { id: string }; Body: Form }>("/properties/:id/visibility", async (request, reply) => {
    const id = parseId(request.params.id);
    const action = field(request.body, "action");
    if (action !== "archive" && action !== "restore") return problem(reply.code(400), "Choose Archive or Restore.");
    const property = id && await store.rows.findOne({ _id: id });
    if (!property) return notFound(reply);
    const sourceKey = property.sourceKey ?? (!property.workspaceManaged ? sourceRowKey(property.data) : undefined);
    const saved = await store.rows.updateOne({ _id: property._id, datasetId: property.datasetId }, {
      $set: { archived: action === "archive", workspaceManaged: true, ...(sourceKey ? { sourceKey } : {}) },
    });
    if (!saved.matchedCount) return notFound(reply);
    return reply.redirect(`/properties?dataset=${property.datasetId}&archived=1`, 303);
  });

  app.get<{ Querystring: { month?: string } }>("/appointments", async (request, reply) => {
    const timezone = timezoneOf(request.user);
    const today = todayIn(now(), timezone).date;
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
    const entries = appointments.map((entry) => ({ ...entry, ...instantToWallClock(entry.scheduledFor, timezone) }));
    const days = Array.from({ length: new Date(+adjacent(1) - 86400_000).getUTCDate() }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, "0")}`;
      return { date, label: formatDay(date), number: i + 1, hasEntries: entries.some((entry) => entry.date === date) };
    });
    return page(reply, "appointments", {
      today, timezone, month, nextMonth, previousMonth, entries, days, formatDay,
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
    if (!result.ok) return problem(reply.code(409), "This appointment has changed. Reopen the calendar for its current status.");
    const month = instantToWallClock(appointment.scheduledFor, timezoneOf(request.user)).date.slice(0, 7);
    return reply.redirect(`/appointments?month=${month}#appointment-${id}`, 303);
  });
};
