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
}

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

    async get<T>(key: string, loader: () => Promise<T>): Promise<T> {
        const cached = await this.read<T>(key);

        if (!cached) return this.refresh(key, loader);

        const ageSeconds = (this.now() - cached.storedAt) / 1000;
        if (ageSeconds > this.options.freshSeconds) {
            void this.refresh(key, loader).catch((error) =>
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

    private refresh<T>(key: string, loader: () => Promise<T>): Promise<T> {
        const running = this.inFlight.get(key);
        if (running) return running as Promise<T>;

        const job = (async () => {
            const value = await loader();
            const envelope: Envelope<T> = { value, storedAt: this.now() };
            try {
                await this.redis.set(
                    key,
                    JSON.stringify(envelope),
                    "EX",
                    this.options.keepSeconds
                );
            }
            catch (error) {
                this.onError(`cache write failed for ${key}`, error);
            }
            return value;
        })().finally(() => this.inFlight.delete(key));

        this.inFlight.set(key, job);
        return job;
    }
}