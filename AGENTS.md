# Spoon

GitHub fork-stats SVG widget plus a fork-workflow GitHub App. TypeScript (ESM, NodeNext, strict), Node 20.12+.

## Stack and commands
- Package manager is `pnpm` only. Never run npm or yarn, never commit another lockfile.
- Web: Fastify 5, entry `src/server.ts`. Worker: BullMQ, entry `src/worker.ts`. DB: PostgreSQL via `pg`. Cache/queue: Redis via `ioredis`. Validation: Zod v4.
- Run: `pnpm dev`, `pnpm dev:worker`, `pnpm db:migrate`, `pnpm sync <owner>/<repo>`, `pnpm webhook:test`.
- Gates, both must pass before any task is called done: `pnpm typecheck` and `pnpm test`.
- Worker tests need a real Redis and skip with a warning when it's unreachable. Say so if they skipped.

## Layout and conventions
- `routes/` HTTP only (thin). `services/` logic. `plugins/` shared infra. `queue/` + `workers/` background jobs. `db/` migrations. `types/` our own types. `scripts/` CLIs.
- Shared infra is a `fastify-plugin` decorator (`app.db`, `app.enqueueWebhook`, `app.widgetServices`). Routes read from `app`, never build their own connections.
- Imports use the `.js` suffix (NodeNext). `buildApp(options)` takes injectable dependencies so tests use `app.inject` with fakes.
- Config: read env only through the Zod schema in `src/config/env.ts` (invalid config exits at boot). Optional vars treat `""` as unset.
- GitHub is reached through the `GitHubClient` interface and mapped into `src/types/github.ts`; Octokit shapes never leak past `services/github.ts`.
- Errors: small custom classes (`RepoNotFoundError`, `RateLimitError`, `PermanentWebhookError`). Routes throw, the central handler in `app.ts` responds. Never swallow errors silently.
- SQL: raw, numbered, append-only migrations (never edit an applied one). Upserts via `ON CONFLICT`, bulk writes via `unnest()`, multi-statement changes in a transaction.
- Caching: `SwrCache` (Redis, stale-while-revalidate). A loader that throws stores nothing. A cache or avatar failure must degrade the widget, never break it.
- Every block of functional code gets a comment explaining why. The owner is learning and comes from Express, so favor clarity over cleverness.

## Security and reliability (non-negotiable)
- Verify `X-Hub-Signature-256` (HMAC-SHA256 over the raw body, `timingSafeEqual`) before parsing any webhook. Dedupe by delivery id. Answer fast with 202.
- Never log or print secrets, tokens, private keys, or connection URLs (`DATABASE_URL`, `REDIS_URL`, `SMEE_URL`, webhook secret). The App key is read from a path, and `secrets/` and `*.pem` stay out of git.
- SQL is parameterized (`$1, $2`) only. Never build SQL by string concatenation. Validate all route params with Zod. Escape every dynamic string placed in SVG.
- Worker jobs stay small (ids and minimal payload) and idempotent: a retry or redelivery must be harmless. Permanent failures throw `UnrecoverableError`.
- Anything Spoon writes to GitHub carries a hidden marker so it is never posted twice.

## Deployment targets (design for these now)
- Railway, two services from one repo: web (`pnpm start`) and worker (`pnpm start:worker`). Keep both stateless: no local disk state, no in-process data that matters (in-memory maps are only optimizations), all config from env, listen on `HOST`/`PORT`, shut down cleanly on SIGTERM.
- Postgres must stay Neon-compatible: connect with `DATABASE_URL` incl. TLS, assume pooled connections, avoid session-level features (advisory locks, LISTEN/NOTIFY, temp tables).
- Future Vercel frontend: no wildcard CORS. Add `@fastify/cors` with an origin allowlist from env. Keep the public widget route open, and put dashboard APIs under `/api` behind auth middleware.

## Workflow
- TDD for logic and bug fixes: write the failing test first, see it fail, then fix.
- Minimal diffs. No drive-by refactors, no new dependencies without asking first.
- Finish with a summary that explains every changed file and why, and states which gates were run.

## Agent skills

### Issue tracker

Track specs and tickets as local Markdown under `.scratch/`. See `docs/agents/issue-tracker.md`.

### Domain docs

Spoon uses one root glossary and one directory for architecture decision records. See `docs/agents/domain.md`.

## Local Sandbox & Verification Environment
- **Service Isolation (Default for Tests & Migrations):** Before running `pnpm db:migrate` or `pnpm test`, verify local Postgres and Redis containers are running (`docker compose up -d`). Never run migrations or destructive tests against production or remote cloud URLs.
- **Browser Verification:** Use `agent-browser` against `localhost` preview servers to verify UI flows and capture console/network errors before completing frontend or webhook preview tasks.
- **Full Agent Isolation (`sbx`):** For large multi-file refactors, dependency upgrades, or untrusted scripts, recommend running inside Docker Sandboxes (`sbx run codex` or `sbx run claude`) rather than on the host filesystem.
