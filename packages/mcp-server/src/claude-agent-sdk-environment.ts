export const claudeAgentSdkEnvironment = (
  env: NodeJS.ProcessEnv,
  clientName: string
): Record<string, string | undefined> => {
  const policy =
    env.KOED_BENCHMARK_CONTAINER_POLICY ??
    process.env.KOED_BENCHMARK_CONTAINER_POLICY;
  if (policy !== undefined) {
    if (
      policy !== "koed-clean-container-v1" ||
      !env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
    )
      throw new Error(
        "Controlled Claude worker requires its explicit subscription grant"
      );
    return Object.fromEntries<string | undefined>([
      ...[
        "HOME",
        "USER",
        "LOGNAME",
        "PATH",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_OAUTH_TOKEN"
      ]
        .filter((name) => env[name] !== undefined)
        .map((name) => [name, env[name]] as const),
      ["CLAUDE_AGENT_SDK_CLIENT_APP", `koed/${clientName}`],
      ["DISABLE_AUTOUPDATER", "1"],
      [
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        env.CLAUDE_CONFIG_DIR ?? env.HOME ?? "/tmp"
      ]
    ]);
  }
  const allowedNames = [
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "COLORTERM",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "CLAUDE_CONFIG_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS"
  ];
  return Object.fromEntries([
    ...allowedNames
      .map((name) => [name, env[name]] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[1])),
    ["CLAUDE_AGENT_SDK_CLIENT_APP", `koed/${clientName}`],
    // SessionStore resume relocates CLAUDE_CONFIG_DIR. Keep the CLI's original
    // secure-storage identity, including its empty/default Keychain namespace.
    [
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR ?? ""
    ]
  ]);
};
