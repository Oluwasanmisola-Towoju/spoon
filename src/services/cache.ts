import type { Redis } from "ioredis";

// a small state-while-revalidate cache on top of Redis

export interface CacheOptions {
    freshSeconds: number;
    keepSeconds: number;
    now?: () => number;
    onError?: (message: string, error: unknown) => void;
}

interface Envelope<T> {
    value: T;
    storedAt: number;
    revision?: string;
}

// Compare decimal revision strings without converting a PostgreSQL bigint to a Lua number.
// The read and write are atomic so a slow render on another process cannot replace a newer SVG.
const SET_WIDGET_REVISION = `
    local stored = redis.call('GET', KEYS[1])
    if stored then
        local ok, entry = pcall(cjson.decode, stored)
        if ok and type(entry) == 'table' and type(entry.revision) == 'string' then
            local previous, incoming = entry.revision, ARGV[3]
            if #previous > #incoming or (#previous == #incoming and previous > incoming) then
                return 0
            end
        end
    end
    return redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
`;

export class SwrCache {
    private readonly inFlight = new Map<string, Promise<unknown>>();
    private readonly now: () => number;
    private readonly onError: (message: string, error: unknown) => void;

    constructor(
        private readonly redis: Redis,
        private readonly options: CacheOptions
    ) {
        this.now = options.now ?? (() => Date.now());
        this.onError = options.onError ?? (() => {});
    }

    async get<T>(key: string, loader: () => Promise<T>, revision?: string): Promise<T> {
        const cached = await this.read<T>(key);

        // A committed revision needs a synchronous refresh even if the entry is still fresh.
        if (!cached) return this.refresh(key, loader, revision);
        if (cached.revision !== revision) {
            try {
                return await this.refresh(key, loader, revision);
            }
            catch (error) {
                // Keep the previous good SVG and retry the new revision on a later request.
                this.onError(`revision refresh failed for ${key}`, error);
                return cached.value;
            }
        }

        const ageSeconds = (this.now() - cached.storedAt) / 1000;
        if (ageSeconds > this.options.freshSeconds) {
            void this.refresh(key, loader, revision).catch((error) =>
                this.onError(`background refresh failed for ${key}`, error)
            );
        }

        return cached.value;
    }

    private async read<T>(key: string): Promise<Envelope<T> | null> {
        try {
            const raw = await this.redis.get(key);
            return raw ? (JSON.parse(raw) as Envelope<T>) : null;
        }
        catch (error) {
            this.onError(`cache read failed for ${key}`, error);
            return null;
        }
    }

    private refresh<T>(key: string, loader: () => Promise<T>, revision?: string): Promise<T> {
        // A request for a newer revision cannot join a render of older stats.
        const inFlightKey = JSON.stringify([key, revision]);
        const running = this.inFlight.get(inFlightKey);
        if (running) return running as Promise<T>;

        const job = (async () => {
            const value = await loader();
            const envelope: Envelope<T> = { value, storedAt: this.now(), revision };
            try {
                const serialized = JSON.stringify(envelope);
                // Avatars have no stats revision and keep their regular Redis expiry behavior.
                if (revision === undefined) {
                    await this.redis.set(key, serialized, "EX", this.options.keepSeconds);
                } else {
                    await this.redis.eval(SET_WIDGET_REVISION, 1, key, serialized, this.options.keepSeconds, revision);
                }
            }
            catch (error) {
                this.onError(`cache write failed for ${key}`, error);
            }
            return value;
        })().finally(() => this.inFlight.delete(inFlightKey));

        this.inFlight.set(inFlightKey, job);
        return job;
    }
}
