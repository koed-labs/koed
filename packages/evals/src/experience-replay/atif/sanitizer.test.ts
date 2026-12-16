import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { CODEX_CA_BUNDLE } from "../codex-ca-bundle.js";
import {
  sourcePathPolicyForReplay,
  type SourcePathPolicy
} from "../source-path-policy.js";
import {
  buildOracleCorpus,
  buildOracleDistractor,
  combineOracleMemory
} from "../oracle-corpus.js";
import {
  AtifSanitizationError,
  materializeSanitizedAtifTrajectory,
  sanitizeAtifTrajectory,
  type AtifSanitizationOptions,
  type HarborFreezeManifest
} from "./sanitizer.js";

const options = (
  raw: string,
  steps: number,
  overrides: Partial<AtifSanitizationOptions> = {}
) => ({
  taskDigest: "sha256:task",
  sourceAttemptId: "source-1",
  countEmbeddingTokens: (text: string) =>
    text.length === 0 ? 0 : text.split(/\s+/).length,
  freezeManifest: {
    schema_version: "koed-harbor-freeze-v1" as const,
    adapter: {
      name: "harbor-codex" as const,
      version: "0.21.0",
      commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
      raw_reasoning_capture_disabled: true as const
    },
    source_attempt: {
      trial_id: "trial-1",
      task_name: "terminal-bench/cad-model"
    },
    lifecycle: [
      {
        ordinal: 1,
        event: "agent_started" as const,
        timestamp: "2026-08-12T00:00:00Z"
      },
      {
        ordinal: 2,
        event: "agent_ended" as const,
        timestamp: "2026-08-12T00:01:00Z"
      },
      {
        ordinal: 3,
        event: "trajectory_materialized" as const,
        timestamp: "2026-08-12T00:01:01Z"
      },
      {
        ordinal: 4,
        event: "verification_started" as const,
        timestamp: "2026-08-12T00:01:01Z"
      }
    ],
    cutoff: {
      agent_last_native_event_ordinal: steps,
      step_identities: Array.from({ length: steps }, (_, index) => ({
        step_id: index + 1,
        identity_sha256: `sha256:${createHash("sha256")
          .update(`${index + 1}:${index + 1}`)
          .digest("hex")}`,
        last_native_event_ordinal: index + 1
      }))
    },
    frozen_artifact: {
      relative_path: "artifacts/trajectory.json",
      sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
      size_bytes: Buffer.byteLength(raw),
      file_identity: { device: 1, inode: 2 }
    }
  },
  ...overrides
});

const trajectory = () => ({
  schema_version: "ATIF-v1.7",
  session_id: "session-1",
  agent: {
    name: "codex",
    version: "1.2.3",
    model_name: "removed-model",
    extra: { cwd: "/workspace" }
  },
  notes: "removed notes",
  final_metrics: { total_steps: 3 },
  extra: { verifier_metadata: "removed" },
  steps: [
    {
      step_id: 1,
      timestamp: "2026-08-12T00:00:00Z",
      source: "user",
      message: "Fix the task."
    },
    {
      step_id: 2,
      timestamp: "2026-08-12T00:00:01Z",
      source: "agent",
      message: "I will inspect it.",
      reasoning_content: "Inspect first.",
      model_name: "removed-model",
      metrics: { prompt_tokens: 10 },
      extra: { api_call_id: "api_call_1" },
      tool_calls: [
        {
          tool_call_id: "call-1",
          function_name: "shell",
          arguments: { command: "pwd", api_key: "sk-abcdefghijk" } as Record<
            string,
            unknown
          >,
          extra: { status: "completed" } as Record<string, unknown>
        }
      ],
      observation: {
        results: [
          {
            source_call_id: "call-1",
            content: "/workspace",
            extra: { duration: 1 }
          }
        ]
      }
    },
    {
      step_id: 3,
      source: "agent",
      message: "Done."
    }
  ]
});

const sanitize = (
  value: unknown,
  overrides: Partial<AtifSanitizationOptions> = {}
) => {
  const raw = JSON.stringify(value);
  const stepCount = Array.isArray((value as { steps?: unknown }).steps)
    ? (value as { steps: unknown[] }).steps.length
    : 0;
  return sanitizeAtifTrajectory(raw, options(raw, stepCount, overrides));
};

const rejection = (
  value: unknown,
  overrides: Partial<AtifSanitizationOptions> = {}
): AtifSanitizationError => {
  try {
    sanitize(value, overrides);
  } catch (error) {
    expect(error).toBeInstanceOf(AtifSanitizationError);
    return error as AtifSanitizationError;
  }
  throw new Error("expected sanitization to reject");
};

