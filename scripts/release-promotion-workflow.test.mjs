import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const release = readFileSync(
  resolve(root, ".github/workflows/release.yml"),
  "utf8"
);

test("release publishes split Linux native packages without the combined archive job", () => {
  const { jobs } = parse(release);
  assert.doesNotMatch(
    release,
    /native-runtime-linux-x64|native-runtime:build:linux-x64/
  );
  const native = jobs["linux-native-packages"];
  assert.ok(
    native.steps.some(
      (step) => step.with?.name === "koed-linux-native-packages"
    )
  );
  assert.ok(
    native.steps.some((step) => step.run?.includes("release-native/*"))
  );
  for (const [name, job] of Object.entries(jobs)) {
    const needs = Array.isArray(job.needs)
      ? job.needs
      : job.needs
        ? [job.needs]
        : [];
    for (const dependency of needs)
      assert.ok(jobs[dependency], `${name}: missing dependency ${dependency}`);
  }
  const publication = jobs["publish-release"].steps
    .map((step) => step.run ?? "")
    .join("\n");
  for (const asset of [
    "native-runtime-catalog.json",
    "native-core-manifest.json",
    "native-cuda-manifest.json",
    "koed-native-core-*-linux-x64.tar.gz",
    "koed-native-cuda-*-linux-x64.tar.gz"
  ])
    assert.ok(publication.includes(asset), `publication must require ${asset}`);
});

test("candidate verification has read-only artifact access and no persisted credentials", () => {
  const { jobs } = parse(release);
  const identity = jobs["reviewed-release-identity"];
  const verification = jobs["verify-release-candidate"];
  assert.ok(identity, "missing independent build identity job");
  assert.deepEqual(verification.permissions, {
    contents: "write",
    actions: "read"
  });
  const checkout = verification.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@")
  );
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(
    verification.steps.find((step) => step.run?.includes("--verify-only")).env
      .GH_TOKEN,
    "${{ secrets.GITHUB_TOKEN }}"
  );
  assert.equal(jobs["publish-release"].permissions.contents, "write");
  assert.equal(jobs["publish-release"].permissions["id-token"], "write");
  assert.equal(verification.environment, undefined);
  assert.equal(verification.permissions["id-token"], undefined);
  assert.equal(JSON.stringify(verification.steps).includes("NPM_TOKEN"), false);
  assert.ok(verification.needs.includes("reviewed-release-identity"));
  assert.ok(jobs["publish-release"].needs.includes("verify-release-candidate"));
  assert.equal(
    verification.steps.some((step) => step.env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
    false
  );
  const verifyStep = verification.steps.find((step) =>
    step.run?.includes("--verify-only")
  );
  assert.ok(verifyStep);
  assert.ok(verifyStep.run.includes("--identity-artifact-id"));
  assert.doesNotMatch(release, /KOED_MACOS_APPROVED_INVENTORY_SHA256/);
  assert.doesNotMatch(verifyStep.run, /approved-macos-inventory/);
  assert.ok(identity.steps.some((step) => step.id === "identity-upload"));
});

test("reviewed identity comes from immutable build artifacts, not candidate draft; publication retains separate approval", () => {
  const { jobs } = parse(release);
  const identity = jobs["reviewed-release-identity"];
  const hashStep = identity.steps.find((step) => step.id === "identity");
  assert.match(hashStep.run, /scripts\/reviewed-build-identity\.mjs/);
  assert.doesNotMatch(
    identity.steps.map((step) => step.run ?? "").join("\n"),
    /releases\/|release download|release view/
  );
  assert.ok(
    jobs["verify-release-candidate"].steps.some((step) =>
      step.run?.includes("scripts/component-pin-rehearsal.mjs")
    )
  );
  const publication = jobs["publish-release"].steps.find((step) =>
    step.run?.includes("node scripts/release-promotion-adapter.mjs")
  );
  assert.equal(jobs["publish-release"].environment, "production");
  assert.equal(publication.env.KOED_RELEASE_PROMOTION_APPROVED, undefined);
  assert.equal(
    publication.env.KOED_NPM_PUBLICATION_AUTHORIZED,
    "${{ vars.KOED_NPM_PUBLICATION_AUTHORIZED }}"
  );
  assert.match(publication.run, /--expected-build-sha256/);
  assert.doesNotMatch(publication.run, /approved-macos-inventory/);
  const signed = jobs["signed-desktop-release-assets"];
  const desktop = (signed ?? jobs["unsigned-desktop-release-assets"]).steps;
  const retained = desktop.findIndex(
    (step) => step.with?.name === "koed-desktop-final-assets"
  );
  assert.ok(retained >= 0, "Desktop job retains final bytes");
  // Retain only after signing/notarization/sealing, integrity and composition
  // checks, so the protected identity binds the bytes that are published.
  for (const marker of signed
    ? [
        "desktop:package:release",
        "verify-macos-package",
        "inspect-desktop-artifact"
      ]
    : ["verify-packaged-component-catalog", "inspect-desktop-artifact"]) {
    const index = desktop.findIndex((step) => step.run?.includes(marker));
    assert.ok(index >= 0, `missing Desktop check: ${marker}`);
    assert.ok(
      retained > index,
      `final Desktop bytes retained before ${marker}`
    );
  }
  assert.match(
    desktop[retained].with.path,
    signed
      ? /koed-desktop-macos-arm64\.sha256/
      : /koed-desktop-macos-arm64-unsigned\.sha256/
  );
});

