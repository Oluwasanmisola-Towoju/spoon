import type { SwrCache } from "./cache.js";

const LOGIN_PATTERN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_BYTES = 100_000;

export class AvatarService {
    constructor(
        private readonly cache: SwrCache,
        private readonly fetchImpl: typeof fetch = fetch
    ) {}

    async getDataUri(login: string): Promise<string | null> {
        if (!LOGIN_PATTERN.test(login)) {
            return null;
        }

        try {
            return await this.cache.get(`avatar:${login.toLowerCase()}`, () =>
                this.download(login))
        }
        catch {
            return null;
        }
    }

    async getMany(logins: string[]): Promise<Map<string, string>> {
        const results = await Promise.all(
            logins.map(async (login) => [login, await this.getDataUri(login)] as const),
        );

        const found = new Map<string, string>();

        for (const [login, uri] of results) {
            if (uri) found.set(login, uri);
        }

        return found;
    }

    private async download(login: string): Promise<string> {
        const url = `https://avatars.githubusercontent.com/${login}?s=64`;

        const response = await this.fetchImpl(url, {
            signal: AbortSignal.timeout(3000)
        });
        if (!response.ok) throw new Error(`avatar request failed: ${response.status}`);

        const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
        if (!ALLOWED_TYPES.has(type)) throw new Error(`unexpected avatar type: ${type}`);

        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > MAX_BYTES) throw new Error("avatar too large");

        return `data:${type};base64,${bytes.toString("base64")}`;
    }
}