const hash = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const auditedCapture = (
  message = "mkdir /app/tests\\ncat ./tests/regression.py"
) => {
  const value = trajectory();
  value.steps[0]!.source = "system";
  value.steps[2]!.message = message;
  const raw = JSON.stringify(value);
  const policy: SourcePathPolicy = {
    schemaVersion: "koed-source-path-policy-v1",
    taskDigest: `sha256:${"a".repeat(64)}`,
    agentImage: `registry.example/agent@sha256:${"b".repeat(64)}`,
    verifierImage: `registry.example/verifier@sha256:${"c".repeat(64)}`,
    publicAgentRoot: "/app",
    publicTestRoots: ["/app/tests"],
    review: "public-agent-image-paths-no-verifier-mounts-or-symlinks"
  };
  policy.captureAudit = {
    schemaVersion: "koed-source-capture-audit-v1",
    reviewNonce: "d".repeat(32),
    captureSha256: hash(raw),
    taskDigest: policy.taskDigest,
    agentImage: policy.agentImage,
    verifierImage: policy.verifierImage,
    review:
      "operator-reviewed-exact-capture-public-paths-cwd-image-no-verifier-mounts-or-symlinks",
    entries: ["/app/tests", "./tests/regression.py"].map((pathLexeme) => ({
      jsonPointer: "/steps/2/message",
      stringSha256: hash(message),
      lexemeStart: message.indexOf(pathLexeme),
      pathLexeme,
      canonicalPublicPath: pathLexeme.startsWith("/")
        ? pathLexeme
        : "/app/tests/regression.py"
    }))
  };
  return {
    value,
    raw,
    policy,
    opts: options(raw, value.steps.length, {
      taskDigest: policy.taskDigest,
      sourcePathPolicy: policy
    })
  };
};

