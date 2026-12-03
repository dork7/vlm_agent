import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import type { AssignContext } from "./context.ts";
import { recordEvent } from "./events.ts";
import { live, type ListDoc, type TaskDoc, type TaskStatus } from "./store.ts";
import { ownerWrite } from "./writes.ts";

async function statusChangeLocked(ctx: AssignContext, task: TaskDoc & { _id: ObjectId }, status: TaskStatus, note: string, actor?: { name: string; personId: ObjectId }) {
  if (task.kind === "template") return "Templates have no status. Add one to a List to work on it.";
  const normalized = note.replace(/\r\n?/g, "\n");
  if (status === "blocked" && normalized !== (task.note ?? "") && normalized.length > 2000) return "Note is too long.";
  const allowed = (task.status === "open" && ["blocked","done"].includes(status)) || (task.status === "blocked" && ["open","done"].includes(status)) || (task.status === "done" && status === "open");
  if (!allowed) return "Invalid status transition.";
  const before = task.status;
  const notePatch = status === "blocked" ? { note: normalized } : {};
  const updated = await ctx.store.tasks.updateOne(
    { _id: task._id, ownerId: task.ownerId, ...live, status: before, ...(status === "blocked" ? { note: task.note ?? null } : {}) },
    status === "done" ? { $set: { status, updatedAt: ctx.now(), doneAt: ctx.now() } }
      : { $set: { status, ...notePatch, updatedAt: ctx.now() }, $unset: { doneAt: "" } },
  );
  if (!updated.matchedCount) return "Invalid status transition. Reload the Task before trying again.";
  await recordEvent(ctx, task.ownerId, "task.status", {
    taskId: task._id, listId: task.listId, personId: actor?.personId, fromValue: before,
    toValue: status === "blocked" && normalized ? `blocked: ${normalized}` : status,
    summary: `${actor?.name || "Owner"} marked ${task.title} ${status}`,
  });
  if (task.listId && status !== "done") await ctx.store.lists.updateOne({ _id: task.listId, ownerId: task.ownerId }, { $unset: { completedAt: "" } });
  if (task.listId && status === "done") await syncCompletion(ctx, task.ownerId, task.listId);
  return null;
}
export function statusChange(ctx: AssignContext, task: TaskDoc & { _id: ObjectId }, status: TaskStatus, note: string, actor?: { name: string; personId: ObjectId }) {
  return ownerWrite(ctx, task.ownerId, () => statusChangeLocked(ctx, task, status, note, actor));
}

async function syncCompletion(ctx: AssignContext, ownerId: ObjectId, listId: ObjectId) {
  const [total, pending] = await Promise.all([ctx.store.tasks.countDocuments({ ownerId, listId, ...live }), ctx.store.tasks.countDocuments({ ownerId, listId, ...live, status: { $ne: "done" } })]);
  if (total && !pending) { const won = await ctx.store.lists.findOneAndUpdate({ _id: listId, ownerId, completedAt: { $exists: false } }, { $set: { completedAt: ctx.now() } }); if (won) await recordEvent(ctx, ownerId, "list.complete", { listId }); }
  else await ctx.store.lists.updateOne({ _id: listId, ownerId }, { $unset: { completedAt: "" } });
}
export async function removedTask(ctx: AssignContext, task: TaskDoc & { _id: ObjectId }) {
  if (!task.listId) return;
  const scope = { ownerId: task.ownerId, listId: task.listId };
  const taskCount = await ctx.store.tasks.countDocuments({ ...scope, ...live });
  const removedAt = task.deletedAt ?? ctx.now();
  const removed = { taskId: task._id, title: task.title, removedAt };
  const entries = { $ifNull: ["$removedTasks", []] };
  const list = await ctx.store.lists.findOneAndUpdate({ _id: task.listId, ownerId: task.ownerId, ...live }, [
    { $set: { taskCount, removedTasks: { $cond: [
      { $and: [
        { $ne: [{ $ifNull: ["$firstAssignedAt", null] }, null] },
        { $lte: ["$firstAssignedAt", removedAt] },
        { $not: [{ $in: [task._id, { $ifNull: ["$removedTasks.taskId", []] }] }] },
      ] },
      { $concatArrays: [entries, { $literal: [removed] }] },
      { $ifNull: ["$removedTasks", "$$REMOVE"] },
    ] } } },
  ]);
  if (!list) return;
  const wasShared = list.firstAssignedAt && list.firstAssignedAt <= removedAt;
  if (wasShared && !list.removedTasks?.some(({ taskId }) => taskId.equals(task._id))) {
    const active = await ctx.store.assignments.findOne({ ...scope, active: true });
    await recordEvent(ctx, task.ownerId, "list.remove", { listId: list._id, taskId: task._id, fromValue: task.title, summary: active ? `Task removed: ${task.title}` : undefined });
  }
  await syncCompletion(ctx, task.ownerId, list._id);
}

