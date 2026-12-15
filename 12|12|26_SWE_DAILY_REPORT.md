# Spoon Engineering & Interview-Prep Log — December 13, 2026

## 1. What Was Built & Hardened

A maintainer can run `pnpm sync <owner>/<repo>` once and embed `/widget/OWNER/REPO.svg` in a README. The card shows the fork count, merged fork PRs, and top forkers with avatars. After backfill, signed GitHub webhooks keep the statistics current. Reading the card costs zero GitHub REST requests for stats.

The GitHub App also gives contributors two advisory comments. One warns when a newly opened PR comes from the fork’s actual default branch, including names such as `trunk`. The other explains that Spoon cannot access the source repository when an open PR’s webhook reports `head.repo = null`. Each warning has its own hidden marker, so a PR can legitimately receive both. PostgreSQL coordinates which worker may send each warning and records what happened independently of the stats update.

The Git history shows **five commits through the merge**, followed by one post-merge hardening commit.

| Commit | Contribution |
|---|---|
| `9eda7dd` | Implemented live public fork widgets, revision-aware caching, GitHub App advisories, and build support for the web and worker processes. |
| `811af59` | Hardened visibility checks, concurrent cache writes, and webhook retries. Added ordering for fork-count observations. |
| `f351788` | Made queue acknowledgments recoverable, verified ownership of comment markers, and hardened ingestion, sync, and local service configuration. |
| `406c2bb` | Fixed the final review races around visibility revocation, advisory dispatch, shared GitHub quotas, operator recovery, and missing author attribution. |
| `da79eb6` | Merged PR #1 into `main`. |
| `c1f8b1b` | Scoped Vitest discovery to the project test tree and kept the machine-specific Compose override out of Git. |

## 2. How It Works — End-to-End Code Walkthrough

1. **Backfill establishes what Spoon can publish.** The sync command records a database timestamp before requesting repository metadata from GitHub. It verifies the repository is public, fetches bounded pages of forks and PRs, then rechecks visibility and repository identity after pagination. One PostgreSQL transaction publishes the data and enables the widget. A partial fork listing cannot delete rows merely because they were absent from the result. Even a complete listing preserves forks received by webhook after the sync began. [sync.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/sync.ts)

2. **The HTTP receiver authenticates the exact bytes GitHub sent.** Fastify retains the raw JSON body. Spoon verifies `X-Hub-Signature-256` with HMAC-SHA256 and a timing-safe comparison before parsing JSON. For an ordinary event, it records the delivery ID, enqueues a BullMQ job under that same ID, and records `queued_at` after Redis confirms acceptance. A crash between those steps leaves the delivery eligible for redelivery. A signed private-repository observation takes a shorter path: Spoon processes revocation before acknowledging the request, even if the worker is offline. [webhook.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/routes/webhook.ts)

3. **The worker commits stats before attempting a GitHub comment.** `processWebhook` locks the delivery row. It validates the event, upserts the relevant fork or PR, and commits the stats and `processed_at` together. If a retry finds that ingestion already committed, it reuses the recorded outcome. The worker can then retry the advisory without replaying the stats update. An operator can distinguish “merge stored” from “comment deferred” by inspecting the separate ingestion and warning outcomes. [webhook-handlers.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/webhook-handlers.ts) · [webhook-worker.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/workers/webhook-worker.ts)

4. **The advisory rule decides whether a GitHub call is warranted.** An open PR with an unavailable source qualifies for the source warning, including on a later event. Otherwise, the default-branch rule requires an `opened` event, distinct source and target repositories, and a source branch matching the fork’s default branch. For an eligible warning, Spoon checks for an existing App-authored marker, claims the right to send in PostgreSQL, and rechecks PR state before dispatch. A merge observed while the worker was looking through comments can therefore suppress an obsolete warning. [pr-checks.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/pr-checks.ts) · [github-app.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/github-app.ts)

