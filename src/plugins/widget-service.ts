import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { Redis } from "ioredis";
import { env } from "../config/env.js";
import { SwrCache } from "../services/cache.js";
import { AvatarService } from "../services/avatars.js";

export interface WidgetServices {
    cache: { get<T>(key: string, loader: () => Promise<T>, revision?: string): Promise<T> };
    avatars: { getMany(logins: string[]): Promise<Map<string, string>> }; 
}

declare module "fastify" {
    interface FastifyInstance {
        widgetServices: WidgetServices;
    }
}

const passthrough: WidgetServices = {
    cache: { get: (_key, loader) => loader() },
    avatars: { getMany: async () => new Map() }, 
};

const widgetServicesPlugin: FastifyPluginAsync<{ services?: WidgetServices }> = async (
    app,
    options,
) => {
    // 1. a caller supplied its own services (tests do this) so we use them as-is
    if (options.services) {
        app.decorate("widgetServices", options.services);
        return;
    }

    // 2. under Vitest, skip Redis and the network entirely
    if (process.env.NODE_ENV === "test") {
        app.decorate("widgetServices", passthrough);
        return;
    }

    // 3. fail fast when Redis is unreachable
    const redis = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
    });
    // ioredis emits "error" events while reconnecting; with no listener,
    // Node would treat that as a crash so we log a warning instead
    redis.on("error", (error) => app.log.warn({ err: error.message }, "widget cache redis error"));

    const onError = (message: string, error: unknown) => app.log.warn({ err: error }, message);

    // finished SVGs: fresh for 30 minutes (the limit you chose), kept 24 hours.
    const svgCache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400, onError });

    // avatars rarely change, so they get a longer leash: fresh for a day, kept a week.
    const avatarCache = new SwrCache(redis, { freshSeconds: 86400, keepSeconds: 604800, onError });

    app.decorate("widgetServices", {
        cache: svgCache,
        avatars: new AvatarService(avatarCache),
    });

    // close the Redis connection when the server shuts down.
    app.addHook("onClose", async () => {
        try {
            await redis.quit();
        }
        catch {
            redis.disconnect();
        }
    });
};

export default fp(widgetServicesPlugin);
