import type pg from "pg";
import type { ThemeName, WidgetData, WidgetServices } from "../types/widget.js";
import { renderWidget } from "./svg-renderer.js";

const TOP_FORKER_LIMIT = 5;

interface WidgetRepository {
    id: string;
    owner: string;
    name: string;
    forks_count: number | null;
    widget_enabled: boolean;
    widget_revision: string;
}

// Look up current visibility even when the card is already cached.
async function findWidgetRepository(db: pg.Pool, owner: string, repo: string) {
    // find the repo, using lower() matches index from migration, lookups become case-insensitive and fast
    const repoResult = await db.query<WidgetRepository>(
        `SELECT id, owner, name, forks_count, widget_enabled, widget_revision FROM repositories
        WHERE lower(owner) = lower($1) AND lower(name) = lower($2)`,
        [owner, repo]
    );
    return repoResult.rows[0];
}

// Fetch the counts and ranks only when a card needs rendering.
async function loadWidgetData(db: pg.Pool, found: WidgetRepository): Promise<WidgetData> {

    const [forkCount, mergedCount, top] = await Promise.all([
        db.query<{ n: string }>(`SELECT count(*) AS n FROM forks WHERE repository_id = $1`, [found.id]),
        db.query<{ n: string }>(
            `SELECT count(*) AS n FROM pull_requests WHERE repository_id = $1 AND state = 'merged'`,
            [found.id]
        ),
        db.query<{ login: string; merged: string }>(
            `SELECT fk.login, count(pr.id) AS merged
            FROM forks f
            JOIN forkers fk ON fk.id = f.forker_id
            LEFT JOIN pull_requests pr
                ON pr.forker_id = fk.id AND pr.repository_id = f.repository_id AND pr.state = 'merged'
            WHERE f.repository_id = $1
            GROUP BY fk.id, fk.login
            ORDER BY merged DESC, fk.login ASC
            LIMIT $2`,
            [found.id, TOP_FORKER_LIMIT]
        ),
    ]);

    return {
        owner: found.owner,
        repo: found.name,
        forkCount: found.forks_count ?? Number(forkCount.rows[0].n),
        mergedPrTotal: Number(mergedCount.rows[0].n),
        topForkers: top.rows.map((r) => ({ login: r.login, mergedPrCount: Number(r.merged) }))
    };
}

// The central error handler turns missing or private subscriptions into the same HTTP response.
class RepoNotTrackedError extends Error {
    readonly statusCode = 404;
}

export async function getPublicWidgetSvg(
    db: pg.Pool, services: WidgetServices, owner: string, repo: string, theme: ThemeName,
): Promise<string> {
    // Check visibility on every request, including requests for previously cached cards.
    const found = await findWidgetRepository(db, owner, repo);
    if (!found?.widget_enabled) throw new RepoNotTrackedError("Repository not tracked by Spoon");

    // An owner/name can be reused. The internal ID isolates cache entries across repositories.
    const key = `widget:${found.id}:${theme}`;
    const svg = await services.cache.get(key, async () => {
        const data = await loadWidgetData(db, found);
        const avatars = await services.avatars.getMany(data.topForkers.map((forker) => forker.login));
        return renderWidget(data, theme, avatars);
    }, found.widget_revision);
    // A privacy event can commit while Redis, PostgreSQL, or the avatar fetch is in flight.
    const current = await db.query(
        `SELECT 1 FROM repositories WHERE id = $1 AND widget_enabled
         AND lower(owner) = lower($2) AND lower(name) = lower($3)`, [found.id, owner, repo],
    );
    if (!current.rowCount) throw new RepoNotTrackedError("Repository not tracked by Spoon");
    return svg;
}

// Internal readers can inspect stats for repositories without a public card.
export async function getWidgetData(db: pg.Pool, owner: string, repo: string): Promise<WidgetData | null> {
    const found = await findWidgetRepository(db, owner, repo);
    return found ? loadWidgetData(db, found) : null;
}