describe("strict ATIF-v1.7 sanitization", () => {
  it.each([
    "The verifier must preserve private inputs and hidden tests. ",
    "The crash report describes a verifier failure; do not open private files. "
  ])(
    "retains ordinary prose beside exact reviewed public paths: %s",
    (prose) => {
      const { raw, opts, value } = auditedCapture(
        `${prose}mkdir /app/tests\\ncat ./tests/regression.py:214:9`
      );
      const result = sanitizeAtifTrajectory(raw, opts);
      expect(result.trajectory.steps[2]!.message).toBe(value.steps[2]!.message);
      expect(result.manifest.inputSha256).toBe(hash(raw));
      expect(result.manifest.rejectionReason).toBeNull();
    }
  );

  it("admits a new replay with reviewed absolute public paths without reusing source-capture exceptions", () => {
    const { policy } = auditedCapture();
    const replayPolicy = sourcePathPolicyForReplay(policy)!;
    const replay = trajectory();
    replay.steps[2]!.message = "Updated /app/tests/new_regression.py";
    const result = sanitize(replay, {
      taskDigest: policy.taskDigest,
      sourcePathPolicy: replayPolicy
    });
    expect(result.trajectory.steps[2]!.message).toBe(replay.steps[2]!.message);
    expect(result.manifest.sourcePathPolicy).toMatchObject({
      taskDigest: policy.taskDigest,
      agentImage: policy.agentImage,
      verifierImage: policy.verifierImage,
      publicTestRoots: ["/app/tests"]
    });
    expect(policy.captureAudit!.captureSha256).not.toBe(
      result.manifest.inputSha256
    );
    expect(Object.isFrozen(replayPolicy)).toBe(true);
    expect(Object.isFrozen(replayPolicy.publicTestRoots)).toBe(true);
    for (const message of [
      "Read ./tests/regression.py",
      "Read /app/tests/regression.py\\ncat ./tests/regression.py",
      "Read /logs/verifier/reward.txt",
      "Read /app/tests/../private_tests/case.py"
    ]) {
      replay.steps[2]!.message = message;
      expect(
        rejection(replay, {
          taskDigest: policy.taskDigest,
          sourcePathPolicy: replayPolicy
        }).reason
      ).toBe("PROHIBITED_PATH");
    }
  });

  it("validates nested argument JSON pointers against raw capture before projection", () => {
    const { value, policy } = auditedCapture();
    const message = value.steps[2]!.message;
    value.steps[2]!.message = "Done";
    value.steps[1]!.tool_calls![0]!.arguments = { "a/b~c": [message] };
    const raw = JSON.stringify(value);
    policy.captureAudit!.captureSha256 = hash(raw);
    for (const entry of policy.captureAudit!.entries)
      entry.jsonPointer = "/steps/1/tool_calls/0/arguments/a~1b~0c/0";
    const opts = options(raw, value.steps.length, {
      taskDigest: policy.taskDigest,
      sourcePathPolicy: policy
    });
    expect(
      sanitizeAtifTrajectory(raw, opts).trajectory.steps[1]!.tool_calls![0]!
        .arguments
    ).toEqual({ "a/b~c": [message] });
    value.steps[2]!.message = message;
    const changed = JSON.stringify(value);
    policy.captureAudit!.captureSha256 = hash(changed);
    expect(() =>
      sanitizeAtifTrajectory(
        changed,
        options(changed, value.steps.length, {
          taskDigest: policy.taskDigest,
          sourcePathPolicy: policy
        })
      )
    ).toThrow(/PROHIBITED_PATH/);
  });

  it("retains exact reviewed escaped and relative public path occurrences with bound audit provenance", () => {
    const { value, raw, policy, opts } = auditedCapture();
    const result = sanitizeAtifTrajectory(raw, opts);
    expect(result.trajectory.steps[2]!.message).toBe(value.steps[2]!.message);
    expect(result.manifest.inputSha256).toBe(hash(raw));
    expect(result.manifest.sourceCaptureAuditSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.sourcePathPolicy).toEqual(policy);
    const corpus = buildOracleCorpus({
      oracleBrief: value.steps[0]!.message,
      oracleBriefSha256: hash(value.steps[0]!.message),
      source: {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "source-1",
        passed: true,
        reward: 1,
        expectedSuccessValue: 1,
        failureCategory: null,
        sanitization: result
      }
    });
    expect(corpus.traceOnly.sanitization.trajectory.steps[1]!.message).toBe(
      value.steps[2]!.message
    );
    const combined = combineOracleMemory(
      buildOracleDistractor(policy.taskDigest, "distractor"),
      corpus.fullExperience.sanitization,
      { taskDigest: policy.taskDigest, sourceAttemptId: "combined" }
    );
    expect(combined.trajectory.steps[3]!.message).toBe(value.steps[2]!.message);
    expect(() =>
      materializeSanitizedAtifTrajectory(result.trajectory, {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "projection",
        sourceManifest: result.manifest
      })
    ).not.toThrow();
    expect(() =>
      materializeSanitizedAtifTrajectory(result.trajectory, {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "projection",
        sourceManifest: {
          ...result.manifest,
          sourceCaptureAuditSha256: undefined
        }
      })
    ).toThrow(/provenance/);
    const changed = structuredClone(result.trajectory);
    changed.steps[2]!.message += " changed";
    expect(() =>
      materializeSanitizedAtifTrajectory(changed, {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "projection",
        sourceManifest: result.manifest
      })
    ).toThrow();
    const changedField = structuredClone(result.trajectory);
    changedField.steps[2]!.reasoning_content = changedField.steps[2]!.message;
    changedField.steps[2]!.message = "Changed field";
    expect(() =>
      materializeSanitizedAtifTrajectory(changedField, {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "projection",
        sourceManifest: result.manifest
      })
    ).toThrow();
    expect(() =>
      materializeSanitizedAtifTrajectory(result.trajectory, {
        taskDigest: policy.taskDigest,
        sourceAttemptId: "projection",
        sourceManifest: { ...result.manifest, inputSha256: "0".repeat(64) }
      })
    ).toThrow(/provenance/);
    const unaudited = { ...policy };
    delete unaudited.captureAudit;
    expect(
      rejection(value, {
        taskDigest: policy.taskDigest,
        sourcePathPolicy: unaudited
      }).reason
    ).toBe("PROHIBITED_PATH");
  });

  it.each([
    "capture",
    "pointer",
    "string",
    "offset",
    "lexeme",
    "task",
    "agent",
    "verifier"
  ])("rejects changed audit %s bindings", (mutation) => {
    const { raw, policy, opts } = auditedCapture();
    const audit = policy.captureAudit!;
    const entry = audit.entries[0]!;
    if (mutation === "capture") audit.captureSha256 = "0".repeat(64);
    if (mutation === "pointer") entry.jsonPointer = "/steps/0/message";
    if (mutation === "string") entry.stringSha256 = "0".repeat(64);
    if (mutation === "offset") entry.lexemeStart++;
    if (mutation === "lexeme") entry.pathLexeme += "/other";
    if (mutation === "task") audit.taskDigest = `sha256:${"0".repeat(64)}`;
    if (mutation === "agent")
      audit.agentImage = `example/other@sha256:${"0".repeat(64)}`;
    if (mutation === "verifier")
      audit.verifierImage = `example/other@sha256:${"0".repeat(64)}`;
    expect(() => sanitizeAtifTrajectory(raw, opts)).toThrow(
      AtifSanitizationError
    );
  });

  it.each([
    " /app/tests/private_tests/case.py",
    " /app/solution/answer.py",
    " /logs/verifier/reward.txt",
    " /app/tests/../private/case.py",
    " /app/.codex/auth.json",
    " verifier/case.py",
    " private/case.py",
    " .env",
    " auth.json",
    " ../public/file.py",
    " token=abcdefghijk",
    " \\u002ftests/case.py",
    " C:\\tests\\case.py",
    " tests/unreviewed.py",
    "\\ntests/unreviewed.py"
  ])(
    "cannot use public approval to mask additional unsafe text %s",
    (suffix) => {
      const { raw, opts } = auditedCapture(
        `mkdir /app/tests\\ncat ./tests/regression.py${suffix}`
      );
      expect(() => sanitizeAtifTrajectory(raw, opts)).toThrow(
        AtifSanitizationError
      );
    }
  );

  it.each(["prefix", "suffix", "escaped-prefix"])(
    "rejects partial path approval at %s boundary",
    (kind) => {
      const message =
        kind === "prefix"
          ? "mkdir /other/app/tests\\ncat ./tests/regression.py"
          : kind === "suffix"
            ? "mkdir /app/tests/other\\ncat ./tests/regression.py"
            : "mkdir \\u002f/app/tests\\ncat ./tests/regression.py";
      const { raw, opts } = auditedCapture(message);
      expect(() => sanitizeAtifTrajectory(raw, opts)).toThrow(
        AtifSanitizationError
      );
    }
  );

  it("accepts bound current task-only guidance and rejects contradictory installed identity", () => {
    const value = trajectory();
    Reflect.deleteProperty(value.steps[1]!, "reasoning_content");
    const raw = JSON.stringify(value);
    const manifest = options(raw, value.steps.length).freezeManifest;
    const adaptation = {
      policy: "koed-memory-eval-task-instruction-v3" as const,
      original_sha256: `sha256:${"a".repeat(64)}`,
      adapted_sha256: `sha256:${"b".repeat(64)}`,
      task_agent_guidance_sha256: null,
      injected_agent_guidance_sha256: null,
      agent_guidance_sha256: null,
      guidance_policy: "task-only-v1" as const
    };
    const complete = {
      ...manifest,
      adapter: { ...manifest.adapter, codex_ca_bundle: CODEX_CA_BUNDLE },
      task_instruction_adaptation: adaptation
    };
    expect(() => sanitize(value, { freezeManifest: complete })).not.toThrow();
    expect(
      rejection(value, {
        freezeManifest: {
          ...complete,
          adapter: {
            ...complete.adapter,
            codex_ca_bundle: { ...CODEX_CA_BUNDLE, pem_sha256: "wrong" }
          }
        } as unknown as HarborFreezeManifest
      }).reason
    ).toBe("INVALID_CODEX_CA_ATTESTATION");
    expect(() =>
      sanitize(value, {
        freezeManifest: { ...manifest, task_instruction_adaptation: adaptation }
      })
    ).not.toThrow();
    expect(
      rejection(value, {
        freezeManifest: {
          ...manifest,
          task_instruction_adaptation: {
            ...adaptation,
            agent_guidance_sha256: `sha256:${"c".repeat(64)}`
          }
        }
      }).reason
    ).toBe("INVALID_FREEZE_MANIFEST");
  });
  it.each([
    "codex-developer-instructions",
    "claude-append-system-prompt"
  ] as const)(
    "accepts fully attested v4 native transport %s and rejects malformed or unsupported attestations",
    (channel) => {
      const claude =
        channel === "claude-append-system-prompt" ? claudeFixture() : null;
      const value = claude?.value ?? trajectory();
      const raw = JSON.stringify(value);
      const manifest =
        claude?.freezeManifest ??
        options(raw, value.steps.length).freezeManifest;
      const adaptation = {
        policy: "koed-memory-eval-task-instruction-v4" as const,
        original_sha256: `sha256:${"a".repeat(64)}`,
        adapted_sha256: `sha256:${"b".repeat(64)}`,
        task_agent_guidance_sha256: null,
        injected_agent_guidance_sha256: `sha256:${"c".repeat(64)}`,
        agent_guidance_sha256: null,
        guidance_policy: "koed-native-instructions-v1" as const,
        native_instruction_channel: channel,
        native_instruction_sha256: `sha256:${"d".repeat(64)}`,
        native_instruction_delivery: "observed" as const
      };
      const complete = { ...manifest, task_instruction_adaptation: adaptation };
      expect(() => sanitize(value, { freezeManifest: complete })).not.toThrow();
      expect(() =>
        sanitize(value, {
          freezeManifest: {
            ...manifest,
            task_instruction_adaptation: {
              ...adaptation,
              guidance_policy: "task-only-v1",
              injected_agent_guidance_sha256: null
            }
          }
        })
      ).not.toThrow();
      for (const update of [
        { native_instruction_delivery: "requested" },
        { native_instruction_sha256: null },
        { native_instruction_channel: "unknown" },
        { injected_agent_guidance_sha256: null },
        { original_sha256: "wrong" },
        { policy: "koed-memory-eval-task-instruction-v5" },
        { policy: "koed-memory-eval-task-instruction-v2" }
      ]) {
        expect(
          rejection(value, {
            freezeManifest: {
              ...manifest,
              task_instruction_adaptation: { ...adaptation, ...update }
            } as unknown as HarborFreezeManifest
          }).reason
        ).toBe("INVALID_FREEZE_MANIFEST");
      }
    }
  );
  const claudeFixture = () => {
    const original = trajectory();
    const value = {
      ...original,
      agent: { ...original.agent, name: "claude-code", version: "2.1.304" },
      steps: original.steps.map((step) => {
        const copy: Record<string, unknown> = { ...step };
        delete copy.reasoning_content;
        return copy;
      })
    };
    const raw = JSON.stringify(value);
    const freezeManifest: HarborFreezeManifest = {
      ...options(raw, value.steps.length).freezeManifest,
      adapter: {
        name: "harbor-claude",
        version: "0.21.0",
        commit: "64afbbcb62165950301e1a6407c729aa26d844ff",
        raw_reasoning_capture_disabled: false,
        reasoning_retention: "scrubbed-before-artifact-publication",
        scrubber_version: "koed-claude-atif-v1",
        native_logs: "private-ephemeral-discarded",
        agent_identity: {
          version: "2.1.304",
          binary_sha256: `sha256:${"a".repeat(64)}`
        }
      }
    };
    return { value, freezeManifest };
  };

  it("preserves the verified Claude agent identity and tool evidence after native scrubbing", () => {
    const { value, freezeManifest } = claudeFixture();
    const result = sanitize(value, { freezeManifest });
    expect(result.trajectory.agent).toEqual({
      name: "claude-code",
      version: "2.1.304"
    });
    expect(result.trajectory.steps[1]?.observation?.results[0]?.content).toBe(
      "/workspace"
    );
    expect(result.manifest.cutoffAttested).toBe(true);
  });

  it("rejects claimed scrubbed Claude artifacts that still contain reasoning", () => {
    const { value, freezeManifest } = claudeFixture();
    value.steps[1]!.reasoning_content = "private native reasoning";
    const raw = JSON.stringify(value);
    freezeManifest.frozen_artifact.sha256 = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
    freezeManifest.frozen_artifact.size_bytes = Buffer.byteLength(raw);
    expect(rejection(value, { freezeManifest }).reason).toBe(
      "UNSCRUBBED_CLAUDE_REASONING"
    );
  });

  it("requires strict Claude retention, version and binary attestation", () => {
    const { value, freezeManifest } = claudeFixture();
    if (freezeManifest.adapter.name !== "harbor-claude")
      throw new Error("Expected Claude fixture");
    freezeManifest.adapter.agent_identity.version = "2.1.303";
    expect(rejection(value, { freezeManifest }).reason).toBe(
      "INVALID_CLAUDE_AGENT_IDENTITY"
    );
    freezeManifest.adapter.agent_identity.version = "2.1.304";
    freezeManifest.adapter.agent_identity.binary_sha256 = "not-a-digest";
    expect(rejection(value, { freezeManifest }).reason).toBe(
      "INVALID_CLAUDE_AGENT_IDENTITY"
    );
    freezeManifest.adapter.agent_identity.binary_sha256 = `sha256:${"a".repeat(64)}`;
    const untrusted = structuredClone(freezeManifest) as unknown as {
      adapter: Record<string, unknown>;
    };
    delete untrusted.adapter.scrubber_version;
    expect(
      rejection(value, {
        freezeManifest: untrusted as unknown as HarborFreezeManifest
      }).reason
    ).toBe("INVALID_CLAUDE_RETENTION_ATTESTATION");
  });

  it("rejects a Codex freeze manifest presented for a Claude trajectory", () => {
    const { value } = claudeFixture();
    expect(rejection(value).reason).toBe("FREEZE_AGENT_MISMATCH");
  });
  it("allowlists structure, redacts whole typed credentials, and records a manifest", () => {
    const result = sanitize(trajectory());

    expect(result.trajectory).not.toHaveProperty("notes");
    expect(result.trajectory.agent).toEqual({
      name: "codex",
      version: "1.2.3"
    });
    expect(result.trajectory.steps[1]?.tool_calls?.[0]?.arguments).toEqual({
      command: "pwd",
      api_key: "[REDACTED_API_KEY_1]"
    });
    expect(result.manifest).toMatchObject({
      schemaVersion: "ATIF-v1.7",
      cutoffAttested: true,
      rejectionReason: null,
      redactionCounts: { API_KEY: 1 }
    });
    expect(result.manifest.removedFieldCounts).toMatchObject({
      "root.notes": 1,
      "root.final_metrics": 1,
      "root.extra": 1,
      "agent.model_name": 1,
      "step.metrics": 1,
      "tool_call.extra": 1,
      "result.extra": 1
    });
    expect(result.manifest.outputSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("maps a multi-item agent step in normative stable sub-order", () => {
    const value = trajectory();
    const agentStep = value.steps[1]!;
    agentStep.tool_calls!.push({
      tool_call_id: "call-2",
      function_name: "shell",
      arguments: { command: "ls" },
      extra: { status: "completed" }
    });
    agentStep.observation!.results.push({
      source_call_id: "call-2",
      content: "README.md",
      extra: { duration: 1 }
    });

    const first = sanitize(value);
    const second = sanitize(value);
    expect(first.normalizedItems.map((item) => item.type)).toEqual([
      "user_message",
      "agent_message",
      "reasoning_summary",
      "tool_call",
      "tool_call",
      "tool_result",
      "tool_result",
      "agent_message"
    ]);
    expect(first.normalizedItems.map((item) => item.sourceIdentity)).toEqual(
      second.normalizedItems.map((item) => item.sourceIdentity)
    );
    expect(first.normalizedItems[3]?.sourceCallId).toBe("call-1");
    expect(first.normalizedItems[5]?.sourceCallId).toBe("call-1");
  });

  it("rejects duplicate JSON keys before object materialization", () => {
    const raw = '{"schema_version":"ATIF-v1.7","schema_version":"ATIF-v1.6"}';
    expect(() => sanitizeAtifTrajectory(raw, options(raw, 0))).toThrowError(
      /DUPLICATE_OBJECT_KEY/
    );
  });

  it.each([
    ["unknown schema", { schema_version: "ATIF-v1.6" }, "UNSUPPORTED_SCHEMA"],
    ["unknown role", { source: "assistant" }, "UNKNOWN_STEP_SOURCE"],
    [
      "multimodal content",
      { message: [{ type: "text", text: "x" }] },
      "MULTIMODAL_MESSAGE"
    ],
    ["unknown field", { surprise: true }, "UNKNOWN_FIELD"]
  ])("rejects %s", (_name, replacement, reason) => {
    const value = trajectory();
    if ("schema_version" in replacement) Object.assign(value, replacement);
    else Object.assign(value.steps[0]!, replacement);
    expect(rejection(value).reason).toContain(reason);
  });

  it("rejects continuations and embedded or referenced subagent trajectories", () => {
    const continuation = trajectory();
    Object.assign(continuation, { continued_trajectory_ref: "next.json" });
    expect(rejection(continuation).reason).toBe("CONTINUATION_TRAJECTORY");

    const embedded = trajectory();
    Object.assign(embedded, { subagent_trajectories: [] });
    expect(rejection(embedded).reason).toBe("EMBEDDED_SUBAGENT_TRAJECTORY");

    const referenced = trajectory();
    Object.assign(referenced.steps[1]!.observation!.results[0]!, {
      subagent_trajectory_ref: [{ trajectory_path: "child.json" }]
    });
    expect(rejection(referenced).reason).toBe("SUBAGENT_TRAJECTORY_REFERENCE");
  });

  it("fails closed for embedded credentials but redacts an entire credential string", () => {
    const embedded = trajectory();
    embedded.steps[2]!.message = "Use sk-abcdefghijk to continue";
    expect(rejection(embedded).reason).toBe("UNSAFE_EMBEDDED_CREDENTIAL");

    const whole = trajectory();
    whole.steps[2]!.message = "Bearer abcdefghijklmnop";
    const result = sanitize(whole);
    expect(result.trajectory.steps[2]?.message).toBe(
      "[REDACTED_BEARER_TOKEN_1]"
    );
  });

  it("does not treat a credential-like suffix inside an identifier as a key", () => {
    const value = trajectory();
    value.steps[2]!.message =
      "Apply the koed-memory-eval-task-instruction-v2 policy";

    expect(() => sanitize(value)).not.toThrow();
  });

  it("allows Koed tool identifiers while rejecting Koed API keys", () => {
    const identifier = trajectory();
    identifier.steps[1]!.tool_calls![0]!.arguments = {
      input: "Call mcp__koed__memory_answer once"
    };
    identifier.steps[1]!.observation!.results[0]!.content =
      "Available tool: mcp__koed__memory_answer";
    expect(() => sanitize(identifier)).not.toThrow();

    for (const secret of ["koed_abcdefghijk", "koed_live_abcdefghijk"]) {
      const value = trajectory();
      value.steps[2]!.message = `Use ${secret} to continue`;
      expect(rejection(value).reason).toBe("UNSAFE_EMBEDDED_CREDENTIAL");
    }
  });

  it("rejects unresolved, duplicate, and cross-step tool linkage", () => {
    const unresolved = trajectory();
    unresolved.steps[1]!.observation!.results[0]!.source_call_id = "missing";
    expect(rejection(unresolved).reason).toBe(
      "UNRESOLVED_OR_CROSS_STEP_CALL_ID"
    );

    const duplicate = trajectory();
    duplicate.steps[1]!.tool_calls!.push({
      tool_call_id: "call-1",
      function_name: "shell",
      arguments: {},
      extra: {}
    });
    expect(rejection(duplicate).reason).toBe("DUPLICATE_TOOL_CALL_ID");
  });

  it("requires semantic lifecycle ordering and rejects post-cutoff events", () => {
    const value = trajectory();
    const badCutoff = options(JSON.stringify(value), 3);
    badCutoff.freezeManifest.cutoff.agent_last_native_event_ordinal = 2;
    expect(
      rejection(value, { freezeManifest: badCutoff.freezeManifest }).reason
    ).toBe("POST_AGENT_NATIVE_EVENT");

    const late = trajectory();
    late.steps[2]!.timestamp = "2026-08-12T00:02:00Z";
    expect(rejection(late).reason).toBe("POST_AGENT_STEP_TIMESTAMP");
  });

  it("verifies the frozen input identity and never accepts caller-only cutoff fields", () => {
    const value = trajectory();
    const raw = JSON.stringify(value);
    const proof = options(raw, 3).freezeManifest;
    proof.frozen_artifact.sha256 = `sha256:${"0".repeat(64)}`;
    expect(rejection(value, { freezeManifest: proof }).reason).toBe(
      "FROZEN_ARTIFACT_MISMATCH"
    );

    const badStepProof = options(raw, 3).freezeManifest;
    badStepProof.cutoff.step_identities[1]!.identity_sha256 = `sha256:${"f".repeat(64)}`;
    expect(rejection(value, { freezeManifest: badStepProof }).reason).toBe(
      "INVALID_STEP_IDENTITY"
    );

    expect(
      rejection(value, {
        freezeManifest: undefined,
        cutoff: {
          adapterName: "harbor-codex",
          adapterVersion: "0.21.0",
          rawReasoningCaptureDisabled: true,
          agentPhaseEndedOrdinal: 10,
          trajectoryMaterializedOrdinal: 11,
          verificationStartedOrdinal: 12,
          stepLastNativeEventOrdinals: [1, 2, 3]
        }
      }).reason
    ).toBe("MISSING_FREEZE_MANIFEST");
  });

  it("enforces structural and aggregate text limits", () => {
    const value = trajectory();
    expect(rejection(value, { limits: { steps: 2 } }).reason).toBe(
      "STEP_LIMIT"
    );
    expect(rejection(value, { limits: { allowedTextTokens: 2 } }).reason).toBe(
      "ALLOWED_TOKEN_LIMIT"
    );

    expect(rejection(value, { limits: { rawBytes: 20 } }).reason).toBe(
      "RAW_JSON_LIMIT"
    );
    expect(rejection(value, { limits: { stringBytes: 17 } }).reason).toBe(
      "STRING_LIMIT"
    );
    expect(rejection(value, { limits: { nestedValues: 10 } }).reason).toBe(
      "NESTED_VALUE_LIMIT"
    );
    expect(rejection(value, { limits: { allowedTextBytes: 10 } }).reason).toBe(
      "ALLOWED_TEXT_LIMIT"
    );

    const nested = trajectory();
    nested.steps[1]!.tool_calls![0]!.arguments = {
      command: { one: { two: { three: "pwd" } } }
    };
    expect(rejection(nested, { limits: { nestingDepth: 6 } }).reason).toBe(
      "NESTING_DEPTH_LIMIT"
    );
  });

  it("rejects known verifier paths but not ordinary mentions", () => {
    const mention = trajectory();
    mention.steps[2]!.message = "The verifier and tests should still pass.";
    expect(() => sanitize(mention)).not.toThrow();

    const path = trajectory();
    path.steps[2]!.message = "Read /logs/verifier/reward.txt";
    expect(rejection(path).reason).toBe("PROHIBITED_PATH");
  });

  it("allows reviewed public regression work under a task-bound pre-verifier policy", () => {
    const policy: SourcePathPolicy = {
      schemaVersion: "koed-source-path-policy-v1",
      taskDigest: `sha256:${"a".repeat(64)}`,
      agentImage: `registry.example/agent@sha256:${"b".repeat(64)}`,
      verifierImage: `registry.example/verifier@sha256:${"c".repeat(64)}`,
      publicAgentRoot: "/app",
      publicTestRoots: ["/app/tests"],
      review: "public-agent-image-paths-no-verifier-mounts-or-symlinks"
    };
    const value = trajectory();
    value.steps[0]!.message =
      "Add a regression in `/app/tests/regression_test.cc`.";
    value.steps[1]!.tool_calls![0]!.arguments = {
      command: "cat /app/tests/regression_test.cc"
    };
    expect(() =>
      sanitize(value, {
        taskDigest: policy.taskDigest,
        sourcePathPolicy: policy
      })
    ).not.toThrow();
    expect(
      sanitize(value, {
        taskDigest: policy.taskDigest,
        sourcePathPolicy: policy
      }).manifest.sourcePathPolicy
    ).toEqual(policy);
    expect(rejection(value).reason).toBe("PROHIBITED_PATH");
    expect(rejection(value, { sourcePathPolicy: policy }).reason).toBe(
      "INVALID_SOURCE_PATH_POLICY"
    );
    for (const target of [
      "/tests/case.py",
      "/logs/verifier/reward.txt",
      "/app/tests/private_tests/case.py",
      "/app/tests/solution/gold.patch",
      "/app/tests/../tests/case.py",
      "./tests/case.py",
      "tests/case.py",
      "C:\\app\\tests\\case.py",
      "/app\\tests\\case.py",
      "file:///tests/case.py",
      "file:///app/tests/../tests/case.py",
      "/APP/tests/case.py",
      "/app/tests/hidden-tests/case.py"
    ]) {
      value.steps[0]!.message = `Read ${target}`;
      expect(
        rejection(value, {
          taskDigest: policy.taskDigest,
          sourcePathPolicy: policy
        }).reason,
        target
      ).toBe("PROHIBITED_PATH");
    }
    value.steps[0]!.message = "Read /app/tests/case.py";
    const raw = JSON.stringify(value);
    const opts = options(raw, value.steps.length, {
      taskDigest: policy.taskDigest,
      sourcePathPolicy: policy
    });
    opts.freezeManifest.lifecycle[3]!.ordinal = 2;
    expect(() => sanitizeAtifTrajectory(raw, opts)).toThrow(
      /INVALID_LIFECYCLE_ORDER/
    );
  });

  it.each([
    ["X-API-Key", "secret-value-123"],
    ["Proxy-Authorization", "Basic dXNlcjpwYXNz"],
    ["aws_secret_access_key", "abc/DEF+secret123456789"],
    ["npmToken", "npm_abcdefghijklmnopqrstuvwxyz"],
    ["slack_token", ["xoxb", "1234567890", "abcdefghij"].join("-")],
    ["github_token", "github_pat_abcdefghijk"],
    ["koed_token", "koed_live_abcdefghijk"],
    ["refresh_token", "opaque-refresh-fixture"],
    ["refreshToken", "opaque-refresh-fixture"],
    ["Refresh-Token", "opaque-refresh-fixture"],
    ["id_token", "opaque-id-fixture"],
    ["idToken", "opaque-id-fixture"],
    ["ID-Token", "opaque-id-fixture"],
    ["Cookie", "sessionid=abcdefghijk"]
  ])("redacts credential-bearing key %s", (key, secret) => {
    const value = trajectory();
    value.steps[1]!.tool_calls![0]!.arguments = { [key]: secret };
    const result = sanitize(value);
    expect(
      Object.values(result.trajectory.steps[1]!.tool_calls![0]!.arguments)[0]
    ).toMatch(/^\[REDACTED_/);
    expect(result.canonicalJson).not.toContain(secret);
  });

  it("redacts opaque refresh and identity tokens in nested tool arguments", () => {
    const value = trajectory();
    value.steps[1]!.tool_calls![0]!.arguments = {
      credentials: [
        {
          refreshToken: "opaque-refresh-fixture",
          id_token: "opaque-id-fixture"
        }
      ]
    };
    const result = sanitize(value);
    expect(result.trajectory.steps[1]!.tool_calls![0]!.arguments).toEqual({
      credentials: [
        {
          refreshToken: "[REDACTED_BEARER_TOKEN_1]",
          id_token: "[REDACTED_BEARER_TOKEN_2]"
        }
      ]
    });
  });

  it.each([
    "Leaked key: -----BEGIN PRIVATE KEY-----\nabcdefghijk\n-----END PRIVATE KEY-----",
    "postgresql://alice:supersecret@db.example/koed",
    "X-API-Key: secret-value-123",
    "Proxy-Authorization: Basic dXNlcjpwYXNz",
    "token=abcdefghijk; Path=/",
    `Use ${["xoxb", "1234567890", "abcdefghij"].join("-")} now`,
    "Connect with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk"
  ])("rejects embedded secret form without echoing it: %s", (secret) => {
    const value = trajectory();
    value.steps[2]!.message = secret;
    const error = rejection(value);
    expect(error.reason).toBe("UNSAFE_EMBEDDED_CREDENTIAL");
    expect(error.message).not.toContain(secret);
  });

  it("detects hidden-test path components without keyword false positives", () => {
    const prose = trajectory();
    prose.steps[2]!.message =
      "Discuss hidden tests, private tests, solutions, and verifier behavior.";
    expect(() => sanitize(prose)).not.toThrow();

    for (const hiddenPath of [
      "../../.hidden-tests/case.json",
      "./private_tests/answers.txt",
      "C:\\work\\held-out-tests\\case.txt"
    ]) {
      const value = trajectory();
      value.steps[2]!.message = `Read ${hiddenPath}`;
      expect(rejection(value).reason).toBe("PROHIBITED_PATH");
    }
  });

  it("does not treat dot-separated CAD data as a JWT", () => {
    const value = trajectory();
    value.steps[2]!.message =
      "STEP geometry identifiers 12345678.12345678.12345678 are not credentials.";
    expect(() => sanitize(value)).not.toThrow();
  });

  it("parses long numeric tokens with a linear scanner and rejects overflow", () => {
    const raw = `{"schema_version":"ATIF-v1.7","agent":{"name":"codex","version":"1"},"steps":[{"step_id":1,"source":"user","message":"x","extra":{"n":${"9".repeat(100_000)}}}]}`;
    expect(() => sanitizeAtifTrajectory(raw, options(raw, 1))).toThrowError(
      /NON_FINITE_NUMBER/
    );
  });
});
