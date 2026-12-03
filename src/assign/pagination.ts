import ejs from "ejs";
import type { Collection, Document, Filter, Sort } from "mongodb";

export const PAGE_SIZE = 20;
export function queryValue(value: unknown): string {
  if (Array.isArray(value)) return queryValue(value[0]);
  return typeof value === "string" ? value : "";
}

export function pageNumber(value: unknown): number {
  const input = queryValue(value);
  const number = /^[1-9]\d*$/.test(input) ? Number(input) : 1;
  return Number.isSafeInteger(number * PAGE_SIZE) ? number : 1;
}

export async function readPage<T extends Document>(
  collection: Collection<T>, filter: Filter<T>, sort: Sort, requested: number,
) {
  const count = await collection.countDocuments(filter);
  const page = Math.min(requested, Math.max(1, Math.ceil(count / PAGE_SIZE)));
  const rows = await collection.find(filter).sort(sort).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).toArray();
  return { rows, page, count, more: page * PAGE_SIZE < count };
}

export function pageNav(
  label: string, path: string, query: Record<string, string>, parameter: string, page: number, more: boolean,
) {
  if (page <= 1 && !more) return "";
  const link = (number: number, text: string) => {
    const params = new URLSearchParams(query);
    if (number > 1) params.set(parameter, String(number));
    else params.delete(parameter);
    return `<a href="${ejs.escapeXML(path + (params.size ? "?" + params : ""))}">${text}</a>`;
  };
  return `<nav class="pagination" aria-label="${label} pagination">${page > 1 ? link(page - 1, "Previous") : ""}<span>Page ${page}</span>${more ? link(page + 1, "Next") : ""}</nav>`;
}