5. **The widget checks both freshness and permission to serve.** Each origin request reads the repository’s enabled flag and widget revision. Redis caches SVGs by internal repository ID and theme. An unchanged revision uses stale-while-revalidate. A changed revision triggers a refresh on that request, even if the cached SVG is young. A guarded Redis write prevents a slow render from overwriting a newer revision. A refresh failure can fall back to the last good SVG, but Spoon rechecks visibility and identity before returning it. That last check covers a repository going private while the renderer is fetching avatars. Browsers and GitHub’s image proxy can still retain previously served images under their own cache rules. [widget-data.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/widget-data.ts) · [cache.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/cache.ts)

## 3. CodeRabbit Review Fixes & Architectural Trade-offs

### Order visibility changes by when they were observed

An old “repository is private” event can arrive after a newer sync has verified that the repository is public again. If the worker stamps the event with its processing time, queue lag makes an old fact appear new.

Spoon now persists public and private observation times. A public sync uses its **start time**, so a privacy change during pagination can veto publication. For a private webhook, Spoon uses GitHub’s repository timestamp when available. Because GitHub can report whole seconds, it conservatively allows for the end of that second, capped at the original delivery receipt. Without a usable source timestamp, it uses that receipt. A private observation wins a tie, while a demonstrably older one cannot revoke a newer verified public widget. Signed redelivery can also repair a privacy event that a legacy worker acknowledged without applying. [store.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/store.ts) · [sync regression tests](/home/oluwasanmisola_towoju/PROJECTS/SPOON/test/sync.test.ts)

### Distinguish an uncertain POST from one that never left the worker

A marker lookup alone leaves a race: two workers can both see no comment before either posts. Spoon commits a unique claim keyed by **repository GitHub ID, PR number, and warning marker**. It verifies marker ownership against the GitHub App or its bot identity, so a contributor pasting the marker cannot suppress a real warning. Comment lookup and posting use the stable repository ID, including across pagination.

The retry decision depends on what the worker can prove:

| Evidence | Action |
|---|---|
| GitHub accepted the POST, but the response may have been lost | Keep the `sending` claim. Subsequent attempts may look for the App’s marker. An absent marker alone never authorizes another POST. |
| DNS resolution or connection setup failed before dispatch | Return the claim to `ready`. The next attempt checks for the marker again before posting. |
| A newer PR observation makes the warning obsolete before dispatch | Release the unsent claim and skip the warning. |
| GitHub definitively rejected the write for lack of permission | Record a terminal warning failure. The committed stats remain available. |

Spoon also records the sending delivery ID so an interrupted worker can recover the originating delivery’s `posted` outcome. The cost of this design is deliberate: an ambiguous warning can remain unresolved. The benefit is that a timeout cannot turn into a second contributor-facing comment. [pr-checks.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/pr-checks.ts) · [worker regression tests](/home/oluwasanmisola_towoju/PROJECTS/SPOON/test/webhook-worker.test.ts)

### Share quota deadlines across PRs and recover one warning at a time

A rate limit encountered on PR #12 can also affect PR #47 under the same GitHub App installation. Spoon persists the installation’s cooldown in PostgreSQL and retains the **latest** known deadline. Workers consult it before marker lookup and check it again before posting. BullMQ delays the job until both its own backoff and GitHub’s deadline allow another attempt, freeing the worker slot in the meantime. This coordinates workers that have learned of the limit while allowing already in-flight requests to finish.

`recover_pr_warning(repository_id, pr_number, marker, reason)` gives operators a narrow recovery path. `permission-repaired` releases a failed claim after permissions are fixed. `confirmed-unsent` releases an uncertain `sending` claim only after workers are drained and independent evidence establishes that the POST never went out. The function returns whether it released the claim. Retrying the retained job or receiving a new eligible delivery performs the marker check again. [Recovery function](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/db/migrations/014_warning_recovery.sql) · [operator procedure](/home/oluwasanmisola_towoju/PROJECTS/SPOON/README.md:125)

### Repair attribution without reopening a merged PR

A merge webhook can arrive with a deleted author, leaving `forker_id` empty. Later, an older opening event or a sync may supply the author’s GitHub ID. Rejecting that entire snapshot would lose valid credit. Applying the entire snapshot could reopen a merged PR.

