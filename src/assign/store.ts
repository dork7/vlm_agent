import type { Collection, Db, ObjectId } from "mongodb";
export type OwnerDoc = { email: string; createdAt: Date; lastSeenEventId: number; passwordHash?: string; offeredPassword?: boolean };
export type LoginTokenDoc = { email: string; tokenHash: string; expiresAt: Date; usedAt?: Date };
export type RefreshTokenDoc = { ownerId: ObjectId; tokenHash: string; expiresAt: Date; revokedAt?: Date; rotatedAt?: Date; family: string; startedAt?: Date; magicAuthenticatedAt?: Date };
export type DeleteReason = "removed" | "template-deleted" | "list-deleted" | "person-deleted";
type Retained = { deletedAt?: Date; deleteReason?: DeleteReason };
// Merge into every query that reads Tasks, Lists or People for a page, count, Board entry or stream.
export const live = { deletedAt: { $exists: false } } as const;
export type TaskStatus = "open" | "blocked" | "done";
export type TaskKind = "template" | "copy";
export type TaskDoc = { kind: TaskKind; ownerId: ObjectId; title: string; tags: string[]; instruction: string; note: string; status: TaskStatus; listId?: ObjectId; templateId?: ObjectId; addedToListAt?: Date; deadline?: Date; createdAt: Date; updatedAt: Date; doneAt?: Date } & Retained;
export type ListDoc = { ownerId: ObjectId; name: string; status: "draft" | "active"; taskCount: number; createdAt: Date; completedAt?: Date; firstAssignedAt?: Date; removedTasks?: { taskId: ObjectId; title: string; removedAt: Date }[] } & Retained;
export type PersonDoc = { ownerId: ObjectId; name: string; nameLower: string } & Retained;
export type AssignmentDoc = { ownerId: ObjectId; listId: ObjectId; personId?: ObjectId; code: string; active: boolean; revokedAt?: Date; replacedAt?: Date; firstViewedAt?: Date; lastViewedAt?: Date; viewCount: number };
export type ViewDoc = { ownerId: ObjectId; assignmentId: ObjectId; viewedAt: Date; userAgent: string; browser: string; deviceType: string; counted: boolean; day?: string; category?: "guest" | "owner" | "preview"; occurrences?: number };
export type EventKind = "task.create" | "task.delete" | "task.edit" | "task.note" | "task.status" |
  "assignment.claim" | "assignment.create" | "assignment.opened" | "assignment.revoke" |
  "list.add" | "list.complete" | "list.create" | "list.delete" | "list.edit" | "list.remove" | "person.delete";
export type EventDoc = { ownerId: ObjectId; seq: number; cursor?: string; kind: EventKind; createdAt: Date; listId?: ObjectId; taskId?: ObjectId; personId?: ObjectId; assignmentId?: ObjectId; fromValue?: string; toValue?: string; summary?: string };
export type AssignStore = { owners: Collection<OwnerDoc>; loginTokens: Collection<LoginTokenDoc>; refreshTokens: Collection<RefreshTokenDoc>; tasks: Collection<TaskDoc>; lists: Collection<ListDoc>; people: Collection<PersonDoc>; assignments: Collection<AssignmentDoc>; views: Collection<ViewDoc>; events: Collection<EventDoc>; counters: Collection<{ name: string; seq: number }> };
export async function openAssignStore(db: Db): Promise<AssignStore> {
  const store: AssignStore = { owners: db.collection("ta_owners"), loginTokens: db.collection("ta_login_tokens"), refreshTokens: db.collection("ta_refresh_tokens"), tasks: db.collection("ta_tasks"), lists: db.collection("ta_lists"), people: db.collection("ta_people"), assignments: db.collection("ta_assignments"), views: db.collection("ta_views"), events: db.collection("ta_events"), counters: db.collection("ta_counters") };
  await ensureIndexes(store);
  await migrateTasks(db);
  return store;
}

export async function ensureIndexes(store: AssignStore) {
  await Promise.all([store.owners.createIndex({ email: 1 }, { unique: true }), store.loginTokens.createIndex({ tokenHash: 1 }, { unique: true }), store.refreshTokens.createIndex({ tokenHash: 1 }, { unique: true }), store.people.createIndex({ ownerId: 1, nameLower: 1 }, { unique: true }), store.assignments.createIndex({ code: 1 }, { unique: true }), store.assignments.createIndex({ ownerId: 1, listId: 1 }, { unique: true, partialFilterExpression: { active: true } }), store.events.createIndex({ seq: 1 }, { unique: true }), store.events.createIndex({ ownerId: 1, seq: 1 }), store.counters.createIndex({ name: 1 }, { unique: true })]);
  await Promise.all([
    store.loginTokens.createIndex({ email: 1, usedAt: 1 }),
    store.refreshTokens.createIndex({ ownerId: 1, family: 1, expiresAt: -1 }),
    store.tasks.createIndex({ ownerId: 1, listId: 1, deletedAt: 1 }),
    store.events.createIndex({ ownerId: 1, listId: 1, seq: 1 }),
    store.tasks.createIndex({ ownerId: 1, kind: 1, createdAt: -1, _id: -1 }),
    store.tasks.createIndex({ ownerId: 1, templateId: 1, deletedAt: 1 }),
    store.lists.createIndex({ ownerId: 1, createdAt: 1, _id: 1 }),
    store.assignments.createIndex({ ownerId: 1, active: 1, personId: 1, _id: 1 }),
    store.events.createIndex({ ownerId: 1, cursor: 1 }, { unique: true, partialFilterExpression: { cursor: { $exists: true } } }),
    store.events.createIndex({ createdAt: 1 }),
    store.views.createIndex({ viewedAt: 1 }),
    store.views.createIndex({ assignmentId: 1, day: 1, category: 1 }, { unique: true, partialFilterExpression: { day: { $exists: true } } }),
  ]);
}

export async function migrateTasks(db: Db) {
  const version = "normalize-task-notes-and-kind";
  const migrations = db.collection<{ version: string; appliedAt: Date }>("ta_migrations");
  await migrations.createIndex({ version: 1 }, { unique: true });
  if (await migrations.findOne({ version })) return;
  const legacy = db.collection("ta_tasks");
  for await (const task of legacy.find({ blockedReason: { $exists: true } }, { projection: { blockedReason: 1, note: 1, status: 1 } })) {
    const reason = task.status === "blocked" && typeof task.blockedReason === "string" ? task.blockedReason : "";
    const note = typeof task.note === "string" ? task.note : "";
    const merged = [reason, note].filter(Boolean).join("\n\n").replace(/\r\n?/g, "\n").slice(0, 2000);
    await legacy.updateOne({ _id: task._id, blockedReason: { $exists: true } }, { $set: { note: merged }, $unset: { blockedReason: "" } });
  }
  await legacy.updateMany({ kind: { $exists: false }, listId: { $exists: true } }, { $set: { kind: "copy" } });
  await legacy.updateMany({ kind: { $exists: false } }, { $set: { kind: "template" } });
  await migrations.updateOne({ version }, { $setOnInsert: { version, appliedAt: new Date() } }, { upsert: true });
}
