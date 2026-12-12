export interface Forker {
    login: string; // GH username
    mergedPrCount: number;
}

export interface WidgetData {
    owner: string;
    repo: string;
    forkCount: number;
    mergedPrTotal: number;  // total merged PRs from forks
    topForkers: Forker[];    // already sorted and trimmed
}


// visual theme renderer
export type ThemeName = "dark" | "light";

// The renderer uses separate cache and avatar capabilities so either can degrade independently.
export interface WidgetServices {
    cache: { get<T>(key: string, loader: () => Promise<T>, revision?: string): Promise<T> };
    avatars: { getMany(logins: string[]): Promise<Map<string, string>> };
}
