# Spoon

Spoon makes working with GitHub forks less painful, and gives repositories a README widget that shows off their fork community.

It has two halves:

1. **The widget.** An SVG card you embed in a README showing fork count, top forkers (with their real profile pictures), and merged pull requests from forks. It is served from an API and cached, because GitHub READMEs can't run JavaScript.
2. **The workflow helper.** A GitHub App that tracks fork and PR events and posts advisory comments when a PR opens from its fork's default branch or an open PR's source repository becomes unavailable.

## Stack

TypeScript, Fastify, PostgreSQL, Redis (BullMQ for jobs and the widget cache), Octokit for the GitHub API, Vite + React for the dashboard later on.

## Getting started

You need Node 20.12 or newer, pnpm, and local PostgreSQL and Redis. The included Docker Compose file supplies both services.

```bash
pnpm install
cp .env.example .env      # local database and Redis defaults are already set
docker compose up -d
pnpm db:migrate
pnpm db:seed              # optional demo data (octocat/hello-world)
pnpm dev                  # the web server
pnpm dev:worker           # the webhook worker (separate terminal)
```

Open http://localhost:3000/health and you should see `{"status":"ok", ...}`. The demo widget lives at http://localhost:3000/widget/octocat/hello-world.svg.

For the built runtime, run `pnpm build`, then `pnpm start` and `pnpm start:worker`
in separate terminals. Supply the configuration below through the process environment
and set `NODE_ENV=production`. Both processes handle `SIGTERM`. The worker finishes
its active jobs before exiting.

## Configuration

