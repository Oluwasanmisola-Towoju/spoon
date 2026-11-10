import { Redis } from "ioredis";

// bull MQ workers hold long "blocking" redis commands open while waiting for jobs
export function createRedisConnection(url: string): Redis {
    return new Redis(url, { maxRetriesPerRequest: null }); // redis would quit on a command after a few retries, bullMQ won't
}