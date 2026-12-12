// Turns the two App settings from .env into a ready-to-use "run the checks"
// function. Returns null when the App isn't configured, which means "skip
// checks": Spoon still stores webhooks, it just doesn't comment on anything.

import { createInstallationCommentApis, readPrivateKey } from "./github-app.js";
import { runPullRequestChecks, type WarningResult } from "./pr-checks.js";
import type pg from "pg";

// The worker records the warning outcome independently of stats ingestion.
export type PullRequestChecker = (payload: unknown, deliveryId: string) => Promise<WarningResult>;

export function createPullRequestChecker(db: pg.Pool, config: {
  appId: string | undefined;
  privateKeyPath: string | undefined;
}): PullRequestChecker | null {
  // Blank values arrive as "" from .env, which counts as "not set".
  if (!config.appId || !config.privateKeyPath) return null;

  // Read the key once, now. A wrong path fails at startup with a clear
  // message, instead of surprising us on the first pull request.
  const privateKey = readPrivateKey(config.privateKeyPath);
  const apiFor = createInstallationCommentApis(Number(config.appId), privateKey);

  // One client per installation (their tokens are cached inside), adapted to
  // the small interface the rules use.
  return (payload, deliveryId) => runPullRequestChecks(db, apiFor, payload, deliveryId);
}
