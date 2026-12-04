import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import { createHmac, randomUUID } from "node:crypto";
import type { AssignContext } from "./context.ts";
import { hashPassword, MAX_PASSWORD, randomToken, sha256, signJwt, verifyJwt, verifyPassword } from "./crypto.ts";
import { hub, sessionChannel } from "./events.ts";
import { ownerWrite } from "./writes.ts";
import type { RefreshTokenDoc } from "./store.ts";
import { clearCookie, field, parseCookies, parseForm, render, setCookie } from "./http.ts";

const DAY = 86_400_000;
const SLIDING = 30 * DAY;
const ABSOLUTE = 90 * DAY;
const GRACE = 30_000;
const RECENT_MAGIC = 10 * 60_000;
const requests = new WeakMap<FastifyRequest, ReturnType<typeof resolveOwner>>();
let decoy: Promise<string> | undefined;

function sessionStart(token: RefreshTokenDoc) {
  return token.startedAt ?? new Date(token.expiresAt.getTime() - SLIDING);
}
function expired(token: RefreshTokenDoc, now: Date) {
  return token.expiresAt <= now || sessionStart(token).getTime() + ABSOLUTE <= now.getTime();
}
export function accessFamily(ctx: AssignContext, request: FastifyRequest) {
  const token = parseCookies(request.headers.cookie).ta_access;
  return token ? verifyJwt(token, ctx.config.jwtSecret, ctx.now())?.sid : undefined;
}
async function revokeSessions(ctx: AssignContext, ownerId: ObjectId, family?: string) {
  await ownerWrite(ctx, ownerId, async () => {
    await ctx.store.refreshTokens.updateMany({ ownerId, ...(family ? { family } : {}) }, { $set: { revokedAt: ctx.now() } });
    hub.emit(sessionChannel(ownerId, family));
  });
}

export function currentOwner(ctx: AssignContext, request: FastifyRequest, reply?: FastifyReply) {
  if (!reply) return resolveOwner(ctx, request);
  const pending = requests.get(request) ?? resolveOwner(ctx, request, reply);
  requests.set(request, pending);
  return pending;
}

async function resolveOwner(ctx: AssignContext, request: FastifyRequest, reply?: FastifyReply) {
  if (ctx.config.noLogin && request.routeOptions.url?.startsWith("/assign")) return ctx.store.owners.findOneAndUpdate({ email: "local@task-assignment.test" }, { $setOnInsert: { email: "local@task-assignment.test", createdAt: ctx.now(), lastSeenEventId: 0 } }, { upsert: true, returnDocument: "after" });
  const cookies = parseCookies(request.headers.cookie);
  const now = ctx.now();
  const onLink = request.routeOptions.url?.startsWith("/l/");
  const viewToken = onLink && cookies.ta_owner_view;
  const token = viewToken || cookies.ta_access;
  const refresh = cookies.ta_refresh;
  const refreshDoc = refresh ? await ctx.store.refreshTokens.findOne({ tokenHash: sha256(refresh) }) : null;
  if (refreshDoc?.rotatedAt && now.getTime() - refreshDoc.rotatedAt.getTime() > GRACE) {
    if (reply) await revokeSessions(ctx, refreshDoc.ownerId, refreshDoc.family);
    return null;
  }
  const payload = token && verifyJwt(token, viewToken ? "owner-view:" + ctx.config.jwtSecret : ctx.config.jwtSecret, now);
  if (payload && payload.sid && ObjectId.isValid(payload.sub)) {
    const ownerId = new ObjectId(payload.sub);
    const active = await ctx.store.refreshTokens.findOne({ ownerId, family: payload.sid, revokedAt: { $exists: false }, expiresAt: { $gt: now } }, { sort: { expiresAt: -1 } });
    if (active && !expired(active, now)) return ctx.store.owners.findOne({ _id: ownerId });
  }
  if (!reply || !refresh || !refreshDoc) return null;
  return ownerWrite(ctx, refreshDoc.ownerId, async () => {
    const doc = await ctx.store.refreshTokens.findOne({ _id: refreshDoc._id });
    if (!doc || doc.revokedAt || expired(doc, now)) return null;
    if (doc.rotatedAt && now.getTime() - doc.rotatedAt.getTime() > GRACE) {
      await ctx.store.refreshTokens.updateMany({ ownerId: doc.ownerId, family: doc.family }, { $set: { revokedAt: now } });
      hub.emit(sessionChannel(doc.ownerId, doc.family));
      return null;
    }
    const owner = await ctx.store.owners.findOne({ _id: doc.ownerId });
    if (!owner) return null;
    const next = createHmac("sha256", ctx.config.jwtSecret).update("refresh:").update(refresh).digest("base64url");
    const nextHash = sha256(next);
    const startedAt = sessionStart(doc);
    const expiresAt = new Date(Math.min(now.getTime() + SLIDING, startedAt.getTime() + ABSOLUTE));
    const renewed = await ctx.store.refreshTokens.findOneAndUpdate({ tokenHash: nextHash }, {
      $setOnInsert: { ownerId: doc.ownerId, family: doc.family, startedAt, expiresAt,
        ...(doc.magicAuthenticatedAt ? { magicAuthenticatedAt: doc.magicAuthenticatedAt } : {}) },
    }, { upsert: true, returnDocument: "after" });
    if (!renewed || renewed.revokedAt || renewed.rotatedAt || expired(renewed, now)) return null;
    await ctx.store.refreshTokens.updateOne({ _id: doc._id, rotatedAt: { $exists: false } }, { $set: { rotatedAt: now } });
    setCookie(reply, "ta_refresh", next, { path: "/assign", secure: ctx.config.secureCookies, maxAge: Math.floor((renewed.expiresAt.getTime() - now.getTime()) / 1000) });
    setAccess(ctx, reply, owner._id, doc.family);
    return owner;
  });
}