| Variable | Purpose |
| --- | --- |
| `NODE_ENV`, `PORT`, `HOST`, `LOG_LEVEL` | Basic server settings |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis, used by the job queue and the widget cache |
| `GITHUB_TOKEN` | Optional. Raises the API limit from 60 to 5,000 requests an hour for `pnpm sync` |
| `GITHUB_WEBHOOK_SECRET` | Shared secret for verifying webhooks (at least 16 characters) |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH` | GitHub App identity and path to its PEM file, required to post advisory comments |
| `SECRET_SCANNING_ENABLED` | `false` by default. Set to exactly `true` to let the worker scan public PRs and post secret advisories |
| `SMEE_URL` | Your smee.io channel, used to forward webhooks to localhost in development |

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs the server with auto-reload |
| `pnpm dev:worker` | Runs the webhook worker with auto-reload |
| `pnpm build` / `pnpm start` / `pnpm start:worker` | Compile, then run the built server or worker |
| `pnpm typecheck` | Type-checks without emitting files |
| `pnpm test` | Runs the test suite |
| `pnpm db:migrate` | Applies any new SQL migrations |
| `pnpm db:seed` | Inserts the demo repository |
| `pnpm sync <owner>/<repo>` | Pulls forks and fork pull requests from GitHub into the database |
| `pnpm webhooks:forward` | Relays webhooks from smee.io to your local server |
| `pnpm webhook:test` | Sends signed fake webhooks to your local server |

## Using the widget

Run `pnpm sync OWNER/REPO` to backfill and enable the card for a public repository, then embed it:

```markdown
![Fork stats](https://your-host/widget/OWNER/REPO.svg)
```

Add `?theme=light` for the light theme. Install the GitHub App on the tracked repository and subscribe to fork, pull request, and repository events for future activity and visibility changes. Run the sync again for existing repositories after upgrading from a version that did not verify visibility. The sync reports partial coverage when the fork or PR listing reaches its page cap. If a webhook changes the stored address while a sync is finishing, the sync stores nothing and asks you to run it again. Webhook jobs never carry text that looks like a credential, including a repository name. If a repository is renamed to such a name, Spoon retires the old address when it next stores a fork or processes an eligible fork PR (opened, reopened, closed or edited). A synchronize event returns before the repository update. Spoon cannot learn the new address from these events. The card stays offline until you run `pnpm sync NEW_OWNER/NEW_NAME`.

## How the pieces fit

A widget request checks the repository's visibility and stats revision in PostgreSQL. A committed fork or merge refreshes each theme on its next request to Spoon. For an unchanged revision, Redis serves the stored card for 30 minutes before refreshing it in the background. The last successful SVG is retained for 24 hours and can be served on refresh failure. If Redis is down, Spoon can render directly from PostgreSQL. Avatar images have their own day-long cache and are embedded as base64 because GitHub's image proxy blocks external resources inside SVGs. A missing avatar falls back to an initial.

GitHub webhooks arrive at `POST /webhooks/github`. The server verifies the HMAC signature over the raw body, deduplicates by delivery ID, puts the job on a BullMQ queue and answers `202`. The worker commits stats before checking for advisories. In `webhook_deliveries`, `outcome` describes ingestion, and `warning_outcome` and `warning_detail` describe the GitHub comment. A warning can be posted, skipped, deferred, failed, or unresolved. Spoon retries temporary failures and waits for GitHub's indicated retry time when rate limited. An unconfirmed post is retried through marker lookup so it cannot produce a second comment.

An unacknowledged queue submission remains eligible for GitHub redelivery under the same delivery ID. When reconciling a comment, Spoon verifies that the hidden marker belongs to its own GitHub App.

`accepted_receipts` counts every receipt Spoon accepted for a delivery, and `duplicate_receipts` counts the repeats. `webhook_delivery_warnings` holds one outcome per advisory type (`default-branch`, `source-unavailable`, `secret-scan`), while `warning_outcome` stays as the webhook worker's summary.

## Secret scanning

Off by default. With `SECRET_SCANNING_ENABLED=true` and a configured GitHub App, the worker scans lines added by open public PRs when they are opened, reopened or pushed to. Drafts and same-repository PRs are included. It posts one comment per PR and edits that comment when a later scan has something to report. The comment names the head and base commits it covers.

- It matches known credential formats only and never tests whether one works.
- Source and matched values stay in memory. PostgreSQL keeps identifiers, status and counts in `secret_scans`, and Redis jobs carry identifiers only.
- Grant the App Contents read access for commit comparisons. Spoon compares the exact base and head commits. GitHub returns at most 300 files in a comparison, and Spoon examines up to 5 MiB of patches. The response can exceed that budget. Larger PRs report incomplete coverage. Added lines longer than 512 Ki UTF-16 code units are skipped and count as incomplete coverage. The comment says when files were skipped, and shows at most 20 findings.
- A clean scan posts nothing. It leaves an existing comment unchanged unless a write raced a push or retarget, or the worker lost confirmation of an edit. In those cases Spoon corrects the comment without declaring earlier findings resolved. A deleted comment is not posted again.
- The worker first checks the base commit reported by the webhook. If GitHub never confirms that base, the row ends `superseded` with `pull request base changed` instead of crediting the delivery with an older comparison. If GitHub confirms the base and then reports a retarget during the scan, the worker updates `requested_base_sha` and scans the new base unless a newer request took over. A retarget event moves a pending scan to the new base, as well as one that closed only because GitHub showed the new base first. It does not rescan a finished comparison. The completed row may therefore cover a different base than the webhook reported.
- While a scan publishes, webhooks that open, push to or retarget the same PR step aside and are retried a second later, so their stats arrive after the scan. Other deliveries continue.
- Rate limits on scan reads and secret advisory writes delay only that scan. Scans still respect installation cooldowns set by other advisories.
- Set the switch to `false` and restart the worker to stop. Existing comments stay, and unfinished scans wait in PostgreSQL.

In `secret_scans`, `blocked` means access must change first (private repository, missing grant, suspended App), `failed` means the retry budget ran out (five attempts plus one repair for an advisory whose comment may be outdated or unconfirmed), and `superseded` means the PR closed or the head or base changed. If an abandoned comment edit surfaces after completion, recovery grants one more repair for that edit and preserves the attempt count. Once the normal attempts are used up, a repair that fails is final, and one that met a retarget or whose worker died may start again, up to three starts in total. Only one worker runs an attempt at a time, and a dead worker's claim expires after two minutes. If a slow worker outlives its claim and still succeeds, its result replaces a `failed` status, unless a newer event changed the comparison. After fixing the cause, push again or reopen the PR to request a new scan. If GitHub rejected the comment itself, first release it with `recover_pr_warning` (below) and the marker `<!-- spoon:potential-secrets -->`. If a delivery's `secret-scan` outcome stays `unresolved`, the worker stopped or lost contact while posting, and Spoon will not risk a duplicate. Follow the `confirmed-unsent` steps below with the same marker.

## Local verification

Start the Compose services and wait for PostgreSQL and Redis to accept connections. Run `pnpm db:migrate`, `pnpm typecheck`, `pnpm test`, and `pnpm build` from a clean `dist` directory. The worker tests require reachable Redis and exercise signed webhooks, both widget themes, and both advisories using simulated GitHub responses. A skipped worker suite leaves the local workflow unverified.

Start the built processes with local environment values and check `/health` and the SVG for a seeded or backfilled repository. For a live GitHub smoke test, use a designated public test repository with the App installed. Backfill it, create a fork, open a PR from that fork's default branch, confirm one advisory, and merge the PR. Check the fork and merge totals on the next requests to Spoon.

## Known limitations

A sync reads up to the newest 1,000 forks and 1,000 pull requests. Pull request authors who haven't forked count toward the merged total. GitHub's image proxy may retain a card it already cached, including after Spoon revokes access at the origin. When pull request events share a timestamp, Spoon preserves a recorded merge and gives closure priority over a stale opening.

## Build phases

1. Foundation: project setup, config, health route, tests (done)
2. The widget: SVG renderer and `/widget` route (done)
3. Database: PostgreSQL schema and migrations (done)
4. GitHub data: fetching real fork data with Octokit (done)
5. Webhooks: GitHub App events and the job queue (done)
6. Caching: Redis, stale-while-revalidate, avatar embedding (done)
7. Workflow helper: PR checks, upstream sync, secret scanning
8. Dashboard: React app for widget configuration
9. CLI: local guardrails for fork workflows

## Project structure

```
src/
  server.ts        web server entrypoint (listen, graceful shutdown)
  worker.ts        webhook worker entrypoint
  app.ts           builds the Fastify instance and registers everything
  config/          validated environment variables
  routes/          HTTP endpoints (health, widget, webhooks)
  services/        business logic (rendering, GitHub, syncing, cache, avatars)
  plugins/         shared infrastructure (database, queue, widget services)
  queue/           BullMQ queue and Redis connection
  workers/         background job processors
  db/              migrations and seed
  types/           shared TypeScript types
scripts/           sync, webhook test sender, smee forwarder, db tools
test/              tests
```

## License

MIT

### Recovering a PR warning

Find the warning by repository GitHub ID, PR number and exact hidden marker in
`pull_request_warnings`. After repairing permissions for a rejected POST, run
`SELECT recover_pr_warning(123, 42, '<!-- spoon:pr-from-default-branch -->', 'permission-repaired');`
with the affected warning's identifiers. A true result releases that warning.

For an unconfirmed POST, first stop and drain workers that could still dispatch
it. Check GitHub and the original request trace. A missing marker alone is
insufficient evidence. Use the same function with `confirmed-unsent` only when
independent evidence proves the request never went out. Otherwise keep the
claim for read-only marker reconciliation. A confirmed posted claim stays final.

After a safe release, restart work according to the advisory type.

- **Default branch or unavailable source** — Retry the retained failed webhook
  job with BullMQ's `Job.retry()` or process a new eligible delivery.
- **Secret scan** — With scanning enabled, push a new commit or reopen the PR.
  Releasing the claim leaves a terminal scan closed. Retrying the webhook skips
  committed ingestion, and recovery only queues pending scans. Verify that a
  fresh scan completes in `secret_scans`.

### Webhook queue upgrades and rollbacks

Filtered webhook jobs use `github-webhooks-v2`, even with scanning disabled.
Legacy workers on `github-webhooks` require raw branch names and cannot safely
process these jobs.

1. For an upgrade, stop the old receiver and drain `github-webhooks` with workers
   compatible with its payloads. Wait for waiting, active and delayed legacy jobs
   to finish. If filtered jobs already entered that queue,
   use the filtered-payload release that still listens there. Stop those workers,
   run migrations, then start the v2 workers and receiver.
2. For rollback, stop the v2 receiver first. Keep compatible workers running
   until waiting, active and delayed v2 jobs finish. Resolve failed jobs with
   compatible workers before retiring them. If draining must wait, preserve the
   queue and resume it with v2 workers. Never copy filtered jobs to the legacy
   queue or rely on redelivery of acknowledged IDs.
3. An older release does not record when it saw a repository's address. After
   upgrading again, run `pnpm sync OWNER/REPO` for any repository renamed in the
   meantime. Let the queue drain first. A delivery that GitHub sends after the sync
   counts as newer, so if it carries an old address, run the sync again.
4. Start the matching legacy workers and receiver together. Redeliver any
   private-repository deliveries acknowledged by a legacy worker during
   cutover to the upgraded receiver so it can repair widget visibility.
