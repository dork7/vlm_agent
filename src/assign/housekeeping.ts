import type { AssignContext } from "./context.ts";
export async function purgeOld(ctx: AssignContext) {
  const now = ctx.now();
  const cutoff = new Date(now.getTime() - ctx.config.viewRetentionDays * 86_400_000);
  await Promise.all([
    ctx.store.views.deleteMany({ viewedAt: { $lt: cutoff } }),
    ctx.store.events.deleteMany({ createdAt: { $lt: cutoff } }),
    ctx.store.loginTokens.deleteMany({ expiresAt: { $lt: now } }),
    ctx.store.refreshTokens.deleteMany({ expiresAt: { $lt: now } }),
  ]);
}
