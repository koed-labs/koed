import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import desktopPackage from "./apps/desktop/package.json" with { type: "json" };

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  define: {
    __KOED_DESKTOP_VERSION__: JSON.stringify(desktopPackage.version)
  },
  resolve: {
    alias: [
      {
        find: "@koed-labs/shared/personal-project-default",
        replacement: `${root}packages/shared/src/personal-project-default.ts`
      },
      {
        find: "@koed-labs/shared/personal-local-folders",
        replacement: `${root}packages/shared/src/personal-local-folders.ts`
      },
      {
        find: "@koed-labs/shared/repository-review",
        replacement: `${root}packages/shared/src/repository-review.ts`
      },
      {
        find: "@koed-labs/shared/repository-recall",
        replacement: `${root}packages/shared/src/repository-recall.ts`
      },
      {
        find: "@koed-labs/shared/collaboration-client-runtime",
        replacement: `${root}packages/shared/src/collaboration-client-runtime.ts`
      },
      {
        find: "@koed-labs/shared/collaboration",
        replacement: `${root}packages/shared/src/collaboration-contract.ts`
      },
      {
        find: "@koed-labs/shared/durable-realtime",
        replacement: `${root}packages/shared/src/durable-realtime.ts`
      },
      {
        find: "@koed-labs/shared/execution-checkout",
        replacement: `${root}packages/shared/src/execution-checkout.ts`
      },
      {
        find: "@koed-labs/shared/personal-desktop",
        replacement: `${root}packages/shared/src/personal-desktop-contract.ts`
      },
      {
        find: "@koed-labs/shared/resource-profiles",
        replacement: `${root}packages/shared/src/resource-profiles.ts`
      },
      {
        find: "@koed-labs/shared/env-file",
        replacement: `${root}packages/shared/src/env-file.ts`
      },
      {
        find: "@koed-labs/shared/private-network",
        replacement: `${root}packages/shared/src/private-network.ts`
      },
      {
        find: "@koed-labs/shared/secure-upstream-fetch",
        replacement: `${root}packages/shared/src/secure-upstream-fetch.ts`
      },
      {
        find: "@koed-labs/shared/ai-client-contract",
        replacement: `${root}packages/shared/src/ai-client-contract.ts`
      },
      {
        find: "@koed-labs/core/recommendations",
        replacement: `${root}packages/core/src/recommendations/index.ts`
      },
      {
        find: "@koed-labs/core",
        replacement: `${root}packages/core/src/index.ts`
      },
      {
        find: "@koed-labs/db",
        replacement: `${root}packages/db/src/index.ts`
      },
      {
        find: "@koed-labs/mcp-server/codex-historical-batch",
        replacement: `${root}packages/mcp-server/src/codex-historical-batch.ts`
      },
      {
        find: "@koed-labs/mcp-server/codex-transcript-parser",
        replacement: `${root}packages/mcp-server/src/codex-transcript-parser.ts`
      },
      {
        find: "@koed-labs/mcp-server/claude-transcript-parser",
        replacement: `${root}packages/mcp-server/src/claude-transcript-parser.ts`
      },
      {
        find: "@koed-labs/mcp-server/pi-session-parser",
        replacement: `${root}packages/mcp-server/src/pi-session-parser.ts`
      },
      {
        find: "@koed-labs/mcp-server/grok-build-journal",
        replacement: `${root}packages/mcp-server/src/grok-build-journal.ts`
      },
      {
        find: "@koed-labs/mcp-server/antigravity-transcript-adapter",
        replacement: `${root}packages/mcp-server/src/antigravity-transcript-adapter.ts`
      },
      {
        find: "@koed-labs/mcp-server/managed-conversation-command-types",
        replacement: `${root}packages/mcp-server/src/managed-conversation-command-types.ts`
      },
      {
        find: "@koed-labs/mcp-server/runtime-contracts",
        replacement: `${root}packages/mcp-server/src/runtime-contracts.ts`
      },
      {
        find: "@koed-labs/mcp-server/claude-agent-sdk-environment",
        replacement: `${root}packages/mcp-server/src/claude-agent-sdk-environment.ts`
      },
      {
        find: "@koed-labs/mcp-server/process-execution",
        replacement: `${root}packages/mcp-server/src/process-execution.ts`
      },
      {
        find: "@koed-labs/mcp-server/memory-answer-presentation",
        replacement: `${root}packages/mcp-server/integrations/pi/memory-answer-presentation.mjs`
      },
      {
        find: "@koed-labs/mcp-server",
        replacement: `${root}packages/mcp-server/src/index.ts`
      },
      {
        find: /^@koed-labs\/server$/,
        replacement: `${root}packages/koed-server/src/index.ts`
      },
      {
        find: /^@koed-labs\/worker\/(command-discovery-adapter(?:-codex|-claude|-pi)?)$/,
        replacement: `${root}apps/worker/src/$1.ts`
      },
      {
        find: "@koed-labs/worker/embedding-workflow",
        replacement: `${root}apps/worker/src/embedding-workflow.ts`
      },
      {
        find: /^@koed-labs\/shared$/,
        replacement: `${root}packages/shared/src/index.ts`
      }
    ]
  },
  test: {
    // Ignored dependency snapshots and preview checkouts are not test sources.
    exclude: [...configDefaults.exclude, "scratch/**", ".pnpm-store/**"],
    globals: true,
    setupFiles: [`${root}scripts/vitest-react-setup.mjs`],
    environment: "node",
    include: ["**/*.test.ts", "**/*.test.tsx"],
    testTimeout: 15_000
  }
});