function newCode() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"; let code = "";
  while (code.length < 10) for (const byte of randomBytes(20)) { if (byte < 248) code += alphabet[byte % 62]; if (code.length === 10) break; }
  return code;
}
// The List's active Assignment, created with no Person if none exists yet. A lost race returns the winner's.
async function ensureLinkLocked(ctx: AssignContext, ownerId: ObjectId, list: ListDoc & { _id: ObjectId }) {
  const existing = await ctx.store.assignments.findOne({ ownerId, listId: list._id, active: true }); if (existing) return existing;
  try { await ctx.store.assignments.insertOne({ ownerId, listId: list._id, code: newCode(), active: true, viewCount: 0 }); }
  catch (error) { const winner = await ctx.store.assignments.findOne({ ownerId, listId: list._id, active: true }); if (winner) return winner; throw error; }
  await ctx.store.lists.updateOne({ _id: list._id, ownerId }, { $set: { status: "active" } });
  await ctx.store.lists.updateOne({ _id: list._id, ownerId, firstAssignedAt: { $exists: false } }, { $set: { firstAssignedAt: ctx.now() } });
  await recordEvent(ctx, ownerId, "assignment.create", { listId: list._id });
  return (await ctx.store.assignments.findOne({ ownerId, listId: list._id, active: true }))!;
}
async function assignListLocked(ctx: AssignContext, ownerId: ObjectId, listId: ObjectId, name: string, createdName?: string, expectedPrevious?: string) {
  const currentList = await ctx.store.lists.findOne({ _id: listId, ownerId, ...live });
  if (!currentList) throw new Error("List no longer exists.");
  if (expectedPrevious) {
    const active = await ctx.store.assignments.findOne({ ownerId, listId, active: true }, { projection: { _id: 1 } });
    if (!active || String(active._id) !== expectedPrevious) return false;
  }
  const nameLower = name.toLowerCase();
  const person = await ctx.store.people.findOneAndUpdate({ ownerId, nameLower, ...live },
    { $setOnInsert: { ownerId, name, nameLower } }, { upsert: true, returnDocument: "after" });
  if (!person) throw new Error("Could not create Person.");
  const previous = await ctx.store.assignments.findOneAndUpdate({ ownerId, listId, active: true },
    { $set: { active: false, revokedAt: ctx.now(), replacedAt: ctx.now() } });
  try {
    await ctx.store.assignments.insertOne({ ownerId, listId, personId: person._id, code: newCode(), active: true, viewCount: 0 });
  } catch (error) {
    if (previous) {
      try {
        await ctx.store.assignments.updateOne({ _id: previous._id, ownerId },
          { $set: { active: true }, $unset: { revokedAt: "", replacedAt: "" } });
      } catch (restoreError) {
        ctx.log?.error({ err: restoreError }, "Could not restore the previous Assignment");
      }
    }
    throw error;
  }
  await ctx.store.lists.updateOne({ _id: listId, ownerId, ...live }, {
    $set: { status: "active", firstAssignedAt: currentList.firstAssignedAt ?? ctx.now() },
  });
  if (createdName !== undefined) await recordEvent(ctx, ownerId, "list.create", { listId, toValue: createdName });
  if (previous) await recordEvent(ctx, ownerId, "assignment.revoke", { listId, personId: previous.personId, assignmentId: previous._id });
  await recordEvent(ctx, ownerId, "assignment.create", { listId, personId: person._id });
}

