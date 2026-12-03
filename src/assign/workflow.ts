import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import ejs from "ejs";
import { readFileSync } from "node:fs";
import type { AssignContext } from "./context.ts";
import { currentOwner } from "./auth.ts";
import { field, fields, parseForm, parseId } from "./http.ts";
import { csrfField, csrfMarker } from "./csrf.ts";
import { eventCursor, recordEvent } from "./events.ts";
import { ownerWrite } from "./writes.ts";
import { readBoard } from "./board-data.ts";
import { pageNav, pageNumber, queryValue, readPage } from "./pagination.ts";
import { addTasks, assignList, copyOf, ensureLink, removedTask, statusChange } from "./mutations.ts";
import { sha256 } from "./crypto.ts";
import { live, type AssignmentDoc, type ListDoc, type OwnerDoc, type PersonDoc, type TaskDoc, type TaskStatus } from "./store.ts";

type Params = { id: string; code: string };
const esc = (x: unknown) => ejs.escapeXML(String(x ?? ""));
const themeMarkup = readFileSync(new URL("./views/theme.ejs", import.meta.url), "utf8");
const navMarkup = ejs.compile(readFileSync(new URL("./views/nav.ejs", import.meta.url), "utf8"));
// Progressive enhancement for the board: remembers which Lists are expanded, and creates + copies a List link without leaving the page.
const boardScript = '<script src="/assign/assets/board.js" defer></script>';
type PageOptions = { live?: string; assignee?: boolean; current?: string; noLogin?: boolean; csrf?: string };
// Live pages reload on change, unless the person has started typing: then they get a notice instead of losing their input.
const page = (title: string, body: string, { live, assignee = false, current, noLogin = false, csrf = "" }: PageOptions = {}) => {
  const isAssignee = assignee || !!live?.startsWith("/l/");
  const heading = `<div class="page-heading"><p class="eyebrow">${isAssignee ? "Your assignment" : "Task assignment"}</p><h1>${esc(title)}</h1></div>`;
  const shell = isAssignee
    ? `<div class="assignee-shell"><header class="assignee-top"><span class="brand-mark">TA</span><span class="brand-wordmark">Task assignment</span><span class="secure-label">Private list</span></header><main id="main" class="assignee-main"${live ? ` data-live="${esc(live)}"` : ""}>${heading}${body.replaceAll(csrfMarker, csrf)}</main></div>`
    : `<div class="app-shell"><aside class="sidebar"><a class="brand" href="/assign"><span class="brand-mark">TA</span><span class="brand-wordmark">Task assignment<small>Workspace</small></span></a><p class="nav-label">Workspace</p>${navMarkup({ current, noLogin })}<div class="sidebar-footer">Plan work. Share one link.<br>See what gets done.</div></aside><div class="main-panel"><header class="topbar"><span>Workspace <span class="crumb-separator">/</span> ${esc(title)}</span><span class="live-label"><span class="live-dot"></span> Live workspace</span></header><main id="main" class="content"${live ? ` data-live="${esc(live)}"` : ""}>${heading}${body.replaceAll(csrfMarker, csrf)}</main></div></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${isAssignee ? '<meta name="robots" content="noindex">' : ""}<title>${esc(title)}${isAssignee ? "" : " · Task assignment"}</title>${themeMarkup}</head><body class="${isAssignee ? "assignee-page" : "assign-page"}"><a class="skip-link" href="#main">Skip to content</a>${shell}<script src="/assign/assets/page.js" defer></script>${live ? '<script src="/assign/assets/live.js" defer></script>' : ""}</body></html>`;
};
const sendPage = (reply: FastifyReply, title: string, body: string, options: PageOptions = {}) => reply.type("text/html; charset=utf-8").send(page(title, body, { ...options, csrf: csrfField(reply) }));
const redirect = (reply: FastifyReply, path: string) => reply.code(303).header("location", path).send();
const backPath = (request: FastifyRequest) => {
  try { const from = new URL(String(request.headers.referer || "")); if (["http:", "https:"].includes(from.protocol) && from.host === request.headers.host && !from.pathname.startsWith("//") && from.pathname !== request.url) return from.pathname + from.search; } catch { /* no usable referer */ }
  return request.url.match(/^\/l\/[A-Za-z0-9]{10}/)?.[0] || "/assign";
};
const fail = (reply: FastifyReply, code: number, message: string) => {
  const assignee = reply.request.url.startsWith("/l/");
  return reply.code(code).type("text/html; charset=utf-8").send(page(code === 404 ? "Error: Not found" : "Error: Couldn't save that", `<p class="error" role="alert">${esc(message)}</p><p><a href="${esc(backPath(reply.request))}">Go back</a></p>`, { assignee, csrf: csrfField(reply) }));
};
const STATUSES = ["open", "blocked", "done"] as const;
const statusLabel: Record<TaskStatus, string> = { open: "Open", blocked: "Blocked", done: "Done" };
const badge = (status: TaskStatus) => `<span class="badge ${status}">${statusLabel[status]}</span>`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const timeTag = (at: Date) => `<time datetime="${at.toISOString()}">${at.toISOString().slice(0, 16).replace("T", " ")} UTC</time>`;
const deadlineTag = (task: TaskDoc, now: Date) => task.deadline ? `<span class="deadline${task.status !== "done" && task.deadline < now ? " overdue" : ""}">Deadline <time data-absolute datetime="${task.deadline.toISOString()}">${task.deadline.toISOString().slice(0, 16).replace("T", " ")} UTC</time>${task.status !== "done" && task.deadline < now ? " · Overdue" : ""}</span>` : "";
const overdueTag = (task: TaskDoc, now: Date) => task.deadline && task.status !== "done" && task.deadline < now ? ' <span class="badge overdue">Overdue</span>' : "";
const additionalTag = (task: TaskDoc, list?: ListDoc | null) => list?.firstAssignedAt && task.addedToListAt && task.addedToListAt >= list.firstAssignedAt ? ' <span class="badge">Additional task</span>' : "";
const statusPrecondition = (task: TaskDoc) => `<input type="hidden" name="previousStatus" value="${task.status}"><input type="hidden" name="previousNote" value="${sha256(task.note ?? "")}">`;
const statusForm = (action: string, task: TaskDoc & { _id: ObjectId }, editor: { noteAction: string; hint: string }) => {
  const title = esc(task.title);
  const allowed = task.status === "open" ? ["blocked", "done"] as const : task.status === "blocked" ? ["done", "open"] as const : ["open"] as const;
  const labels = { blocked: [`Block ${title}`, "Blocked"], done: [`Mark ${title} done`, "Done"], open: [`Reopen ${title}`, "Reopen"] };
  const buttons = allowed.map((status) => `<button name="status" value="${status}" aria-label="${labels[status][0]}">${labels[status][1]}</button>`).join("");
  return `<form method="post" action="${action}" class="status-actions" aria-label="Update ${title}">${csrfMarker}${statusPrecondition(task)}
    <input type="hidden" name="returnTo" value="1">${buttons}
    <div class="field"><label for="note-${task._id}">Note</label><small class="hint" id="note-${task._id}-hint">${editor.hint}</small>
    <textarea id="note-${task._id}" name="note" maxlength="2000" aria-describedby="note-${task._id}-hint">${esc(task.note)}</textarea></div>
    <button type="submit" formaction="${editor.noteAction}" name="status" value="" aria-label="Save note for ${title}">Save note</button></form>`;
};
const taskDisclosure = (task: TaskDoc & { _id: ObjectId }, action: string, now: Date, list: ListDoc, noteAction: string, updated: boolean) =>
  `<article id="task-${task._id}" class="task-row" aria-labelledby="title-${task._id}"${updated ? ' tabindex="-1"' : ""}>${updated ? statusMessage(task) : ""}<div class="task-heading">
  <details><summary><span id="title-${task._id}">${esc(task.title)}</span>${badge(task.status)}${additionalTag(task,list)}${overdueTag(task,now)}</summary>
  <div>${task.instruction ? `<p class="instruction">${esc(task.instruction)}</p>` : ""}${task.tags.length ? `<p>Tags: ${task.tags.map(esc).join(", ")}</p>` : ""}${deadlineTag(task,now)}</div></details>
  ${statusForm(action, task, { noteAction, hint: "Say what's blocking you here, if anything." })}</div></article>`;
function matchesStatusForm(task: TaskDoc, status: string, form: ReturnType<typeof parseForm>) {
  const previousStatus = field(form, "previousStatus");
  const previousNote = field(form, "previousNote");
  return (!previousStatus || previousStatus === task.status) && (status !== "blocked" || !previousNote || previousNote === sha256(task.note ?? ""));
}
const statusMessage = (task: TaskDoc) =>
  `<p role="status" class="notice" tabindex="-1" data-status-notice>Marked ${esc(task.title)} ${statusLabel[task.status]}.</p>`;
