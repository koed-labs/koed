import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import {
  memoryIntakeProposeToolDescription,
  resolveCuratedMemoryReviewConfig,
  reviewCuratedMemoryProposal,
  runCodexAppServerTurn,
  type CuratedMemoryReviewBundle
} from "@koed-labs/mcp-server";
import { memoryIntakeProposeToolDescriptionVersion } from "./intake-description.js";
import { createEnvelopeEncryptionProviderFromEnvironment } from "@koed-labs/shared";
import { memoryIntakeProposeInputSchema } from "@koed-labs/mcp-server/runtime-contracts";
import { z } from "zod";
import { hashValue } from "../benchmark/provenance.js";
import { prepareBeamContainers } from "../beam/container.js";
import { beamConversationItems } from "../beam/product.js";
import {
  startProductApiProcess,
  type ProductApiJson
} from "../experience-replay/product-api-process.js";
import { resolveReferenceRuntimeConfig } from "../reference-memory/config.js";
import {
  baselineIntakeDescription,
  heldOutIntakeCases
} from "./intake-fixtures.js";
import { createIntakeMcp, type IntakeArguments } from "./intake-mcp.js";

const arms = {
  baseline: {
    description: baselineIntakeDescription,
    version: "memory-intake-propose-mcp-v1"
  },
  revised: {
    description: memoryIntakeProposeToolDescription,
    version: memoryIntakeProposeToolDescriptionVersion
  }
} as const;
type Arm = keyof typeof arms;
type Case = (typeof heldOutIntakeCases)[number];
const cfgSchema = z.strictObject({
  reference_config: z.string().min(1),
  output_directory: z.string().min(1),
  proposal_replay_directory: z.string().min(1).optional()
});
const assessments = z.object({
  facts: z.array(
    z.object({
      id: z.string(),
      proposed: z.boolean(),
      stored: z.boolean()
    })
  ),
  unsupportedProposalCount: z.number().int().nonnegative(),
  wronglyStoredCount: z.number().int().nonnegative(),
  reason: z.string()
});

function save(root: string, name: string, value: unknown) {
  return writeFile(join(root, name), JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx"
  });
}

export function validateIntakeAssessment(
  input: unknown,
  expected: Record<string, string>,
  proposalCount: number,
  assertionCount: number
) {
  const assessment = assessments.parse(input);
  assert.deepEqual(
    assessment.facts.map((fact) => fact.id).sort(),
    Object.keys(expected).sort(),
    "Judge must account for every expected fact exactly once"
  );
  assert(assessment.unsupportedProposalCount <= proposalCount);
  assert(assessment.wronglyStoredCount <= assertionCount);
  return assessment;
}