export function assignList(ctx: AssignContext, ownerId: ObjectId, listId: ObjectId, name: string, createdName?: string, expectedPrevious?: string) {
  return ownerWrite(ctx, ownerId, () => assignListLocked(ctx, ownerId, listId, name, createdName, expectedPrevious));
}

export function ensureLink(ctx: AssignContext, ownerId: ObjectId, list: ListDoc & { _id: ObjectId }) {
  return ownerWrite(ctx, ownerId, async () => {
    const current = await ctx.store.lists.findOne({ _id: list._id, ownerId, ...live });
    if (!current) throw new Error("List no longer exists.");
    return ensureLinkLocked(ctx, ownerId, current);
  });
}

export const copyOf = (t: TaskDoc & { _id: ObjectId }, listId: ObjectId, at: Date, additional: boolean): TaskDoc => ({ kind: "copy", ownerId: t.ownerId, title: t.title, tags: t.tags, instruction: t.instruction, note: "", status: "open", ...(t.deadline ? { deadline: t.deadline } : {}), listId, templateId: t._id, ...(additional ? { addedToListAt: at } : {}), createdAt: at, updatedAt: at });
export function addTasks(ctx: AssignContext, ownerId: ObjectId, list: ListDoc & { _id: ObjectId }, ids: ObjectId[]) {
  return ownerWrite(ctx, ownerId, async () => {
    if (!ids.length) return "Tick at least one Task.";
    if (ids.length > 50) return "A List holds at most 50 Tasks.";
    const current = await ctx.store.lists.findOne({ _id: list._id, ownerId, ...live });
    if (!current) return "List not found.";
    const found = await ctx.store.tasks.find({ ownerId, _id: { $in: ids }, kind: "template", ...live }).toArray();
    if (found.length !== ids.length) return "Template not found.";
    const members = await ctx.store.tasks.find({ ownerId, listId: list._id, ...live }, { projection: { templateId: 1 } }).toArray();
    const present = new Set(members.map((task) => String(task.templateId)));
    const templates = found.filter((task) => !present.has(String(task._id)));
    if (!templates.length) {
      if (members.length !== current.taskCount) {
        await ctx.store.lists.updateOne({ _id: list._id, ownerId, ...live }, { $set: { taskCount: members.length } });
        await syncCompletion(ctx, ownerId, list._id);
      }
      return null;
    }
    if (members.length + templates.length > 50) return "A List holds at most 50 Tasks.";

    const now = ctx.now();
    const copies = templates.map((task) => ({ ...copyOf(task, list._id, now, !!current.firstAssignedAt), _id: new ObjectId() }));
    try {
      await ctx.store.tasks.insertMany(copies);
      await ctx.store.lists.updateOne({ _id: list._id, ownerId, ...live },
        { $set: { taskCount: members.length + copies.length }, $unset: { completedAt: "" } });
    } catch (error) {
      // Ordered inserts can fail after writing a prefix. Compensate only the IDs allocated for this request.
      try {
        await ctx.store.tasks.deleteMany({ ownerId, listId: list._id, _id: { $in: copies.map((copy) => copy._id) } });
        const taskCount = await ctx.store.tasks.countDocuments({ ownerId, listId: list._id, ...live });
        await ctx.store.lists.updateOne({ _id: list._id, ownerId, ...live }, { $set: { taskCount } });
        if (current.completedAt && taskCount === members.length) {
          await ctx.store.lists.updateOne({ _id: list._id, ownerId, ...live }, { $set: { completedAt: current.completedAt } });
        } else await syncCompletion(ctx, ownerId, list._id);
      } catch (compensationError) {
        ctx.log?.error({ err: compensationError, listId: list._id }, "Could not reconcile failed Task addition");
      }
      throw error;
    }
    if (current.status === "active") {
      for (const copy of copies) await recordEvent(ctx, ownerId, "list.add", {
        listId: list._id, taskId: copy._id, fromValue: copy.title, summary: `New Task added: ${copy.title}`,
      });
    }
    return null;
  });
}
