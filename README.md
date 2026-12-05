# Spoon

Spoon makes working with GitHub forks less painful, and gives repositories a README widget that shows off their fork community.

It has two halves:

1. **The widget.** An SVG card you embed in a README showing fork count, top forkers (with their real profile pictures), and merged pull requests from forks. It is served from an API and cached, because GitHub READMEs can't run JavaScript.
2. **The workflow helper** (coming in phase 7). A GitHub App that reacts to fork and PR events, warns about common mistakes (PR from a fork's `main`, wrong base branch, leaked secrets), and can keep opted-in forks synced with upstream.

## Stack

TypeScript, Fastify, PostgreSQL, Redis (BullMQ for jobs and the widget cache), Octokit for the GitHub API, Vite + React for the dashboard later on.

## Getting started

You need Node 20.12 or newer, pnpm, a local PostgreSQL (managed through pgAdmin works fine), and a local Redis.

```bash
pnpm install
cp .env.example .env      # then fill in the values, see below
pnpm db:migrate
pnpm db:seed              # optional demo data (spoon-demo/hello-world)
pnpm dev                  # the web server
pnpm dev:worker           # the webhook worker (separate terminal)
```

Open http://localhost:3000/health and you should see `{"status":"ok", ...}`. The demo widget lives at http://localhost:3000/widget/spoon-demo/hello-world.

## Configuration

| Variable | Purpose |
| --- | --- |
| `NODE_ENV`, `PORT`, `HOST`, `LOG_LEVEL` | Basic server settings |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis, used by the job queue and the widget cache |
| `GITHUB_TOKEN` | Optional. Raises the API limit from 60 to 5,000 requests an hour for `pnpm sync` |
| `GITHUB_WEBHOOK_SECRET` | Shared secret for verifying webhooks (at least 16 characters) |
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

Sync a repository once so Spoon has its history, then embed the card:

```markdown
![Fork stats](https://your-host/widget/OWNER/REPO.svg)
```

Add `?theme=light` for the light theme. After the first sync, webhooks keep the data current. Webhooks only report events that happen after the GitHub App is installed, so run `pnpm sync` to backfill older history.

## How the pieces fit

A request for a widget goes through a stale-while-revalidate cache in Redis. A stored card is served instantly for 30 minutes. After that, the old card is still served immediately while a fresh one is built in the background, and the stored copy is kept for 24 hours. If Redis is down, widgets are simply built on every request, slower but never broken. Profile pictures are downloaded once from GitHub's avatar host, embedded as base64 (GitHub's image proxy blocks external resources inside SVGs), and cached for a day. A missing avatar falls back to the initial-letter badge.

GitHub webhooks arrive at `POST /webhooks/github`. The server verifies the HMAC signature over the raw body, deduplicates by delivery id, saves a record, puts the job on a BullMQ queue and answers `202` quickly. A separate worker process picks jobs up, validates the payload, and writes to PostgreSQL, retrying with backoff on temporary failures and giving up at once on permanently malformed payloads. Every delivery's outcome is recorded in the `webhook_deliveries` table, which is the first place to look when something seems off.

## Known limitations

Only the newest 1,000 pull requests of a repository are read during a sync. Pull request authors who haven't forked count toward the merged total but not the top-forkers list. A widget can be up to 30 minutes behind the database. Two pull request events with identical one-second timestamps can't be ordered against each other.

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
