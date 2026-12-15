import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { spawnPnpm } from "./spawn-pnpm.mjs";

export const appRuntimePackages = [
  { directory: "api", package: "@koed-labs/api", entries: ["dist/index.js"] },
  {
    directory: "worker",
    package: "@koed-labs/worker",
    entries: ["dist/index.js"]
  },
  {
    directory: "embedding-service",
    package: "@koed-labs/embedding-service",
    entries: ["dist/index.js"]
  },
  {
    directory: "privacy-service",
    package: "@koed-labs/privacy-service",
    entries: ["dist/index.js"]
  },
  {
    directory: "mcp-server",
    package: "@koed-labs/mcp-server",
    entries: [
      "dist/cli.js",
      "dist/capture-hook.js",
      "dist/codex-memory-hook.js",
      "dist/local-runtime-cli.js"
    ]
  },
  {
    directory: "koed-server",
    package: "@koed-labs/server",
    entries: ["dist/cli.js"]
  }
];

const codexGuidanceSource =
  "node_modules/@koed-labs/mcp-server/dist/prompts/codex-global-agent-guidance.md";
const codexGuidanceTarget =
  "mcp-server/dist/prompts/codex-global-agent-guidance.md";

const removeBinDirectories = (dir) => {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory() && entry.name === ".bin") {
      rmSync(path, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      removeBinDirectories(path);
    }
  }
};

const wrapperSource = (packageName, entry) =>
  [
    "#!/usr/bin/env node",
    'import { fileURLToPath } from "node:url";',
    `const entry = new URL(${JSON.stringify(`../../node_modules/${packageName}/${entry}`)}, import.meta.url);`,
    "process.argv[1] = fileURLToPath(entry);",
    "await import(entry.href);",
    ""
  ].join("\n");

const licensePattern = /^(?:licen[cs]e|notice|copying)(?:\.|$)/i;
const prunableDirectoryPattern =
  /^(?:\.changeset|\.circleci|\.claude|\.github|__tests__|test|tests|example|examples|docs?|benchmark|benchmarks)$/i;
const prunableFilePattern =
  /^(?:\.gitkeep|\.pnpm-.*|dockerfile(?:\..*)?|binding\.gyp|makefile|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|tsconfig(?:\..*)?\.json)$/i;

const containsLicense = (dir) =>
  readdirSync(dir, { withFileTypes: true }).some((entry) =>
    entry.isDirectory()
      ? containsLicense(resolve(dir, entry.name))
      : licensePattern.test(entry.name)
  );

const pruneNonRuntimeFiles = (dir) => {
  const normalizedDir = dir.replaceAll("\\", "/");
  if (normalizedDir.includes("/mcp-server/dist/prompts")) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (prunableDirectoryPattern.test(entry.name)) {
        if (containsLicense(path)) pruneNonRuntimeFiles(path);
        else rmSync(path, { recursive: true, force: true });
      } else {
        pruneNonRuntimeFiles(path);
      }
      if (existsSync(path) && readdirSync(path).length === 0) {
        rmSync(path, { recursive: true, force: true });
      }
    } else if (
      entry.isFile() &&
      !licensePattern.test(entry.name) &&
      (prunableFilePattern.test(entry.name) ||
        entry.name === ".env.example" ||
        entry.name.endsWith(".tsbuildinfo") ||
        entry.name.endsWith(".d.ts") ||
        entry.name.endsWith(".map") ||
        entry.name.endsWith(".ts") ||
        entry.name.endsWith(".c") ||
        entry.name.endsWith(".cc") ||
        entry.name.endsWith(".cpp") ||
        entry.name.endsWith(".h") ||
        entry.name.endsWith(".hpp") ||
        entry.name.endsWith(".gyp") ||
        entry.name.endsWith(".gypi") ||
        entry.name.toLowerCase().endsWith(".md"))
    ) {
      rmSync(path, { force: true });
    }
  }
};

