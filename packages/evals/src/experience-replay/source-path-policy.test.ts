import { describe, expect, it } from "vitest";
import {
  assertSourcePathPolicyBinding,
  captureAuditSpanMatches,
  isReviewedPublicTestPath,
  parseSourcePathPolicy,
  sourcePathPolicySha256
} from "./source-path-policy.js";
import { parseOracleQualificationManifest } from "./oracle-qualification-manifest.js";
import { sha256 } from "./core/hash.js";

const reviewedPolicy = () => ({
  schemaVersion: "koed-source-path-policy-v1" as const,
  taskDigest: `sha256:${"a".repeat(64)}`,
  agentImage: `registry.example/agent@sha256:${"b".repeat(64)}`,
  verifierImage: `registry.example/verifier@sha256:${"c".repeat(64)}`,
  publicAgentRoot: "/app",
  publicTestRoots: ["/app/tests"],
  review: "public-agent-image-paths-no-verifier-mounts-or-symlinks" as const
});

describe("reviewed source path policy", () => {
  const reviewedSpan = (value: string) => ({
    jsonPointer: "/steps/0/message",
    stringSha256: sha256(value),
    lexemeStart: 3,
    pathLexeme: "tests/example.cc",
    canonicalPublicPath: "/app/tests/example.cc"
  });

  it.each([":214", ":214:9", ":214: error", ":214\\nframe", ":214:9\\nframe"])(
    "matches exact public paths with numeric diagnostic location %s",
    (suffix) => {
      const value = `at tests/example.cc${suffix}`;
      expect(captureAuditSpanMatches(value, reviewedSpan(value))).toBe(true);
    }
  );

  it.each([
    ":line",
    ":214extra",
    ":214/hidden",
    ":214:9/hidden",
    ":214:9:10",
    ":214:../private_tests",
    ":214\\u002fprivate_tests",
    ":214:private_tests",
    "/other.cc:214"
  ])("rejects incomplete or nonnumeric location boundary %s", (suffix) => {
    const value = `at tests/example.cc${suffix}`;
    expect(captureAuditSpanMatches(value, reviewedSpan(value))).toBe(false);
  });

  it("retains exact string, offset and path identity for diagnostic spans", () => {
    const value = "at tests/example.cc:214:9";
    const entry = reviewedSpan(value);
    expect(captureAuditSpanMatches(value + " ", entry)).toBe(false);
    expect(captureAuditSpanMatches(value, { ...entry, lexemeStart: 4 })).toBe(
      false
    );
    expect(
      captureAuditSpanMatches(value, { ...entry, pathLexeme: "tests/example" })
    ).toBe(false);
  });

  it("requires unique nonoverlapping public path spans and exact immutable audit bindings", () => {
    const base = reviewedPolicy();
    const entry = {
      jsonPointer: "/steps/0/message",
      stringSha256: "e".repeat(64),
      lexemeStart: 5,
      pathLexeme: "/app/tests",
      canonicalPublicPath: "/app/tests"
    };
    const captureAudit = {
      schemaVersion: "koed-source-capture-audit-v1" as const,
      reviewNonce: "f".repeat(32),
      captureSha256: "a".repeat(64),
      taskDigest: base.taskDigest,
      agentImage: base.agentImage,
      verifierImage: base.verifierImage,
      review:
        "operator-reviewed-exact-capture-public-paths-cwd-image-no-verifier-mounts-or-symlinks" as const,
      entries: [entry]
    };
    const parsed = parseSourcePathPolicy({ ...base, captureAudit });
    expect(parsed.captureAudit).toEqual(captureAudit);
    expect(Object.isFrozen(parsed.captureAudit)).toBe(true);
    expect(Object.isFrozen(parsed.captureAudit!.entries)).toBe(true);
    expect(Object.isFrozen(parsed.captureAudit!.entries[0])).toBe(true);
    expect(() => {
      parsed.captureAudit!.entries[0]!.lexemeStart++;
    }).toThrow();
    for (const update of [
      { canonicalPublicPath: "/outside/tests" },
      { canonicalPublicPath: "/app/tests/other" },
      { pathLexeme: "/app/tests/../tests" },
      { pathLexeme: "tests/private_tests/file.py" },
      { pathLexeme: "tests/private_tests/file.py:214" },
      { pathLexeme: "tests/.env:214" },
      { pathLexeme: "tests/.env" },
      { pathLexeme: "tests\\file.py" },
      { pathLexeme: "tests/\\u0066ile.py" },
      { jsonPointer: "/extra/message" }
    ])
      expect(() =>
        parseSourcePathPolicy({
          ...base,
          captureAudit: { ...captureAudit, entries: [{ ...entry, ...update }] }
        })
      ).toThrow();
    expect(() =>
      parseSourcePathPolicy({
        ...base,
        captureAudit: {
          ...captureAudit,
          entries: [entry, { ...entry, lexemeStart: 6 }]
        }
      })
    ).toThrow();
    expect(() =>
      parseSourcePathPolicy({
        ...base,
        captureAudit: { ...captureAudit, entries: [entry, entry] }
      })
    ).toThrow();
  });

  it("binds reviewed public roots to immutable task and image identities", () => {
    const policy = parseSourcePathPolicy(reviewedPolicy());
    expect(
      isReviewedPublicTestPath("/app/tests/regression_test.cc", policy)
    ).toBe(true);
    expect(Object.isFrozen(policy.publicTestRoots)).toBe(true);
    expect(sourcePathPolicySha256(policy)).toMatch(/^[a-f0-9]{64}$/);
    expect(
      sourcePathPolicySha256({
        ...policy,
        verifierImage: `registry.example/verifier@sha256:${"d".repeat(64)}`
      })
    ).not.toBe(sourcePathPolicySha256(policy));
    expect(() => assertSourcePathPolicyBinding(policy, policy)).not.toThrow();
    for (const field of [
      "taskDigest",
      "agentImage",
      "verifierImage"
    ] as const) {
      expect(() =>
        assertSourcePathPolicyBinding(policy, { ...policy, [field]: "wrong" })
      ).toThrow(/binding/);
    }
  });
  it.each([
    "/",
    "/logs",
    "/tests",
    "/app/../tests",
    "/app/tests/..",
    "/app/private_tests",
    "/app/solution/tests",
    "/app/tests",
    "./tests"
  ])("rejects invalid or sensitive agent root %s", (publicAgentRoot) => {
    expect(() =>
      parseSourcePathPolicy({ ...reviewedPolicy(), publicAgentRoot })
    ).toThrow();
  });
  it.each([
    "/tests",
    "/app/tests/../tests",
    "/app/hidden-tests/tests",
    "/app/solution/tests",
    "/application/tests"
  ])("rejects unreviewable public test root %s", (root) => {
    expect(() =>
      parseSourcePathPolicy({ ...reviewedPolicy(), publicTestRoots: [root] })
    ).toThrow();
  });
  it("binds the explicit qualification input into the manifest identity", () => {
    const base = {
      schema_version: "koed-oracle-qualification-manifest-v1",
      tasks: [
        {
          task_digest: reviewedPolicy().taskDigest,
          oracle_brief: "Repair public implementation",
          maximum_attempts: 1
        }
      ]
    };
    const legacy = parseOracleQualificationManifest(base);
    const reviewed = parseOracleQualificationManifest({
      ...base,
      tasks: [{ ...base.tasks[0], public_test_path_policy: reviewedPolicy() }]
    });
    expect(reviewed.tasks[0]?.sourcePathPolicy).toEqual(reviewedPolicy());
    expect(reviewed.manifestSha256).not.toBe(legacy.manifestSha256);
    expect(() =>
      parseOracleQualificationManifest({
        ...base,
        tasks: [
          {
            ...base.tasks[0],
            public_test_path_policy: {
              ...reviewedPolicy(),
              taskDigest: `sha256:${"d".repeat(64)}`
            }
          }
        ]
      })
    ).toThrow(/task mismatch/);
  });
});