test("Linux final artifacts are mandatory for identity and publication", () => {
  const { jobs } = parse(release);
  const identity = jobs["reviewed-release-identity"];
  const publication = jobs["publish-release"];
  assert.ok(identity.needs.includes("linux-desktop-release-assets"));
  assert.ok(publication.needs.includes("linux-desktop-release-assets"));
  assert.ok(
    identity.steps.some((step) =>
      step.run?.includes('"koed-desktop-linux-final-assets"')
    )
  );
  const required = publication.steps.find(
    (step) => step.name === "Verify required release assets"
  );
  assert.match(required.run, /Koed-\$\{VERSION\}-x86_64\.AppImage/);
  assert.match(required.run, /koed-desktop-linux-x64\.sha256/);
  assert.ok(
    jobs["verify-release-candidate"].needs.includes("reviewed-release-identity")
  );
});

test("desktop recovery is absent or fails closed until its source is authenticated", () => {
  const path = resolve(root, ".github/workflows/release-desktop-assets.yml");
  if (!existsSync(path)) return;
  const { jobs } = parse(readFileSync(path, "utf8"));
  assert.equal(
    jobs["recover-desktop-assets"].if,
    "${{ github.event_name == 'desktop-recovery-disabled' }}"
  );
});

test("production uses an npm version that supports OIDC dist-tag promotion", () => {
  const { jobs } = parse(release);
  const steps = jobs["publish-release"].steps;
  const provision = steps.findIndex((step) =>
    step.run?.includes("npm install --global npm@11.21.0")
  );
  const publish = steps.findIndex((step) =>
    step.run?.includes("scripts/release-promotion-adapter.mjs")
  );
  assert.ok(provision >= 0 && provision < publish);
});

test("protected identity downloads flatten artifact-ID layout to expected CLI path", () => {
  const { jobs } = parse(release);
  for (const jobName of ["verify-release-candidate", "publish-release"]) {
    const job = jobs[jobName];
    const download = job.steps.find((step) =>
      step.with?.["artifact-ids"]?.includes(
        "needs.reviewed-release-identity.outputs.artifact_id"
      )
    );
    assert.ok(download, `${jobName}: missing identity artifact download`);
    assert.equal(
      download.with["merge-multiple"],
      true,
      `${jobName}: artifact-ID download must not add artifact-name subdirectory`
    );
    assert.equal(download.with.path, "scratch/expected-build");
    assert.ok(
      job.steps.some((step) =>
        step.run?.includes(
          "--expected-build scratch/expected-build/reviewed-build.json"
        )
      )
    );
  }
});

test("production gate precedes dependency installation", () => {
  const workflow = parse(release);
  const steps = workflow.jobs["publish-release"].steps;
  const gate = steps.findIndex((step) =>
    step.run?.includes("scripts/release-approval.mjs")
  );
  const install = steps.findIndex((step) => step.run?.includes("pnpm install"));
  assert.ok(gate >= 0 && install > gate);
});

