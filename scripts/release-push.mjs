import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  productReleasePackagePath,
  publicProductReleasePackage,
  releaseVersionForPush
} from "./product-release-version-lib.mjs";

export const productOutputs = (root, previous) => {
  const version = releaseVersionForPush(root, previous);
  return version ? { version, tag: `v${version}`, previous } : {};
};

const readLatest = async () => {
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(publicProductReleasePackage)}/latest`,
    { signal: AbortSignal.timeout(30000) }
  );
  if (!response.ok)
    throw new Error(`npm latest returned HTTP ${response.status}.`);
  return (await response.json()).version;
};

// Stable release runs are serialized by arrival, which can differ from merge order.
// Fail before creating or resuming a draft, releasing the lock for the older run.
export const releaseOutputs = async (
  releases,
  { VERSION, PREVIOUS, GITHUB_SHA, SUPERSEDE_SHA },
  latest = readLatest
) => {
  const release = releases.find((item) => item.tag_name === `v${VERSION}`);
  if (release) {
    if (
      !Number.isSafeInteger(release.id) ||
      release.id <= 0 ||
      typeof release.draft !== "boolean"
    )
      throw new Error("Invalid GitHub release identity.");
    if (!release.draft)
      return { exists: true, release_id: release.id, draft: false };
    if (release.target_commitish !== GITHUB_SHA)
      throw new Error("Refusing to resume a draft from another commit.");
  }

  if (/^[a-f0-9]{40}$/.test(GITHUB_SHA) && SUPERSEDE_SHA === GITHUB_SHA) {
    console.warn(
      `::warning::v${VERSION} supersedes v${PREVIOUS} at ${GITHUB_SHA}.`
    );
  } else {
    const predecessor = releases.find(
      (item) => item.tag_name === `v${PREVIOUS}`
    );
    if (
      predecessor?.draft !== false ||
      predecessor.prerelease !== false ||
      !predecessor.published_at ||
      (await latest()) !== PREVIOUS
    ) {
      throw new Error(
        `v${PREVIOUS} must be published on GitHub and npm latest before v${VERSION}. Retry this run after publication.`
      );
    }
  }

  return release
    ? { exists: true, release_id: release.id, draft: true }
    : { exists: false };
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { BEFORE, GITHUB_OUTPUT } = process.env;
  let outputs;
  switch (process.argv[2]) {
    case "version": {
      if (!/^[a-f0-9]{40}$/.test(BEFORE))
        throw new Error("Invalid push base SHA.");
      const previous = JSON.parse(
        execFileSync(
          "git",
          ["show", `${BEFORE}:${productReleasePackagePath}`],
          { encoding: "utf8" }
        )
      ).version;
      outputs = productOutputs(process.cwd(), previous);
      break;
    }
    case "lookup":
      outputs = await releaseOutputs(
        JSON.parse(readFileSync(0, "utf8")).flat(),
        process.env
      );
      break;
    default:
      throw new Error("Expected version or lookup.");
  }
  for (const [name, value] of Object.entries(outputs))
    appendFileSync(GITHUB_OUTPUT, `${name}=${value}\n`);
}
