// Turns the two App settings from .env into a ready-to-use "run the checks"
// function. Returns null when the App isn't configured, which means "skip
// checks": Spoon still stores webhooks, it just doesn't comment on anything.

import { createInstallationClients, createPrCommentApi, readPrivateKey } from "./github-app.js";
import { runPullRequestChecks } from "./pr-checks.js";

// What the worker holds on to: give it a raw webhook payload, get back a
// short outcome string such as "checks done: posted default-branch warning".
export type PullRequestChecker = (payload: unknown) => Promise<string>;

export function createPullRequestChecker(config: {
  appId: string | undefined;
  privateKeyPath: string | undefined;
}): PullRequestChecker | null {
  // Blank values arrive as "" from .env, which counts as "not set".
  if (!config.appId || !config.privateKeyPath) return null;

  // Read the key once, now. A wrong path fails at startup with a clear
  // message, instead of surprising us on the first pull request.
  const privateKey = readPrivateKey(config.privateKeyPath);
  const clientFor = createInstallationClients(Number(config.appId), privateKey);

  // One client per installation (their tokens are cached inside), adapted to
  // the small interface the rules use.
  return (payload) =>
    runPullRequestChecks((installationId) => createPrCommentApi(clientFor(installationId)), payload);
}