import type pg from "pg";

export async function seed(pool: pg.Pool): Promise<void> {
    const client = await pool.connect();
    try {
        // Publish the demo card and its revision only when all of its history has been written.
        await client.query("BEGIN");
        await client.query(
            `DELETE FROM repositories
             WHERE lower(owner) = lower($1) AND lower(name) = lower($2) AND github_id <> $3`,
            ["octocat", "hello-world", 1000]
        );

        const repo = await client.query<{ id: string }>(
            `INSERT INTO repositories (github_id, owner, name, widget_enabled)
            VALUES (1000, 'octocat', 'hello-world', TRUE)
            ON CONFLICT (github_id) DO UPDATE SET
                owner = EXCLUDED.owner,
                name = EXCLUDED.name,
                widget_enabled = EXCLUDED.widget_enabled,
                widget_revision = repositories.widget_revision + 1,
                updated_at = now()
            RETURNING id `
        );
        const repoId = repo.rows[0].id;

        const people: Array<[number, string, number]> = [
            [1, "Oluwasanmisola-Towoju", 14],
            [2, "tunde-dev", 9],
            [3, "chioma", 7],
            [4, "kofi-builds", 4],
            [5, "zainab", 1],
            [6, "just-forked", 0],
        ];

        let prGithubId = 5000;
        for (const [id, login, merged] of people) {
            const forker = await client.query<{ id: string }>(
                `INSERT INTO forkers (github_id, login) VALUES ($1, $2)
                ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login
                RETURNING id`,
                [id, login]
            );
            const forkerId = forker.rows[0].id;

            await client.query(
                `INSERT INTO forks (github_id, repository_id, forker_id) VALUES ($1, $2, $3)
                ON CONFLICT (github_id) DO NOTHING`,
                [2000 + id, repoId, forkerId]
            );

            for (let n = 1; n <= merged; n++) {
                prGithubId++;
                await client.query(
                    `INSERT INTO pull_requests
                        (github_id, repository_id, forker_id, number, title, state, merged_at)
                    VALUES ($1, $2, $3, $4, $5, 'merged', now())
                    ON CONFLICT (github_id) DO NOTHING`,
                    [prGithubId, repoId, forkerId, prGithubId, `Improvement #${n} by ${login}`]
                );
            }
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}
