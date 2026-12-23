import type pg from "pg";
import type { GitHubClient, GitHubUser } from "../types/github.js";
import { observePullRequests, disableWidget, upsertRepository } from "./store.js";
import { RepoNotFoundError } from "./github.js";

// A webhook changed the stored address after GitHub confirmed it, so this run cannot publish it.
export class SyncConflictError extends Error {
    constructor(owner: string, repo: string) {
        super(`${owner}/${repo} changed while it was syncing, so nothing was stored. Run the sync again.`);
        this.name = "SyncConflictError";
    }
}

export interface SyncSummary {
    repository: string;
    forks: number;
    forkers: number;
    pullRequests: number;
    mergedPullRequests: number;
    complete: boolean; // false means the page cap was hit, so rows are the newest slice only
}

// pull a repo's forks and fork-originated PRs from GH and store them
// every write is an upsert, so existing rows get updated instead of duplicated
export async function syncRepository(
    db: pg.Pool,
    github: GitHubClient,
    owner: string,
    repo: string
): Promise<SyncSummary> {
    // Keep a database-clock timestamp from before the visibility request so a later private observation wins.
    const { rows: [start] } = await db.query<{ started_at: string }>("SELECT clock_timestamp()::text AS started_at");
    let repoInfo;
    let address;
    let forks;
    let prs;
    try {
        // Disable a previously public card before requesting any repository history.
        repoInfo = await github.getRepo(owner, repo);
        if (repoInfo.private !== false) {
            await disableWidget(db, repoInfo.id, { owner, repo });
            throw new RepoNotFoundError(owner, repo);
        }
        // The fork and PR lists can be fetched independently.
        [forks, prs] = await Promise.all([
            github.listForks(owner, repo),
            github.listForkPullRequests(owner, repo, repoInfo.id),
        ]);
        // The slug and visibility may have changed during pagination. This check confirms the address,
        // so it outranks webhooks received before it started, but none received later.
        const { rows: [check] } = await db.query<{ started_at: string }>("SELECT clock_timestamp()::text AS started_at");
        const current = await github.getRepo(owner, repo);
        if (current.private !== false) await disableWidget(db, current.id, { owner, repo });
        if (current.private !== false || current.id !== repoInfo.id) throw new RepoNotFoundError(owner, repo);
        address = { owner: current.owner, name: current.name, slugObservedAt: check.started_at };
    } catch (error) {
        if (error instanceof RepoNotFoundError) {
            if (repoInfo?.private === false) {
                await disableWidget(db, repoInfo.id);
            } else if (!repoInfo) {
                // GitHub returns the same 404 for a missing repo and a private repo the token cannot see.
                const known = await db.query<{ github_id: string }>(
                    `SELECT github_id FROM repositories WHERE lower(owner) = lower($1) AND lower(name) = lower($2)`,
                    [owner, repo],
                );
                if (known.rows[0]) await disableWidget(db, known.rows[0].github_id);
            }
        }
        throw error;
    }

    // since a person can show up as a fork owner AND as a PR author, we de-duplicate by GH using a Map keyed by user ID
    const people = new Map<number, GitHubUser>();
    for (const fork of forks.items) { 
        people.set(fork.owner.id, fork.owner);
    }
    for (const pr of prs.items) {
        people.set(pr.author.id, pr.author);
    }

    // everything is written in 1 transaction, so a failure halfway leaves the db exactly as it was not half-updated
    const client = await db.connect();
    try {
        await client.query("BEGIN");

        await observePullRequests(client, prs.items.map(p => p.id), prs.items.map(p => p.updatedAt));

        // Lock the visibility record before publishing stats. A privacy event that arrives during
        // pagination prevents publication, even when the repository had no previous widget.
        await client.query(
            "INSERT INTO repository_widget_visibility (repository_github_id) VALUES ($1) ON CONFLICT DO NOTHING",
            [repoInfo.id]
        );
        const visibility = await client.query(
            `SELECT 1 FROM repository_widget_visibility WHERE repository_github_id = $1
             AND (private_observed_at IS NULL OR private_observed_at < $2) FOR UPDATE`, [repoInfo.id, start.started_at]
        );
        if (!visibility.rowCount) throw new RepoNotFoundError(owner, repo);

        // A delayed private payload older than this verified public observation cannot revoke it.
        await client.query(`UPDATE repository_widget_visibility SET public_observed_at = GREATEST(public_observed_at, $2)
            WHERE repository_github_id = $1`, [repoInfo.id, start.started_at]);

        // repo upsert lives in store.ts now, sice webhook handlers need the exact same logic
        const stored = await upsertRepository(client, { ...repoInfo, ...address, forksCountObservedAt: start.started_at });
        // Never report success for an address that a newer webhook kept from being published.
        if (`${stored.owner}/${stored.name}`.toLowerCase() !== `${address.owner}/${address.name}`.toLowerCase()) {
            throw new SyncConflictError(owner, repo);
        }
        const repositoryId = stored.id;

        // only a full sync marks the repo as freshly synced, webhook events only know aboout 1 fork or 1 PR
        await client.query(
            "UPDATE repositories SET last_synced_at = now(), widget_enabled = TRUE WHERE id = $1",
            [repositoryId]
        );

        // upsert all people in 1 statement with unnest()
        const list = [...people.values()];
        const forkerRows = list.length
            ? await client.query<{ id: string; github_id: string }>(
                `INSERT INTO forkers (github_id, login, avatar_url)
                SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[])
                ON CONFLICT (github_id) DO UPDATE SET
                    login = EXCLUDED.login,
                    avatar_url = EXCLUDED.avatar_url
                RETURNING id, github_id`,
                [list.map((p) => p.id), list.map((p) => p.login), list.map((p) => p.avatarUrl)]
                )
            : { rows: [] };
        
        // returning gave us internal ids, map GH id -> internal id
        // both came back as strings(BIGINT) so we use strings as keys
        const forkerIdByGithubId = new Map<string, string>();
        for (const row of forkerRows.rows) {
            forkerIdByGithubId.set(row.github_id, row.id);
        }
        const internalId = (user: GitHubUser) => forkerIdByGithubId.get(String(user.id));


        if (forks.items.length) {
            await client.query(
                `INSERT INTO forks (github_id, repository_id, forker_id)
                SELECT f.github_id, $1::bigint, f.forker_id
                FROM unnest($2::bigint[], $3::bigint[]) AS f(github_id, forker_id)
                ON CONFLICT (github_id) DO UPDATE SET
                repository_id = EXCLUDED.repository_id,
                forker_id = EXCLUDED.forker_id`,
                [repositoryId, forks.items.map((f) => f.id), forks.items.map((f) => internalId(f.owner))]
            );
        }

        if (prs.items.length) {
            // on conflict we refresh title/state/merged_at since a pr can only be open -> merged
            await client.query(
                `INSERT INTO pull_requests
                (github_id, repository_id, forker_id, number, title, state, merged_at, created_at, source_updated_at)
                SELECT p.github_id, $1::bigint, p.forker_id, p.number, p.title, p.state, p.merged_at, p.created_at, p.updated_at
                FROM unnest(
                $2::bigint[], $3::bigint[], $4::int[], $5::text[], $6::text[], $7::timestamptz[], $8::timestamptz[], $9::timestamptz[]
                ) AS p(github_id, forker_id, number, title, state, merged_at, created_at, updated_at)
                ON CONFLICT (github_id) DO UPDATE SET
                title = EXCLUDED.title,
                state = EXCLUDED.state,
                merged_at = EXCLUDED.merged_at,
                source_updated_at = EXCLUDED.source_updated_at
                -- webhooks may have delivered something newer than this sync saw.
                -- never let older data overwrite newer data.
                WHERE pull_requests.state <> 'merged' AND (
                    pull_requests.source_updated_at IS NULL
                    OR EXCLUDED.source_updated_at > pull_requests.source_updated_at
                    OR (EXCLUDED.source_updated_at = pull_requests.source_updated_at
                        AND (EXCLUDED.state <> 'open' OR pull_requests.state = 'open'))
                )`,
                [
                repositoryId,
                prs.items.map((p) => p.id),
                prs.items.map((p) => internalId(p.author)),
                prs.items.map((p) => p.number),
                prs.items.map((p) => p.title),
                prs.items.map((p) => p.state),
                prs.items.map((p) => p.mergedAt),
                prs.items.map((p) => p.createdAt),
                prs.items.map((p) => p.updatedAt),
                ]
            );
            // Recover identity independently of state freshness, including for merged rows.
            await client.query(
                `UPDATE pull_requests pr SET forker_id = known.forker_id
                 FROM unnest($1::bigint[], $2::bigint[]) AS known(github_id, forker_id)
                 WHERE pr.github_id = known.github_id AND pr.forker_id IS NULL`,
                [prs.items.map(p => p.id), prs.items.map(p => internalId(p.author))],
            );
        }

        if (forks.complete) {
            // A fork recorded after the listing began may be absent from the older snapshot.
            await client.query(
                `DELETE FROM forks WHERE repository_id = $1 AND github_id <> ALL($2::bigint[]) AND created_at <= $3`,
                [repositoryId, forks.items.map((f) => f.id), start.started_at]
            );
        }

        await client.query("COMMIT");
    }
    catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
    finally {
        // always hand connection back to the pool, even if we rolled back or threw an error
        client.release();
    }

    return {
        repository: `${address.owner}/${address.name}`,
        forks: forks.items.length,
        forkers: people.size,
        pullRequests: prs.items.length,
        mergedPullRequests: prs.items.filter((p) => p.state === "merged").length,
        complete: forks.complete && prs.complete
    };
}