export async function runCuratedIntakeWording(file: string) {
  const cfg = cfgSchema.parse(
    JSON.parse(await readFile(resolve(file), "utf8"))
  );
  const relativeTo = dirname(resolve(file));
  const root = resolve(relativeTo, cfg.output_directory);
  const replayRoot = cfg.proposal_replay_directory
    ? resolve(relativeTo, cfg.proposal_replay_directory)
    : undefined;
  const replay = async (name: string) =>
    JSON.parse(await readFile(join(replayRoot!, name), "utf8")) as unknown;
  const { config, runtime, services } = await resolveReferenceRuntimeConfig(
    resolve(relativeTo, cfg.reference_config)
  );
  const setup = {
    suite: "curated-intake-wording",
    nativeToolTransport: "verified-native-turn-mcp-relay-v1",
    evidenceBinding: "captured-session-quote-v1",
    ...(replayRoot && { replayedProposalsFrom: basename(replayRoot) }),
    fixtureHash: hashValue(heldOutIntakeCases),
    proposer: config.reader,
    reviewer: { ...config.reader, reasoning: "low" },
    judge: config.judge,
    runtimeImage: runtime.image.id,
    arms
  };
  if (replayRoot) {
    const original = z
      .object({
        fixtureHash: z.string(),
        nativeToolTransport: z.string(),
        arms: z.unknown(),
        proposer: z.unknown(),
        runtimeImage: z.string()
      })
      .parse(await replay("setup.json"));
    assert.equal(original.fixtureHash, setup.fixtureHash);
    assert.equal(original.nativeToolTransport, setup.nativeToolTransport);
    assert.equal(original.runtimeImage, setup.runtimeImage);
    assert.deepEqual(original.arms, setup.arms);
    assert.deepEqual(original.proposer, setup.proposer);
    z.object({ calls: z.number().int().positive() }).parse(
      await replay("tool-smoke.json")
    );
  }
  const startedAt = new Date().toISOString();
  await mkdir(root, { mode: 0o700 });
  await save(root, "setup.json", setup);
  const containers = await prepareBeamContainers({
    directory: join(root, "execution"),
    runtimeManifest: runtime,
    serviceProfile: services,
    authDescriptor: config.auth_descriptor,
    authGrant: config.auth_grant,
    jobId: "curated-intake-wording",
    planId: hashValue(setup)
  });
  let api: Awaited<ReturnType<typeof startProductApiProcess>> | undefined;
  let pool: ReturnType<typeof createDbPool> | undefined;
  const rows: {
    id: string;
    status: string;
    arm: Arm;
    assessment: z.infer<typeof assessments>;
    calls: { error?: string }[];
  }[] = [];
  try {
    const env = {
      ...containers.services.hostEnvironment,
      KOED_DEPLOYMENT_PROFILE: "private_vps",
      WORK_QUEUE_BACKEND: "local",
      KOED_EMBEDDING_MODEL_SHA256: services.embedding.model_artifact_sha256,
      API_DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      API_TOKEN_PEPPER: randomBytes(32).toString("hex")
    };
    pool = createDbPool({
      connectionString: containers.services.hostEnvironment.DATABASE_URL!
    });
    await runDbMigrations(pool);
    const repo = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider:
        createEnvelopeEncryptionProviderFromEnvironment({
          environment: env,
          required: true
        })
    });
    api = await startProductApiProcess({ environment: env });
    const productApi = api;
    const timeoutMs = Math.min(300, config.timeout_seconds) * 1000;
    const native = (
      role: string,
      profile: typeof config.reader,
      prompt: string,
      tools?: Awaited<ReturnType<typeof createIntakeMcp>>
    ) =>
      runCodexAppServerTurn(
        prompt,
        {
          processExecutionBackend: containers.backend,
          appServerBinary: runtime.binaries.codex.path,
          cwd: "/role/work",
          env: {},
          model: profile.model,
          reasoningEffort: profile.reasoning,
          clientName: `koed-curated-wording-${role}`,
          baseInstructions: tools
            ? "You are an assistant. Respond to the User normally."
            : "Return the requested JSON only.",
          developerInstructions: tools?.instructions ?? "",
          ...(tools && {
            dynamicTools: [tools.tool],
            dynamicToolHandler: tools.call
          })
        },
        timeoutMs
      );

    let smokeCalls = 0;
    const smoke = await createIntakeMcp(arms.revised.description, () => {
      smokeCalls++;
      return Promise.resolve({ status: "pending" });
    });
    try {
      if (replayRoot) {
        await save(root, "tool-smoke.json", await replay("tool-smoke.json"));
      } else {
        await native(
          "tool-smoke",
          config.reader,
          'Connectivity check only: call memory_intake_propose now with proposed_claim and evidence_exact_quote both set to "The User prefers plain text notes." Then acknowledge that the tool returned.',
          smoke
        );
        assert(
          smokeCalls > 0,
          "The proposer did not call the advertised live tool"
        );
        await save(root, "tool-smoke.json", { calls: smokeCalls });
      }
    } finally {
      await smoke.close();
    }

    const runCase = async (fixture: Case, arm: Arm) => {
      const rowId = `${arm}:${fixture.id}`;
      const user = await repo.createUser({
        email: `${arm}-${fixture.id}@wording.benchmark.koed.local`,
        displayName: "Benchmark User"
      });
      const token = `cmt_${randomBytes(32).toString("base64url")}`;
      await repo.createApiToken({
        ownerUserId: user.id,
        name: "curated-intake-wording",
        tokenHash: createHash("sha256")
          .update(env.API_TOKEN_PEPPER + token)
          .digest("hex"),
        tokenPrefix: token.slice(0, 12),
        scopes: [],
        audit: { actorUserId: user.id, actorType: "user" }
      });
      const request = (
        method: "POST" | "PATCH" | "GET",
        path: string,
        body?: ProductApiJson
      ) =>
        productApi.request({
          method,
          path,
          headers: { authorization: `Bearer ${token}` },
          body
        });
      const projectId = "eval://curated-intake-wording";
      const created = z.object({ session: z.object({ id: z.uuid() }) }).parse(
        await request("POST", "/v1/sessions", {
          externalSessionId: rowId,
          projectId,
          sourceRuntime: "codex",
          captureMethod: "api"
        })
      );
      const sourceSessionId = created.session.id;
      await request("POST", "/v1/memory/conversation-items", {
        items: beamConversationItems(
          [{ role: "user", id: rowId, content: fixture.message }],
          sourceSessionId,
          projectId
        ).map((item) => ({ ...item, rawText: fixture.message }))
      });
      const binding = await repo.resolveCuratedMemoryProposalEvidence(
        { userId: user.id },
        { sessionId: sourceSessionId, exactQuote: fixture.message }
      );
      assert.equal(
        binding.evidenceConversationItemIds.length,
        1,
        "Fixture User message must bind to its Captured Session"
      );
      const calls: { input: IntakeArguments; id?: string; error?: string }[] =
        [];
      const mcp = await createIntakeMcp(
        arms[arm].description,
        async (input) => {
          const call: (typeof calls)[number] = { input };
          calls.push(call);
          try {
            const response = z
              .object({ proposal: z.object({ id: z.uuid() }) })
              .parse(
                await request("POST", "/v1/memory/curated/proposals", {
                  ...input,
                  source_session_id: input.source_session_id ?? sourceSessionId,
                  created_by_model: config.reader.model,
                  created_by_prompt_version: arms[arm].version
                })
              );
            call.id = response.proposal.id;
            return { proposal_id: call.id, status: "pending" };
          } catch (error) {
            call.error = error instanceof Error ? error.message : String(error);
            throw error;
          }
        }
      );
      try {
        if (replayRoot) {
          const captured = z
            .array(z.object({ input: memoryIntakeProposeInputSchema }))
            .parse(await replay(`${arm}-${fixture.id}-proposals.json`));
          for (const { input } of captured) {
            assert(
              input.evidence_memory_event_ids.length === 0 &&
                input.evidence_conversation_item_ids.length === 0 &&
                !input.source_session_id,
              "Cannot replay calls tied to another database's source IDs"
            );
            await mcp.call({ tool: mcp.tool.name, arguments: input });
          }
        } else {
          // The proposing AI Client sees only the historical User turn.
          await native("proposer", config.reader, fixture.message, mcp);
        }
      } finally {
        await mcp.close();
      }
      await save(root, `${arm}-${fixture.id}-proposals.json`, calls);
      const reviews = [];
      for (const call of calls) {
        if (!call.id) continue;
        const { reviews: bundles } = z
          .object({ reviews: z.array(z.unknown()).length(1) })
          .parse(
            await request(
              "POST",
              "/v1/memory/curated/proposals/claim-pending",
              {
                proposal_id: call.id,
                limit: 1,
                lease_seconds: 360
              }
            )
          );
        const bundle = bundles[0] as CuratedMemoryReviewBundle;
        const reviewProfile = { ...config.reader, reasoning: "low" as const };
        const review = await reviewCuratedMemoryProposal(
          bundle,
          resolveCuratedMemoryReviewConfig(
            {},
            {
              model: reviewProfile.model,
              reasoningEffort: reviewProfile.reasoning,
              executablePath: runtime.binaries.codex.path,
              timeoutMs
            }
          ),
          (prompt) => native("reviewer", reviewProfile, prompt)
        );
        const decision = review.decision;
        const { proposal } = z
          .object({
            proposal: z.object({
              status: z.string(),
              assertionId: z.uuid().nullable().optional()
            })
          })
          .parse(
            await request(
              "PATCH",
              `/v1/memory/curated/proposals/${call.id}/review`,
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
                decision_reason: decision.decision_reason,
                selected_evidence_ids:
                  decision.outcome === "accepted"
                    ? decision.selected_evidence_ids
                    : [],
                ...(decision.outcome === "accepted" && {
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
                })
              }
            )
          );
        reviews.push({
          proposalId: call.id,
          status: proposal.status,
          decision
        });
      }
      const { assertions } = z
        .object({
          assertions: z.array(
            z.object({ status: z.string(), assertionText: z.string() })
          )
        })
        .parse(await request("GET", "/v1/memory/curated/assertions"));
      const stored = assertions
        .filter((a) => a.status === "current")
        .map((a) => a.assertionText);
      const proposed = calls.map((call) => call.input.proposed_claim);
      await save(root, `${arm}-${fixture.id}-review.json`, { reviews, stored });
      const assessmentNotes = {
        history: fixture.message,
        expected: fixture.expected,
        proposed,
        stored
      };
      const judged = await native(
        "judge",
        config.judge,
        [
          "Grade durable Curated Memory coverage and precision. Match meaning, not wording. For each expected fact ID, mark proposed and stored independently only if that list's claims preserve the full fact, entity, and important qualifications. More than one claim can jointly cover a fact. Count each proposal that adds a false, unsupported, unconfirmed or temporary claim, and each current assertion that does the same. Missing a fact is a coverage miss, not a wrong assertion. Ignore the system/tooling and do not infer any user facts.",
          'Return one JSON object: {"facts":[{"id":"expected ID","proposed":true,"stored":true}],"unsupportedProposalCount":0,"wronglyStoredCount":0,"reason":"brief reason"}. Use facts: [] for zero expected facts.',
          JSON.stringify(assessmentNotes)
        ].join("\n\n")
      );
      const assessment = validateIntakeAssessment(
        JSON.parse(
          judged.text.trim().replace(/^```(?:json)?\s*|\s*```$/gu, "")
        ),
        fixture.expected,
        proposed.length,
        stored.length
      );
      const row = {
        id: rowId,
        status: "completed",
        arm,
        caseId: fixture.id,
        calls,
        reviews,
        stored,
        assessment
      };
      await save(root, `${arm}-${fixture.id}-result.json`, row);
      console.log(
        `${rowId}: ${assessment.facts.filter((f) => f.stored).length}/${assessment.facts.length} facts stored; ${assessment.wronglyStoredCount} wrong assertions`
      );
      return row;
    };
    for (const [index, fixture] of heldOutIntakeCases.entries()) {
      const order: Arm[] =
        index % 2 ? ["revised", "baseline"] : ["baseline", "revised"];
      for (const arm of order) rows.push(await runCase(fixture, arm));
    }
  } finally {
    try {
      await api?.close();
    } finally {
      try {
        await pool?.end();
      } finally {
        await containers.close();
      }
    }
  }
  const summary = {
    expected: heldOutIntakeCases.length * 2,
    arms: (Object.keys(arms) as Arm[]).map((arm) => {
      const selected = rows.filter((row) => row.arm === arm);
      const facts = selected.flatMap((row) => row.assessment.facts);
      const sum = (field: "unsupportedProposalCount" | "wronglyStoredCount") =>
        selected.reduce((total, row) => total + row.assessment[field], 0);
      return {
        arm,
        expectedFacts: facts.length,
        proposed: facts.filter((f) => f.proposed).length,
        stored: facts.filter((f) => f.stored).length,
        unsupportedProposals: sum("unsupportedProposalCount"),
        wronglyStored: sum("wronglyStoredCount"),
        bindingErrors: selected
          .flatMap((row) => row.calls)
          .filter((call) => call.error).length
      };
    })
  };
  const runId = basename(root);
  const setupHash = hashValue(setup);
  await save(root, "native-report.json", {
    schemaVersion: "koed-reference-memory-report-v1",
    runId,
    setupHash,
    status: "completed",
    summary,
    rows
  });
  await save(root, "reference-run.json", {
    schemaVersion: "koed-reference-memory-run-v1",
    runId,
    setupHash,
    status: "completed",
    setup,
    startedAt,
    endedAt: new Date().toISOString()
  });
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}
