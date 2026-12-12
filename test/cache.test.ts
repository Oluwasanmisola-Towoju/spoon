// test/cache.test.ts
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { env } from "../src/config/env.js";
import { SwrCache } from "../src/services/cache.js";
import { AvatarService } from "../src/services/avatars.js";

// A fake Redis with only the two methods SwrCache uses. The cast is the
// honest way to say "this is not a full Redis, and the cache doesn't need one".
function fakeRedis() {
  const store = new Map<string, string>();
  const redis = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    },
    eval: async (_script: string, _count: number, key: string, value: string) => {
      store.set(key, value);
      return "OK";
    },
  } as unknown as Redis;
  return { redis, store };
}

// Lets any background promise settle before we assert on what it did.
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("SwrCache", () => {
  it("computes on a miss, then serves the stored value while fresh", async () => {
    const { redis } = fakeRedis();
    const cache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400 });
    let calls = 0;
    const loader = async () => ++calls;

    expect(await cache.get("k", loader)).toBe(1);
    expect(await cache.get("k", loader)).toBe(1); // fresh: loader not run again
    expect(calls).toBe(1);
  });

  it("serves the old value when stale and refreshes in the background", async () => {
    const { redis } = fakeRedis();
    let clock = 0;
    const cache = new SwrCache(redis, {
      freshSeconds: 1800,
      keepSeconds: 86400,
      now: () => clock,
    });
    let calls = 0;
    const loader = async () => ++calls;

    await cache.get("k", loader); // stores 1 at time 0
    clock = 1801 * 1000; // jump just past 30 minutes

    expect(await cache.get("k", loader)).toBe(1); // old value, instantly
    await flush(); // let the background refresh finish
    expect(calls).toBe(2);
    expect(await cache.get("k", loader)).toBe(2); // now the new value
  });

  it("starts only one refresh for many simultaneous stale requests", async () => {
    const { redis } = fakeRedis();
    let clock = 0;
    const cache = new SwrCache(redis, {
      freshSeconds: 10,
      keepSeconds: 100,
      now: () => clock,
    });
    let calls = 0;
    const loader = async () => ++calls;

    await cache.get("k", loader);
    clock = 20_000;
    await Promise.all([cache.get("k", loader), cache.get("k", loader), cache.get("k", loader)]);
    await flush();
    expect(calls).toBe(2); // 1 initial + exactly 1 refresh, not 3
  });

  it("still works when Redis is down", async () => {
    const broken = {
      get: async () => {
        throw new Error("redis down");
      },
      set: async () => {
        throw new Error("redis down");
      },
    } as unknown as Redis;
    const cache = new SwrCache(broken, { freshSeconds: 1800, keepSeconds: 86400 });

    expect(await cache.get("k", async () => "computed")).toBe("computed");
  });

  it("preserves the last good card when refreshing a committed revision fails", async () => {
    const { redis } = fakeRedis();
    const cache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400 });
    await cache.get("card", async () => "good SVG", "1");

    // The failed render must leave the old value available and permit the next request to retry.
    await expect(cache.get("card", async () => { throw new Error("render failed"); }, "2"))
      .resolves.toBe("good SVG");
    await expect(cache.get("card", async () => "updated SVG", "2")).resolves.toBe("updated SVG");
  });

  it("keeps the latest good SVG when a slower old revision finishes afterward", async () => {
    // Use independent cache instances and real Redis to reproduce two web processes rendering concurrently.
    const redis = new Redis(env.REDIS_URL);
    const secondRedis = new Redis(env.REDIS_URL);
    const options = { freshSeconds: 1800, keepSeconds: 86400 };
    const first = new SwrCache(redis, options);
    const second = new SwrCache(secondRedis, options);
    const key = `widget-test:${randomUUID()}`;
    let release!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const earlier = first.get(key, async () => {
      start();
      await held;
      return "earlier SVG";
    }, "1");
    try {
      await started;
      expect(await second.get(key, async () => "latest good SVG", "2")).toBe("latest good SVG");
      release();
      await earlier;
      await expect(second.get(key, async () => { throw new Error("render failed"); }, "3"))
        .resolves.toBe("latest good SVG");
    } finally {
      release();
      await earlier;
      await redis.del(key);
      redis.disconnect();
      secondRedis.disconnect();
    }
  });
});

describe("AvatarService", () => {
  // A pretend avatar download that returns a tiny PNG-typed response.
  const okFetch = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    })) as unknown as typeof fetch;

  it("returns a base64 data URI for a valid avatar", async () => {
    const { redis } = fakeRedis();
    const cache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400 });
    const avatars = new AvatarService(cache, okFetch);

    expect(await avatars.getDataUri("octocat")).toBe("data:image/png;base64,AQID");
  });

  it("returns null for failures and for names that are not valid logins", async () => {
    const { redis } = fakeRedis();
    const cache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400 });
    const failing = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    const avatars = new AvatarService(cache, failing);

    expect(await avatars.getDataUri("ghost-user")).toBeNull(); // 404 from GitHub
    expect(await avatars.getDataUri("dependabot[bot]")).toBeNull(); // rejected before any request
  });
});
