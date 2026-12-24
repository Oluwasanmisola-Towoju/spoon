import type pg from "pg";

// anything that can run a query: a pool or a single client inside a transaction
export type Queryable = Pick<pg.Pool, "query">;

// Keep related outcome rows together, without holding a transaction across network requests.
export async function withTransaction<T>(db: pg.Pool, write: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        const result = await write(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK").catch(() => console.error("[worker] outcome rollback failed"));
        throw error;
    } finally {
        client.release();
    }
}

export interface RepoRecord {
    id: number;  // GH's id for the repo
    owner: string;
    name: string;
    slugDigest?: string;
    slugObservedAt: string;
    forksCount?: number | null;
    forksCountObservedAt?: string;
}

export interface UserRecord {
    id: number;
    login: string;
    avatarUrl?: string | null;
}

// A confirmed private repository loses public access regardless of cached cards.
export async function disableWidget(db: pg.Pool, githubId: number | string, slug?: { owner: string; repo: string }): Promise<void> {
    const client = await db.connect();
    try {
        // Serialize privacy observations with backfills, then disable any card that already exists.
        await client.query("BEGIN");
        await recordPrivateRepository(client, githubId);
        if (slug) {
            // A private successor can now own the old card's public URL.
            const previous = await client.query<{ github_id: string }>(
                `SELECT github_id FROM repositories WHERE lower(owner) = lower($1)
                 AND lower(name) = lower($2) AND github_id <> $3`, [slug.owner, slug.repo, githubId]);
            if (previous.rows[0]) await recordPrivateRepository(client, previous.rows[0].github_id);
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

// Record visibility and disable the widget in the caller's transaction.
export async function recordPrivateRepository(client: pg.PoolClient, githubId: number | string, sourceTime?: string, receivedAt?: string): Promise<boolean> {
    // A whole-second GitHub observation can fall anywhere in that second, but never after receipt.
    // Without a source time the original delivery receipt is the latest possible observation.
    const applied = await client.query(
        `INSERT INTO repository_widget_visibility (repository_github_id, private_observed_at)
         VALUES ($1, LEAST(COALESCE($3::timestamptz, clock_timestamp()),
             $2::timestamptz + interval '1 second' - interval '1 microsecond'))
         ON CONFLICT (repository_github_id) DO UPDATE SET
         private_observed_at = GREATEST(repository_widget_visibility.private_observed_at, EXCLUDED.private_observed_at)
         WHERE repository_widget_visibility.public_observed_at IS NULL
            OR EXCLUDED.private_observed_at >= repository_widget_visibility.public_observed_at`, [githubId, sourceTime, receivedAt]
    );
    if (!applied.rowCount) return false;
    await client.query("UPDATE repositories SET widget_enabled = FALSE WHERE github_id = $1", [githubId]);
    return true;
}

// insert or update a repo and return the internal id for it
// also returns the address that was kept, which a newer observation may have decided
// decided to store it here instead of copy pasting it into the REST sync and webhandlers
export async function upsertRepository(db: pg.PoolClient, repo: RepoRecord): Promise<{ id: string; owner: string; name: string }> {
    // Both ingestion paths run inside a transaction. Competing claims for this
    // slug wait for commit, including when neither writer has inserted a repo yet.
    const { rows: [claim] } = await db.query<{ digest: Buffer }>(
        `INSERT INTO repository_slug_claims (digest)
         VALUES (COALESCE(decode($1, 'hex'), sha256(convert_to(lower($2::text || '/' || $3::text), 'UTF8'))))
         RETURNING digest`, [repo.slugDigest, repo.owner, repo.name]);

    // A redacted job can retire the old owner of a synced slug without copying
    // that name into a new row. Legacy jobs lack a digest and cannot prove reuse.
    const filtered = repo.name === "[redacted]" || repo.owner === "[redacted]";
    if (filtered) {
        if (repo.slugDigest) {
            await db.query(
                `DELETE FROM repositories WHERE github_id <> $1 AND slug_observed_at < $4
                 AND ($2 = '[redacted]' OR lower(owner) = lower($2))
                 AND sha256(convert_to(lower(owner || '/' || name), 'UTF8')) = decode($3, 'hex')`,
                [repo.id, repo.owner, repo.slugDigest, repo.slugObservedAt],
            );
        }
        repo = { ...repo, name: `[redacted-${repo.id}]` };
    } else {
        // A newer or equally recent holder keeps its address and dependent stats.
        // Store the delayed event by GitHub ID without colliding with the slug index.
        const { rows: [holder] } = await db.query<{ newer: boolean }>(
            `SELECT slug_observed_at >= $4 AS newer FROM repositories
             WHERE lower(owner) = lower($1) AND lower(name) = lower($2) AND github_id <> $3 FOR UPDATE`,
            [repo.owner, repo.name, repo.id, repo.slugObservedAt],
        );
        if (holder?.newer) {
            repo = { ...repo, name: `[redacted-${repo.id}]` };
        } else if (holder) {
            await db.query(
                `DELETE FROM repositories WHERE lower(owner) = lower($1) AND lower(name) = lower($2)
                 AND github_id <> $3 AND slug_observed_at < $4`,
                [repo.owner, repo.name, repo.id, repo.slugObservedAt],
            );
        }
    }

    // Keep a newer total. Without timestamps to order two snapshots, preserve the higher count.
    // Incrementing the revision in this transaction publishes the updated rows to both themes.
    const result = await db.query<{ id: string; owner: string; name: string }>(
    `INSERT INTO repositories (github_id, owner, name, forks_count, forks_count_observed_at, slug_observed_at)
        VALUES ($1, $2, $3, $4, date_trunc('second', $5::timestamptz), $8)
        ON CONFLICT (github_id) DO UPDATE SET
        slug_observed_at = GREATEST(repositories.slug_observed_at, EXCLUDED.slug_observed_at),
        -- Only a newer observation can rename a repository. Filtered names also need proof of a move.
        (owner, name) = (
            SELECT CASE WHEN keep_slug THEN repositories.owner ELSE EXCLUDED.owner END,
                   CASE WHEN keep_slug THEN repositories.name ELSE EXCLUDED.name END
            FROM (SELECT EXCLUDED.slug_observed_at <= repositories.slug_observed_at OR $6::boolean AND ($7::text IS NULL OR
                sha256(convert_to(lower(repositories.owner || '/' || repositories.name), 'UTF8')) = decode($7, 'hex')
            ) AS keep_slug) decision
        ),
        forks_count = CASE
            WHEN EXCLUDED.forks_count IS NULL
                OR EXCLUDED.forks_count_observed_at < date_trunc('second', repositories.forks_count_observed_at) THEN repositories.forks_count
            WHEN EXCLUDED.forks_count_observed_at IS NULL
                OR EXCLUDED.forks_count_observed_at = date_trunc('second', repositories.forks_count_observed_at)
                THEN GREATEST(EXCLUDED.forks_count, repositories.forks_count)
            ELSE EXCLUDED.forks_count
        END,
        forks_count_observed_at = GREATEST(EXCLUDED.forks_count_observed_at, repositories.forks_count_observed_at),
        widget_revision = repositories.widget_revision + 1,
        updated_at = now()
        RETURNING id, owner, name`,
    [repo.id, repo.owner, repo.name, repo.forksCount ?? null, repo.forksCount == null ? null : repo.forksCountObservedAt ?? null, filtered, repo.slugDigest ?? null, repo.slugObservedAt]
    );
    // No durable lock state. Rollback also undoes the initial insert on failure.
    await db.query("DELETE FROM repository_slug_claims WHERE digest = $1", [claim.digest]);
    return result.rows[0];
}

// insert or update one person and return our internal id for them.
export async function upsertForker(db: Queryable, user: UserRecord): Promise<string> {
  const result = await db.query<{ id: string }>(
    `INSERT INTO forkers (github_id, login, avatar_url)
     VALUES ($1, $2, $3)
     ON CONFLICT (github_id) DO UPDATE SET
       login = EXCLUDED.login,
       avatar_url = COALESCE(EXCLUDED.avatar_url, forkers.avatar_url)
     RETURNING id`,
    [user.id, user.login, user.avatarUrl ?? null]
  );
  return result.rows[0].id;
}

// Serialize advisory dispatch with observations, including PRs without a stats row.
// Sorting the batch gives concurrent syncs a consistent lock order.
export async function observePullRequests(db: Queryable, ids: number[], updated: string[]) {
    if (!ids.length) return;
    const observed = await db.query(`INSERT INTO pr_advisory_observations (github_id, source_updated_at)
        SELECT * FROM unnest($1::bigint[], $2::timestamptz[]) ORDER BY 1
        ON CONFLICT (github_id) DO UPDATE SET source_updated_at = EXCLUDED.source_updated_at
        WHERE EXCLUDED.source_updated_at > pr_advisory_observations.source_updated_at`, [ids, updated]);
    // A single webhook advances the observation only for a strictly newer GitHub timestamp.
    return observed.rowCount;
}

// Record one advisory type's result for a delivery. A confirmed post is final.
export async function recordDeliveryWarning(db: Queryable, deliveryId: string, warning: string, outcome: string, detail: string) {
    await db.query(`INSERT INTO webhook_delivery_warnings (delivery_id, warning, outcome, detail) VALUES ($1, $2, $3, $4)
        ON CONFLICT (delivery_id, warning) DO UPDATE SET outcome = EXCLUDED.outcome, detail = EXCLUDED.detail, updated_at = now()
        WHERE webhook_delivery_warnings.outcome <> 'posted'`, [deliveryId, warning, outcome, detail]);
}
