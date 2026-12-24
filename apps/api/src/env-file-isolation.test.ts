import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { localGgufEpoch, localMlxEpoch } from "@koed-labs/shared";
import { parseEnvFile } from "@koed-labs/shared/env-file";
import { loadApiEnv } from "./env-config.js";
import { loadWorkerEnv } from "../../worker/src/env-config.js";
import { loadEmbeddingServiceEnv } from "../../embedding-service/src/env-config.js";

const scratch = fileURLToPath(new URL("../../../scratch", import.meta.url));
const loaders = [
  ["API", loadApiEnv],
  ["Worker", loadWorkerEnv],
  [
    "Embedding Service",
    (environment: NodeJS.ProcessEnv, appPath?: string) =>
      loadEmbeddingServiceEnv(appPath, environment)
  ]
] as const;

describe.each(loaders)("%s embedding provenance", (_name, load) => {
  it.each(["explicit", "app-local"])(
    "ignores supervisor-only values in an %s file",
    (mode) => {
      mkdirSync(scratch, { recursive: true });
      const directory = mkdtempSync(resolve(scratch, "env-provenance-"));
      try {
        const path = resolve(directory, ".env");
        writeFileSync(
          path,
          [
            "EMBEDDING_MAX_TOKENS=128",
            `KOED_LOCAL_GGUF_EPOCH=${localGgufEpoch}`,
            `KOED_LOCAL_MLX_EPOCH=${localMlxEpoch}`,
            `KOED_LOCAL_MLX_SELECTION=${"a".repeat(64)}`,
            `KOED_LOCAL_EMBEDDING_SELECTION=${"b".repeat(64)}`,
            "PRIVACY_RUNTIME_CONTROL_TOKEN=private"
          ].join("\n")
        );
        const selected = mode === "explicit" ? { KOED_ENV_PATH: path } : {};
        for (const supervised of [
          {},
          {
            KOED_LOCAL_GGUF_EPOCH: localGgufEpoch,
            KOED_LOCAL_EMBEDDING_SELECTION: "c".repeat(64)
          }
        ]) {
          const environment: NodeJS.ProcessEnv = { ...selected, ...supervised };
          load(environment, mode === "app-local" ? path : undefined);
          expect(environment).toEqual({
            ...selected,
            ...supervised,
            EMBEDDING_MAX_TOKENS: "128"
          });
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
});

describe.each(loaders)("%s explicit environment isolation", (_name, load) => {
  it("loads only the selected file and preserves process-level overrides", () => {
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(resolve(scratch, "env-isolation-"));
    const path = resolve(directory, "fixture.env");
    writeFileSync(
      path,
      [
        "DATABASE_URL=fixture-file",
        "EMBEDDING_SERVICE_TOKEN=fixture-token",
        "PRIVACY_RUNTIME_CONTROL_TOKEN=fixture-privacy-control-token",
        ""
      ].join("\n"),
      { mode: 0o600 }
    );
    const environment: NodeJS.ProcessEnv = {
      KOED_ENV_PATH: path,
      DATABASE_URL: "fixture-process"
    };
    try {
      load(environment);
      expect(environment).toEqual({
        KOED_ENV_PATH: path,
        DATABASE_URL: "fixture-process",
        EMBEDDING_SERVICE_TOKEN: "fixture-token"
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reads the selected file with the Koed Server grammar", () => {
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(resolve(scratch, "env-grammar-"));
    const path = resolve(directory, "fixture.env");
    writeFileSync(
      path,
      [
        'KOED_EMBEDDING_ACCELERATION="cpu" # select CPU',
        "EMBEDDING_SERVICE_TOKEN=fixture#tail",
        ""
      ].join("\n"),
      { mode: 0o600 }
    );
    const environment: NodeJS.ProcessEnv = { KOED_ENV_PATH: path };
    try {
      load(environment);
      const supervisorView = parseEnvFile(readFileSync(path, "utf8"), {
        strict: true
      });
      expect(environment).toEqual({ KOED_ENV_PATH: path, ...supervisorView });
      expect(supervisorView).toEqual({
        KOED_EMBEDDING_ACCELERATION: "cpu",
        EMBEDDING_SERVICE_TOKEN: "fixture#tail"
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed syntax in the selected file", () => {
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(resolve(scratch, "env-grammar-"));
    const path = resolve(directory, "fixture.env");
    writeFileSync(path, "DATABASE_URL='unterminated\n", { mode: 0o600 });
    const environment: NodeJS.ProcessEnv = { KOED_ENV_PATH: path };
    try {
      expect(() => load(environment)).toThrow(
        "unterminated quoted value for DATABASE_URL"
      );
      expect(Object.keys(environment)).toEqual(["KOED_ENV_PATH"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails on a missing explicit file without loading app defaults", () => {
    const environment: NodeJS.ProcessEnv = {
      KOED_ENV_PATH: resolve(scratch, "missing-explicit-env", "fixture.env")
    };
    expect(() => load(environment)).toThrow(
      "Explicit KOED_ENV_PATH could not be read"
    );
    expect(Object.keys(environment)).toEqual(["KOED_ENV_PATH"]);
  });
});
