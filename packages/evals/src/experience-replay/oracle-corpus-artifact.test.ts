import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  materializeSanitizedAtifTrajectory,
  type AtifSanitizationManifest,
  type SanitizedAtifTrajectory
} from "./atif/index.js";
import { canonicalJson } from "./core/hash.js";
import {
  sourcePathPolicySha256,
  sourceCaptureAuditSha256,
  type SourcePathPolicy
} from "./source-path-policy.js";
import {
  loadOracleCorpusArtifact,
  persistOracleCorpusArtifact,
  type OracleCorpusArtifactEntry,
  type OracleCorpusArtifactIdentity
} from "./oracle-corpus-artifact.js";
import {
  buildOracleCorpus,
  type SuccessfulOracleSource
} from "./oracle-corpus.js";

const temporaryRoots: string[] = [];
const sha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");
const digest = (value: string): string => `sha256:${sha256(value)}`;
const brief = "Sanitized verifier oracle: preserve the exact parser boundary.";

const identity: OracleCorpusArtifactIdentity = {
  model: "gpt-test",
  reasoningEffort: "high",
  task: { name: "parser-task", digest: digest("task") },
  codex: { version: "1.2.3" },
  taskImage: {
    taskName: "parser-task",
    taskDigest: digest("task"),
    immutableReference: `registry.example/parser@${digest("image")}`,
    imageId: digest("image"),
    contentDigest: digest("image"),
    resolvedBaseImageDigests: [digest("base-image")],
    dockerfileSha256: digest("dockerfile"),
    dockerVersion: "Docker test",
    buildkitVersion: "BuildKit test",
    provenanceSha256: digest("provenance"),
    attestationHash: sha256("image-attestation")
  },
  sanitizer: { name: "atif-sanitizer", version: "1.0.0" }
};

const source = (
  agent: SanitizedAtifTrajectory["agent"] = { name: "codex", version: "1.2.3" }
): SuccessfulOracleSource => {
  const trajectory: SanitizedAtifTrajectory = {
    schema_version: "ATIF-v1.7",
    agent,
    steps: [
      { step_id: 1, source: "system", message: brief },
      { step_id: 2, source: "user", message: "Fix the parser." },
      { step_id: 3, source: "agent", message: "Applied the boundary fix." }
    ]
  };
  const manifest: AtifSanitizationManifest = {
    inputSha256: sha256("raw-private-source"),
    outputSha256: null,
    schemaVersion: "ATIF-v1.7",
    allowedFieldCounts: {},
    removedFieldCounts: {},
    redactionCounts: {},
    limitUsage: {
      rawBytes: 100,
      nestingDepth: 4,
      steps: 3,
      nestedValues: 12,
      largestStringBytes: 64,
      allowedTextBytes: 100,
      allowedTextTokens: 20
    },
    cutoffAttested: true,
    rejectionReason: null
  };
  return {
    taskDigest: identity.task.digest,
    sourceAttemptId: "source-1",
    passed: true,
    reward: 1,
    expectedSuccessValue: 1,
    failureCategory: null,
    sanitization: materializeSanitizedAtifTrajectory(trajectory, {
      taskDigest: identity.task.digest,
      sourceAttemptId: "source-1",
      sourceManifest: manifest
    })
  };
};

const corpusInput = () => {
  const successfulSource = source();
  return {
    identity,
    oracleBrief: brief,
    source: successfulSource,
    corpus: buildOracleCorpus({
      oracleBrief: brief,
      oracleBriefSha256: sha256(brief),
      source: successfulSource
    })
  };
};

const location = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "koed-oracle-corpus-test-"));
  temporaryRoots.push(root);
  const repositoryRoot = path.join(root, "repository");
  await mkdir(repositoryRoot, { mode: 0o700 });
  return {
    corpusDirectory: path.join(root, "private-corpus", "parser-task"),
    repositoryRoot
  };
};

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      rm(root, {
        recursive: true,
        force: true
      })
    )
  );
});

