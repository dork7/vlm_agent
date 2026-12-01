export function createRateLimiter(now: () => Date, maximumKeys = 10_000) {
  const attempts = new Map<string, { times: number[]; expires: number }>();
  let nextSweep = 0;
  return {
    allow(key: string, limit: number, windowMs: number): boolean {
      const at = now().getTime();
      if (at >= nextSweep) {
        for (const [id, entry] of attempts) if (entry.expires <= at) attempts.delete(id);
        nextSweep = at + 60_000;
      }
      const entry = attempts.get(key);
      if (!entry && attempts.size >= maximumKeys) return false;
      const recent = entry?.times.filter((time) => time > at - windowMs) ?? [];
      if (recent.length >= limit) return false;
      recent.push(at);
      attempts.set(key, { times: recent, expires: at + windowMs });
      return true;
    },
  };
}
