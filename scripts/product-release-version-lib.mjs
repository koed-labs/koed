import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import parseChangeset from "@changesets/parse";
import { parse } from "yaml";
import { assertKoedReleaseVersion } from "../packages/koed/release-version.mjs";
import { compareVersions } from "./release-promotion-lib.mjs";

export const productReleasePackagePath = "packages/koed/package.json";

export const synchronizedProductPackagePaths = [
  ["root package", "package.json"],
  ["Desktop package", "apps/desktop/package.json"]
];

export const publicProductReleasePackage = "@koed-labs/server";
export const productReleaseFixedGroup = [
  "@koed-labs/koed",
  publicProductReleasePackage
];

export const internalWorkspacePackageNames = [
  "@koed-labs/api",
  "@koed-labs/app-runtime-stage",
  "@koed-labs/core",
  "@koed-labs/db",
  "@koed-labs/desktop",
  "@koed-labs/embedding-service",
  "@koed-labs/evals",
  "@koed-labs/mcp-server",
  "@koed-labs/privacy-service",
  "@koed-labs/shared",
  "@koed-labs/ui",
  "@koed-labs/worker"
];

const readJson = (root, relativePath) =>
  JSON.parse(readFileSync(resolve(root, relativePath), "utf8"));

const discoverWorkspacePackageNames = (root) =>
  ["apps", "packages"].flatMap((workspaceRoot) =>
    readdirSync(resolve(root, workspaceRoot), { withFileTypes: true }).flatMap(
      (entry) => {
        if (!entry.isDirectory()) return [];
        const relativePath = `${workspaceRoot}/${entry.name}/package.json`;
        if (!existsSync(resolve(root, relativePath))) return [];
        const name = readJson(root, relativePath).name;
        if (typeof name !== "string" || name.length === 0) {
          throw new Error(
            `Workspace package has no valid name: ${relativePath}`
          );
        }
        return [name];
      }
    )
  );

export const readProductReleaseVersion = (root) =>
  assertKoedReleaseVersion(
    readJson(root, productReleasePackagePath).version,
    productReleasePackagePath
  );

export const syncProductPackageVersions = (root) => {
  const version = readProductReleaseVersion(root);
  const serverVersion = readJson(
    root,
    "packages/koed-server/package.json"
  ).version;
  if (serverVersion !== version) {
    throw new Error(
      `Fixed Changesets release versions differ: ${publicProductReleasePackage} is ${String(serverVersion)}; @koed-labs/koed is ${version}. Run Changesets before synchronizing release artifacts.`
    );
  }
  const changed = [];
  for (const [label, relativePath] of synchronizedProductPackagePaths) {
    const packageJson = readJson(root, relativePath);
    if (packageJson.version === version) continue;
    packageJson.version = version;
    writeFileSync(
      resolve(root, relativePath),
      `${JSON.stringify(packageJson, null, 2)}\n`
    );
    changed.push({ label, relativePath });
  }
  return { changed, version };
};

export const assertProductPackageVersions = (root) => {
  const version = readProductReleaseVersion(root);
  const mismatches = synchronizedProductPackagePaths.flatMap(
    ([label, relativePath]) => {
      const actual = readJson(root, relativePath).version;
      return actual === version
        ? []
        : [
            `${label} (${relativePath}) is ${String(actual)}; expected ${version}`
          ];
    }
  );
  const serverVersion = readJson(
    root,
    "packages/koed-server/package.json"
  ).version;
  if (serverVersion !== version) {
    mismatches.push(
      `public server package (packages/koed-server/package.json) is ${String(serverVersion)}; expected fixed-group version ${version}`
    );
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Koed product release versions are out of sync:\n- ${mismatches.join("\n- ")}\nRun Changesets before \`pnpm release:version\` to synchronize release artifacts.`
    );
  }
  return version;
};

// A manifest edit without a version bump must never resume a draft from
// another commit. Compare the push endpoints, even if main has moved on.
export const releaseVersionForPush = (root, previous) => {
  const version = assertProductPackageVersions(root);
  assertKoedReleaseVersion(previous, "Previous product version");
  if (version === previous) return "";
  if (/[+-]/.test(version) || compareVersions(version, previous) <= 0) {
    throw new Error("Expected a newer stable product version.");
  }
  const pending = readdirSync(resolve(root, ".changeset")).filter(
    (name) => name !== "README.md" && name.endsWith(".md")
  );
  if (pending.length) {
    throw new Error(
      "Unconsumed changesets in release commit: " + pending.join(", ")
    );
  }
  return version;
};