const statusNotice = (task: (TaskDoc & { _id: ObjectId }) | undefined, action: string, board = false) =>
  task ? statusMessage(task) + (task.status === "done" ? `<form method="post" action="${action}">${csrfMarker}${statusPrecondition(task)}${board ? '<input type="hidden" name="board" value="1">' : ""}<input type="hidden" name="returnTo" value="1"><button name="status" value="open" aria-label="Reopen ${esc(task.title)}">Reopen</button></form>` : "") : "";
const statusHref = (path: string, id: ObjectId, status: string) =>
  `${path}${path.includes("?") ? "&" : "?"}updated=${id}&status=${status}#task-${id}`;
const deleteListMessage = (active: number, count: number) => `Revokes ${plural(active, "active link")} and removes the List\u2019s ${plural(count, "Task")}. Templates are untouched.`;
// Native modal: traps focus, closes on Escape. The link still opens the confirmation page when scripts are off.
const confirmDialog = (id: string, title: string, message: string, action: string, button: string) => `<dialog id="${id}" aria-labelledby="${id}-title" aria-describedby="${id}-message"><h2 id="${id}-title">${esc(title)}</h2><p id="${id}-message">${message}</p><form method="post" action="${action}" class="actions">${csrfMarker}<button class="danger">${button}</button><button type="submit" formmethod="dialog" formnovalidate class="secondary" autofocus>Cancel</button></form></dialog>`;
const confirmDelete = (message: string, button: string, cancel: string) => `<p>${message}</p><form method="post" class="actions">${csrfMarker}<button class="danger">${button}</button><a href="${cancel}">Cancel</a></form>`;
const reassignFields = (previous: ObjectId) =>
  `<input type="hidden" name="previousLink" value="${previous}"><label for="reassign-person-${previous}">Person</label><input id="reassign-person-${previous}" name="person" maxlength="200" required>`;
const reassignMessage = "The current link will stop working. Send the new link to the Person you choose.";
const ownerOf = async (ctx: AssignContext, request: FastifyRequest, reply: FastifyReply) => {
  const owner = await currentOwner(ctx, request, reply);
  if (!owner) { reply.code(302).header("location", "/assign/login").send(); return null; }
  return owner;
};
const textLimit = (text: string, limit: number) => text.length <= limit;
const tagsFrom = (form: ReturnType<typeof parseForm>) => [...new Set(fields(form, "tags").flatMap(x => x.split(",")).map(x => x.trim().toLowerCase()).filter(Boolean))];
const idFrom = (request: FastifyRequest) => parseId((request.params as Params).id);
const boardPath = (listId?: ObjectId | string) => listId ? `/assign/tasks?list=${listId}#list-${listId}` : "/assign/tasks";
const taskLink = (task: TaskDoc & { _id: ObjectId }) => `<a href="/assign/tasks/${task._id}">${esc(task.title)}</a> ${badge(task.status)}`;

