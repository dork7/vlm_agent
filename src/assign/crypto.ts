import { promisify } from "node:util";
import { argon2, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const encode = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
export function signJwt(payload: { sub: string; exp: number; sid?: string }, secret: string): string {
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
export function verifyJwt(token: string, secret: string, now: Date): { sub: string; exp: number; sid?: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  let received: Buffer;
  try { received = Buffer.from(parts[2]!, "base64url"); } catch { return null; }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    const data: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
    if (!data || typeof data !== "object") return null;
    const p = data as Record<string, unknown>;
    return typeof p.sub === "string" && typeof p.exp === "number" && p.exp > now.getTime() / 1000
      ? { sub: p.sub, exp: p.exp, ...(typeof p.sid === "string" ? { sid: p.sid } : {}) } : null;
  } catch { return null; }
}
const derive = promisify(argon2);
const PASSWORD_PARAMS = { parallelism: 1, tagLength: 32, memory: 19456, passes: 2 };
export const MAX_PASSWORD = 128;
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive("argon2id", { ...PASSWORD_PARAMS, message: password, nonce: salt });
  return `argon2id:${salt.toString("base64url")}:${key.toString("base64url")}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, encodedSalt, encodedKey] = stored.split(":");
  if (algorithm !== "argon2id" || !encodedSalt || !encodedKey) return false;
  const key = Buffer.from(encodedKey, "base64url");
  const salt = Buffer.from(encodedSalt, "base64url");
  if (key.length !== 32 || salt.length !== 16) return false;
  const actual = await derive("argon2id", { ...PASSWORD_PARAMS, message: password, nonce: salt });
  return timingSafeEqual(key, actual);
}