async function recentlyUsedMagic(ctx: AssignContext, request: FastifyRequest, ownerId: ObjectId) {
  const refresh = parseCookies(request.headers.cookie).ta_refresh;
  if (!refresh) return false;
  const token = await ctx.store.refreshTokens.findOne({ ownerId, tokenHash: sha256(refresh), revokedAt: { $exists: false } });
  return !!token?.magicAuthenticatedAt && ctx.now().getTime() - token.magicAuthenticatedAt.getTime() <= RECENT_MAGIC;
}

function passwordError(password: string) {
  if (password.length < 10) return "Password needs at least 10 characters.";
  if (password.length > MAX_PASSWORD) return `Password needs at most ${MAX_PASSWORD} characters.`;
  return null;
}

async function notifyPasswordChange(ctx: AssignContext, email: string) {
  try {
    await ctx.mailer.send({ to: email, subject: "Task Assignment password changed", text: "A password was set or changed for your Task Assignment account. If this was unexpected, sign in with an email link and sign out everywhere." });
  } catch {
    ctx.log?.error("Could not send password change notice");
  }
}

function setAccess(ctx: AssignContext, reply: FastifyReply, ownerId: ObjectId, family: string) {
  const claims = { sub: ownerId.toHexString(), sid: family, exp: Math.floor(ctx.now().getTime() / 1000) + 900 };
  setCookie(reply, "ta_access", signJwt(claims, ctx.config.jwtSecret), { path: "/assign", secure: ctx.config.secureCookies, maxAge: 900 });
  setCookie(reply, "ta_owner_view", signJwt(claims, "owner-view:" + ctx.config.jwtSecret), { path: "/l", secure: ctx.config.secureCookies, maxAge: 900 });
}
function clearSession(ctx: AssignContext, reply: FastifyReply) {
  clearCookie(reply, "ta_access", "/", ctx.config.secureCookies);
  clearCookie(reply, "ta_access", "/assign", ctx.config.secureCookies);
  clearCookie(reply, "ta_owner_view", "/l", ctx.config.secureCookies);
  clearCookie(reply, "ta_refresh", "/assign", ctx.config.secureCookies);
}
export async function startSession(ctx: AssignContext, reply: FastifyReply, owner: { _id: ObjectId }, viaMagicLink = false) {
  const family = randomUUID();
  setAccess(ctx, reply, owner._id, family);
  const refresh = randomToken();
  const startedAt = ctx.now();
  await ctx.store.refreshTokens.insertOne({ ownerId: owner._id, tokenHash: sha256(refresh), family, startedAt, expiresAt: new Date(startedAt.getTime() + SLIDING), ...(viaMagicLink ? { magicAuthenticatedAt: startedAt } : {}) });
  setCookie(reply, "ta_refresh", refresh, { path: "/assign", secure: ctx.config.secureCookies, maxAge: 30 * 86_400 });
}
export function requireOwner(ctx: AssignContext) { return async (request: FastifyRequest, reply: FastifyReply) => {
  if (!await currentOwner(ctx, request, reply)) return reply.code(302).header("location", "/assign/login").send();
}; }
function validEmail(email: string) {
  const parts = email.split("@");
  const local = parts[0] ?? "", domain = parts[1] ?? "";
  return parts.length === 2 && email.length <= 254 && local.length <= 64 &&
    /^[a-z0-9!#$%&'*+\/=?^_`{|}~.-]+$/i.test(local) && !local.startsWith(".") && !local.endsWith(".") && !local.includes("..") &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain);
}
const linkProblem = (reply: FastifyReply) => render(reply.code(400), "message", { title: "Link expired", message: "This login link expired or was already used. Login links work once and last 15 minutes.", href: "/assign/login", linkText: "Get a new login link" });
export function registerAuth(app: FastifyInstance, ctx: AssignContext) {
  if (ctx.config.noLogin) { app.get("/assign/login", async (_request, reply) => reply.code(303).header("location", "/assign").send()); return; }
  app.get("/assign/login", async (_request, reply) => render(reply, "login"));
  app.post("/assign/login", async (request, reply) => {
    const email = field(parseForm(request.body), "email").toLowerCase();
    if (!validEmail(email)) return render(reply.code(400), "login", { error: "Enter a valid email address, like name@example.com.", email, mode: "link" });
    const allowed = ctx.limiter.allow(`ip:${request.ip}`, 5, 900_000) && ctx.limiter.allow(`email:${email}`, 5, 900_000);
    if (allowed) await ownerWrite(ctx, "login:" + email, async () => {
      const exists = await ctx.store.owners.findOne({ email }, { projection: { _id: 1 } });
      if (!exists && ctx.config.signupMode === "allowlist" && !ctx.config.allowedEmails.includes(email)) return;
      const token = randomToken();
      const at = ctx.now();
      await ctx.store.loginTokens.updateMany({ email, usedAt: { $exists: false } }, { $set: { usedAt: at } });
      await ctx.store.loginTokens.insertOne({ email, tokenHash: sha256(token), expiresAt: new Date(at.getTime() + 900_000) });
      const link = `${ctx.config.publicUrl}/assign/auth?token=${token}`;
      void Promise.resolve().then(() => ctx.mailer.send({ to: email, subject: "Log in to Task assignment", text: `Log in: ${link}` }))
        .catch(() => ctx.log?.error("Could not send Assignment sign-in email"));
    }).catch(() => ctx.log?.error("Could not issue an Assignment sign-in link"));
    return render(reply, "login-sent");
  });
  app.get("/assign/auth", async (request, reply) => {
    const token = (request.query as { token?: string }).token || "";
    return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token) ? render(reply, "confirm-login", { token }) : linkProblem(reply);
  });
  app.post("/assign/auth", async (request, reply) => {
    const token = field(parseForm(request.body), "token");
    const login = /^[A-Za-z0-9_-]{43}$/.test(token) && await ctx.store.loginTokens.findOneAndUpdate({ tokenHash: sha256(token), usedAt: { $exists: false }, expiresAt: { $gt: ctx.now() } }, { $set: { usedAt: ctx.now() } });
    if (!login) return linkProblem(reply);
    await ctx.store.loginTokens.updateMany({ email: login.email, usedAt: { $exists: false }, expiresAt: { $lte: login.expiresAt } },
      { $set: { usedAt: ctx.now() } });
    let owner = await ctx.store.owners.findOne({ email: login.email });
    if (!owner) {
      if (!ctx.limiter.allow(`signup:${request.ip}`, 5, 3_600_000)) return render(reply.code(429), "message", { title: "Too many attempts", message: "Too many new accounts from this network. Try again in an hour.", href: "/assign/login", linkText: "Back to log in" });
      if (ctx.config.signupMode === "allowlist" && !ctx.config.allowedEmails.includes(login.email)) return linkProblem(reply);
      try { const result = await ctx.store.owners.insertOne({ email: login.email, createdAt: ctx.now(), lastSeenEventId: 0 }); owner = await ctx.store.owners.findOne({ _id: result.insertedId }); }
      catch { owner = await ctx.store.owners.findOne({ email: login.email }); }
    }
    if (!owner) return render(reply.code(500), "message", { title: "Something went wrong", message: "We couldn't create your account. Please try again.", href: "/assign/login", linkText: "Back to log in" });
    await startSession(ctx, reply, owner, true);
    return reply.code(303).header("location", owner.offeredPassword ? "/assign" : "/assign/password-offer").send();
  });
  app.get("/assign/password-offer", { preHandler: requireOwner(ctx) }, async (_request, reply) => render(reply, "password-offer"));
  app.post("/assign/password-offer", { preHandler: requireOwner(ctx) }, async (request, reply) => {
    const owner = await currentOwner(ctx, request, reply); if (!owner) return;
    const form = parseForm(request.body);
    const password = field(form, "skip") === "1" ? "" : field(form, "password");
    const error = password ? passwordError(password) : null;
    if (error) return render(reply.code(400), "password-offer", { error });
    if (password && (owner.passwordHash || !await recentlyUsedMagic(ctx, request, owner._id))) {
      return render(reply.code(403), "password-offer", { error: "Sign in with a fresh email link or change your password in Settings." });
    }
    const passwordHash = password ? await hashPassword(password) : undefined;
    const saved = await ctx.store.owners.updateOne(
      { _id: owner._id, ...(passwordHash ? { passwordHash: { $exists: false } } : {}) },
      { $set: { offeredPassword: true, ...(passwordHash ? { passwordHash } : {}) } },
    );
    if (passwordHash && !saved.matchedCount) return render(reply.code(409), "password-offer", { error: "The password changed. Reopen Settings." });
    if (passwordHash) await notifyPasswordChange(ctx, owner.email);
    return reply.code(303).header("location", "/assign").send();
  });
  app.post("/assign/password-login", async (request, reply) => {
    const form = parseForm(request.body), email = field(form, "email").toLowerCase(), password = field(form, "password");
    const wrong = { error: "That email and password don't match. Check them, or log in with an email link instead.", email, mode: "password" };
    if (password.length > MAX_PASSWORD) return render(reply.code(400), "login", { ...wrong, error: `Password needs at most ${MAX_PASSWORD} characters.` });
    if (!ctx.limiter.allow(`password-ip:${request.ip}`, 20, 900_000)
      || !ctx.limiter.allow(`password:${request.ip}:${email.slice(0, 254)}`, 5, 900_000)
      || !ctx.limiter.allow("password-global", 120, 60_000)) return render(reply.code(429), "login", wrong);
    const owner = await ctx.store.owners.findOne({ email });
    const hash = owner?.passwordHash ?? await (decoy ??= hashPassword(randomToken()));
    const matches = await verifyPassword(password, hash);
    if (!owner?.passwordHash || !matches) return render(reply.code(400), "login", wrong);
    await startSession(ctx, reply, owner); return reply.code(303).header("location", "/assign").send();
  });
  app.get("/assign/settings", { preHandler: requireOwner(ctx) }, async (request, reply) => render(reply, "settings", { saved: (request.query as { saved?: string }).saved === "1", hasPassword: !!(await currentOwner(ctx, request, reply))?.passwordHash }));
  app.post("/assign/settings/password", { preHandler: requireOwner(ctx) }, async (request, reply) => {
    const owner = await currentOwner(ctx, request, reply); if (!owner) return;
    const form = parseForm(request.body);
    const password = field(form, "password"), current = field(form, "currentPassword");
    const error = passwordError(password);
    const settingsError = (message: string, status = 400) => render(reply.code(status), "settings", { error: message, hasPassword: !!owner.passwordHash });
    if (error) return settingsError(error);
    if (owner.passwordHash) {
      if (!ctx.limiter.allow(`password-change:${owner._id}`, 5, 900_000)) return settingsError("Try again later.", 429);
      if (current.length > MAX_PASSWORD || !await verifyPassword(current, owner.passwordHash)) return settingsError("Enter your current password.", 403);
    } else if (!await recentlyUsedMagic(ctx, request, owner._id)) {
      return settingsError("Sign in with a fresh email link to set a password.", 403);
    }
    const passwordHash = await hashPassword(password);
    const saved = await ctx.store.owners.updateOne({ _id: owner._id, passwordHash: owner.passwordHash ?? { $exists: false } },
      { $set: { passwordHash, offeredPassword: true } });
    if (!saved.matchedCount) return settingsError("The password changed. Reopen Settings.", 409);
    await revokeSessions(ctx, owner._id);
    await notifyPasswordChange(ctx, owner.email);
    await startSession(ctx, reply, owner); return reply.code(303).header("location", "/assign/settings?saved=1").send();
  });
  app.post("/assign/logout", async (request, reply) => {
    const hash = sha256(parseCookies(request.headers.cookie).ta_refresh || "");
    const token = await ctx.store.refreshTokens.findOne({ tokenHash: hash });
    if (token) await revokeSessions(ctx, token.ownerId, token.family);
    clearSession(ctx, reply); return reply.code(303).header("location", "/assign/login").send();
  });
  app.post("/assign/logout-all", { preHandler: requireOwner(ctx) }, async (request, reply) => {
    const owner = await currentOwner(ctx, request, reply); if (!owner) return;
    await revokeSessions(ctx, owner._id);
    clearSession(ctx, reply); return reply.code(303).header("location", "/assign/login").send();
  });
}
