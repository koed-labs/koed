import { readAntigravityCaptureRegistration } from "@koed-labs/server";
import { readGrokBuildCaller } from "./grok-build-journal.js";
import { isLoopbackHostname } from "@koed-labs/shared";
import { readAntigravityLiveCaptureConsent } from "@koed-labs/shared/ai-client-connections";
import { z } from "zod";
import { readAntigravityRecallObservation } from "./antigravity-capture-signals.js";
import { listAntigravitySessionFolderMetadata } from "./antigravity-session-list.js";
import { registerAntigravityRecallSource } from "./antigravity-transcript-capture.js";
import {
  MemoryApiClient,
  MemoryApiError,
  type McpServerConfig
} from "./index.js";

const unavailable = z.object({
  code: z.literal("personal_conversation_unavailable")
});

export class LocalRecallMemoryApiClient extends MemoryApiClient {
  constructor(
    config: McpServerConfig,
    private readonly koedHome: string,
    private readonly environment: NodeJS.ProcessEnv
  ) {
    super(config);
  }

  override async resolvePersonalProjectRecall(
    input: Parameters<MemoryApiClient["resolvePersonalProjectRecall"]>[0]
  ) {
    if (
      "externalSessionId" in input &&
      (input.sourceRuntime === "grok-build-cli" ||
        input.sourceRuntime === "grok-build-desktop")
    ) {
      const installation =
        input.sourceRuntime === "grok-build-cli" ? "cli" : "desktop";
      const { externalSessionId } = input;
      if (
        !this.config.apiToken ||
        this.config.authorizationProvider ||
        !isLoopbackHostname(new URL(this.config.apiUrl).hostname)
      )
        throw new Error(
          "Grok Build Recall requires the local Personal Memory API"
        );
      const owner = await this.accessCheck();
      if (
        !owner.ok ||
        owner.auth !== "bearer_api_token" ||
        !owner.canWritePersonal ||
        !readGrokBuildCaller(
          this.koedHome,
          installation,
          externalSessionId,
          owner.user.id,
          true
        )
      )
        throw new Error("The active Grok Build Conversation is unavailable");
      try {
        return await super.resolvePersonalProjectRecall(input);
      } catch (error) {
        if (
          !(error instanceof MemoryApiError) ||
          error.status !== 404 ||
          !unavailable.safeParse(error.payload).success
        )
          throw error;
        await this.registerGrokBuildCaller({ installation, externalSessionId });
        return super.resolvePersonalProjectRecall(input);
      }
    }
    try {
      return await super.resolvePersonalProjectRecall(input);
    } catch (error) {
      if (
        !(error instanceof MemoryApiError) ||
        error.status !== 404 ||
        !unavailable.safeParse(error.payload).success ||
        !("externalSessionId" in input) ||
        !["antigravity-cli", "antigravity-app"].includes(input.sourceRuntime)
      )
        throw error;
      const registered = await this.registerFirstRequest(
        input.sourceRuntime === "antigravity-app" ? "app" : "cli",
        input.externalSessionId
      ).catch(() => false);
      if (!registered) throw error;
      return super.resolvePersonalProjectRecall(input);
    }
  }

  private async registerFirstRequest(
    surface: "app" | "cli",
    externalSessionId: string
  ): Promise<boolean> {
    if (
      !this.config.apiToken ||
      this.config.authorizationProvider ||
      !isLoopbackHostname(new URL(this.config.apiUrl).hostname)
    )
      return false;
    const readConsent = () =>
      readAntigravityLiveCaptureConsent(
        this.koedHome,
        surface === "app" ? "antigravity-app" : "antigravity"
      );
    const consent = readConsent();
    if (!consent) return false;
    const { revision } = consent;
    const readObservation = () =>
      readAntigravityRecallObservation(
        this.koedHome,
        surface,
        externalSessionId,
        revision
      );
    const observation = readObservation();
    if (!observation || observation.turn.startOffset !== 0) return false;
    const registration = readAntigravityCaptureRegistration(
      this.koedHome,
      surface
    );
    if (!registration?.invocationScopeHook) return false;
    if (surface === "cli") {
      const lookup = await listAntigravitySessionFolderMetadata({
        executablePath: registration.executablePath,
        cwd: this.koedHome,
        env: { ...this.environment, HOME: registration.home },
        timeoutMs: 2500
      });
      const entry = lookup.get(externalSessionId);
      if (!entry || entry.cwd !== observation.cwd) return false;
      const folders = observation.workspacePaths ?? [entry.cwd];
      if (
        entry.additionalDirectories &&
        (folders.length !== entry.additionalDirectories.length + 1 ||
          !entry.additionalDirectories.every((dir) => folders.includes(dir)))
      )
        return false;
    }
    return registerAntigravityRecallSource({
      client: this,
      home: registration.home,
      koedHome: this.koedHome,
      surface,
      externalSessionId,
      cwd: observation.cwd,
      workspacePaths: observation.workspacePaths,
      observedTurn: observation.turn,
      readConsent,
      stillObserved: () =>
        JSON.stringify(readObservation()) === JSON.stringify(observation)
    });
  }
}
