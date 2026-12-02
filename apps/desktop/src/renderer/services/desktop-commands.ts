import type { KoedServerStatus } from "../../types.js";

export type DesktopCommand =
  | "status"
  | "doctor"
  | "setup_core"
  | "setup_codex"
  | "check_codex"
  | "repair_codex"
  | "remove_codex"
  | "setup_pi"
  | "check_pi"
  | "repair_pi"
  | "remove_pi"
  | "setup_antigravity"
  | "check_antigravity"
  | "repair_antigravity"
  | "remove_antigravity"
  | "enable_antigravity_history"
  | "disable_antigravity_history"
  | "enable_antigravity_app_history"
  | "disable_antigravity_app_history"
  | "enable_antigravity_memory_profile"
  | "disable_antigravity_memory_profile"
  | "setup_antigravity-app"
  | "check_antigravity-app"
  | "repair_antigravity-app"
  | "remove_antigravity-app"
  | "setup_claude"
  | "check_claude"
  | "repair_claude"
  | "remove_claude"
  | "runtime_status"
  | "runtime_install"
  | "models_status"
  | "models_install"
  | "package_status"
  | "package_install"
  | "project_list"
  | "upstream_connect"
  | "start"
  | "start_daemon"
  | "open_external"
  | "reveal_local_project"
  | "open_logs";

const defaultTimeoutMs: Record<DesktopCommand, number> = {
  status: 135_000,
  doctor: 90_000,
  setup_core: 330_000,
  setup_codex: 120_000,
  check_codex: 90_000,
  repair_codex: 120_000,
  remove_codex: 120_000,
  setup_pi: 120_000,
  check_pi: 90_000,
  repair_pi: 120_000,
  remove_pi: 120_000,
  setup_antigravity: 120_000,
  check_antigravity: 90_000,
  repair_antigravity: 120_000,
  remove_antigravity: 120_000,
  enable_antigravity_history: 120_000,
  disable_antigravity_history: 120_000,
  enable_antigravity_app_history: 120_000,
  disable_antigravity_app_history: 120_000,
  enable_antigravity_memory_profile: 120_000,
  disable_antigravity_memory_profile: 120_000,
  "setup_antigravity-app": 120_000,
  "check_antigravity-app": 90_000,
  "repair_antigravity-app": 120_000,
  "remove_antigravity-app": 120_000,
  setup_claude: 120_000,
  check_claude: 90_000,
  repair_claude: 120_000,
  remove_claude: 120_000,
  runtime_status: 60_000,
  runtime_install: 600_000,
  models_status: 60_000,
  models_install: 600_000,
  package_status: 60_000,
  package_install: 600_000,
  project_list: 15_000,
  upstream_connect: 120_000,
  start: 180_000,
  start_daemon: 60_000,
  open_external: 15_000,
  reveal_local_project: 15_000,
  open_logs: 15_000
};

export class DesktopCommandError extends Error {
  readonly command: DesktopCommand;

  constructor(command: DesktopCommand, message: string) {
    super(message);
    this.name = "DesktopCommandError";
    this.command = command;
  }
}

export const invokeDesktop = async <Result>(
  command: DesktopCommand,
  args?: Record<string, unknown>,
  timeoutMs = defaultTimeoutMs[command]
): Promise<Result> => {
  const bridge = window.koedDesktop;
  if (!bridge) throw new DesktopCommandError(command, "Desktop unavailable.");

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      bridge.invoke<Result>(command, args),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new DesktopCommandError(
                command,
                `${command} did not finish within ${Math.ceil(timeoutMs / 1_000)} seconds.`
              )
            ),
          timeoutMs
        );
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};

export type StatusSnapshot = {
  busyCommand: DesktopCommand | null;
  error: string | null;
  revision: number;
  status: KoedServerStatus | null;
};

export class DesktopStatusStore {
  readonly #listeners = new Set<() => void>();
  #snapshot: StatusSnapshot = {
    busyCommand: null,
    error: null,
    revision: 0,
    status: null
  };
  #refresh: Promise<KoedServerStatus | null> | null = null;
  #stale = false;

  current = (): StatusSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  // A lifecycle change makes any response still in flight describe an older
  // supervisor epoch: it is discarded and collected again.
  invalidate(): void {
    if (this.#refresh) this.#stale = true;
    else void this.refresh();
  }

  async refresh(): Promise<KoedServerStatus | null> {
    if (this.#refresh) return this.#refresh;
    this.#refresh = this.#runRefresh();
    try {
      return await this.#refresh;
    } finally {
      this.#refresh = null;
    }
  }

  async run<Result>(
    command: DesktopCommand,
    args?: Record<string, unknown>
  ): Promise<Result> {
    return (await this.runWithStatus<Result>(command, args)).result;
  }

  // The status belongs to this operation, never a cached successful probe.
  async runWithStatus<Result>(
    command: DesktopCommand,
    args?: Record<string, unknown>
  ): Promise<{ result: Result; status: KoedServerStatus | null }> {
    if (this.#snapshot.busyCommand) {
      throw new DesktopCommandError(
        command,
        `${this.#snapshot.busyCommand} is already running.`
      );
    }
    this.#replace({ ...this.#snapshot, busyCommand: command, error: null });
    const refreshStatus =
      command !== "open_external" &&
      command !== "reveal_local_project" &&
      command !== "open_logs";
    try {
      const result = await invokeDesktop<Result>(command, args);
      let status: KoedServerStatus | null = null;
      const capabilityRefreshFailed =
        command.startsWith("check_") &&
        result &&
        typeof result === "object" &&
        (result as { capabilityRefresh?: { refreshed?: boolean } })
          .capabilityRefresh?.refreshed === false;
      const checkedStatus =
        command.startsWith("check_") && result && typeof result === "object"
          ? (result as { status?: KoedServerStatus }).status
          : undefined;
      if (
        !capabilityRefreshFailed &&
        checkedStatus &&
        typeof checkedStatus.ok === "boolean" &&
        typeof checkedStatus.generatedAt === "string"
      ) {
        status = checkedStatus;
        this.#replace({
          ...this.#snapshot,
          status: checkedStatus,
          error: null,
          revision: this.#snapshot.revision + 1
        });
      } else if (refreshStatus && !capabilityRefreshFailed) {
        // An already-running probe may predate the configuration change.
        if (this.#refresh) this.#stale = true;
        status = await this.refresh();
      }
      return { result, status };
    } catch (cause) {
      if (refreshStatus) await this.refresh();
      const message = cause instanceof Error ? cause.message : String(cause);
      this.#replace({ ...this.#snapshot, error: message });
      throw cause;
    } finally {
      this.#replace({ ...this.#snapshot, busyCommand: null });
    }
  }

  async #runRefresh(): Promise<KoedServerStatus | null> {
    try {
      let status: KoedServerStatus;
      do {
        this.#stale = false;
        status = await invokeDesktop<KoedServerStatus>("status");
      } while (this.#stale);
      this.#replace({
        busyCommand: this.#snapshot.busyCommand,
        error: null,
        revision: this.#snapshot.revision + 1,
        status
      });
      return status;
    } catch (cause) {
      const previous = this.#snapshot.status;
      this.#replace({
        ...this.#snapshot,
        // Never leave the last successful status looking current.
        status: previous
          ? {
              ...previous,
              lifecycle: {
                state: "unavailable",
                message: "Koed status could not be refreshed."
              }
            }
          : previous,
        error: cause instanceof Error ? cause.message : String(cause)
      });
      return null;
    }
  }

  #replace(snapshot: StatusSnapshot): void {
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) listener();
  }
}
