import { redactKnownExecutionCredentials } from "../semantic-judge/execution-privacy.js";

export interface RetrievalExecutionPrivacy {
  environments: readonly NodeJS.ProcessEnv[];
  additionalSecrets: readonly string[];
}

export function retrievalExecutionPrivacy(options: {
  candidateEnvironment: NodeJS.ProcessEnv;
  judgeEnvironment?: NodeJS.ProcessEnv;
  embeddingToken?: string;
  databaseUrl?: string;
}): RetrievalExecutionPrivacy {
  const additionalSecrets = new Set<string>();
  if (options.embeddingToken) additionalSecrets.add(options.embeddingToken);
  if (options.databaseUrl) {
    try {
      const password = new URL(options.databaseUrl).password;
      if (password) {
        additionalSecrets.add(password);
        try {
          additionalSecrets.add(decodeURIComponent(password));
        } catch {
          /* Keep the literal encoded password. */
        }
      }
    } catch {
      // Connection validation belongs to the database client, not credential discovery.
    }
  }
  return {
    environments: [
      options.candidateEnvironment,
      ...(options.judgeEnvironment ? [options.judgeEnvironment] : [])
    ].map((environment) => ({ ...environment })),
    additionalSecrets: [...additionalSecrets]
  };
}

export function redactRetrievalExecutionCredentials<T>(
  value: T,
  privacy?: RetrievalExecutionPrivacy
): { value: T; leaked: boolean } {
  let projected = value;
  let leaked = false;
  const environments = privacy?.environments.length
    ? privacy.environments
    : [{}];
  for (const environment of environments) {
    const result = redactKnownExecutionCredentials(
      projected,
      environment,
      privacy?.additionalSecrets
    );
    projected = result.value;
    leaked ||= result.leaked;
  }
  return { value: projected, leaked };
}
