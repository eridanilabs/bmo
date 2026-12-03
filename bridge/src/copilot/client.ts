import { CopilotClient } from "@github/copilot-sdk";
import type { Logger } from "../logger.js";

export class CopilotAuthError extends Error {
  override name = "CopilotAuthError";
}

export interface StartCopilotOptions {
  /** GitHub token with Copilot access. Unset: the Copilot CLI's logged-in user. */
  token: string | undefined;
  workingDirectory: string;
  logger: Logger;
  /** Environment for the Copilot runtime. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The environment the Copilot runtime is started with. `COPILOT_CLI_PATH` is dropped: a bridge
 * started from a Copilot CLI terminal inherits it, and it points the SDK at that CLI, whose
 * protocol version usually doesn't match the SDK's. The SDK's bundled runtime is used instead.
 */
export function runtimeEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const copy = { ...env };
  delete copy.COPILOT_CLI_PATH;
  return copy;
}

/**
 * Starts the Copilot runtime bundled with `@github/copilot-sdk` and checks that it's signed in.
 * Throws `CopilotAuthError` with setup hints if it isn't.
 */
export async function startCopilotClient(options: StartCopilotOptions): Promise<CopilotClient> {
  const { token, logger } = options;
  const env = options.env ?? process.env;
  if (env.COPILOT_CLI_PATH) {
    logger.warn(
      { path: env.COPILOT_CLI_PATH },
      "copilot: ignoring COPILOT_CLI_PATH, using the SDK's bundled runtime",
    );
  }
  const client = new CopilotClient({
    env: runtimeEnv(env),
    workingDirectory: options.workingDirectory,
    logLevel: "warning",
    ...(token ? { gitHubToken: token } : {}),
  });
  await client.start();
  try {
    const auth = await client.getAuthStatus();
    if (!auth.isAuthenticated) {
      throw new CopilotAuthError(
        `Copilot is not signed in (${auth.statusMessage ?? "no details"}). ` +
          (token
            ? "Check that the token is valid and the account has Copilot. "
            : "Set COPILOT_GITHUB_TOKEN, e.g. to the output of `gh auth token`. ") +
          "On Ubuntu 26.10 also install libssl3t64. See docs/copilot-sdk-notes.md#setup.",
      );
    }
    logger.info({ login: auth.login, authType: auth.authType }, "copilot: signed in");
    return client;
  } catch (err) {
    await client.forceStop();
    throw err;
  }
}
