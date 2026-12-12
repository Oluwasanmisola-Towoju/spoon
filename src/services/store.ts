import type pg from "pg";

// anything that can run a query: a pool or a single client inside a transaction
export type Queryable = Pick<pg.Pool, "query">;

export interface RepoRecord {
    id: number;  // GH's id for the repo
    owner: string;
    name: string;
    forksCount?: number | null;
    forksCountObservedAt?: string;
}

export interface UserRecord {
    id: number;
    login: string;
    avatarUrl?: string | null;
}

// A confirmed private repository loses public access regardless of cached cards.
export async function disableWidget(db: pg.Pool, githubId: number | string): Promise<void> {
    const client = await db.connect();
    try {
        // Serialize privacy observations with backfills, then disable any card that already exists.
        await client.query("BEGIN");
        await recordPrivateRepository(client, githubId);
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

// Record visibility and disable the widget in the caller's transaction.
export async function recordPrivateRepository(client: pg.PoolClient, githubId: number | string): Promise<void> {
    await client.query(
        `INSERT INTO repository_widget_visibility (repository_github_id, private_observed_at)
         VALUES ($1, clock_timestamp())
         ON CONFLICT (repository_github_id) DO UPDATE SET private_observed_at = clock_timestamp()`, [githubId]
    );
    await client.query("UPDATE repositories SET widget_enabled = FALSE WHERE github_id = $1", [githubId]);
}

// insert or update a repo and return the internal id for it
// decided to store it here instead of copy pasting it into the REST sync and webhandlers
export async function upsertRepository(db: Queryable, repo: RepoRecord): Promise<string> {
    // handles a repo deleted or name being reused, ON DELETE CASCADE removes its children
    await db.query(
    `DELETE FROM repositories
        WHERE lower(owner) = lower($1) AND lower(name) = lower($2) AND github_id <> $3`,
    [repo.owner, repo.name, repo.id]
    );

    // Keep a newer total. Without timestamps to order two snapshots, preserve the higher count.
    // Incrementing the revision in this transaction publishes the updated rows to both themes.
    const result = await db.query<{ id: string }>(
    `INSERT INTO repositories (github_id, owner, name, forks_count, forks_count_observed_at)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (github_id) DO UPDATE SET
        owner = EXCLUDED.owner,
        name = EXCLUDED.name,
        forks_count = CASE
            WHEN EXCLUDED.forks_count IS NULL
                OR EXCLUDED.forks_count_observed_at < repositories.forks_count_observed_at THEN repositories.forks_count
            WHEN EXCLUDED.forks_count_observed_at IS NULL
                OR EXCLUDED.forks_count_observed_at = repositories.forks_count_observed_at
                THEN GREATEST(EXCLUDED.forks_count, repositories.forks_count)
            ELSE EXCLUDED.forks_count
        END,
        forks_count_observed_at = GREATEST(EXCLUDED.forks_count_observed_at, repositories.forks_count_observed_at),
        widget_revision = repositories.widget_revision + 1,
        updated_at = now()
        RETURNING id`,
    [repo.id, repo.owner, repo.name, repo.forksCount ?? null, repo.forksCount == null ? null : repo.forksCountObservedAt ?? null]
    );
    return result.rows[0].id;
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