async function ownTask(ctx: AssignContext, owner: OwnerDoc & { _id: ObjectId }, request: FastifyRequest) {
  const _id = idFrom(request); return _id ? ctx.store.tasks.findOne({ _id, ownerId: owner._id, ...live }) : null;
}
async function ownList(ctx: AssignContext, owner: OwnerDoc & { _id: ObjectId }, request: FastifyRequest) {
  const _id = idFrom(request); return _id ? ctx.store.lists.findOne({ _id, ownerId: owner._id, ...live }) : null;
}
async function activeAssignment(ctx: AssignContext, code: string) {
  return /^[A-Za-z0-9]{10}$/.test(code) ? ctx.store.assignments.findOne({ code, active: true }) : null;
}
function deadlineFrom(form: ReturnType<typeof parseForm>): Date | null | "invalid" {
  const datePart = field(form, "deadlineDate"), timePart = field(form, "deadlineTime");
  const raw = field(form, "deadline") || (datePart ? `${datePart}${timePart ? `T${timePart}` : ""}` : timePart ? "invalid" : "");
  if (!raw) return null;
  const offset = field(form, "timezoneOffset");
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(raw) || (offset && !/^-?\d{1,4}$/.test(offset))) return "invalid";
  const local = raw.includes("T") ? raw : `${raw}T23:59`;
  const date = new Date(`${local}:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0,16) !== local) return "invalid";
  const minutes = Number(offset || 0); if (Math.abs(minutes) > 840) return "invalid";
  return new Date(date.getTime() + minutes * 60_000);
}
function taskFieldError(title: string, instruction: string, tags: string[], deadline: "invalid" | Date | null) {
  if (!title || title.length > 200) return { field: "title", message: "Enter a title of 1 to 200 characters." };
  if (tags.length > 5 || tags.some((tag) => tag.length > 30)) return { field: "tags", message: "Enter up to 5 tags, with at most 30 characters per tag." };
  if (instruction.length > 2000) return { field: "instruction", message: "Keep instructions to 2000 characters or fewer." };
  if (deadline === "invalid") return { field: "deadlineDate", message: "Enter a valid deadline date. A time is optional." };
  return null;
}
type TaskFieldError = NonNullable<ReturnType<typeof taskFieldError>>;
type FormData = ReturnType<typeof parseForm>;
const errorAttrs = (error: { field: string } | null | undefined, name: string) =>
  error?.field === name ? ' aria-invalid="true" aria-describedby="form-error" autofocus' : "";
const formError = (message: string) => `<p class="error" role="alert" id="form-error">${esc(message)}</p>`;
const newListForm = (name = "", person = "", error?: { field: string; message: string }) =>
  `<form class="new-list" method="post" action="/assign/lists">${csrfMarker}${error ? formError(error.message) : ""}<label class="sr-only" for="new-list-name">New List name</label><input id="new-list-name" name="name" maxlength="80" required placeholder="New List name" autocomplete="off" value="${esc(name)}"${errorAttrs(error, "name")}><button>Create List</button><details class="more-fields"${person || error?.field === "person" ? " open" : ""}><summary>Assign to someone</summary><label for="new-list-person">Person (optional)</label><small class="hint" id="person-hint">Leave empty for a Draft. A new name adds a Person.</small><input id="new-list-person" name="person" maxlength="200" value="${esc(person)}"${error?.field === "person" ? errorAttrs(error, "person") : ' aria-describedby="person-hint"'}></details></form>`;
function editTaskDetails(task: TaskDoc & { _id: ObjectId }, form?: FormData, error?: TaskFieldError) {
  const savedDeadline = task.deadline?.toISOString() ?? "";
  return `<section><h2>Details</h2><form method="post" action="/assign/tasks/${task._id}/edit">${csrfMarker}${error ? formError(error.message) : ""}<div class="field"><label for="edit-title">Title</label><input id="edit-title" name="title" maxlength="200" value="${esc(form ? field(form, "title") : task.title)}"${errorAttrs(error,"title")} required></div><div class="field"><label for="edit-tags">Tags</label><small class="hint" id="edit-tags-hint">Up to 5, separated by commas.</small><input id="edit-tags" name="tags" value="${esc(form ? fields(form, "tags").join(", ") : task.tags.join(", "))}"${error?.field === "tags" ? errorAttrs(error,"tags") : ' aria-describedby="edit-tags-hint"'}></div><div class="field"><label for="edit-instruction">Instructions</label><textarea id="edit-instruction" name="instruction" maxlength="2000"${errorAttrs(error,"instruction")}>${esc(form ? field(form, "instruction") : task.instruction)}</textarea></div><div class="field"><label for="edit-deadline">Deadline</label><input id="edit-deadline" type="date" name="deadlineDate" ${form ? `value="${esc(field(form, "deadlineDate"))}"` : `value="${savedDeadline.slice(0, 10)}" data-deadline="${savedDeadline}"`}${errorAttrs(error,"deadlineDate")}><label for="edit-deadline-time">Time (optional)</label><input id="edit-deadline-time" type="time" name="deadlineTime" value="${form ? esc(field(form,"deadlineTime")) : savedDeadline.slice(11, 16)}"></div><input type="hidden" name="timezoneOffset"><button>Save details</button>${task.deadline ? '<button name="clearDeadline" value="1" class="secondary">Clear Deadline</button>' : ""}</form></section>`;
}
const inactiveMessage = (replaced: boolean) => replaced ? "This link has been replaced by a newer one. Ask the person who sent it for the latest link." : "This List has been revoked. Ask the person who sent it for a new link.";
async function inactiveLink(ctx: AssignContext, code: string, reply: FastifyReply) { const old = await ctx.store.assignments.findOne({ code }); reply.header("X-Robots-Tag", "noindex"); return sendPage(reply, "Link no longer available", `<p>${old ? inactiveMessage(!!old.replacedAt) : "This link isn’t valid. Check the link or ask the sender for a new one."}</p>`, { assignee: true }); }

export function registerWorkflow(app: FastifyInstance, ctx: AssignContext) {
  const send = (reply: FastifyReply, title: string, body: string, options: PageOptions = {}) => sendPage(reply, title, body, { ...options, noLogin: ctx.config.noLogin });
  async function renderTasks(request: FastifyRequest, reply: FastifyReply, owner: OwnerDoc & { _id: ObjectId }, form?: FormData, error?: TaskFieldError) {
    const query = request.query as Record<string, unknown>;
    const tag = queryValue(query.tag).toLowerCase();
    const ownerId = owner._id;
    const owned = { ownerId, ...live };
    const focusedId = parseId(queryValue(query.rename) || queryValue(query.list));
    const [templatePage, listPage, focusedList] = await Promise.all([
      readPage(ctx.store.tasks, { ...owned, kind: "template", ...(tag ? { tags: tag } : {}) }, { createdAt: -1, _id: -1 }, pageNumber(query.templatePage)),
      readPage(ctx.store.lists, owned, { createdAt: 1, _id: 1 }, pageNumber(query.listPage)),
      focusedId ? ctx.store.lists.findOne({ ...owned, _id: focusedId }) : null,
    ]);
    const templates = templatePage.rows;
    const lists = focusedList && !listPage.rows.some((row) => row._id.equals(focusedList._id))
      ? [focusedList, ...listPage.rows] : listPage.rows;
    const listIds = lists.map(({ _id }) => _id);
    const [copies, assignments, templateCounts] = await Promise.all([
      ctx.store.tasks.find({ ...owned, kind: "copy", listId: { $in: listIds } }).toArray(),
      ctx.store.assignments.find({ ownerId, active: true, listId: { $in: listIds } }).toArray(),
      ctx.store.tasks.aggregate<{ _id: ObjectId; count: number }>([
        { $match: { ...owned, kind: "copy", templateId: { $in: templates.map(({ _id }) => _id) }, listId: { $exists: true } } },
        { $group: { _id: { template: "$templateId", list: "$listId" } } },
        { $group: { _id: "$_id.template", count: { $sum: 1 } } },
      ]).toArray(),
    ]);
    const people = await ctx.store.people.find({ ...owned, _id: { $in: assignments.flatMap(({ personId }) => personId ? [personId] : []) } }).toArray();
    const counts = new Map(templateCounts.map(({ _id, count }) => [String(_id), count]));
    const pageQuery = { ...(tag ? { tag } : {}), templatePage: String(templatePage.page), listPage: String(listPage.page) };
    const templateNav = pageNav("Templates", "/assign/tasks", pageQuery, "templatePage", templatePage.page, templatePage.more);
    const listNav = pageNav("Lists", "/assign/tasks", pageQuery, "listPage", listPage.page, listPage.more);
    const now = ctx.now();
    const inLists = (t: TaskDoc & { _id: ObjectId }) => counts.get(String(t._id)) ?? 0;
    const quickAdd = `<form class="quick-add" method="post" action="/assign/tasks">${csrfMarker}${error ? formError(error.message) : ""}<label class="sr-only" for="quick-title">New Task title</label><input id="quick-title" name="title" maxlength="200" required placeholder="New Task, then press Enter" autocomplete="off" value="${esc(form && field(form, "title"))}"${errorAttrs(error, "title")}><button>Add Task</button><details class="more-fields"${error && error.field !== "title" ? " open" : ""}><summary>Tags, instructions, Deadline</summary><div class="field"><label for="task-tags">Tags</label><input id="task-tags" name="tags" placeholder="Up to 5 tags, 30 characters each" value="${esc(form && fields(form, "tags").join(", "))}"${errorAttrs(error, "tags")}></div><div class="field"><label for="task-instruction">Instructions</label><textarea id="task-instruction" name="instruction" maxlength="2000" placeholder="Up to 2000 characters"${errorAttrs(error, "instruction")}>${esc(form && field(form, "instruction"))}</textarea></div><div class="field"><label for="task-deadline">Deadline</label><input id="task-deadline" name="deadlineDate" type="date" value="${esc(form && field(form, "deadlineDate"))}"${errorAttrs(error, "deadlineDate")}><label for="task-deadline-time">Time (defaults to 23:59)</label><input id="task-deadline-time" name="deadlineTime" type="time" value="${esc(form && field(form, "deadlineTime"))}"></div></details><input type="hidden" name="timezoneOffset"></form>`;
    const filter = `<form class="filters" role="search" aria-label="Filter Templates"><div class="field"><label for="tag-filter">Filter by tag</label><input id="tag-filter" name="tag" value="${esc(tag)}"></div><div class="actions"><button>Filter</button>${tag ? '<a href="/assign/tasks">Show all Tasks</a>' : ""}</div></form>`;
    const templateRow = (t: TaskDoc & { _id: ObjectId }) => `<li class="tpl-row" draggable="true" data-drag-template="${t._id}"><label class="pick"><input aria-label="Select ${esc(t.title)}" type="checkbox" name="taskIds" value="${t._id}" form="select-tasks"><span class="sr-only">Select ${esc(t.title)}</span></label><span class="tpl-main"><a href="/assign/tasks/${t._id}">${esc(t.title)}</a>${t.tags.length ? ` <span class="hint">${t.tags.map(esc).join(", ")}</span>` : ""}${t.deadline ? ` <span class="hint">Deadline <time data-absolute datetime="${t.deadline.toISOString()}">${t.deadline.toISOString()}</time></span>` : ""}</span><span class="hint in-lists">in ${plural(inLists(t), "list")}</span></li>`;
    const targets = `<form id="select-tasks" data-selection-owner="${ownerId}" class="select-bar" method="post" action="/assign/lists/add-selected" aria-label="Selected Templates">${csrfMarker}<span class="sel-count" role="status" aria-live="polite"><span data-sel-count>0</span> selected</span><label class="sr-only" for="bar-list-name">List name (optional)</label><input id="bar-list-name" name="name" maxlength="80" placeholder="List name (optional)" autocomplete="off" form="select-tasks"><button type="button" data-create-share aria-describedby="selection-hint">Create list &amp; copy link</button>${lists.length ? `<label class="sr-only" for="add-target">Add to existing</label><select id="add-target" name="listId"><option value="" disabled selected>Add to existing…</option>${lists.map(l => `<option value="${l._id}">${esc(l.name)}</option>`).join("")}</select><button data-add-existing aria-describedby="selection-hint">Add</button>` : '<small class="hint">No Lists yet. Create one first.</small>'}<button type="button" class="ghost" data-clear-selection>Clear</button><small class="hint selection-hint" id="selection-hint">Tick Templates to add them to a List. Your selection stays active as you page through Templates and Lists.</small><small class="hint" data-share-status role="status"></small></form>`;
    const templatesPanel = `<section class="templates-panel" data-drop-templates aria-labelledby="templates-title"><h2 id="templates-title">Templates <span class="muted">(${templatePage.count})</span></h2>${quickAdd}${filter}${templates.length ? `<ul class="tpl-list">${templates.map(templateRow).join("")}</ul>` : `<p class="empty">${tag ? `No Tasks tagged “${esc(tag)}”.` : "No Tasks yet. Type one above and press Enter."}</p>`}${templateNav}${targets}</section>`;
    const listRow = (l: ListDoc & { _id: ObjectId }) => {
      const mine = copies.filter(c => c.listId?.equals(l._id)), done = mine.filter(c => c.status === "done").length;
      const assignment = assignments.find(a => a.listId.equals(l._id)), assignee = assignment?.personId && people.find(p => p._id.equals(assignment.personId!));
      const pill = !assignment ? '<span class="pill">Not shared</span>' : assignee ? `<span class="pill ok">${esc(assignee.name)}</span>` : '<span class="pill wait">Awaiting name</span>';
      const copyRow = (c: TaskDoc & { _id: ObjectId }) => `<li class="copy-item ${c.status}" id="task-${c._id}" draggable="true" data-drag-copy="${c._id}" data-remove-url="/assign/lists/${l._id}/remove"><form method="post" action="/assign/tasks/${c._id}/status">${csrfMarker}${statusPrecondition(c)}<input type="hidden" name="returnTo" value="1"><input type="hidden" name="board" value="1"><button class="check" name="status" value="${c.status === "done" ? "open" : "done"}" aria-label="${c.status === "done" ? "Reopen" : "Mark done"}: ${esc(c.title)}">${c.status === "done" ? "☑" : "☐"}</button></form><span class="copy-main"><a href="/assign/tasks/${c._id}">${esc(c.title)}</a>${c.status === "blocked" ? ' <span class="badge blocked">Blocked</span>' : ""}${additionalTag(c, l)}${overdueTag(c, now)}</span><form method="post" action="/assign/lists/${l._id}/remove">${csrfMarker}<input type="hidden" name="taskId" value="${c._id}"><button class="ghost" aria-label="Remove ${esc(c.title)} from this List">✕</button></form></li>`;
      const share = assignment ? `<p>Assigned to <strong>${esc(assignee?.name || "(awaiting name)")}</strong> · ${assignment.lastViewedAt ? `Last opened ${timeTag(assignment.lastViewedAt)}` : "Not opened yet"}</p><div class="field"><label for="share-link-${l._id}">Link to send ${esc(assignee?.name || "them")}</label><div class="copy-row"><input id="share-link-${l._id}" readonly value="${esc(ctx.config.publicUrl)}/l/${assignment.code}"><button type="button" data-copy="share-link-${l._id}">Copy link</button></div><small class="hint" id="share-link-${l._id}-status" role="status"></small></div><p><a href="/assign/lists/${l._id}/revoke" data-dialog="revoke-${l._id}" aria-haspopup="dialog">Revoke link…</a></p>${confirmDialog(`revoke-${l._id}`, `Revoke the link to ${l.name}?`, "This link will stop working. The Tasks stay in the List.", `/assign/lists/${l._id}/revoke`, "Revoke link")}<p><a href="/assign/lists/${l._id}/assign" data-dialog="reassign-${l._id}" aria-haspopup="dialog">Reassign…</a></p><dialog id="reassign-${l._id}" aria-labelledby="reassign-title-${l._id}" aria-describedby="reassign-hint-${l._id}"><h2 id="reassign-title-${l._id}">Reassign ${esc(l.name)}?</h2><p id="reassign-hint-${l._id}">${reassignMessage}</p><form method="post" action="/assign/lists/${l._id}/assign">${csrfMarker}${reassignFields(assignment._id)}<button class="danger">Replace link</button><button formmethod="dialog" formnovalidate class="secondary">Cancel</button></form></dialog>` : `<div class="actions"><button type="button" data-create-link="/assign/lists/${l._id}/link">Create &amp; copy link</button><small class="hint" role="status"></small></div>`;
      const renaming = query.rename === l._id.toHexString(), open = renaming || query.list === l._id.toHexString() ? " open" : "";
      return `<details class="list-row" id="list-${l._id}"${open}${renaming ? " data-rename" : ""} data-drop-list="${l._id}" data-add-url="/assign/lists/${l._id}/add"><summary><span class="summary-line"><span class="list-name" title="Double-click to rename">${esc(l.name)}</span><a class="rename-link" data-rename-link href="/assign/tasks?rename=${l._id}#list-${l._id}" aria-label="Rename ${esc(l.name)}" title="Rename">✎</a>${pill}<progress value="${done}" max="${mine.length}" aria-label="${done} of ${mine.length} done"></progress><span class="count">${plural(mine.length, "task")}</span></span></summary><div class="list-body"><h3>Tasks <span class="muted">(${done} of ${mine.length} done)</span></h3>${mine.length ? `<ul class="copy-list">${mine.map(copyRow).join("")}</ul>` : '<p class="empty">No Tasks in this List yet. Tick Templates and add them.</p>'}<h3>Sharing</h3>${share}<form method="post" action="/assign/lists/${l._id}/duplicate">${csrfMarker}<button class="secondary">Duplicate List</button></form><p><a href="/assign/lists/${l._id}/delete" data-dialog="delete-list-${l._id}" aria-haspopup="dialog">Delete this List…</a></p>${confirmDialog(`delete-list-${l._id}`, `Delete ${l.name}?`, deleteListMessage(assignment ? 1 : 0, mine.length), `/assign/lists/${l._id}/delete`, "Delete List")}</div></details>`;
    };
    const listsPanel = `<aside class="lists-panel" aria-labelledby="lists-title"><h2 id="lists-title">Lists <span class="muted">(${listPage.count})</span></h2>${newListForm()}${lists.map(listRow).join("") || '<p class="empty">No Lists yet. Name one above.</p>'}${listNav}</aside>`;
    const updated = copies.find((task) => String(task._id) === query.updated && task.status === query.status);
    return send(reply, error ? "Error: Tasks" : "Tasks", `${statusNotice(updated, `/assign/tasks/${updated?._id}/status`, true)}<p class="touch-hint">Tick tasks, then tap the Create list &amp; copy link button.</p><div class="board-layout">${templatesPanel}${listsPanel}</div>${boardScript}`, { live: "/assign/events", current: "/assign/tasks" });
  }
  app.get("/assign/tasks", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply);
    if (owner) return renderTasks(request, reply, owner);
  });
  app.post("/assign/tasks", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const form = parseForm(request.body), title = field(form, "title"), instruction = field(form, "instruction"), tags = tagsFrom(form);
    const deadline = deadlineFrom(form);
    const error = taskFieldError(title, instruction, tags, deadline);
    if (error || deadline === "invalid") return renderTasks(request, reply.code(400), owner, form, error!);
    const at = ctx.now(); const result = await ctx.store.tasks.insertOne({ kind: "template", ownerId: owner._id, title, instruction, tags, note: "", status: "open", ...(deadline ? { deadline } : {}), createdAt: at, updatedAt: at });
    await recordEvent(ctx, owner._id, "task.create", { taskId: result.insertedId, toValue: title });
    return redirect(reply, "/assign/tasks");
  });
  app.get("/assign/tasks/:id", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const task = await ownTask(ctx, owner, request); if (!task) return fail(reply, 404, "Task not found.");
    const list = task.listId ? await ctx.store.lists.findOne({ _id: task.listId, ownerId: owner._id, ...live }) : null;
    const summary = `<p id="task-${task._id}">${badge(task.status)}${task.note ? ` ${esc(task.note)}` : ""}${list ? ` · In <a href="${boardPath(list._id)}">${esc(list.name)}</a>` : " · Not in a List yet"}</p>`;
    const details = editTaskDetails(task);
    const query = request.query as { updated?: string; status?: string };
    const body = `${statusNotice(query.updated === String(task._id) && query.status === task.status ? task : undefined, `/assign/tasks/${task._id}/status`)}<a class="back" href="/assign/tasks">← All Tasks</a>${summary}${deadlineTag(task,ctx.now())}<details><summary>Details</summary>${details}</details><section><h2>Status &amp; Note</h2>${statusForm(`/assign/tasks/${task._id}/status`, task, { noteAction: `/assign/tasks/${task._id}/note`, hint: "The assignee sees this note and can edit it." })}</section><p><a href="/assign/tasks/${task._id}/delete" data-dialog="delete-task-${task._id}" aria-haspopup="dialog">Delete this Task…</a></p>${confirmDialog(`delete-task-${task._id}`, `Delete ${task.title}?`, "This cannot be undone. If the Task is shared, it will be removed from the shared List.", `/assign/tasks/${task._id}/delete`, "Delete Task")}`;
    return send(reply, task.title, body, { live: "/assign/events", current: "/assign/tasks" });
  });
  app.post("/assign/tasks/:id/edit", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const task = await ownTask(ctx, owner, request); if (!task) return fail(reply, 404, "Task not found.");
    const form = parseForm(request.body), title = field(form, "title"), instruction = field(form, "instruction"), tags = tagsFrom(form);
    const hasDeadline = ["deadline", "deadlineDate", "deadlineTime"].some((name) => form != null && Object.hasOwn(form, name));
    const deadline = field(form, "clearDeadline") === "1" ? null : hasDeadline ? deadlineFrom(form) : task.deadline ?? null;
    const error = taskFieldError(title, instruction, tags, deadline);
    if (error || deadline === "invalid") {
      return send(reply.code(400), `Error: ${task.title}`, `<p><a href="/assign/tasks/${task._id}">Back to Task</a></p>${editTaskDetails(task, form, error!)}`, { current: "/assign/tasks" });
    }
    await ctx.store.tasks.updateOne({ _id: task._id, ownerId: owner._id, ...live }, {
      $set: { title, instruction, tags, updatedAt: ctx.now(), ...(deadline ? { deadline } : {}) },
      ...(deadline ? {} : { $unset: { deadline: "" } }),
    });
    await recordEvent(ctx, owner._id, "task.edit", { taskId: task._id, listId: task.listId, fromValue: JSON.stringify({ title: task.title, tags: task.tags, instruction: task.instruction, deadline: task.deadline }), toValue: JSON.stringify({ title, tags, instruction, deadline }), ...(task.deadline?.getTime() !== deadline?.getTime() ? { summary: deadline ? `Deadline changed to ${deadline.toISOString().slice(0, 16).replace("T", " ")} UTC` : "Deadline cleared" } : {}) });
    return redirect(reply, `/assign/tasks/${task._id}`);
  });
  app.post("/assign/tasks/:id/status", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const task = await ownTask(ctx, owner, request); if (!task) return fail(reply, 404, "Task not found.");
    const form = parseForm(request.body), status = field(form, "status"), note = field(form, "note");
    if (!["open", "blocked", "done"].includes(status)) return fail(reply, 400, "Invalid status.");
    if (!matchesStatusForm(task, status, form)) return fail(reply, 400, "Invalid status transition. Reload the Task before trying again.");
    const error = await statusChange(ctx, task, status as TaskStatus, note); if (error) return fail(reply, 400, error);
    const board = field(form, "board") && task.listId;
    if (field(form, "returnTo")) return redirect(reply, statusHref(board ? `/assign/tasks?list=${board}` : `/assign/tasks/${task._id}`, task._id, status));
    return redirect(reply, board ? boardPath(board) : `/assign/tasks/${task._id}`);
  });
  app.post("/assign/tasks/:id/note", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const task = await ownTask(ctx, owner, request); if (!task) return fail(reply, 404, "Task not found.");
    const note = field(parseForm(request.body), "note"); if (!textLimit(note, 2000)) return fail(reply, 400, "Note is too long.");
    await ctx.store.tasks.updateOne({ _id: task._id, ownerId: owner._id }, { $set: { note, updatedAt: ctx.now() } });
    await recordEvent(ctx, owner._id, "task.note", { taskId: task._id, listId: task.listId, fromValue: task.note, toValue: note });
    return redirect(reply, `/assign/tasks/${task._id}`);
  });
  app.get("/assign/lists", async (_request, reply) => redirect(reply, boardPath()));
  app.post("/assign/lists", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const form = parseForm(request.body), ids = [...new Set(fields(form, "taskIds"))], wantsLink = field(form, "link") === "1";
    let name = field(form, "name");
    // The select-and-share bar may leave the name blank: pick the first free "List N".
    if (!name && ids.length) { const taken = new Set((await ctx.store.lists.find({ ownerId: owner._id, ...live }, { projection: { name: 1 } }).toArray()).map(l => l.name)); let n = taken.size + 1; while (taken.has(`List ${n}`)) n++; name = `List ${n}`; }
    const personName = field(form, "person"), shareNow = wantsLink && !personName;
    const nameError = !name || name.length > 80 ? { field: "name", message: "Enter a List name of 1 to 80 characters." } : null;
    const error = nameError || (personName.length > 200 ? { field: "person", message: "Keep the Person name to 200 characters or fewer." } : null);
    if (error) {
      if (wantsLink) return reply.code(400).send({ error: error.message });
      return send(reply.code(400), "Error: Create List", `<p><a href="/assign/tasks">Back to Tasks</a></p>${newListForm(name, personName, error)}`, { current: "/assign/tasks" });
    }
    if (ids.length > 50 || ids.some(x => !parseId(x))) return fail(reply, 400, "Invalid List selection.");
    const tasks = await ctx.store.tasks.find({ ownerId: owner._id, ...live, _id: { $in: ids.map(x => new ObjectId(x)) } }).toArray();
    if (tasks.length !== ids.length) return fail(reply, 404, "Task not found.");
    if (tasks.some(t => t.kind !== "template")) return fail(reply, 400, "Only Templates can be added to a List.");
    const list = await ctx.store.lists.insertOne({ ownerId: owner._id, name, status: "draft", taskCount: ids.length, createdAt: ctx.now() });
    const dropList = async () => { await ctx.store.tasks.deleteMany({ ownerId: owner._id, listId: list.insertedId }); await ctx.store.assignments.deleteMany({ ownerId: owner._id, listId: list.insertedId }); await ctx.store.lists.deleteOne({ _id: list.insertedId, ownerId: owner._id }); };
    const at = ctx.now();
    try { if (tasks.length) await ctx.store.tasks.insertMany(tasks.map(t => copyOf(t, list.insertedId, at, false))); }
    catch { await dropList(); return fail(reply, 500, "Could not create List."); }
    if (personName) {
      try { await assignList(ctx, owner._id, list.insertedId, personName, name); }
      catch { await dropList(); return fail(reply, 500, "Could not assign List."); }
    }
    if (!personName) await recordEvent(ctx, owner._id, "list.create", { listId: list.insertedId, toValue: name });
    if (shareNow) {
      try { const assignment = await ensureLink(ctx, owner._id, { ownerId: owner._id, name, status: "draft", taskCount: ids.length, createdAt: at, _id: list.insertedId }); return reply.send({ url: `${ctx.config.publicUrl}/l/${assignment.code}`, listId: String(list.insertedId), name }); }
      catch { await dropList(); return fail(reply, 500, "Could not create link."); }
    }
    return redirect(reply, boardPath(list.insertedId));
  });
  app.get("/assign/lists/:id", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    return redirect(reply, boardPath(list._id));
  });
  app.post("/assign/lists/:id/edit", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const name = field(parseForm(request.body), "name");
    if (!name) return redirect(reply, boardPath(list._id));
    if (!textLimit(name, 80)) return fail(reply, 400, "List names can be at most 80 characters.");
    await ctx.store.lists.updateOne({ _id: list._id, ownerId: owner._id }, { $set: { name } }); await recordEvent(ctx, owner._id, "list.edit", { listId: list._id, fromValue: list.name, toValue: name }); return redirect(reply, boardPath(list._id));
  });
  app.post("/assign/lists/:id/add", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const ids = [...new Set([...fields(parseForm(request.body), "taskIds"), ...fields(parseForm(request.body), "taskId")])].map(parseId);
    if (ids.some(x => !x)) return fail(reply, 400, "Invalid Task.");
    const error = await addTasks(ctx, owner._id, list, ids as ObjectId[]); if (error) return fail(reply, 400, error);
    return redirect(reply, boardPath(list._id));
  });
  app.post("/assign/lists/add-selected", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const form = parseForm(request.body), listId = parseId(field(form, "listId"));
    const list = listId && await ctx.store.lists.findOne({ _id: listId, ownerId: owner._id, ...live }); if (!list) return fail(reply, 404, "List not found.");
    const ids = [...new Set(fields(form, "taskIds"))].map(parseId); if (ids.some(x=>!x)) return fail(reply, 400, "Invalid Task.");
    const error = await addTasks(ctx, owner._id, list, ids as ObjectId[]); if (error) return fail(reply, 400, error);
    return redirect(reply, boardPath(list._id));
  });
  app.post("/assign/lists/:id/remove", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const taskId = parseId(field(parseForm(request.body), "taskId")); if (!taskId) return fail(reply, 400, "Invalid Task.");
    await ownerWrite(ctx, owner._id, async () => {
      const scope = { _id: taskId, ownerId: owner._id, listId: list._id };
      const task = await ctx.store.tasks.findOneAndUpdate({ ...scope, ...live },
        { $set: { deletedAt: ctx.now(), deleteReason: "removed" }, $unset: { addedToListAt: "" } }, { returnDocument: "after" })
        ?? await ctx.store.tasks.findOne({ ...scope, deleteReason: "removed" });
      if (task) await removedTask(ctx, task);
    });
    return redirect(reply, boardPath(list._id));
  });
  app.get("/assign/lists/:id/assign", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const previous = await ctx.store.assignments.findOne({ ownerId: owner._id, listId: list._id, active: true });
    if (!previous) return redirect(reply, boardPath(list._id));
    return send(reply, `Reassign ${list.name}?`, `<p>${reassignMessage}</p><form method="post">${csrfMarker}${reassignFields(previous._id)}<button class="danger">Replace link</button><a href="${boardPath(list._id)}">Cancel</a></form>`, { current: "/assign/tasks" });
  });
  app.post("/assign/lists/:id/assign", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const form = parseForm(request.body), name = field(form, "person");
    if (!name || !textLimit(name, 200)) return fail(reply, 400, "Enter a Person name of 1 to 200 characters.");
    try {
      const changed = await assignList(ctx, owner._id, list._id, name, undefined, field(form, "previousLink"));
      if (changed === false) return fail(reply, 409, "The shared link changed. Review the current link before reassigning.");
    } catch { return fail(reply, 500, "Could not assign List."); }
    return redirect(reply, boardPath(list._id));
  });
  app.post("/assign/lists/:id/link", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    try { const assignment = await ensureLink(ctx, owner._id, list); return reply.send({ url: `${ctx.config.publicUrl}/l/${assignment.code}` }); } catch { return fail(reply, 500, "Could not create link."); }
  });
  app.post("/assign/lists/:id/duplicate", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const source = (await ctx.store.tasks.find({ ownerId: owner._id, listId: list._id, kind: "copy", ...live }).sort({ createdAt: 1 }).limit(50).toArray()), at = ctx.now(), name = `${list.name.slice(0, 80 - " (copy)".length)} (copy)`;
    const made = await ctx.store.lists.insertOne({ ownerId: owner._id, name, status: "draft", taskCount: 0, createdAt: at });
    let created = 0;
    try {
      if (source.length) created = (await ctx.store.tasks.insertMany(source.map((c, i) => ({ kind: "copy" as const, ownerId: owner._id, title: c.title, tags: c.tags, instruction: c.instruction, note: "", status: "open" as const, ...(c.deadline ? { deadline: c.deadline } : {}), listId: made.insertedId, ...(c.templateId ? { templateId: c.templateId } : {}), createdAt: new Date(at.getTime() + i), updatedAt: at })))).insertedCount;
      await ctx.store.lists.updateOne({ _id: made.insertedId, ownerId: owner._id }, { $set: { taskCount: created } });
      await ensureLink(ctx, owner._id, { ownerId: owner._id, name, status: "draft", taskCount: created, createdAt: at, _id: made.insertedId });
    } catch { await ctx.store.tasks.deleteMany({ ownerId: owner._id, listId: made.insertedId }); await ctx.store.assignments.deleteMany({ ownerId: owner._id, listId: made.insertedId }); await ctx.store.lists.deleteOne({ _id: made.insertedId, ownerId: owner._id }); return fail(reply, 500, "Could not duplicate List."); }
    await recordEvent(ctx, owner._id, "list.create", { listId: made.insertedId, toValue: name });
    return redirect(reply, `/assign/tasks?rename=${made.insertedId}#list-${made.insertedId}`);
  });
  app.get("/assign/lists/:id/revoke", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    return send(reply, `Revoke the link to ${list.name}?`, confirmDelete("This link will stop working. The Tasks stay in the List.", "Revoke link", boardPath(list._id)));
  });
  app.post("/assign/lists/:id/revoke", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    await ownerWrite(ctx, owner._id, async () => {
      const previous = await ctx.store.assignments.findOneAndUpdate({ ownerId: owner._id, listId: list._id, active: true },
        { $set: { active: false, revokedAt: ctx.now() } });
      await ctx.store.lists.updateOne({ _id: list._id, ownerId: owner._id, ...live }, { $set: { status: "draft" } });
      if (previous) await recordEvent(ctx, owner._id, "assignment.revoke", { listId: list._id, assignmentId: previous._id });
    });
    return redirect(reply, boardPath(list._id));
  });
  app.get("/l/:code", async (request, reply) => {
    const code = (request.params as Params).code;
    const assignment = await activeAssignment(ctx, code);
    reply.header("X-Robots-Tag", "noindex");
    if (!assignment) return inactiveLink(ctx, code, reply);
    const [list, person, tasks] = await Promise.all([ctx.store.lists.findOne({ _id: assignment.listId, ownerId: assignment.ownerId, ...live }), ctx.store.people.findOne({ _id: assignment.personId, ownerId: assignment.ownerId, ...live }), ctx.store.tasks.find({ ownerId: assignment.ownerId, listId: assignment.listId, ...live }).toArray()]);
    if (!list) return inactiveLink(ctx, code, reply);
    if (!person) return send(reply, list.name, `<form method="post" action="/l/${code}/name">${csrfMarker}<div class="field"><label for="person">Your name</label><small class="hint" id="person-hint">Type your name once so the person who sent this link knows who you are.</small><input id="person" name="person" maxlength="200" autocomplete="name" aria-describedby="person-hint" required></div><button>Continue</button></form>`, { assignee: true });
    const query = request.query as { updated?: string; status?: string };
    const showTask = (t: TaskDoc & { _id: ObjectId }) => taskDisclosure(
      t, `/l/${code}/tasks/${t._id}/status`, ctx.now(), list, `/l/${code}/tasks/${t._id}/note`,
      String(t._id) === query.updated && t.status === query.status,
    );
    const done = tasks.filter(t => t.status === "done"), pending = tasks.filter(t => t.status !== "done");
    const todo = pending.length ? pending.map(showTask).join("") : `<p class="empty">${tasks.length ? "Everything here is done. Nice work!" : "There are no Tasks in this List yet."}</p>`;
    const removed = (list.removedTasks || []).length ? `<section><h2>Removed</h2>${list.removedTasks!.map(r=>`<article class="muted"><strong>${esc(r.title)}</strong> <span class="badge">Removed</span> ${timeTag(r.removedAt)}<p>Removed by the sender. Nothing to do.</p></article>`).join("")}</section>` : "";
    const body = `<p class="muted">Assigned to ${esc(person.name)} · ${done.length} of ${tasks.length} done</p>${todo}${done.length ? `<section><h2>Done (${done.length})</h2>${done.map(showTask).join("")}</section>` : ""}${removed}<span hidden data-assignment-view="/l/${code}/view"></span>`;
    return send(reply, list.name, body, { live: `/l/${code}/events` });
  });
  for (const action of ["status", "note"] as const) app.post(`/l/:code/tasks/:id/${action}`, async (request, reply) => {
    const { code, id } = request.params as Params; const assignment = await activeAssignment(ctx, code); if (!assignment) return inactiveLink(ctx, code, reply);
    if (!assignment.personId) return fail(reply, 403, "Enter your name first.");
    const taskId = parseId(id); if (!taskId) return fail(reply, 404, "Task not found.");
    const task = await ctx.store.tasks.findOne({ _id: taskId, ownerId: assignment.ownerId, listId: assignment.listId, ...live }); if (!task) return fail(reply, 404, "Task not found.");
    const form = parseForm(request.body);
    if (action === "status") {
      const status = field(form, "status"), note = field(form, "note"); if (!["open", "blocked", "done"].includes(status)) return fail(reply, 400, "Invalid status.");
      const person = await ctx.store.people.findOne({ _id: assignment.personId, ownerId: assignment.ownerId, ...live });
      if (!matchesStatusForm(task, status, form)) return fail(reply, 400, "Invalid status transition. Reload the Task before trying again.");
      const error = await statusChange(ctx, task, status as TaskStatus, note, person ? { name: person.name, personId: person._id } : undefined); if (error) return fail(reply, 400, error);
    } else {
      const note = field(form, "note"); if (!textLimit(note, 2000)) return fail(reply, 400, "Note is too long.");
      await ctx.store.tasks.updateOne({ _id: taskId, ownerId: assignment.ownerId, listId: assignment.listId }, { $set: { note, updatedAt: ctx.now() } });
      await recordEvent(ctx, assignment.ownerId, "task.note", { listId: assignment.listId, taskId, personId: assignment.personId, fromValue: task.note, toValue: note });
    }
    return redirect(reply, action === "status" && field(form, "returnTo") ? statusHref(`/l/${code}`, taskId, field(form, "status")) : `/l/${code}`);
  });
  app.post("/l/:code/name", async (request, reply) => {
    const code = (request.params as Params).code; const assignment = await activeAssignment(ctx, code); if (!assignment) return inactiveLink(ctx, code, reply);
    if (!assignment.personId) {
      const name = field(parseForm(request.body), "person"); if (!name || !textLimit(name, 200)) return fail(reply, 400, "Enter your name.");
      const nameLower = name.toLowerCase(); let person = await ctx.store.people.findOne({ ownerId: assignment.ownerId, nameLower, ...live });
      if (!person) { try { const result = await ctx.store.people.insertOne({ ownerId: assignment.ownerId, name, nameLower }); person = await ctx.store.people.findOne({ _id: result.insertedId }); } catch { person = await ctx.store.people.findOne({ ownerId: assignment.ownerId, nameLower, ...live }); } }
      if (!person) return fail(reply, 500, "Could not save name.");
      const bound = await ctx.store.assignments.updateOne({ _id: assignment._id, active: true, personId: { $exists: false } }, { $set: { personId: person._id } });
      if (bound.modifiedCount) { const list = await ctx.store.lists.findOne({ _id: assignment.listId, ownerId: assignment.ownerId, ...live }); await recordEvent(ctx, assignment.ownerId, "assignment.claim", { listId: assignment.listId, personId: person._id, summary: `${person.name} claimed ${list?.name || "a List"}` }); }
    }
    return redirect(reply, `/l/${code}`);
  });
  app.post("/l/:code/view", async (request, reply) => {
    const assignment = await activeAssignment(ctx, (request.params as Params).code); if (!assignment) return inactiveLink(ctx, (request.params as Params).code, reply);
    const userAgent = String(request.headers["user-agent"] || "").slice(0, 500);
    const bot = /bot|crawler|preview|WhatsApp|facebookexternalhit|Slack|Discord|Twitter|LinkedIn/i.test(userAgent);
    const owner = await currentOwner(ctx, request);
    const counted = !bot && !owner;
    const browser = /Firefox/i.test(userAgent) ? "Firefox" : /Chrome/i.test(userAgent) ? "Chrome" : /Safari/i.test(userAgent) ? "Safari" : "Other";
    const deviceType = /Mobile|Android|iPhone/i.test(userAgent) ? "mobile" : "desktop";
    const viewedAt = ctx.now(), day = viewedAt.toISOString().slice(0, 10);
    const category = bot ? "preview" : owner ? "owner" : "guest";
    await ctx.store.views.updateOne({ assignmentId: assignment._id, day, category }, {
      $setOnInsert: { ownerId: assignment.ownerId, userAgent, browser, deviceType, counted },
      $max: { viewedAt }, $inc: { occurrences: 1 },
    }, { upsert: true });
    if (counted) {
      const first = await ctx.store.assignments.findOneAndUpdate({ _id: assignment._id, active: true, firstViewedAt: { $exists: false } }, { $set: { firstViewedAt: ctx.now(), lastViewedAt: ctx.now() }, $inc: { viewCount: 1 } });
      if (first) {
        const [person, list] = await Promise.all([ctx.store.people.findOne({ _id: assignment.personId, ownerId: assignment.ownerId, ...live }), ctx.store.lists.findOne({ _id: assignment.listId, ownerId: assignment.ownerId, ...live })]);
        await recordEvent(ctx, assignment.ownerId, "assignment.opened", { listId: assignment.listId, personId: assignment.personId, summary: `${person?.name || "Someone"} opened ${list?.name || "a List"}` });
      }
      else await ctx.store.assignments.updateOne({ _id: assignment._id, active: true }, { $set: { lastViewedAt: ctx.now() }, $inc: { viewCount: 1 } });
    }
    return reply.code(204).send();
  });
  app.get("/assign", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const raw = request.query as Record<string, unknown>;
    const query = { person: queryValue(raw.person), tag: queryValue(raw.tag).toLowerCase(), status: queryValue(raw.status) };
    const pages = {
      assigned: pageNumber(raw.assignedPage), awaiting: pageNumber(raw.awaitingPage),
      drafts: pageNumber(raw.draftPage), unassigned: pageNumber(raw.unassignedPage),
    };
    const board = await readBoard(ctx.store, owner._id, query, pages, owner.lastSeenEventId);
    const filtered = Boolean(query.person || query.tag || query.status);
    const shown = (task: TaskDoc) => (!query.tag || task.tags.includes(query.tag)) && (!query.status || task.status === query.status);
    const pageQuery = Object.fromEntries(Object.entries({
      ...query, assignedPage: String(board.assigned.page), awaitingPage: String(board.awaiting.page),
      draftPage: String(board.drafts.page), unassignedPage: String(board.unassigned.page),
    }).filter(([, value]) => value));
    const nav = (label: string, param: string, window: { page: number; more: boolean }) =>
      pageNav(label, "/assign", pageQuery, param, window.page, window.more);
    const assignees = new Map(board.assignees.map((person) => [String(person._id), person]));
    const cards = new Map<string, string[]>();
    for (const assignment of board.assigned.rows) {
      const key = String(assignment.personId);
      const tasks = board.tasksByList.get(String(assignment.listId)) ?? [];
      const visible = tasks.filter(shown);
      const listTasks = visible.map((task) => `<li><span class="${task.status}">${esc(task.title)}</span> ${badge(task.status)}${task.note ? ` ${esc(task.note)}` : ""}</li>`).join("");
      const card = `<article><a href="${boardPath(assignment.listId)}">${esc(assignment.list.name)}</a> · ${tasks.filter((task) => task.status === "done").length} of ${tasks.length} done · ${assignment.lastViewedAt ? `Opened ${timeTag(assignment.lastViewedAt)}` : "Not opened yet"}${listTasks ? `<ul class="task-lines">${listTasks}</ul>` : ""}</article>`;
      const group = cards.get(key) ?? [];
      group.push(card);
      cards.set(key, group);
    }
    const personSections = [...cards].map(([id, group]) =>
      `<section><h2>${esc(assignees.get(id)?.name || "Person")}</h2>${group.join("")}</section>`).join("");
    const matching = filtered ? "Nothing matches these filters." : "No active Lists.";
    const assigned = personSections || (query.person
      ? `<section><h2>${esc(board.selected?.name || "Assigned Lists")}</h2><p class="empty">${matching}</p></section>`
      : `<section><h2>Assigned Lists</h2><p class="empty">${matching}</p></section>`);
    const awaiting = board.awaiting.rows.map((assignment) => {
      const count = board.tasksByList.get(String(assignment.listId))?.length ?? 0;
      return `<article><a href="${boardPath(assignment.listId)}">${esc(assignment.list.name)}</a> · <span class="badge">Awaiting name</span> · ${count} Tasks</article>`;
    }).join("");
    const option = (value: string, label: string, current: string) =>
      `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;
    const filters = `<form class="filters" role="search" aria-label="Filter the Board"><div class="field"><label for="filter-person">Person</label><select id="filter-person" name="person">${option("", "All people", query.person)}${board.options.map((person) => option(String(person._id), person.name, query.person)).join("")}</select>${board.morePeople ? '<small><a href="/assign/people">Find more people</a></small>' : ""}</div><div class="field"><label for="filter-tag">Tag</label><input id="filter-tag" name="tag" value="${esc(query.tag)}"></div><div class="field"><label for="filter-status">Status</label><select id="filter-status" name="status">${option("", "All statuses", query.status)}${STATUSES.map((status) => option(status, statusLabel[status], query.status)).join("")}</select></div><div class="actions"><button>Filter</button>${filtered ? '<a href="/assign">Clear filters</a>' : ""}</div></form>`;
    const welcome = !board.anyTasks && !board.anyLists ? '<section><h2>Get started</h2><ol><li><a href="/assign/tasks">Add Tasks</a> you want done.</li><li><a href="/assign/tasks">Group them into a List</a>.</li><li>Assign the List to someone and send them its link. Their progress shows up here.</li></ol></section>' : "";
    const draftCards = board.drafts.rows.map((list) => `<p><a href="${boardPath(list._id)}">${esc(list.name)}</a> <span class="muted">· not assigned yet</span></p>`).join("");
    const unassignedCards = board.unassigned.rows.map((task) => `<p>${taskLink(task)}</p>`).join("");
    const noDrafts = board.drafts.page > 1 ? "No draft Lists on this page." : filtered ? "Nothing matches these filters." : "No draft Lists.";
    const noUnassigned = board.unassigned.page > 1 ? "No unassigned Tasks on this page."
      : filtered ? "Nothing matches these filters." : board.anyTasks ? "Every Task is in a List." : "No Tasks yet.";
    const body = `${welcome}${filters}<p><a href="/assign/feed">Activity (${board.unread} unread)</a></p>
      ${assigned}${nav("Assigned Lists", "assignedPage", board.assigned)}
      ${awaiting || board.awaiting.page > 1 && !filtered ? `<section><h2>Awaiting name</h2>${awaiting || '<p class="empty">No Lists on this page.</p>'}${nav("Awaiting name", "awaitingPage", board.awaiting)}</section>` : ""}
      ${query.person ? "" : `<section><h2>Draft Lists</h2>${draftCards || `<p class="empty">${noDrafts}</p>`}${nav("Draft Lists", "draftPage", board.drafts)}</section>
      <section><h2>Unassigned Tasks</h2>${unassignedCards || `<p class="empty">${noUnassigned}</p>`}${nav("Unassigned Tasks", "unassignedPage", board.unassigned)}</section>`}`;
    return send(reply, "Board", body, { live: "/assign/events", current: "/assign" });
  });
  app.get("/assign/feed", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const ownerId = owner._id;
    const events = await ctx.store.events.find({ ownerId }).sort({ seq: -1 }).limit(200).toArray();
    const [tasks, lists, people] = await Promise.all([
      ctx.store.tasks.find({ ownerId, _id: { $in: events.flatMap(({ taskId }) => taskId ? [taskId] : []) } }).project<{ _id: ObjectId; title: string }>({ title: 1 }).toArray(),
      ctx.store.lists.find({ ownerId, _id: { $in: events.flatMap(({ listId }) => listId ? [listId] : []) } }).project<{ _id: ObjectId; name: string }>({ name: 1 }).toArray(),
      ctx.store.people.find({ ownerId, _id: { $in: events.flatMap(({ personId }) => personId ? [personId] : []) } }).project<{ _id: ObjectId; name: string }>({ name: 1 }).toArray(),
    ]);
    const taskTitles = new Map(tasks.map(({ _id, title }) => [String(_id), title]));
    const listNames = new Map(lists.map(({ _id, name }) => [String(_id), name]));
    const personNames = new Map(people.map(({ _id, name }) => [String(_id), name]));
    if (request.headers["sec-fetch-site"] === "same-origin" && events[0]) {
      await ctx.store.owners.updateOne({ _id: owner._id }, { $max: { lastSeenEventId: events[0].seq } });
    }
    const seenForm = events[0] ? `<form method="post" action="/assign/feed/read">${csrfMarker}<input type="hidden" name="event" value="${events[0].cursor ?? events[0].seq}"><button class="secondary">Mark activity as read</button></form>` : "";
    const describe = (event: typeof events[number]) => {
      const task = taskTitles.get(String(event.taskId)) || event.fromValue || event.toValue || "Task";
      const list = listNames.get(String(event.listId)) || "List";
      const person = personNames.get(String(event.personId)) || "Someone";
      if (event.kind === "assignment.opened") return `${person} opened ${list}`;
      if (event.kind === "assignment.claim") return `${person} claimed ${list}`;
      if (event.kind === "list.complete") return `${list} complete`;
      if (event.kind === "task.status") return `${task}: ${event.toValue}`;
      if (event.kind === "task.create") return `Created ${task}`;
      if (event.kind === "task.delete") return `Deleted ${task}`;
      if (event.kind === "list.add") return `Added ${event.fromValue || task} to ${list}`;
      if (event.kind === "list.remove") return `Removed ${event.fromValue || task} from ${list}`;
      if (event.kind === "task.edit") return `Edited ${task}${event.summary ? ` · ${event.summary}` : ""}`;
      if (event.kind === "task.note") return `Updated the Note for ${task}`;
      if (event.kind === "list.create") return `Created ${list}`;
      if (event.kind === "list.delete") return `Deleted ${list}`;
      if (event.kind === "list.edit") return `Renamed ${event.fromValue || "a List"} to ${list}`;
      if (event.kind === "assignment.create") return `Shared ${list}`;
      if (event.kind === "assignment.revoke") return `Revoked a link to ${list}`;
      if (event.kind === "person.delete") return `Deleted ${person} and revoked the link to ${list}`;
      return event.summary || "Updated the workspace";
    };
    const items = events.map(e => `<article>${e.seq > owner.lastSeenEventId ? '<span class="badge new">New</span> ' : ""}${esc(describe(e))} <span class="muted">· ${timeTag(e.createdAt)}</span></article>`).join("");
    return send(reply, "Activity", items ? seenForm + items : '<p class="empty">No activity yet. Changes to your Tasks and Lists, and updates from the people you assign, show up here.</p>', { live: "/assign/events", current: "/assign/feed" });
  });
  app.post("/assign/feed/read", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const cursor = eventCursor(field(parseForm(request.body), "event"));
    const event = cursor && await ctx.store.events.findOne({ ownerId: owner._id, ...cursor }, { projection: { seq: 1 } });
    if (event) {
      await ctx.store.owners.updateOne({ _id: owner._id }, { $max: { lastSeenEventId: event.seq } });
    }
    return redirect(reply, "/assign/feed");
  });
  app.get<{ Querystring: { page?: string } }>("/assign/people", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const ownerId = owner._id;
    const people = await readPage(ctx.store.people, { ownerId, ...live }, { nameLower: 1, _id: 1 }, pageNumber(request.query.page));
    const counts = await ctx.store.assignments.aggregate<{ _id: ObjectId; count: number }>([
      { $match: { ownerId, active: true, personId: { $in: people.rows.map(({ _id }) => _id) } } },
      { $group: { _id: "$personId", count: { $sum: 1 } } },
    ]).toArray();
    const activeCounts = new Map(counts.map(({ _id, count }) => [String(_id), count]));
    const body = people.rows.map(p => `<article class="row"><span><a href="/assign?person=${p._id}"><strong>${esc(p.name)}</strong></a> <span class="muted">· ${plural(activeCounts.get(String(p._id)) ?? 0, "active link")}</span></span><a href="/assign/people/${p._id}/delete" data-dialog="delete-person-${p._id}" aria-haspopup="dialog" aria-label="Delete ${esc(p.name)}">Delete…</a>${confirmDialog(`delete-person-${p._id}`, `Delete ${p.name}?`, "Revokes their active links. Their Lists keep their Tasks.", `/assign/people/${p._id}/delete`, "Delete Person")}</article>`).join("");
    return send(reply, "People", (body || '<p class="empty">No people yet. People are added when you <a href="/assign/tasks">assign a List</a> to someone.</p>') + pageNav("People", "/assign/people", {}, "page", people.page, people.more), { current: "/assign/people" });
  });
  app.get("/assign/tasks/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const task = await ownTask(ctx, owner, request); if (!task) return fail(reply, 404, "Task not found.");
    const assignment = task.listId ? await ctx.store.assignments.findOne({ ownerId: owner._id, listId: task.listId, active: true }) : null;
    const person = assignment ? await ctx.store.people.findOne({ _id: assignment.personId, ownerId: owner._id, ...live }) : null;
    return send(reply, `Delete ${task.title}?`, confirmDelete(`This can't be undone.${person ? ` It also removes the Task from ${esc(person.name)}'s link.` : ""}`, "Delete Task", `/assign/tasks/${task._id}`), { current: "/assign/tasks" });
  });
  app.post("/assign/tasks/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return;
    const id = idFrom(request); if (!id) return fail(reply, 404, "Task not found.");
    const result = await ownerWrite(ctx, owner._id, async () => {
      const current = await ctx.store.tasks.findOne({ _id: id, ownerId: owner._id });
      if (!current) return "missing";
      const task = await ctx.store.tasks.findOneAndUpdate({ _id: id, ownerId: owner._id, ...live }, {
        $set: { deletedAt: ctx.now(), deleteReason: current.kind === "copy" ? "removed" : "template-deleted" },
        $unset: { addedToListAt: "" },
      }, { returnDocument: "after" });
      if (!task) {
        if (current.kind === "copy" && current.deleteReason === "removed") await removedTask(ctx, current);
        return "already";
      }
      if (task.kind === "copy" && task.listId) await removedTask(ctx, task);
      await recordEvent(ctx, owner._id, "task.delete", { taskId: task._id, listId: task.listId, fromValue: task.title });
      return "deleted";
    });
    return result === "missing" ? fail(reply, 404, "Task not found.") : redirect(reply, "/assign/tasks");
  });
  app.get("/assign/lists/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    const count = await ctx.store.tasks.countDocuments({ ownerId: owner._id, listId: list._id, ...live }); const active = await ctx.store.assignments.countDocuments({ ownerId: owner._id, listId: list._id, active: true });
    return send(reply, `Delete ${list.name}?`, confirmDelete(deleteListMessage(active, count), "Delete List", boardPath(list._id)), { current: "/assign/tasks" });
  });
  app.post("/assign/lists/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const list = await ownList(ctx, owner, request); if (!list) return fail(reply, 404, "List not found.");
    await ownerWrite(ctx, owner._id, async () => {
      await ctx.store.assignments.updateMany({ ownerId: owner._id, listId: list._id, active: true }, { $set: { active: false, revokedAt: ctx.now() } });
      await ctx.store.tasks.updateMany({ ownerId: owner._id, listId: list._id, ...live }, { $set: { deletedAt: ctx.now(), deleteReason: "list-deleted" } }); await ctx.store.lists.updateOne({ _id: list._id, ownerId: owner._id }, { $set: { deletedAt: ctx.now(), deleteReason: "list-deleted" } });
      await recordEvent(ctx, owner._id, "list.delete", { listId: list._id });
    });
    return redirect(reply, boardPath());
  });
  app.get("/assign/people/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const id = idFrom(request); const person = id && await ctx.store.people.findOne({ _id: id, ownerId: owner._id, ...live }); if (!person) return fail(reply, 404, "Person not found.");
    const count = await ctx.store.assignments.countDocuments({ ownerId: owner._id, personId: person._id, active: true }); return send(reply, `Delete ${person.name}?`, confirmDelete(`Revokes ${plural(count, "active link")}. Their Lists go back to drafts and keep their Tasks.`, "Delete Person", "/assign/people"), { current: "/assign/people" });
  });
  app.post("/assign/people/:id/delete", async (request, reply) => {
    const owner = await ownerOf(ctx, request, reply); if (!owner) return; const id = idFrom(request); const person = id && await ctx.store.people.findOne({ _id: id, ownerId: owner._id, ...live }); if (!person) return fail(reply, 404, "Person not found.");
    await ownerWrite(ctx, owner._id, async () => {
      const active = await ctx.store.assignments.find({ ownerId: owner._id, personId: person._id, active: true }).toArray();
      await ctx.store.assignments.updateMany({ ownerId: owner._id, personId: person._id, active: true }, { $set: { active: false, revokedAt: ctx.now() } });
      await ctx.store.lists.updateMany({ ownerId: owner._id, _id: { $in: active.map(a => a.listId) } }, { $set: { status: "draft" } });
      await ctx.store.people.updateOne({ _id: person._id, ownerId: owner._id }, { $set: { deletedAt: ctx.now(), deleteReason: "person-deleted", nameLower: `${person.nameLower}\u0000deleted:${person._id}` } });
      for (const assignment of active) await recordEvent(ctx, owner._id, "person.delete", { personId: person._id, listId: assignment.listId, assignmentId: assignment._id });
    });
    return redirect(reply, "/assign/people");
  });
}
