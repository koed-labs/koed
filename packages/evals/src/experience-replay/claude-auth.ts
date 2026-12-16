import { ProductPathPrerequisiteError } from "./preflight.js";

/** Container credentials are explicitly provisioned, never copied from a host keychain. */
export const resolveRecordedClaudeAuthentication = (
  environment: Readonly<NodeJS.ProcessEnv>
): Readonly<{ oauthToken: string }> => {
  const oauthToken =
    environment.KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN ??
    environment.CLAUDE_CODE_OAUTH_TOKEN;
  if (
    !oauthToken ||
    oauthToken !== oauthToken.trim() ||
    /[\0\r\n]/u.test(oauthToken)
  ) {
    throw new ProductPathPrerequisiteError([
      "an explicit KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN or CLAUDE_CODE_OAUTH_TOKEN is required for container Claude execution"
    ]);
  }
  return Object.freeze({ oauthToken });
};
