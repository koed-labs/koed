import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";

export type RateLimitName =
  | "auth"
  | "memoryRead"
  | "liveRecall"
  | "memoryWrite"
  | "memoryRecall"
  | "aiClientControl"
  | "managedConversationRead"
  | "managedConversationWrite"
  | "sourceJournal"
  | "projectionRebuild";

export interface RateLimitStore {
  increment(
    key: string,
    windowMs: number
  ): Promise<{ count: number; resetAt: number }>;
  close?(): Promise<void>;
}

export interface RateLimitPolicy {
  windowMs: number;
  max: number;
}

const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
const MAX_MEMORY_RATE_LIMIT_BUCKETS = 100_000;
let memoryRateLimitOperations = 0;

export const resetMemoryRateLimitStore = (): void => {
  rateLimitBuckets.clear();
  memoryRateLimitOperations = 0;
};

export class MemoryRateLimitStore implements RateLimitStore {
  constructor(
    private readonly maxBuckets: number = MAX_MEMORY_RATE_LIMIT_BUCKETS
  ) {
    if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
      throw new Error("Memory rate-limit bucket capacity must be positive");
    }
  }

  increment(key: string, windowMs: number) {
    const now = Date.now();
    memoryRateLimitOperations += 1;
    if (
      memoryRateLimitOperations % 256 === 0 ||
      rateLimitBuckets.size >= this.maxBuckets
    ) {
      for (const [bucketKey, value] of rateLimitBuckets) {
        if (value.resetAt <= now) {
          rateLimitBuckets.delete(bucketKey);
        }
      }
    }
    while (rateLimitBuckets.size >= this.maxBuckets) {
      const oldestKey = rateLimitBuckets.keys().next().value as
        | string
        | undefined;
      if (!oldestKey) {
        break;
      }
      rateLimitBuckets.delete(oldestKey);
    }
    const current = rateLimitBuckets.get(key);
    const bucket =
      !current || current.resetAt <= now
        ? { count: 0, resetAt: now + windowMs }
        : current;
    bucket.count += 1;
    rateLimitBuckets.set(key, bucket);
    return Promise.resolve(bucket);
  }
}

export class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly redis: Redis) {}

  async increment(key: string, windowMs: number) {
    const redisKey = `koed:rate-limit:${key}`;
    // Increment and expiry must commit together, including repair of orphaned counters.
    const [count, ttl] = (await this.redis.eval(
      `local count = redis.call('INCR', KEYS[1])
       local ttl = redis.call('PTTL', KEYS[1])
       if ttl < 0 then
         redis.call('PEXPIRE', KEYS[1], ARGV[1])
         ttl = tonumber(ARGV[1])
       end
       return {count, ttl}`,
      1,
      redisKey,
      windowMs
    )) as [number, number];
    return {
      count,
      resetAt: Date.now() + Math.max(1, ttl)
    };
  }

  close() {
    this.redis.disconnect();
    return Promise.resolve();
  }
}

export type RateLimitHandler = (
  request: FastifyRequest,
  reply: FastifyReply
) => Promise<void>;

export interface RateLimitIdentityOptions {
  resolveAuthenticatedUserId(
    request: FastifyRequest
  ): string | undefined | Promise<string | undefined>;
}

export const createRateLimitHandlers = (
  rateLimitStore: RateLimitStore,
  hashKey: (value: string) => string,
  rateLimits: Record<RateLimitName, RateLimitPolicy>,
  identityOptions?: RateLimitIdentityOptions
): Record<RateLimitName, RateLimitHandler> => {
  const rateLimit =
    (name: RateLimitName): RateLimitHandler =>
    async (request, reply) => {
      const policy = rateLimits[name];
      const authenticatedUserId =
        await identityOptions?.resolveAuthenticatedUserId(request);
      if (name === "projectionRebuild" && !authenticatedUserId) {
        throw Object.assign(
          new Error("Authentication required before Projection rate limiting"),
          { statusCode: 401 }
        );
      }
      const keyMaterial = authenticatedUserId
        ? `user:${hashKey(authenticatedUserId)}`
        : `ip:${request.ip}`;
      // Traffic classes supplied by callers cannot select additional quotas.
      const key = `${name}:${keyMaterial}`;
      const bucket = await rateLimitStore.increment(key, policy.windowMs);
      reply.header("x-ratelimit-limit", String(policy.max));
      reply.header(
        "x-ratelimit-remaining",
        String(Math.max(0, policy.max - bucket.count))
      );
      reply.header(
        "x-ratelimit-reset",
        String(Math.ceil(bucket.resetAt / 1000))
      );
      if (bucket.count > policy.max) {
        reply.header("x-koed-rate-limit-source", "local");
        reply.header(
          "retry-after",
          String(Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000)))
        );
        throw Object.assign(new Error("Rate limit exceeded"), {
          statusCode: 429
        });
      }
    };

  return {
    auth: rateLimit("auth"),
    memoryRead: rateLimit("memoryRead"),
    liveRecall: rateLimit("liveRecall"),
    memoryWrite: rateLimit("memoryWrite"),
    memoryRecall: rateLimit("memoryRecall"),
    aiClientControl: rateLimit("aiClientControl"),
    managedConversationRead: rateLimit("managedConversationRead"),
    managedConversationWrite: rateLimit("managedConversationWrite"),
    sourceJournal: rateLimit("sourceJournal"),
    projectionRebuild: rateLimit("projectionRebuild")
  };
};
