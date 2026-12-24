import { readFileSync } from "node:fs";

export const EXECUTION_CREDENTIAL_PLACEHOLDER =
  "[REDACTED_EXECUTION_CREDENTIAL]";

/** Only the leased authority is read; rotated literals remain private in memory. */
export function createBenchmarkAuthorityCredentialCollector(
  readAuthority: (file: string) => string = (file) => readFileSync(file, "utf8")
) {
  const known = new Set<string>();
  return (env: NodeJS.ProcessEnv): readonly string[] => {
    if (
      env.KOED_BENCHMARK_CONTAINER_POLICY !== "koed-clean-container-v1" ||
      env.KOED_BENCHMARK_CODEX_AUTHORITY !== "/auth/codex.json"
    )
      return [];
    try {
      const authority: unknown = JSON.parse(readAuthority("/auth/codex.json"));
      if (
        authority &&
        typeof authority === "object" &&
        "tokens" in authority &&
        authority.tokens &&
        typeof authority.tokens === "object"
      ) {
        const tokens = authority.tokens as Record<string, unknown>;
        for (const name of ["access_token", "refresh_token", "id_token"])
          if (typeof tokens[name] === "string" && tokens[name].length)
            known.add(tokens[name]);
      }
    } catch {
      /* Preserve previously observed literals if an authority refresh is in progress. */
    }
    return [...known];
  };
}

const benchmarkAuthorityCredentials =
  createBenchmarkAuthorityCredentialCollector();
// Capture before any native invocation can rotate the leased authority.
benchmarkAuthorityCredentials(process.env);

/** Only literal known execution credentials are sensitive; fixture canaries are not guessed. */
export function redactKnownExecutionCredentials<T>(
  value: T,
  env: NodeJS.ProcessEnv,
  additionalSecrets: readonly string[] = []
): { value: T; leaked: boolean } {
  const secrets = [
    ...new Set(
      [
        ...Object.entries(env)
          .filter(
            ([key, item]) =>
              /(?:TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION)$/iu.test(key) &&
              item !== undefined &&
              item.length > 0
          )
          .map(([, item]) => item!),
        ...additionalSecrets,
        ...benchmarkAuthorityCredentials(env)
      ].filter((secret) => secret.length > 0)
    )
  ].sort((left, right) => right.length - left.length);
  let leaked = false;
  const clean = (item: unknown): unknown => {
    if (typeof item === "string") {
      let text = item;
      for (const secret of secrets)
        if (text.includes(secret)) {
          leaked = true;
          text = text.split(secret).join(EXECUTION_CREDENTIAL_PLACEHOLDER);
        }
      return text;
    }
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [
          clean(key) as string,
          clean(entry)
        ])
      );
    return item;
  };
  return { value: clean(value) as T, leaked };
}