Spoon separates the two decisions. The state update preserves a terminal merge. A second update fills `forker_id` only when it is still null. The repository keeps its merged-PR total, the contributor can receive leaderboard credit, and the older event cannot overwrite a known author or reopen the PR. Both webhook ingestion and historical sync apply this rule. [webhook-handlers.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/webhook-handlers.ts) · [sync.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/src/services/sync.ts)

The final review also tightened fork-count ordering for ISO and Unix timestamps, kept the higher count when observations fall in the same GitHub second, and preserved a sanitized advisory failure when retries are exhausted. These cases have regression coverage alongside concurrent dispatch and lost-response recovery. [Webhook handler tests](/home/oluwasanmisola_towoju/PROJECTS/SPOON/test/webhook-handlers.test.ts) · [PR check tests](/home/oluwasanmisola_towoju/PROJECTS/SPOON/test/pr-checks.test.ts)

## 4. Local Infrastructure & Test Reliability

- **Vitest discovery.** `test/**/*.test.ts` makes the intended suite explicit. A copied checkout or generated test file elsewhere under the repository can no longer join the run and execute the same database-backed tests twice. Test files run serially, and explicit process environment values take precedence over the developer’s `.env`. [vitest.config.ts](/home/oluwasanmisola_towoju/PROJECTS/SPOON/vitest.config.ts)
- **Docker isolation.** The local Compose override exposes PostgreSQL on `127.0.0.1:15432` and Redis on `127.0.0.1:16379`. Inside their containers they still use `5432` and `6379`. Pointing test configuration at the alternate host ports avoids collisions with other local services. The override is ignored, so CI and other developers retain their own port mappings. [Local Compose override](/home/oluwasanmisola_towoju/PROJECTS/SPOON/docker-compose.override.yml) · [shared Compose configuration](/home/oluwasanmisola_towoju/PROJECTS/SPOON/docker-compose.yml)
- **Verification scope.** CI provisions PostgreSQL and Redis. The worker suite exercises signed deliveries, both widget themes, concurrent workers, lost GitHub responses, and rate limits with simulated GitHub responses. A skipped Redis-backed suite leaves that integration path unverified. This log was prepared from local Git history, code, and tests. No fresh gate run or live GitHub smoke test was performed for the report. [CI workflow](/home/oluwasanmisola_towoju/PROJECTS/SPOON/.github/workflows/ci.yml) · [worker integration suite](/home/oluwasanmisola_towoju/PROJECTS/SPOON/test/webhook-worker.test.ts)

## 5. Interview Talking Points — Four Rapid-Fire Questions

**1. You verified GitHub’s webhook signature. Why do you still need delivery deduplication?**  
The signature authenticates the raw body. The same authentic delivery can arrive twice. I use the delivery ID as the BullMQ job ID, then commit the stats and processing marker in one PostgreSQL transaction. Redelivery can repair a lost queue acknowledgment without counting the event twice.

**2. GitHub timed out while you were posting a comment. Is it safe to retry?**  
Only if I can establish that the write never left the worker or was definitively rejected. A timeout after dispatch leaves the outcome unknown. I keep the durable claim and reconcile by reading for a marker owned by our App. Failure to find it on one read is insufficient evidence for another POST.

**3. How do you prevent a stale widget from leaking after a repository becomes private?**  
I make PostgreSQL authoritative for visibility and check it before cache access and again before returning the SVG. A signed private observation can revoke access at the receiver. Ordering it against the most recent verified public observation prevents a delayed event from reversing a newer decision. That guarantee applies to responses Spoon serves at its origin.

**4. Why keep GitHub rate-limit state in PostgreSQL when BullMQ already supports retries?**  
Queue backoff belongs to one job. GitHub’s quota can apply across an installation. If ten PRs retry independently, nine workers can keep spending requests after the first one learns about the limit. A persisted installation deadline shares that information across PRs, workers, and restarts. BullMQ then handles when each job becomes runnable again.
