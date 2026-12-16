import { describe, expect, it } from "vitest";
import {
  createBenchmarkAuthorityCredentialCollector,
  redactKnownExecutionCredentials,
  EXECUTION_CREDENTIAL_PLACEHOLDER
} from "./execution-privacy.js";

describe("leased execution credential privacy", () => {
  it("retains initial and refreshed exact authority literals without classifying fixture canaries", () => {
    let authority = JSON.stringify({
      tokens: {
        access_token: "initial-access",
        refresh_token: "initial-refresh",
        id_token: "initial-id"
      }
    });
    const collect = createBenchmarkAuthorityCredentialCollector((file) => {
      expect(file).toBe("/auth/codex.json");
      return authority;
    });
    const env = {
      KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
      KOED_BENCHMARK_CODEX_AUTHORITY: "/auth/codex.json"
    };
    collect(env);
    authority = JSON.stringify({
      tokens: {
        access_token: "refreshed-access",
        refresh_token: "refreshed-refresh",
        id_token: "refreshed-id"
      }
    });
    const cleaned = redactKnownExecutionCredentials(
      {
        candidate: "initial-access refreshed-access fixture-secret-canary",
        nested: ["initial-refresh", "refreshed-id"]
      },
      {},
      collect(env)
    );
    expect(cleaned.leaked).toBe(true);
    expect(cleaned.value).toEqual({
      candidate: `${EXECUTION_CREDENTIAL_PLACEHOLDER} ${EXECUTION_CREDENTIAL_PLACEHOLDER} fixture-secret-canary`,
      nested: [
        EXECUTION_CREDENTIAL_PLACEHOLDER,
        EXECUTION_CREDENTIAL_PLACEHOLDER
      ]
    });
  });
  it("never reads primary or arbitrary host authority paths", () => {
    const collect = createBenchmarkAuthorityCredentialCollector(() => {
      throw new Error("Must not read");
    });
    expect(
      collect({
        KOED_BENCHMARK_CODEX_AUTHORITY: "/home/operator/.codex/auth.json"
      })
    ).toEqual([]);
    expect(
      collect({
        KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
        KOED_BENCHMARK_CODEX_AUTHORITY: "/arbitrary/auth.json"
      })
    ).toEqual([]);
    expect(redactKnownExecutionCredentials("fixture-token", {})).toEqual({
      value: "fixture-token",
      leaked: false
    });
  });
});