test("targeted asset retries regenerate a reviewed identity for the current attempt before production approval", () => {
  const { jobs } = parse(release);
  const catalog = jobs["component-manifest-catalog"];
  const identity = jobs["reviewed-release-identity"];
  const verification = jobs["verify-release-candidate"];
  const publication = jobs["publish-release"];

  assert.ok(catalog.needs.includes("frozen-component-release-assets"));
  for (const job of [
    "component-manifest-catalog",
    "standalone-koed-server-release-assets",
    "standalone-koed-server-release-metadata",
    "linux-native-packages",
    "signed-desktop-release-assets",
    "privacy-release-qualification"
  ])
    assert.ok(identity.needs.includes(job), `identity must wait for ${job}`);
  assert.ok(verification.needs.includes("reviewed-release-identity"));
  assert.ok(publication.needs.includes("reviewed-release-identity"));
  assert.ok(publication.needs.includes("verify-release-candidate"));
  assert.equal(publication.environment, "production");

  const identityScript = readFileSync(
    resolve(root, "scripts/reviewed-build-identity.mjs"),
    "utf8"
  );
  assert.match(
    identityScript,
    /runAttempt: Number\(process\.env\.GITHUB_RUN_ATTEMPT\)/
  );
  for (const job of [verification, publication]) {
    const command = job.steps.find((step) =>
      step.run?.includes("--approved-run-attempt")
    );
    assert.match(
      command.run,
      /--approved-run-attempt '\$\{\{ github\.run_attempt \}\}'/
    );
  }
});

test("asset jobs only run for absent releases or resumable drafts", () => {
  const steps = parse(release).jobs.release.steps;
  const lookup = steps.find((step) => step.id === "release");
  assert.match(lookup.run, /\| node scripts\/release-push\.mjs lookup\s*$/);
  assert.equal(lookup.env.PREVIOUS, "${{ steps.product.outputs.previous }}");
  assert.equal(lookup.env.VERSION, "${{ steps.product.outputs.version }}");
  assert.equal(
    lookup.env.SUPERSEDE_SHA,
    "${{ vars.KOED_SUPERSEDE_PREVIOUS_RELEASE_SHA }}"
  );
  assert.equal(
    steps.find((step) => step.id === "release_assets").if,
    "steps.release.outputs.exists == 'false' || steps.release.outputs.draft == 'true'"
  );
});

test("release retries verify existing asset bytes and never clobber", () => {
  assert.doesNotMatch(release, /--clobber/);
  assert.match(release, /scripts\/ensure-release-assets\.mjs/);
});

test("official promotion invokes pin-only adapter behind publication and approval gates", () => {
  for (const key of ["KOED_NPM_PUBLICATION_AUTHORIZED"])
    assert.ok(release.includes(key), `missing release gate ${key}`);
  assert.match(release, /node scripts\/release-promotion-adapter\.mjs/);
  const adapter = readFileSync(
    resolve(root, "scripts/release-promotion-adapter.mjs"),
    "utf8"
  );
  assert.match(adapter, /Missing required verification option: \$\{field\}/);
  assert.match(adapter, /main\(\)\.catch\([\s\S]*process\.exitCode = 1/);
  assert.doesNotMatch(adapter, /process\.exit\(0\)/);
  assert.doesNotMatch(release, /draft=false|npm publish|npm dist-tag/);
});

test("versioned Server installer is rendered into the reviewed metadata artifact and required for publication", () => {
  const { jobs } = parse(release);
  const steps = jobs["standalone-koed-server-release-metadata"].steps;
  const render = steps.findIndex((step) =>
    step.run?.includes("scripts/render-server-installer.mjs")
  );
  const retain = steps.findIndex(
    (step) => step.with?.name === "koed-release-metadata"
  );
  assert.ok(render >= 0 && render < retain);
  assert.match(steps[retain].with.path, /^install-koed-server\.sh$/m);
  assert.ok(
    steps.some(
      (step) =>
        step.run?.includes("scripts/ensure-release-assets.mjs") &&
        step.run.includes("install-koed-server.sh")
    )
  );
  assert.ok(
    jobs["publish-release"].steps.some((step) =>
      step.run?.includes('"install-koed-server.sh"')
    )
  );
});

test("Swift MLX is opt-in and signs only in the protected freeze job", () => {
  const { jobs } = parse(release);
  const config = jobs.release.steps.find((s) => s.id === "release_assets");
  assert.equal(
    config.env.RELEASE_MLX,
    "${{ vars.KOED_RELEASE_MLX || 'false' }}"
  );
  assert.match(config.run, /true\|false\).*mlx_enabled=/);
  const mlx = jobs["frozen-macos-mlx-native-runtime"];
  assert.equal(mlx.environment, "desktop-release");
  assert.equal(mlx["runs-on"], "xcode-27");
  assert.equal(mlx.permissions.contents, "read");
  assert.match(mlx.if, /github.ref == 'refs\/heads\/main'/);
  assert.match(mlx.if, /needs.release.outputs.mlx_enabled == 'true'/);
  assert.equal(mlx.steps[0].with.ref, "${{ github.sha }}");
  assert.equal(mlx.steps[0].with["persist-credentials"], false);
  const sign = mlx.steps.find((s) =>
    s.run?.includes("assemble-signed-mlx.mjs")
  );
  assert.deepEqual(
    mlx.steps.filter((s) => JSON.stringify(s).includes("secrets.")),
    [sign]
  );
  assert.equal(
    sign.env.DESKTOP_MACOS_CSC_LINK,
    "${{ secrets.DESKTOP_MACOS_CSC_LINK }}"
  );
  assert.doesNotMatch(JSON.stringify(mlx), /APPLE_API_KEY/);
  const order = [
    mlx.steps.find((s) => s.name === "Verify frozen macOS inventory"),
    mlx.steps.find((s) => s.run?.includes("build-swift-mlx.sh")),
    sign,
    mlx.steps.find((s) => s.id === "inventory"),
    mlx.steps.find((s) => s.id === "freeze-upload")
  ].map((s) => mlx.steps.indexOf(s));
  assert.ok(order.every((v, i) => v >= 0 && (!i || v > order[i - 1])));
  const upload = mlx.steps.at(-1).with;
  assert.equal(upload.name, "koed-private-frozen-macos-mlx-native-runtime");
  assert.match(upload.path, /approved-macos-inventory\.json/);
  assert.match(upload.path, /koed-native-runtime-macos-arm64-\*\.tar\.gz/);
});