const pruneKnownBuildSources = (runtimeRoot) => {
  for (const path of [
    "node_modules/@anthropic-ai/sdk/src",
    "node_modules/msgpackr-extract/src",
    "node_modules/sharp/src"
  ]) {
    rmSync(resolve(runtimeRoot, path), { recursive: true, force: true });
  }
};

export const packageDirectories = (nodeModules) => {
  const result = [];
  const visitModules = (root) => {
    if (!existsSync(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const path = resolve(root, entry.name);
      if (entry.name.startsWith("@")) {
        for (const child of readdirSync(path, { withFileTypes: true })) {
          if (child.isDirectory()) result.push(resolve(path, child.name));
        }
      } else {
        result.push(path);
      }
    }
  };
  visitModules(nodeModules);
  for (let index = 0; index < result.length; index += 1) {
    visitModules(resolve(result[index], "node_modules"));
  }
  return result;
};

const writeThirdPartyInventory = (runtimeRoot) => {
  const inventory = packageDirectories(resolve(runtimeRoot, "node_modules"))
    .flatMap((directory) => {
      const manifestPath = resolve(directory, "package.json");
      if (!existsSync(manifestPath)) return [];
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (
        typeof manifest.name !== "string" ||
        typeof manifest.version !== "string"
      )
        return [];
      const licenses = readdirSync(directory)
        .filter((name) => licensePattern.test(name))
        .sort();
      return [
        {
          name: manifest.name,
          version: manifest.version,
          license: manifest.license ?? null,
          files: licenses
        }
      ];
    })
    .toSorted(
      (a, b) =>
        a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
    );
  writeFileSync(
    resolve(runtimeRoot, "third-party-notices.json"),
    `${JSON.stringify({ schemaVersion: 1, packages: inventory })}\n`
  );
};

export const finalizeStagedAppRuntime = (
  runtimeRoot,
  { unsignedWindowsDesktop = false } = {}
) => {
  // Runtime archives cannot carry authority over their own manifests. Do this
  // before inventory/archive generation, never by excluding files from hashes.
  const catalogModule = resolve(
    runtimeRoot,
    "node_modules/@koed-labs/server/dist/component-manifest-catalog-data.js"
  );
  if (existsSync(catalogModule)) {
    // pnpm deploy hard-links injected workspace files. Unlink first so the
    // workspace build that Desktop packages keeps its embedded catalog.
    rmSync(catalogModule);
    writeFileSync(
      catalogModule,
      "export const productionComponentManifestCatalog = null;\n"
    );
  }
  // Only installed Windows Desktop services reopen the registered home.
  // Standalone archives and development loaders never get that capability.
  const loaders = {
    "windows-installed": [
      "installedWindowsAddons",
      "reopenInstalledWindowsServer",
      "reopenInstalledWindowsCli",
      "prepareInstalledWindowsDesktop",
      "installedWindowsProfileRequest"
    ],
    "windows-development": [
      "reopenWindowsDevelopmentServer",
      "prepareWindowsDevelopmentDesktop",
      "windowsDevelopmentRequest"
    ]
  };
  for (const [name, entrypoints] of Object.entries(loaders)) {
    if (name === "windows-installed" && unsignedWindowsDesktop) continue;
    const file = resolve(
      runtimeRoot,
      "node_modules/@koed-labs/shared/dist",
      name + ".js"
    );
    if (!existsSync(file)) continue;
    if (!lstatSync(file).isFile())
      throw new Error(`Expected a regular ${name} entry.`);
    rmSync(file);
    writeFileSync(
      file,
      'function unavailable() { throw new Error("A service cannot open a Windows Desktop profile."); }\n' +
        `export { ${entrypoints.map((entry) => "unavailable as " + entry).join(", ")} };\n`,
      { flag: "wx" }
    );
  }
  removeBinDirectories(resolve(runtimeRoot, "node_modules"));
  rmSync(resolve(runtimeRoot, "node_modules", ".pnpm"), {
    recursive: true,
    force: true
  });
  rmSync(resolve(runtimeRoot, "node_modules", ".modules.yaml"), {
    force: true
  });
  rmSync(resolve(runtimeRoot, "package.json"), { force: true });
  for (const service of appRuntimePackages) {
    for (const entry of service.entries) {
      const target = resolve(runtimeRoot, service.directory, entry);
      mkdirSync(resolve(target, ".."), { recursive: true });
      writeFileSync(target, wrapperSource(service.package, entry));
      chmodSync(target, 0o755);
    }
  }

  const requiredSharedFiles = [
    "node_modules/@koed-labs/api/dist/browser-approval/index.html",
    "node_modules/@koed-labs/db/dist/index.js",
    "node_modules/@koed-labs/db/dist/connection.js",
    "node_modules/@koed-labs/db/dist/user-api-token-repository.js",
    "node_modules/@koed-labs/db/drizzle/meta/_journal.json",
    "node_modules/@koed-labs/mcp-server/dist/prompts/mcp-server-instructions.md",
    codexGuidanceSource,
    "node_modules/@koed-labs/mcp-server/integrations/pi/package.json",
    "node_modules/@koed-labs/mcp-server/integrations/pi/extensions/koed.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/extensions/structured-result.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/koed-home.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/runtime-client.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/memory-answer-delivery-policy.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/memory-answer-delivery-policy.d.mts",
    "node_modules/@koed-labs/mcp-server/integrations/pi/pi-memory-delivery.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/pi-memory-delivery.d.mts",
    "node_modules/@koed-labs/mcp-server/integrations/pi/managed-rpc-host.mjs",
    "node_modules/@koed-labs/mcp-server/integrations/pi/managed-permissions.mjs"
  ];
  const missing = requiredSharedFiles.filter(
    (entry) => !existsSync(resolve(runtimeRoot, entry))
  );
  if (missing.length > 0) {
    throw new Error(
      `Shared app-runtime staging is missing: ${missing.join(", ")}`
    );
  }
  const guidanceTarget = resolve(runtimeRoot, codexGuidanceTarget);
  mkdirSync(resolve(guidanceTarget, ".."), { recursive: true });
  writeFileSync(
    guidanceTarget,
    readFileSync(resolve(runtimeRoot, codexGuidanceSource))
  );

  const invalid = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) invalid.push(path);
      else if (stat.isDirectory()) visit(path);
      else if (!stat.isFile()) invalid.push(path);
    }
  };
  visit(runtimeRoot);
  if (invalid.length > 0) {
    throw new Error(
      `Shared app-runtime staging contains unsupported entries:\n${invalid.slice(0, 20).join("\n")}`
    );
  }
  return {
    runtimeRoot,
    required: [
      ...appRuntimePackages.flatMap((service) =>
        service.entries.map((entry) => `${service.directory}/${entry}`)
      ),
      ...requiredSharedFiles,
      codexGuidanceTarget
    ]
  };
};

export const pruneSharedAppRuntimeMetadata = (runtimeRoot) => {
  writeThirdPartyInventory(runtimeRoot);
  pruneKnownBuildSources(runtimeRoot);
  pruneNonRuntimeFiles(runtimeRoot);
};

export const stageSharedAppRuntime = ({
  repoRoot,
  runtimeRoot,
  unsignedWindowsDesktop = false
}) => {
  rmSync(runtimeRoot, { recursive: true, force: true });
  mkdirSync(resolve(runtimeRoot, ".."), { recursive: true });
  const result = spawnPnpm(
    [
      "--config.node-linker=hoisted",
      "--config.inject-workspace-packages=true",
      "--filter",
      "@koed-labs/app-runtime-stage",
      "deploy",
      "--frozen-lockfile",
      "--prod",
      runtimeRoot
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        PATH: [dirname(process.execPath), process.env.PATH]
          .filter(Boolean)
          .join(delimiter)
      }
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Shared app-runtime deployment failed with ${result.status ?? 1}`
    );
  }
  return finalizeStagedAppRuntime(runtimeRoot, { unsignedWindowsDesktop });
};
