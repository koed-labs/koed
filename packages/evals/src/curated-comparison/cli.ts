import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import {
  memoryIntakeProposeToolDescription,
  resolveCuratedMemoryReviewConfig,
  reviewCuratedMemoryProposal,
  runCodexAppServerJsonTask,
  type CuratedMemoryReviewBundle
} from "@koed-labs/mcp-server";
import {
  createEnvelopeEncryptionProviderFromEnvironment,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { createEmbeddingWorkflow } from "@koed-labs/worker/embedding-workflow";
import { z } from "zod";
import { prepareBeamContainers } from "../beam/container.js";
import { resolveReferenceRuntimeConfig } from "../reference-memory/config.js";
import {
  startProductApiProcess,
  type ProductApiJson
} from "../experience-replay/product-api-process.js";
import {
  judgePrompt,
  proposalPrompt,
  questions,
  readerPrompt,
  sessions
} from "./fixture.js";
import { publishCuratedComparisonReport } from "./report.js";

const resultFile = new URL(
  "../../src/curated-comparison/mine_mempalace.py",
  import.meta.url
);
const candidateLimit = 5;
const configSchema = z.strictObject({
  reference_config: z.string().min(1),
  output_directory: z.string().min(1),
  mempalace_python: z.string().min(1),
  mempalace_cache_directory: z.string().min(1),
  question_ids: z
    .array(z.enum(questions.map((q) => q.id)))
    .min(1)
    .optional()
});
const promptProposal = z.object({
  proposed_claim: z.string().trim().min(1).max(4000),
  proposed_topic: z.string().trim().min(1).max(500),
  tags: z.array(z.string()).max(20).default([]),
  sensitivity_hint: z
    .enum(["normal", "sensitive", "review_required"])
    .default("normal"),
  evidence_exact_quote: z.string().min(1)
});
const proposalBatch = z.object({ proposals: z.array(promptProposal).max(12) });
const answerSchema = z.object({ answer: z.string().min(1) });
const gradeSchema = z.object({
  passed: z.boolean(),
  reason: z.string().min(1)
});
const palaceSchema = z.object({
  version: z.string(),
  backend: z.string(),
  embedder: z.string(),
  drawers: z.number().positive(),
  ingestSeconds: z.number().nonnegative(),
  rows: z.array(
    z.object({
      id: z.string(),
      hits: z.array(z.object({ date: z.string(), text: z.string() })),
      ms: z.number().nonnegative()
    })
  )
});
const checksum = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const parse = <T>(output: string, schema: z.ZodType<T>): T =>
  schema.parse(
    JSON.parse(
      output.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gu, "")
    )
  );
const save = (path: string, value: unknown) =>
  writeFile(path, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx"
  });