test("release requires independent MLX evidence when enabled and shares the catalog with both Desktop builds and CLI", () => {
  const { jobs } = parse(release);
  const stage = jobs["macos-native-packages"];
  assert.ok(stage.needs.includes("frozen-macos-mlx-native-runtime"));
  for (const [enabled, status] of [
    ["true", "success"],
    ["false", "skipped"]
  ])
    assert.ok(
      stage.if.includes(
        "needs.release.outputs.mlx_enabled == '" +
          enabled +
          "' && needs.frozen-macos-mlx-native-runtime.result == '" +
          status +
          "'"
      )
    );
  const download = stage.steps.find(
    (s) => s.name === "Download frozen MLX evidence"
  );
  assert.equal(
    download.with["artifact-ids"],
    "${{ needs.frozen-macos-mlx-native-runtime.outputs.artifact_id }}"
  );
  const verify = stage.steps.find(
    (s) => s.name === "Verify and stage frozen MLX core"
  );
  assert.equal(verify.if, download.if);
  assert.equal(
    verify.env.FROZEN_INVENTORY_SHA256,
    "${{ needs.frozen-macos-mlx-native-runtime.outputs.inventory_sha256 }}"
  );
  assert.match(verify.run, /cmp .*frozen-mlx\/approved-macos-inventory.json/);
  assert.match(
    stage.steps.find((s) => s.id === "catalog").run,
    /args\+=\(scratch\/macos-mlx-core\)/
  );
  const sources = jobs["reviewed-release-identity"].steps.find(
    (s) => s.id === "sources"
  );
  assert.equal(
    sources.env.FROZEN_MACOS_MLX_ARTIFACT_ID,
    "${{ needs.macos-native-packages.outputs.mlx_artifact_id }}"
  );
  assert.match(
    sources.run,
    /koed-private-frozen-macos-mlx-native-runtime.*expired == false/
  );
  const publish = jobs["publish-release"].steps.find(
    (s) => s.name === "Verify required release assets"
  );
  assert.match(publish.run, /native-core-manifest-mlx-macos-arm64.json/);
  assert.match(
    publish.run,
    /koed-native-core-\$recipe-macos-arm64.tar.gz.sha256/
  );
  for (const job of [
    "signed-desktop-release-assets",
    "linux-desktop-release-assets",
    "standalone-koed-server-release-assets"
  ]) {
    const checks = jobs[job].steps.filter((s) =>
      s.run?.includes("productionNativeRuntimeCatalog")
    );
    assert.equal(checks.length, 2);
    for (const check of checks)
      assert.equal(
        check.env.NATIVE_CATALOG,
        "${{ needs.macos-native-packages.outputs.catalog }}"
      );
    assert.match(checks[1].run, /assert.deepEqual/);
  }
});