describe("private oracle corpus artifact", () => {
  it("round-trips capture-audited projected text and rejects missing or substituted audit provenance", async () => {
    const successfulSource = source();
    const message = "Checked ./tests/regression.py";
    successfulSource.sanitization.trajectory.steps[2]!.message = message;
    const policy: SourcePathPolicy = {
      schemaVersion: "koed-source-path-policy-v1",
      taskDigest: identity.task.digest,
      agentImage: identity.taskImage.immutableReference,
      verifierImage: `registry.example/verifier@${digest("verifier")}`,
      publicAgentRoot: "/app",
      publicTestRoots: ["/app/tests"],
      review: "public-agent-image-paths-no-verifier-mounts-or-symlinks",
      captureAudit: {
        schemaVersion: "koed-source-capture-audit-v1",
        reviewNonce: "e".repeat(32),
        captureSha256: successfulSource.sanitization.manifest.inputSha256,
        taskDigest: identity.task.digest,
        agentImage: identity.taskImage.immutableReference,
        verifierImage: `registry.example/verifier@${digest("verifier")}`,
        review:
          "operator-reviewed-exact-capture-public-paths-cwd-image-no-verifier-mounts-or-symlinks",
        entries: [
          {
            jsonPointer: "/steps/2/message",
            stringSha256: sha256(message),
            lexemeStart: message.indexOf("./tests"),
            pathLexeme: "./tests/regression.py",
            canonicalPublicPath: "/app/tests/regression.py"
          }
        ]
      }
    };
    successfulSource.sanitization = materializeSanitizedAtifTrajectory(
      successfulSource.sanitization.trajectory,
      {
        taskDigest: identity.task.digest,
        sourceAttemptId: "source-1",
        sourceManifest: {
          ...successfulSource.sanitization.manifest,
          sourcePathPolicy: policy,
          sourcePathPolicySha256: sourcePathPolicySha256(policy),
          sourceCaptureAuditSha256: sourceCaptureAuditSha256(
            policy.captureAudit!
          )
        }
      }
    );
    const input = {
      identity: { ...identity, sourcePathPolicy: policy },
      oracleBrief: brief,
      source: successfulSource,
      corpus: buildOracleCorpus({
        oracleBrief: brief,
        oracleBriefSha256: sha256(brief),
        source: successfulSource
      })
    };
    const target = await location();
    const written = await persistOracleCorpusArtifact(target, input);
    expect(await loadOracleCorpusArtifact(target, input.identity)).toEqual(
      written
    );
    for (const auditSha of [undefined, "0".repeat(64)]) {
      const invalid = structuredClone(input);
      if (auditSha === undefined)
        delete invalid.source.sanitization.manifest.sourceCaptureAuditSha256;
      else
        invalid.source.sanitization.manifest.sourceCaptureAuditSha256 =
          auditSha;
      await expect(
        persistOracleCorpusArtifact(await location(), invalid)
      ).rejects.toThrow(/source path policy mismatch/);
    }
  });

  it("round-trips public test work with its bound policy and rejects policy substitution", async () => {
    const policy: SourcePathPolicy = {
      schemaVersion: "koed-source-path-policy-v1",
      taskDigest: identity.task.digest,
      agentImage: identity.taskImage.immutableReference,
      verifierImage: `registry.example/verifier@${digest("verifier")}`,
      publicAgentRoot: "/app",
      publicTestRoots: ["/app/tests"],
      review: "public-agent-image-paths-no-verifier-mounts-or-symlinks"
    };
    const successfulSource = source();
    successfulSource.sanitization.trajectory.steps[2]!.message =
      "Added /app/tests/regression_test.cc";
    successfulSource.sanitization = materializeSanitizedAtifTrajectory(
      successfulSource.sanitization.trajectory,
      {
        taskDigest: identity.task.digest,
        sourceAttemptId: successfulSource.sourceAttemptId,
        sourceManifest: {
          ...successfulSource.sanitization.manifest,
          sourcePathPolicy: policy,
          sourcePathPolicySha256: sourcePathPolicySha256(policy)
        }
      }
    );
    const input = {
      identity: { ...identity, sourcePathPolicy: policy },
      oracleBrief: brief,
      source: successfulSource,
      corpus: buildOracleCorpus({
        oracleBrief: brief,
        oracleBriefSha256: sha256(brief),
        source: successfulSource
      })
    };
    const target = await location();
    const written = await persistOracleCorpusArtifact(target, input);
    expect(await loadOracleCorpusArtifact(target, input.identity)).toEqual(
      written
    );
    await expect(
      loadOracleCorpusArtifact(target, {
        ...input.identity,
        sourcePathPolicy: {
          ...policy,
          verifierImage: `registry.example/other@${digest("other")}`
        }
      })
    ).rejects.toThrow(/identity mismatch/);
    await expect(
      persistOracleCorpusArtifact(await location(), { ...input, identity })
    ).rejects.toThrow(/source path policy mismatch/);
    await expect(
      persistOracleCorpusArtifact(await location(), {
        ...input,
        identity: {
          ...input.identity,
          sourcePathPolicy: {
            ...policy,
            agentImage: `registry.example/other@${digest("other")}`
          }
        }
      })
    ).rejects.toThrow(/source path policy mismatch/);
    const trajectory = structuredClone(
      successfulSource.sanitization.trajectory
    );
    trajectory.steps[2]!.message = "Read /tests/hidden.py";
    expect(() =>
      materializeSanitizedAtifTrajectory(trajectory, {
        taskDigest: identity.task.digest,
        sourceAttemptId: successfulSource.sourceAttemptId,
        sourceManifest: successfulSource.sanitization.manifest
      })
    ).toThrow(/Prohibited path/);
  });
  it("round-trips a Claude source with explicit binary identity", async () => {
    const target = await location();
    const claudeIdentity: OracleCorpusArtifactIdentity = {
      model: "claude-test",
      reasoningEffort: identity.reasoningEffort,
      task: identity.task,
      taskImage: identity.taskImage,
      sanitizer: identity.sanitizer,
      sourceAgent: {
        name: "claude-code",
        version: "2.0.1",
        binarySha256: sha256("claude-binary")
      }
    };
    const successfulSource = source({ name: "claude-code", version: "2.0.1" });
    const written = await persistOracleCorpusArtifact(target, {
      identity: claudeIdentity,
      oracleBrief: brief,
      source: successfulSource,
      corpus: buildOracleCorpus({
        oracleBrief: brief,
        oracleBriefSha256: sha256(brief),
        source: successfulSource
      })
    });
    expect(await loadOracleCorpusArtifact(target, claudeIdentity)).toEqual(
      written
    );
    expect(written.source.sanitization.trajectory.agent).toEqual({
      name: "claude-code",
      version: "2.0.1"
    });
    await expect(
      persistOracleCorpusArtifact(await location(), {
        ...corpusInput(),
        identity: claudeIdentity
      })
    ).rejects.toThrow("source agent identity mismatch");
  });

  it("atomically persists and loads one fully attested sanitized corpus", async () => {
    const target = await location();
    const written = await persistOracleCorpusArtifact(target, corpusInput());
    const loaded = await loadOracleCorpusArtifact(target, identity);

    expect(loaded).toEqual(written);
    expect(loaded.classification).toBe("private-benchmark-corpus");
    expect(loaded.attestationSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect((await lstat(target.corpusDirectory)).mode & 0o777).toBe(0o700);
    expect(
      (
        await lstat(
          path.join(target.corpusDirectory, "oracle-corpus-artifact.json")
        )
      ).mode & 0o777
    ).toBe(0o600);
    expect(
      (
        await readFile(
          path.join(target.corpusDirectory, "oracle-corpus-artifact.json"),
          "utf8"
        )
      ).includes(brief)
    ).toBe(true);
  });

  it("is immutable and refuses to replace the private corpus", async () => {
    const target = await location();
    await persistOracleCorpusArtifact(target, corpusInput());
    await expect(
      persistOracleCorpusArtifact(target, corpusInput())
    ).rejects.toMatchObject({
      code: "EEXIST"
    });
  });

  it("rejects relative, in-repository, and symlinked directories", async () => {
    await expect(
      persistOracleCorpusArtifact(
        { corpusDirectory: "relative-corpus", repositoryRoot: process.cwd() },
        corpusInput()
      )
    ).rejects.toThrow("must be absolute");
    await expect(
      persistOracleCorpusArtifact(
        {
          corpusDirectory: path.join(process.cwd(), ".private-oracle-corpus"),
          repositoryRoot: process.cwd()
        },
        corpusInput()
      )
    ).rejects.toThrow("outside the repository");

    const target = await location();
    const realDirectory = `${target.corpusDirectory}-real`;
    await persistOracleCorpusArtifact(
      { ...target, corpusDirectory: realDirectory },
      corpusInput()
    );
    await symlink(realDirectory, target.corpusDirectory, "dir");
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow(
      "symlink"
    );
  });

  it("fails closed on permissions, leaf symlinks, and identity mismatch", async () => {
    const target = await location();
    await persistOracleCorpusArtifact(target, corpusInput());
    const artifactPath = path.join(
      target.corpusDirectory,
      "oracle-corpus-artifact.json"
    );
    await chmod(artifactPath, 0o644);
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow(
      "0600"
    );
    await chmod(artifactPath, 0o600);
    await expect(
      loadOracleCorpusArtifact(target, {
        ...identity,
        model: "different-model"
      })
    ).rejects.toThrow("identity mismatch");

    const copy = path.join(path.dirname(target.corpusDirectory), "copy.json");
    await writeFile(copy, await readFile(artifactPath), { mode: 0o600 });
    await unlink(artifactPath);
    await symlink(copy, artifactPath);
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow();
  });

  it("rejects corruption, unknown fields, and re-attested provenance tampering", async () => {
    const target = await location();
    await persistOracleCorpusArtifact(target, corpusInput());
    const artifactPath = path.join(
      target.corpusDirectory,
      "oracle-corpus-artifact.json"
    );

    await writeFile(artifactPath, "{bad json");
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow(
      "corrupt"
    );

    await rm(target.corpusDirectory, { recursive: true });
    await persistOracleCorpusArtifact(target, corpusInput());
    const unknown = JSON.parse(await readFile(artifactPath, "utf8")) as Record<
      string,
      unknown
    >;
    unknown.unexpected = true;
    const { attestationSha256: ignored, ...unknownBody } = unknown;
    void ignored;
    unknown.attestationSha256 = sha256(canonicalJson(unknownBody));
    await writeFile(artifactPath, canonicalJson(unknown));
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow();

    await rm(target.corpusDirectory, { recursive: true });
    await persistOracleCorpusArtifact(target, corpusInput());
    const tampered = JSON.parse(
      await readFile(artifactPath, "utf8")
    ) as OracleCorpusArtifactEntry;
    tampered.corpus.fullExperience.sha256 = sha256("forged-artifact");
    tampered.corpus.provenance.artifacts["full-experience"] =
      tampered.corpus.fullExperience.sha256;
    const { attestationSha256: oldAttestation, ...tamperedBody } = tampered;
    void oldAttestation;
    tampered.attestationSha256 = sha256(canonicalJson(tamperedBody));
    await writeFile(artifactPath, canonicalJson(tampered));
    await expect(loadOracleCorpusArtifact(target, identity)).rejects.toThrow(
      "artifact provenance mismatch"
    );
  });
});
