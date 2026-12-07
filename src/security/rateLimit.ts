// Fixed-window in-memory rate limiter. Good for a single process; use Redis when running several.

import { AppError } from '../errors.ts';

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Throws 429 when `key` exceeded `limit` hits within `windowMs`. */
  hit(key: string, limit: number, windowMs: number): void {
    const t = this.now();
    if (this.hits.size > 50_000) this.sweep(t);
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + windowMs });
      return;
    }
    entry.count++;
    if (entry.count > limit) {
      const wait = Math.ceil((entry.resetAt - t) / 1000);
      throw new AppError(429, 'rate_limited', `操作过于频繁，请 ${wait > 60 ? `${Math.ceil(wait / 60)} 分钟` : `${wait} 秒`}后再试`);
    }
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private sweep(t: number): void {
    for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
  }
}