const assertChangesetPackages = (root, ignored) => {
  const directory = resolve(root, ".changeset");
  const failures = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".md") || name === "README.md") continue;
    const contents = readFileSync(resolve(directory, name), "utf8");
    let releases;
    try {
      releases = parseChangeset(contents).releases;
    } catch (error) {
      throw new Error(`Invalid changeset frontmatter: ${name}`, {
        cause: error
      });
    }
    for (const release of releases) {
      if (ignored.has(release.name)) failures.push(`${name}: ${release.name}`);
    }
  }
  if (failures.length) {
    throw new Error(
      `Changesets must not target ignored packages:\n- ${failures.join("\n- ")}`
    );
  }
};

export const assertChangesetReleasePolicy = (root) => {
  const config = readJson(root, ".changeset/config.json");
  const ignored = new Set(Array.isArray(config.ignore) ? config.ignore : []);
  const classifiedPackages = new Set(internalWorkspacePackageNames);
  const unclassifiedPackages = discoverWorkspacePackageNames(root).filter(
    (packageName) =>
      packageName !== "@koed-labs/koed" &&
      packageName !== publicProductReleasePackage &&
      !classifiedPackages.has(packageName)
  );
  if (unclassifiedPackages.length > 0) {
    throw new Error(
      `Internal workspace packages are missing from the release policy:\n- ${unclassifiedPackages.join("\n- ")}`
    );
  }
  const fixedGroups = Array.isArray(config.fixed) ? config.fixed : [];
  const coordinatedGroup = fixedGroups.find(
    (group) =>
      Array.isArray(group) &&
      group.length === productReleaseFixedGroup.length &&
      productReleaseFixedGroup.every((packageName) =>
        group.includes(packageName)
      )
  );
  if (!coordinatedGroup) {
    throw new Error(
      `Changesets must fixed-version @koed-labs/koed and ${publicProductReleasePackage} together.`
    );
  }
  if (config.access !== "public") {
    throw new Error("Changesets access must be public for the server release.");
  }
  if (ignored.has(publicProductReleasePackage)) {
    throw new Error(
      `Changesets must not ignore ${publicProductReleasePackage}.`
    );
  }
  const server = readJson(root, "packages/koed-server/package.json");
  if (server.name !== publicProductReleasePackage || server.private !== true) {
    throw new Error(
      `Changesets must classify ${publicProductReleasePackage} as the private source workspace for the assembled public server release unit.`
    );
  }
  const missing = internalWorkspacePackageNames.filter(
    (packageName) => !ignored.has(packageName)
  );
  if (missing.length > 0) {
    throw new Error(
      `Changesets must ignore internal Koed workspace packages:\n- ${missing.join("\n- ")}`
    );
  }
  if (ignored.has("@koed-labs/koed")) {
    throw new Error(
      "Changesets must not ignore the @koed-labs/koed release unit."
    );
  }
  assertChangesetPackages(root, ignored);
  return true;
};

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const parseWorkflow = (root, relativePath) => {
  const workflow = parse(readFileSync(resolve(root, relativePath), "utf8"));
  if (!isRecord(workflow)) {
    throw new Error(`Invalid GitHub Actions workflow: ${relativePath}`);
  }
  return workflow;
};

const findWorkflowJob = (workflow, jobId, relativePath, failures) => {
  const jobs = isRecord(workflow.jobs) ? workflow.jobs : {};
  const job = jobs[jobId];
  if (!isRecord(job)) {
    failures.push(`${relativePath} must define the ${jobId} job`);
    return undefined;
  }
  return job;
};

const findWorkflowStep = (job, stepName, jobId, failures) => {
  const matches = (Array.isArray(job?.steps) ? job.steps : []).filter(
    (step) => isRecord(step) && step.name === stepName
  );
  if (matches.length !== 1) {
    failures.push(
      `${jobId} must contain exactly one ${JSON.stringify(stepName)} step`
    );
    return undefined;
  }
  return matches[0];
};

const jobNeedsRelease = (job) =>
  job?.needs === "release" ||
  (Array.isArray(job?.needs) && job.needs.includes("release"));

