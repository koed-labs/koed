import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveKoedServerPaths } from "./paths.js";
import {
  ensurePackagedLocalServiceSecrets,
  readLocalServiceSecrets
} from "./local-service-secrets.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const paths = () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-local-secrets-"));
  roots.push(root);
  const target = resolveKoedServerPaths({
    KOED_HOME: root,
    KOED_REPO_ROOT: root
  });
  mkdirSync(target.configDir);
  return target;
};

describe("packaged local service secrets", () => {
  it("reopens complete service settings without rewriting the file", () => {
    const target = paths();
    const initial = ensurePackagedLocalServiceSecrets(target, true, {});
    const reopened = ensurePackagedLocalServiceSecrets(
      target,
      true,
      {},
      {
        writeFileSync: () => {
          throw new Error("Unexpected overwrite");
        }
      },
      { existingPostgresCluster: true }
    );
    expect(reopened).toEqual(initial);
  });

  it("generates and persists an independent local collaboration broker secret", () => {
    const target = paths();
    let sequence = 0;
    const environment = ensurePackagedLocalServiceSecrets(
      target,
      true,
      {},
      { randomBytes: (size) => Buffer.alloc(size, ++sequence) }
    );

    expect(environment.COLLABORATION_LOCAL_BROKER_SECRET).toBeTruthy();
    expect(environment.KOED_OPS_METRICS_TOKEN).toBeTruthy();
    expect(environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY).toBeTruthy();
    expect(environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY).not.toBe(
      environment.API_DATA_ENCRYPTION_KEY
    );
    expect(environment.TEAM_MEMORY_DATA_ENCRYPTION_KEY).toBeTruthy();
    expect(environment.TEAM_MEMORY_DATA_ENCRYPTION_KEY).not.toBe(
      environment.API_DATA_ENCRYPTION_KEY
    );
    expect(environment.TEAM_MEMORY_DATA_ENCRYPTION_KEY).not.toBe(
      environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY
    );
    expect(environment.COLLABORATION_LOCAL_BROKER_SECRET).not.toBe(
      environment.COLLABORATION_REALTIME_CURSOR_SECRET
    );
    expect(readLocalServiceSecrets(target)).toMatchObject({
      state: "valid",
      secrets: {
        OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY:
          environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY,
        COLLABORATION_LOCAL_BROKER_SECRET:
          environment.COLLABORATION_LOCAL_BROKER_SECRET,
        KOED_OPS_METRICS_TOKEN: environment.KOED_OPS_METRICS_TOKEN
      }
    });
    expect(
      JSON.parse(
        readFileSync(
          resolve(target.configDir, "local-service-secrets.json"),
          "utf8"
        )
      )
    ).toMatchObject({
      OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY:
        environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY,
      COLLABORATION_LOCAL_BROKER_SECRET:
        environment.COLLABORATION_LOCAL_BROKER_SECRET,
      KOED_OPS_METRICS_TOKEN: environment.KOED_OPS_METRICS_TOKEN
    });
  });

  it("does not materialize secrets outside packaged runtime", () => {
    const target = paths();
    expect(ensurePackagedLocalServiceSecrets(target, false, {})).toEqual({});
    expect(readLocalServiceSecrets(target).state).toBe("absent");
  });

  it("preserves an incomplete store when an existing cluster has no credential", () => {
    const target = paths();
    const path = resolve(target.configDir, "local-service-secrets.json");
    const contents = '{"API_TOKEN_PEPPER":"keep", "other":"keep"}\n';
    writeFileSync(path, contents);
    expect(() =>
      ensurePackagedLocalServiceSecrets(
        target,
        true,
        {},
        {},
        { existingPostgresCluster: true }
      )
    ).toThrow(/restore the original credential/i);
    expect(readFileSync(path, "utf8")).toBe(contents);
  });

  it("respects an explicit bundled password without generating a substitute", () => {
    const target = paths();
    const environment = ensurePackagedLocalServiceSecrets(
      target,
      true,
      {
        KOED_BUNDLED_POSTGRES_PASSWORD: "custom",
        DATA_ENCRYPTION_KEY: "existing-key",
        API_TOKEN_PEPPER: "existing-pepper"
      },
      {},
      { existingPostgresCluster: true }
    );
    expect(environment.POSTGRES_PASSWORD).toBe("custom");
    expect(readLocalServiceSecrets(target)).toMatchObject({ state: "valid" });
    const stored = JSON.parse(
      readFileSync(
        resolve(target.configDir, "local-service-secrets.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    expect(stored.POSTGRES_PASSWORD).toBeUndefined();
  });

  it("does not replace missing encryption material for an existing cluster", () => {
    const target = paths();
    const path = resolve(target.configDir, "local-service-secrets.json");
    const contents = '{"POSTGRES_PASSWORD":"existing"}\n';
    writeFileSync(path, contents);
    expect(() =>
      ensurePackagedLocalServiceSecrets(
        target,
        true,
        {},
        {},
        { existingPostgresCluster: true }
      )
    ).toThrow(/API_DATA_ENCRYPTION_KEY.*API_TOKEN_PEPPER/);
    expect(readFileSync(path, "utf8")).toBe(contents);
  });

  it("requires Team encryption material only when Team collaboration is enabled", () => {
    const target = paths();
    const path = resolve(target.configDir, "local-service-secrets.json");
    const contents = JSON.stringify({
      POSTGRES_PASSWORD: "existing",
      API_DATA_ENCRYPTION_KEY: "key",
      API_TOKEN_PEPPER: "pepper"
    });
    writeFileSync(path, contents);
    expect(() =>
      ensurePackagedLocalServiceSecrets(
        target,
        true,
        {},
        {},
        { existingPostgresCluster: true, teamEnabled: true }
      )
    ).toThrow(
      /OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY.*TEAM_MEMORY_DATA_ENCRYPTION_KEY/
    );
    expect(readFileSync(path, "utf8")).toBe(contents);
    ensurePackagedLocalServiceSecrets(
      target,
      true,
      {},
      {},
      { existingPostgresCluster: true, teamEnabled: false }
    );
    const stored = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    expect(stored.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY).toBeUndefined();
    expect(stored.TEAM_MEMORY_DATA_ENCRYPTION_KEY).toBeUndefined();
  });

  it("preserves unknown stored fields without injecting them into the environment", () => {
    const target = paths();
    const path = resolve(target.configDir, "local-service-secrets.json");
    writeFileSync(
      path,
      JSON.stringify({
        POSTGRES_PASSWORD: "existing",
        NODE_OPTIONS: "untrusted"
      })
    );
    const environment = ensurePackagedLocalServiceSecrets(target, true, {});
    expect(environment.NODE_OPTIONS).toBeUndefined();
    const stored = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    expect(stored.NODE_OPTIONS).toBe("untrusted");
  });

  it.each(['{"POSTGRES_PASSWORD":', '{"POSTGRES_PASSWORD":42}'])(
    "preserves invalid persisted secrets and fails startup",
    (contents) => {
      const target = paths();
      const path = resolve(target.configDir, "local-service-secrets.json");
      writeFileSync(path, contents);

      expect(() => ensurePackagedLocalServiceSecrets(target, true, {})).toThrow(
        /restore valid secrets/
      );
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
  );
});
