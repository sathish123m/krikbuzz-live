export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface SlidingWindowRateLimiter {
  consume(key: string): RateLimitResult | Promise<RateLimitResult>;
}

export interface SlidingWindowRateLimiterOptions {
  max: number;
  windowMs: number;
  now?: () => number;
}

export function createSlidingWindowRateLimiter(
  options: SlidingWindowRateLimiterOptions,
): SlidingWindowRateLimiter {
  const attemptsByKey = new Map<string, number[]>();
  const now = options.now ?? Date.now;

  return {
    consume(key: string): RateLimitResult {
      const currentTime = now();
      const cutoff = currentTime - options.windowMs;

      for (const [existingKey, timestamps] of attemptsByKey) {
        const active = timestamps.filter((timestamp) => timestamp > cutoff);
        if (active.length === 0) {
          attemptsByKey.delete(existingKey);
        } else if (active.length !== timestamps.length) {
          attemptsByKey.set(existingKey, active);
        }
      }

      const attempts = attemptsByKey.get(key);

      if (attempts && attempts.length >= options.max) {
        const oldest = attempts[0] ?? currentTime;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((oldest + options.windowMs - currentTime) / 1000),
        );
        return { allowed: false, retryAfterSeconds };
      }

      if (attempts) {
        attempts.push(currentTime);
      } else {
        attemptsByKey.set(key, [currentTime]);
      }

      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}