export async function runCuratedComparisonCli(args: string[]): Promise<number> {
  if (args.length === 2 && args[0] === "--reference-plan" && args[1]) {
    const { printCuratedReferencePlan } = await import("./cohort-plan.js");
    return printCuratedReferencePlan(args[1]);
  }
  if (args.length === 2 && args[0] === "--report" && args[1]) {
    console.log(
      JSON.stringify(await publishCuratedComparisonReport(args[1]), null, 2)
    );
    return 0;
  }
  if (
    args.length !== 3 ||
    args[0] !== "--config" ||
    args[2] !== "--confirm-paid-run" ||
    !args[1]
  )
    throw new Error(
      "Use benchmark curated-comparison --config <private.json> --confirm-paid-run"
    );
  const cfg = configSchema.parse(
    JSON.parse(await readFile(resolve(args[1]), "utf8"))
  );
  const selected = questions.filter(
    (q) => !cfg.question_ids || cfg.question_ids.includes(q.id)
  );
  assert.equal(
    selected.length,
    cfg.question_ids?.length ?? questions.length,
    "Duplicate question IDs"
  );
  const root = resolve(cfg.output_directory);
  const { config, runtime, services } = await resolveReferenceRuntimeConfig(
    resolve(cfg.reference_config)
  );
  await mkdir(root, { mode: 0o700 });
  const spec = {
    suite: "curated-comparison",
    version: 1,
    sourceHash: checksum(JSON.stringify(sessions)),
    questionHash: checksum(JSON.stringify(selected)),
    reader: config.reader,
    judge: config.judge,
    proposer: config.reader,
    reviewer: { model: config.reader.model, reasoning: "low" },
    candidateLimit,
    nativeSource: runtime.source.repository_commit,
    koedStage: "curated_memory_search",
    assertionPassages: "authorized-hydration-v1",
    rawAndLcmExcluded: true
  };
  await save(join(root, "setup.json"), spec);
  const palacePath = join(root, "mempalace.json");
  const isolatedHome = join(root, "palace-home");
  const modelCache = join(isolatedHome, ".cache", "chroma");
  await mkdir(modelCache, { mode: 0o700, recursive: true });
  await symlink(
    resolve(cfg.mempalace_cache_directory, "chroma", "onnx_models"),
    join(modelCache, "onnx_models"),
    "dir"
  );
  const python = spawn(
    resolve(cfg.mempalace_python),
    [fileURLToPath(resultFile)],
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: isolatedHome,
        LANG: "C.UTF-8",
        MEMPALACE_PALACE_PATH: join(root, "palace"),
        ANONYMIZED_TELEMETRY: "False",
        HF_HUB_OFFLINE: "1",
        MEMPALACE_EMBEDDING_THREADS: "3"
      },
      stdio: ["pipe", "inherit", "inherit"],
      timeout: 180_000
    }
  );
  const terminal = new Promise<void>((done, fail) => {
    python.once("error", fail);
    python.once("close", (code) =>
      code === 0 ? done() : fail(new Error(`MemPalace exited ${code}`))
    );
  });
  python.stdin.on("error", () => undefined);
  python.stdin.end(
    JSON.stringify({
      sessions,
      queries: selected.map(({ id, query }) => ({ id, query })),
      limit: candidateLimit,
      sources: join(root, "palace-sources"),
      output: palacePath
    })
  );
  await terminal;
  const palace = palaceSchema.parse(
    JSON.parse(await readFile(palacePath, "utf8"))
  );
  assert.deepEqual(
    palace.rows.map((row) => row.id),
    selected.map((q) => q.id)
  );
  const containers = await prepareBeamContainers({
    jobId: "curated-comparison",
    directory: join(root, "execution"),
    runtimeManifest: runtime,
    serviceProfile: services,
    authDescriptor: config.auth_descriptor,
    authGrant: config.auth_grant,
    planId: checksum(JSON.stringify(spec))
  });
  const hostEnvironment = containers.services.hostEnvironment;
  const endpoints = z
    .object({
      DATABASE_URL: z.string().min(1),
      EMBEDDING_MODEL: z.string().min(1),
      EMBEDDING_SERVICE_URL: z.string().min(1),
      EMBEDDING_SERVICE_TOKEN: z.string().min(1)
    })
    .parse(hostEnvironment);
  const env = {
    ...hostEnvironment,
    ...endpoints,
    KOED_DEPLOYMENT_PROFILE: "private_vps",
    KOED_EMBEDDING_MODEL_SHA256: services.embedding.model_artifact_sha256,
    WORK_QUEUE_BACKEND: "local",
    API_DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    API_TOKEN_PEPPER: randomBytes(32).toString("hex")
  };
  process.env.EMBEDDING_MODEL = env.EMBEDDING_MODEL;
  process.env.KOED_EMBEDDING_MODEL_SHA256 = env.KOED_EMBEDDING_MODEL_SHA256;
  const pool = createDbPool({ connectionString: env.DATABASE_URL });
  let api: Awaited<ReturnType<typeof startProductApiProcess>> | undefined;
  const native = (
    kind: string,
    profile: typeof config.reader,
    prompt: string,
    timeout = config.timeout_seconds * 1000
  ) =>
    runCodexAppServerJsonTask(
      prompt,
      {
        processExecutionBackend: containers.backend,
        appServerBinary: runtime.binaries.codex.path,
        model: profile.model,
        reasoningEffort: profile.reasoning,
        cwd: "/role/work",
        env: {},
        clientName: `koed-curated-comparison-${kind}`,
        baseInstructions:
          "You are an assistant. Output only the requested JSON.",
        developerInstructions: ""
      },
      timeout
    );
  try {
    await runDbMigrations(pool);
    const repository = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider:
        createEnvelopeEncryptionProviderFromEnvironment({
          environment: env,
          required: true
        })
    });
    const user = await repository.createUser({
      email: "curated-test@benchmark.koed.local",
      displayName: "Benchmark User"
    });
    const token = `cmt_${randomBytes(32).toString("base64url")}`;
    await repository.createApiToken({
      ownerUserId: user.id,
      name: "curated-comparison",
      tokenHash: checksum(env.API_TOKEN_PEPPER + token),
      tokenPrefix: token.slice(0, 12),
      scopes: [],
      audit: { actorUserId: user.id, actorType: "user" }
    });
    api = await startProductApiProcess({ environment: env });
    const request = async (
      method: "GET" | "POST" | "PATCH",
      path: string,
      body?: ProductApiJson
    ) => {
      try {
        return await api!.request({
          method,
          path,
          headers: { authorization: `Bearer ${token}` },
          ...(body === undefined ? {} : { body })
        });
      } catch (error) {
        throw new Error(
          `${method} ${path}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    };
    const projectId = "eval://curated-comparison";
    const ingestion = [];
    for (const session of sessions) {
      const userEvidence = new Map<string, string>();
      for (const [index, turn] of session.turns.entries()) {
        const captured = await request(
          "POST",
          "/v1/memory/capture-personal-event",
          {
            projectId,
            actor: turn.role === "user" ? "user" : "agent",
            eventType: "curated_comparison_turn",
            content: turn.text,
            metadata: { benchmarkSession: session.id },
            sourceRuntime: "codex-cli",
            captureMethod: "api",
            idempotencyKey: `curated-comparison:${session.id}:${index}`
          }
        );
        const event = z
          .object({ event: z.object({ id: z.uuid() }) })
          .parse(captured).event;
        if (turn.role === "user") {
          assert(
            !userEvidence.has(turn.text),
            "Ambiguous User evidence within the fixture"
          );
          userEvidence.set(turn.text, event.id);
        }
      }
      const prompt = proposalPrompt(
        memoryIntakeProposeToolDescription,
        session
      );
      let proposed = await native("proposer", config.reader, prompt);
      let proposals: z.infer<typeof proposalBatch>["proposals"];
      try {
        proposals = parse(proposed.text, proposalBatch).proposals;
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof z.ZodError))
          throw error;
        await save(join(root, `${session.id}-proposal-format-retry.json`), {
          text: proposed.text,
          usage: proposed.tokenUsage ?? null
        });
        proposed = await native(
          "proposer",
          config.reader,
          prompt +
            "\nReturn only valid JSON conforming to the field requirements above."
        );
        proposals = parse(proposed.text, proposalBatch).proposals;
      }
      await save(join(root, `${session.id}-proposals.json`), {
        proposals,
        usage: proposed.tokenUsage ?? null
      });
      const decisions = [];
      for (const proposal of proposals) {
        const evidenceId = userEvidence.get(proposal.evidence_exact_quote);
        if (!evidenceId) {
          decisions.push({
            proposal,
            rejectedByAdapter: "not-an-exact-user-turn"
          });
          continue;
        }
        const created = z
          .object({ proposal: z.object({ id: z.uuid() }) })
          .parse(
            await request("POST", "/v1/memory/curated/proposals", {
              ...proposal,
              evidence_memory_event_ids: [evidenceId],
              created_by_model: proposed.model,
              created_by_prompt_version: "curated-comparison-proposer-v1"
            })
          );
        const id = created.proposal.id;
        const claimed = z
          .object({ reviews: z.array(z.unknown()).length(1) })
          .parse(
            await request(
              "POST",
              "/v1/memory/curated/proposals/claim-pending",
              { proposal_id: id, limit: 1, lease_seconds: 240 }
            )
          );
        const bundle = claimed.reviews[0] as CuratedMemoryReviewBundle;
        const reviewProfile = { ...config.reader, reasoning: "low" as const };
        const review = await reviewCuratedMemoryProposal(
          bundle,
          resolveCuratedMemoryReviewConfig(
            {},
            {
              model: reviewProfile.model,
              reasoningEffort: reviewProfile.reasoning,
              executablePath: runtime.binaries.codex.path,
              timeoutMs: config.timeout_seconds * 1000
            }
          ),
          (prompt, _config, timeout) =>
            native("reviewer", reviewProfile, prompt, timeout)
        );
        const decision = review.decision;
        const completed = await request(
          "PATCH",
          `/v1/memory/curated/proposals/${id}/review`,
          {
            outcome: decision.outcome,
            attempt_count: bundle.proposal.attemptCount,
            evidence_revisions: bundle.evidence.map((e) => ({
              source_type: e.sourceType,
              source_id: e.sourceId,
              source_hash: e.sourceHash
            })),
            candidate_assertion_ids: bundle.currentAssertions.map(
              (c) => c.assertionId
            ),
            selected_evidence_ids:
              decision.outcome === "accepted"
                ? decision.selected_evidence_ids
                : [],
            decision_reason: decision.decision_reason,
            ...(decision.outcome === "accepted"
              ? {
                  operation: decision.operation,
                  target_assertion_id: decision.target_assertion_id,
                  assertion_text: decision.assertion_text,
                  topic_title: decision.topic_title,
                  tags: decision.tags,
                  sensitivity: decision.sensitivity,
                  confidence: decision.confidence,
                  expires_at: decision.expires_at,
                  reviewer_model: review.model,
                  reviewer_prompt_version: "curated-memory-local-review-v1"
                }
              : {})
          }
        );
        decisions.push({ proposal, review, result: completed });
      }
      ingestion.push({
        session: session.id,
        decisions,
        usage: proposed.tokenUsage ?? null
      });
      console.log(
        `Captured ${session.id}: ${decisions.length} Curated Memory proposals reviewed`
      );
    }
    const model = resolveSupportedEmbeddingModelConfig(env.EMBEDDING_MODEL);
    const workflow = createEmbeddingWorkflow({
      env: {
        embeddingServiceUrl: env.EMBEDDING_SERVICE_URL,
        embeddingServiceToken: env.EMBEDDING_SERVICE_TOKEN,
        embeddingDimensions: model.dimensions,
        embeddingVersion: model.key,
        embeddingModelArtifactHash: env.KOED_EMBEDDING_MODEL_SHA256,
        embeddingTokenizer: model.tokenizer,
        embeddingInputTransform: model.inputTransform,
        embeddingPooling: model.pooling,
        embeddingNormalization: model.normalization,
        embeddingBatchLimit: 16,
        embeddingMaxTextChars: 32000,
        embeddingMaxRequestChars: 128000,
        embeddingRequestTimeoutMs: 900000
      } as Parameters<typeof createEmbeddingWorkflow>[0]["env"],
      repository: () => repository
    });
    const sources = (await repository.listSourcesNeedingEmbeddings(500)).filter(
      (source) => source.sourceType === "curated_memory"
    );
    if (sources.length)
      await workflow.embedSources(
        sources.map(({ sourceType, sourceId }) => ({ sourceType, sourceId }))
      );
    assert.equal(
      (await repository.listSourcesNeedingEmbeddings(500)).filter(
        (s) => s.sourceType === "curated_memory"
      ).length,
      0
    );
    await save(join(root, "koed-ingestion.json"), {
      ingestion,
      embeddedCuratedSources: sources.length,
      assertions: await request("GET", "/v1/memory/curated/assertions")
    });
    const results = [];
    const hydrated = new Map<string, string>();
    for (const question of selected) {
      const before = performance.now();
      const recall = z
        .object({
          hits: z
            .array(
              z
                .object({
                  sourceType: z.literal("curated_memory"),
                  sourceId: z.uuid(),
                  summaryText: z.string()
                })
                .passthrough()
            )
            .max(candidateLimit)
        })
        .parse(
          await request("POST", "/v1/memory/search", {
            query: question.query,
            search_domain: "global",
            retrieval_scope: "personal",
            retrieval_stage: "curated_memory_search",
            limit: candidateLimit
          })
        );
      for (const hit of recall.hits) {
        if (hydrated.has(hit.sourceId)) continue;
        const { assertion } = z
          .object({
            assertion: z.object({
              id: z.uuid(),
              status: z.literal("current"),
              assertionText: z.string().trim().min(1)
            })
          })
          .parse(
            await request(
              "GET",
              `/v1/memory/curated/assertions/${hit.sourceId}`
            )
          );
        assert.equal(assertion.id, hit.sourceId);
        assert(
          !assertion.assertionText.includes("[koed encrypted curated memory]"),
          "Curated assertion was not hydrated"
        );
        hydrated.set(hit.sourceId, assertion.assertionText);
      }
      const mp = palace.rows.find((row) => row.id === question.id)!;
      for (const arm of [
        {
          product: "koed-curated-only",
          hits: recall.hits,
          passages: recall.hits.map((hit) => hydrated.get(hit.sourceId)!),
          ms: performance.now() - before
        },
        {
          product: "mempalace",
          hits: mp.hits,
          passages: mp.hits.map((hit) => hit.text),
          ms: mp.ms
        }
      ]) {
        const response = await native(
          "reader",
          config.reader,
          readerPrompt(question.query, arm.passages)
        );
        const answer = parse(response.text, answerSchema).answer;
        const graded = await native(
          "judge",
          config.judge,
          judgePrompt(question.query, question.expected, answer)
        );
        const grade = parse(graded.text, gradeSchema);
        const row = {
          id: question.id,
          ...arm,
          answer,
          grade,
          readerUsage: response.tokenUsage ?? null,
          judgeUsage: graded.tokenUsage ?? null
        };
        await save(join(root, `${question.id}-${arm.product}.json`), row);
        results.push(row);
        console.log(
          `${question.id}: ${arm.product} ${grade.passed ? "pass" : "fail"}`
        );
      }
    }
    await save(join(root, "results.json"), {
      spec,
      questions: selected,
      results
    });
  } finally {
    try {
      await api?.close();
    } finally {
      try {
        await pool.end();
      } finally {
        await containers.close();
      }
    }
  }
  console.log(
    JSON.stringify(await publishCuratedComparisonReport(root), null, 2)
  );
  return 0;
}
