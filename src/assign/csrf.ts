import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { randomToken } from "./crypto.ts";

const fields = new WeakMap<FastifyRequest, string>();
export const csrfMarker = "<!--assignment-csrf-->";

export function csrfField(reply: FastifyReply) {
  const value = fields.get(reply.request);
  return value ? `<input type="hidden" name="csrf" value="${value}">` : "";
}

export function csrfToken(request: FastifyRequest, cookie: string | undefined, secret: string) {
  const sign = (nonce: string) => createHmac("sha256", secret).update("csrf:").update(nonce).digest("base64url");
  const existing = cookie && /^[\w-]{32}\.[\w-]{43}$/.test(cookie) && same(cookie.slice(33), sign(cookie.slice(0, 32)));
  const nonce = existing ? "" : randomToken(24);
  const value = existing ? cookie : `${nonce}.${sign(nonce)}`;
  fields.set(request, value);
  return value;
}

export function validCsrf(request: FastifyRequest, cookie: string | undefined, submitted: unknown) {
  return cookie !== undefined && cookie === fields.get(request) && typeof submitted === "string" && same(submitted, cookie);
}

function same(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
