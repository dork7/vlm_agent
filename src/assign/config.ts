export type AssignConfig = {
  publicUrl: string; jwtSecret: string; signupMode: "open" | "allowlist";
  allowedEmails: string[]; resend?: { apiKey: string; from: string };
  viewRetentionDays: number; secureCookies: boolean; trustProxy: false | number | string[]; noLogin: boolean;
};

export class AssignConfigError extends Error {}

function trustedProxies(value?: string): AssignConfig["trustProxy"] {
  const input = value?.trim();
  if (!input || input === "false" || input === "0") return false;
  if (/^[1-9]\d?$/.test(input)) return Number(input);
  const items = input.split(",").map((item) => item.trim());
  const valid = items.every((item) => {
    const [address, bits, extra] = item.split("/");
    const ip = isIP(address ?? "");
    return ip && extra === undefined && (bits === undefined || (/^\d+$/.test(bits) && Number(bits) <= (ip === 4 ? 32 : 128) && Number(bits) > 0));
  });
  if (valid) return items;
  throw new AssignConfigError("ASSIGN_TRUST_PROXY must be false, a positive hop count, or a comma-separated list of proxy IP addresses or CIDR ranges");
}

export function loadAssignConfig(env: Record<string, string | undefined>): AssignConfig | null {
  const noLogin = env.ASSIGN_NO_LOGIN === "true";
  if (noLogin && env.NODE_ENV === "production") throw new AssignConfigError("ASSIGN_NO_LOGIN is only for a local-only app");
  const secret = env.ASSIGN_JWT_SECRET?.trim() || (noLogin ? "local-no-login-mode-secret-placeholder" : "");
  const rawUrl = env.PUBLIC_URL?.trim() || (noLogin ? `http://127.0.0.1:${env.PORT || 3000}` : "");
  if (!secret || !rawUrl) return null;
  if (secret.length < 32) throw new AssignConfigError("ASSIGN_JWT_SECRET needs at least 32 characters");
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new AssignConfigError("PUBLIC_URL must be an absolute URL"); }
  if (!(["http:", "https:"].includes(url.protocol)) || url.pathname !== "/" || url.search || url.hash)
    throw new AssignConfigError("PUBLIC_URL must be an HTTP(S) origin");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const loopbackBind = ["127.0.0.1", "localhost", "::1"].includes(env.HOST?.trim() || "127.0.0.1");
  if (noLogin && (!local || !loopbackBind)) throw new AssignConfigError("ASSIGN_NO_LOGIN is only for a local-only app");
  const localDevelopment = local && loopbackBind && env.NODE_ENV !== "production";
  const signupMode = env.SIGNUP_MODE?.trim() || (localDevelopment ? "open" : "allowlist");
  if (signupMode !== "open" && signupMode !== "allowlist") throw new AssignConfigError("SIGNUP_MODE must be open or allowlist");
  if (signupMode === "open" && !localDevelopment) throw new AssignConfigError("SIGNUP_MODE=open requires local development with a loopback PUBLIC_URL and HOST");
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.MAIL_FROM?.trim();
  if (apiKey && !from) throw new AssignConfigError("MAIL_FROM is required with RESEND_API_KEY");
  if (!local && !apiKey) throw new AssignConfigError("RESEND_API_KEY and MAIL_FROM are required for a non-loopback PUBLIC_URL");
  const viewRetentionDays = Number(env.ASSIGN_VIEW_RETENTION_DAYS || 90);
  if (!Number.isInteger(viewRetentionDays) || viewRetentionDays < 1) throw new AssignConfigError("ASSIGN_VIEW_RETENTION_DAYS must be positive");
  return { publicUrl: url.origin, jwtSecret: secret, signupMode,
    allowedEmails: (env.ASSIGN_ALLOWED_EMAILS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean),
    ...(apiKey ? { resend: { apiKey, from: from! } } : {}), viewRetentionDays,
    secureCookies: url.protocol === "https:", trustProxy: trustedProxies(env.ASSIGN_TRUST_PROXY), noLogin };
}
import { isIP } from "node:net";