const executableRun = (step) =>
  typeof step?.run === "string"
    ? step.run
        .split(/\r?\n/)
        .filter((line) => !/^\s*#/.test(line))
        .join("\n")
    : "";

const releaseVersionExpression = "${{ needs.release.outputs.version }}";
const releaseVersionArgumentPattern =
  /--version\s+["']?\$\{\{\s*needs\.release\.outputs\.version\s*\}\}["']?/;

export const assertReleaseWorkflowVersionPropagation = (root) => {
  const failures = [];
  const releaseWorkflowPath = ".github/workflows/release.yml";
  const workflow = parseWorkflow(root, releaseWorkflowPath);

  const releaseJob = findWorkflowJob(
    workflow,
    "release",
    releaseWorkflowPath,
    failures
  );
  const versionPath = ".github/workflows/version.yml";
  const versionJob = findWorkflowJob(
    parseWorkflow(root, versionPath),
    "version",
    versionPath,
    failures
  );
  const changesetsStep = findWorkflowStep(
    versionJob,
    "Create release pull request",
    "version",
    failures
  );
  if (
    typeof changesetsStep?.uses !== "string" ||
    !changesetsStep.uses.startsWith("changesets/action@") ||
    !isRecord(changesetsStep?.with) ||
    changesetsStep.with.version !== "pnpm release:version"
  ) {
    failures.push(
      "version/Create release pull request must run changesets/action with pnpm release:version"
    );
  }
  const productStep = findWorkflowStep(
    releaseJob,
    "Read product version",
    "release",
    failures
  );
  if (
    productStep?.id !== "product" ||
    !executableRun(productStep).includes("packages/koed/package.json") ||
    !/echo\s+["']?version=\$\{version\}["']?\s*>>\s*["']?\$\{GITHUB_OUTPUT\}["']?/.test(
      executableRun(productStep)
    )
  ) {
    failures.push(
      "release/Read product version must read packages/koed/package.json and publish the product step version"
    );
  }
  if (
    !isRecord(releaseJob?.outputs) ||
    releaseJob.outputs.version !== "${{ steps.product.outputs.version }}"
  ) {
    failures.push("release must export the product step version");
  }

  const releaseConsumers = [
    {
      jobId: "standalone-koed-server-release-assets",
      stepName: "Build standalone koed-server package",
      commandPattern: /\bpnpm\s+koed-server:package\b/
    },
    {
      jobId: "standalone-koed-server-release-metadata",
      stepName: "Write release artifact metadata",
      commandPattern:
        /\bnode\s+scripts\/write-koed-release-artifact-metadata\.mjs\b/
    },
    {
      jobId: "linux-native-packages",
      stepName: "Stage archives and create the CLI download catalog",
      commandPattern: /\bnode\s+scripts\/native-runtime\/stage-release\.mjs\b/,
      versionArgumentPattern:
        /stage-release\.mjs\s+["']?\$\{\{\s*needs\.release\.outputs\.version\s*\}\}["']?/
    }
  ];
  for (const {
    jobId,
    stepName,
    commandPattern,
    versionArgumentPattern = releaseVersionArgumentPattern
  } of releaseConsumers) {
    const job = findWorkflowJob(workflow, jobId, releaseWorkflowPath, failures);
    if (job && !jobNeedsRelease(job)) {
      failures.push(`${jobId} must depend on the release job`);
    }
    const step = findWorkflowStep(job, stepName, jobId, failures);
    const run = executableRun(step);
    if (!commandPattern.test(run) || !versionArgumentPattern.test(run)) {
      failures.push(
        `${jobId}/${stepName} must pass the release job version to its builder`
      );
    }
  }

  // The macOS native runtime is built once in the freeze job and shared by
  // Desktop and the standalone Server core.
  const desktopJobId = "frozen-macos-native-runtime";
  const desktopJob = findWorkflowJob(
    workflow,
    desktopJobId,
    releaseWorkflowPath,
    failures
  );
  if (desktopJob && !jobNeedsRelease(desktopJob)) {
    failures.push(`${desktopJobId} must depend on the release job`);
  }
  const desktopStep = findWorkflowStep(
    desktopJob,
    "Build native runtime artifact",
    desktopJobId,
    failures
  );
  if (
    !isRecord(desktopStep?.env) ||
    desktopStep.env.KOED_NATIVE_RUNTIME_VERSION !== releaseVersionExpression ||
    !/\bpnpm\s+native-runtime:build:macos-arm64\b/.test(
      executableRun(desktopStep)
    )
  ) {
    failures.push(
      `${desktopJobId}/Build native runtime artifact must pass the release job version`
    );
  }

  if (failures.length > 0) {
    throw new Error(
      `The release workflows do not propagate the Koed product version:\n- ${failures.join("\n- ")}`
    );
  }
  return true;
};
