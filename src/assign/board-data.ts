import type { Collection, Document, ObjectId, WithId } from "mongodb";
import { PAGE_SIZE, readPage } from "./pagination.ts";
import { live, type AssignmentDoc, type AssignStore, type ListDoc, type TaskDoc } from "./store.ts";
import { parseId } from "./http.ts";

type BoardFilter = { person: string; tag: string; status: string };
type BoardPages = { assigned: number; awaiting: number; drafts: number; unassigned: number };
type BoardAssignment = WithId<AssignmentDoc> & { list: WithId<ListDoc> };

async function pagePipeline<T extends Document>(collection: Pick<Collection, "aggregate">, pipeline: Document[], requested: number) {
  let page = requested;
  for (;;) {
    const rows = await collection.aggregate<T>([
      ...pipeline, { $skip: (page - 1) * PAGE_SIZE }, { $limit: PAGE_SIZE + 1 },
    ]).toArray();
    if (rows.length || page === 1) return { page, rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE };

    const [total] = await collection.aggregate<{ count: number }>([...pipeline, { $count: "count" }]).toArray();
    const lastPage = Math.max(1, Math.ceil((total?.count ?? 0) / PAGE_SIZE));
    // Keep moving back if the matching rows change between the page read and count.
    page = Math.min(page - 1, lastPage);
  }
}

export async function readBoard(store: AssignStore, ownerId: ObjectId, filter: BoardFilter, pages: BoardPages, lastSeenEventId: number) {
  const owned = { ownerId, ...live };
  const selectedPerson = parseId(filter.person);
  const taskFilter = { ...(filter.tag ? { tags: filter.tag } : {}), ...(filter.status ? { status: filter.status } : {}) };
  const filteringTasks = !!(filter.tag || filter.status);
  const matchingCopies = (listField: string): Document[] => filteringTasks ? [
    { $lookup: { from: store.tasks.collectionName, localField: listField, foreignField: "listId",
      pipeline: [{ $match: { ...owned, ...taskFilter } }, { $limit: 1 }, { $project: { _id: 1 } }], as: "matchingTasks" } },
    { $match: { "matchingTasks.0": { $exists: true } } },
    { $unset: "matchingTasks" },
  ] : [];
  const joinList = [
    { $lookup: { from: store.lists.collectionName, localField: "listId", foreignField: "_id",
      pipeline: [{ $match: owned }, { $project: { removedTasks: 0 } }], as: "list" } },
    { $unwind: "$list" },
  ];
  const [assigned, awaiting, drafts, unassigned, people, selected, unread, anyTasks, anyLists] = await Promise.all([
    pagePipeline<BoardAssignment>(store.assignments, [
      { $match: { ownerId, active: true, personId: filter.person ? selectedPerson : { $type: "objectId" } } },
      { $match: { personId: { $type: "objectId" } } },
      { $sort: { personId: 1, _id: 1 } }, ...joinList, ...matchingCopies("listId"),
    ], pages.assigned),
    pagePipeline<BoardAssignment>(store.assignments, [
      { $match: { ownerId, active: true, personId: null, ...(filter.person || filteringTasks ? { _id: { $exists: false } } : {}) } },
      { $sort: { _id: 1 } }, ...joinList,
    ], pages.awaiting),
    pagePipeline<WithId<ListDoc>>(store.lists, [
      { $match: { ...owned, status: "draft", ...(filter.person ? { _id: { $exists: false } } : {}) } },
      { $sort: { createdAt: 1, _id: 1 } }, ...matchingCopies("_id"), { $project: { removedTasks: 0 } },
    ], pages.drafts),
    pagePipeline<WithId<TaskDoc>>(store.tasks, [
      { $match: { ...owned, kind: "template", ...taskFilter, ...(filter.person ? { _id: { $exists: false } } : {}) } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $lookup: { from: store.tasks.collectionName, localField: "_id", foreignField: "templateId",
        pipeline: [{ $match: { ...owned, kind: "copy" } }, { $limit: 1 }, { $project: { _id: 1 } }], as: "copies" } },
      { $match: { "copies.0": { $exists: false } } }, { $unset: "copies" },
    ], pages.unassigned),
    readPage(store.people, owned, { nameLower: 1, _id: 1 }, 1),
    selectedPerson ? store.people.findOne({ ...owned, _id: selectedPerson }) : null,
    store.events.countDocuments({ ownerId, seq: { $gt: lastSeenEventId } }),
    store.tasks.findOne(owned, { projection: { _id: 1 } }),
    store.lists.findOne(owned, { projection: { _id: 1 } }),
  ]);
  const [members, assignees] = await Promise.all([
    store.tasks.find({ ...owned, listId: { $in: [...assigned.rows, ...awaiting.rows].map(({ listId }) => listId) } }).toArray(),
    store.people.find({ ...owned, _id: { $in: assigned.rows.flatMap(({ personId }) => personId ? [personId] : []) } }).toArray(),
  ]);
  const tasksByList = new Map<string, WithId<TaskDoc>[]>();
  for (const member of members) {
    const id = String(member.listId);
    const rows = tasksByList.get(id) ?? [];
    rows.push(member);
    tasksByList.set(id, rows);
  }
  const options = selected && !people.rows.some(({ _id }) => _id.equals(selected._id)) ? [...people.rows, selected] : people.rows;
  return { assigned, awaiting, drafts, unassigned, assignees, tasksByList, options, morePeople: people.more, selected, unread, anyTasks, anyLists };
}
