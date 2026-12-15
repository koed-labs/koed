import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AutoUpdater } from "electron";
import { desktopStableVersionPattern } from "@koed-labs/shared/desktop-update-contract";

export type MacUpdateAsset = {
  version: string;
  url: string;
  size: number;
  sha256: string;
};

export interface MacUpdateTransport {
  download(
    asset: MacUpdateAsset,
    onPercent: (percent: number) => void,
    signal: AbortSignal
  ): Promise<void>;
  install(
    asset: MacUpdateAsset,
    signal: AbortSignal,
    onArmed?: () => void
  ): Promise<void>;
  dispose(): Promise<void>;
}

// Once Squirrel has staged a bundle, even a relaunch failure does not revoke
// ShipIt's ability to install it at process exit. The service fence must stay.
export class MacUpdateStagedError extends Error {
  constructor() {
    super(
      "The native macOS updater has already staged an update. Quit Koed and reopen it."
    );
    this.name = "MacUpdateStagedError";
  }
}

export class MacUpdatePendingError extends Error {
  constructor() {
    super("The native macOS update outcome could not be confirmed.");
    this.name = "MacUpdatePendingError";
  }
}

type Options = {
  nativeUpdater: Pick<
    AutoUpdater,
    "setFeedURL" | "checkForUpdates" | "quitAndInstall" | "on" | "off"
  >;
  beforeQuitAndInstall?: () => void;
  verifyBeforeStage?: () => Promise<void>;
  armBeforeStage?: () => void;
  confirmHandoff?: () => void;
  fetch?: typeof globalThis.fetch;
  tempRoot?: string;
  verifyBundle?: typeof verifyBundleMetadata;
};

// Hard bound in addition to the exact size from GitHub, even for chunked responses.
export const maxMacUpdateBytes = 2 * 1024 ** 3;
const assetHosts = new Set([
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com"
]);
const archiveName = "update.zip";
const feedName = "feed.json";
const run = promisify(execFile);

function pinAsset(asset: MacUpdateAsset): MacUpdateAsset {
  const { version, url, size, sha256 } = asset;
  if (
    version.length > 64 ||
    !desktopStableVersionPattern.test(version) ||
    url !==
      `https://github.com/koed-labs/koed/releases/download/v${version}/Koed-${version}-arm64.zip` ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > maxMacUpdateBytes ||
    sha256.length !== 64 ||
    !/^[0-9a-f]{64}$/u.test(sha256)
  )
    throw new Error("Invalid macOS update asset.");
  return { version, url, size, sha256 };
}

async function fetchArchive(
  fetcher: typeof fetch,
  asset: MacUpdateAsset,
  signal: AbortSignal
) {
  let url = asset.url;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetcher(url, {
      signal,
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: {
        Accept: "application/octet-stream",
        "Accept-Encoding": "identity"
      }
    });
    if (!response.redirected && (!response.url || response.url === url)) {
      if (
        response.status === 200 &&
        response.body &&
        [null, "identity"].includes(response.headers.get("content-encoding")) &&
        [null, String(asset.size)].includes(
          response.headers.get("content-length")
        )
      )
        return response.body;
      if (
        [301, 302, 303, 307, 308].includes(response.status) &&
        redirects < 3
      ) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        const next =
          location && URL.canParse(location, url)
            ? new URL(location, url)
            : null;
        if (
          !next ||
          next.protocol !== "https:" ||
          !assetHosts.has(next.hostname) ||
          next.username ||
          next.password ||
          next.port ||
          next.hash
        )
          throw new Error("Untrusted macOS update redirect.");
        url = next.href;
        continue;
      }
    }
    await response.body?.cancel();
    throw new Error("Invalid macOS update download response.");
  }
}

async function downloadArchive(
  path: string,
  fetcher: typeof fetch,
  asset: MacUpdateAsset,
  onPercent: (percent: number) => void,
  signal: AbortSignal
) {
  const file = await open(path, "wx", 0o600);
  try {
    const body = await fetchArchive(fetcher, asset, signal);
    const reader = body.getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      let lastPercent = -1;
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > asset.size)
          throw new Error("macOS update exceeds expected size.");
        hash.update(value);
        await file.writeFile(value);
        const percent = Math.min(99, Math.floor((bytes * 100) / asset.size));
        if (percent > lastPercent) {
          lastPercent = percent;
          onPercent(percent);
        }
      }
      signal.throwIfAborted();
      if (bytes !== asset.size || hash.digest("hex") !== asset.sha256)
        throw new Error(
          "macOS update size or SHA-256 did not match the release."
        );
    } finally {
      signal.removeEventListener("abort", cancel);
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  } finally {
    await file.close();
  }
}

// Read only the bounded plist, without unpacking or executing anything from the ZIP.
// Squirrel itself checks the app's designated code requirement after unpacking.
async function verifyBundleMetadata(
  directory: string,
  version: string,
  signal: AbortSignal
) {
  const zip = join(directory, archiveName);
  const limits = {
    signal,
    maxBuffer: 512 * 1024,
    timeout: 30_000,
    env: { LC_ALL: "C" }
  };
  const infoPath = "Koed.app/Contents/Info.plist";
  const { stdout: listing } = await run(
    "/usr/bin/unzip",
    ["-Z1", zip, "*.app/Contents/Info.plist"],
    limits
  );
  const plists = listing.trimEnd().split("\n");
  if (
    plists.filter((entry) => entry === infoPath).length !== 1 ||
    plists.some((entry) => !entry.startsWith("Koed.app/"))
  )
    throw new Error("Unexpected app bundle in macOS update.");
  const { stdout: plist } = await run("/usr/bin/unzip", ["-p", zip, infoPath], {
    ...limits,
    encoding: "buffer"
  });
  const path = join(directory, "Info.plist");
  await writeFile(path, plist, { flag: "wx", mode: 0o600, signal });
  const { stdout } = await run(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", "--", path],
    limits
  );
  const metadata: unknown = JSON.parse(stdout);
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("CFBundleIdentifier" in metadata) ||
    metadata.CFBundleIdentifier !== "ai.koed.desktop" ||
    !("CFBundleShortVersionString" in metadata) ||
    metadata.CFBundleShortVersionString !== version
  )
    throw new Error(
      "macOS update bundle identity or version did not match the release."
    );
}

export function createMacUpdateTransport(options: Options): MacUpdateTransport {
  const lifetime = new AbortController();
  let directory: string | undefined;
  let staged: MacUpdateAsset | undefined;
  let activeDownload: Promise<void> | undefined;
  let removeSelectionListener: (() => void) | undefined;
  let installing = false;
  let nativePreparing = false;
  let nativeRequested = false;
  let nativeStaged = false;
  const pendingError = () =>
    nativeStaged ? new MacUpdateStagedError() : new MacUpdatePendingError();

  // Directory is always returned by mkdtemp, never derived from feed/IPC input.
  // Use synchronous cleanup on process exit, which cannot await filesystem work.
  function discard() {
    process.off("exit", discardAtExit);
    removeSelectionListener?.();
    removeSelectionListener = undefined;
    staged = undefined;
    if (!directory) return;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      console.warn("Could not remove temporary macOS update files.");
    }
    directory = undefined;
  }
  function discardAtExit() {
    if (!nativePreparing) discard();
  }

  async function download(
    input: MacUpdateAsset,
    onPercent: (value: number) => void,
    caller: AbortSignal
  ) {
    if (installing || activeDownload) throw new Error("macOS updater is busy.");
    if (nativeRequested) throw pendingError();
    const asset = pinAsset(input);
    const signal = AbortSignal.any([
      caller,
      lifetime.signal,
      AbortSignal.timeout(30 * 60_000)
    ]);
    signal.throwIfAborted();
    discard();
    activeDownload = (async () => {
      directory = await mkdtemp(
        join(options.tempRoot ?? tmpdir(), "koed-mac-update-")
      );
      process.once("exit", discardAtExit);
      try {
        signal.throwIfAborted();
        await downloadArchive(
          join(directory, archiveName),
          options.fetch ?? globalThis.fetch,
          asset,
          onPercent,
          signal
        );
        await (options.verifyBundle ?? verifyBundleMetadata)(
          directory,
          asset.version,
          signal
        );
        signal.throwIfAborted();
        staged = asset;
        // Discovery may supersede a release long after download completes.
        // Drop that ZIP immediately, except while the native updater owns it.
        const superseded = () => {
          if (!installing) discard();
        };
        caller.addEventListener("abort", superseded, { once: true });
        removeSelectionListener = () =>
          caller.removeEventListener("abort", superseded);
        onPercent(100);
      } catch (error) {
        discard();
        throw error;
      }
    })();
    try {
      await activeDownload;
    } finally {
      activeDownload = undefined;
    }
  }

  async function install(
    input: MacUpdateAsset,
    caller: AbortSignal,
    onArmed?: () => void
  ) {
    const asset = pinAsset(input);
    const signal = AbortSignal.any([caller, lifetime.signal]);
    signal.throwIfAborted();
    if (installing || activeDownload) throw new Error("macOS updater is busy.");
    if (nativeRequested) throw pendingError();
    if (
      !directory ||
      !staged ||
      asset.url !== staged.url ||
      asset.sha256 !== staged.sha256 ||
      asset.size !== staged.size
    )
      throw new Error("This macOS update has not been verified.");
    installing = true;
    const updater = options.nativeUpdater;
    const zipURL = pathToFileURL(join(directory, archiveName)).href;
    const feedPath = join(directory, feedName);
    try {
      // Electron 45.2.3 pins Squirrel fffea30. SQRLUpdate accepts file URLs,
      // SQRLDownloader streams via NSURLSession, and checks size+digest before
      // unpacking. JSONFILE mode also rejects non-newer target versions.
      const updateTo = {
        name: asset.version,
        url: zipURL,
        sha256: asset.sha256,
        size: asset.size
      };
      const feed = {
        currentRelease: asset.version,
        releases: [{ version: asset.version, updateTo }]
      };
      await writeFile(feedPath, JSON.stringify(feed), {
        flag: "wx",
        mode: 0o600,
        signal
      });
      await options.verifyBeforeStage?.();
      signal.throwIfAborted();
      // checkForUpdates starts native staging (updates may install at normal
      // exit afterwards). Only cross this point upon explicit install consent.
      await new Promise<void>((_resolve, reject) => {
        let failed = false;
        let ready = false;
        const fail = () => {
          failed = true;
          updater.off("error", fail);
          updater.off("update-not-available", fail);
          updater.off("update-downloaded", downloaded);
          reject(
            nativeRequested
              ? pendingError()
              : new Error(
                  "The native macOS updater could not install this release."
                )
          );
        };
        const downloaded = (
          _event: unknown,
          _notes: string,
          version: string,
          _date: Date,
          url: string
        ) => {
          if (ready || failed) return;
          nativePreparing = false; // Squirrel now owns a separate verified copy.
          if (version !== asset.version || url !== zipURL) {
            fail();
            return;
          }
          ready = true;
          try {
            options.confirmHandoff?.();
            nativeStaged = true;
            if (signal.aborted) {
              fail();
              return;
            }
            options.beforeQuitAndInstall?.();
            updater.quitAndInstall();
          } catch {
            fail();
          }
          // Success exits this process. Keep observing asynchronous relaunch
          // errors until then; returning from quitAndInstall is not success.
        };
        updater.on("error", fail);
        updater.on("update-not-available", fail);
        updater.on("update-downloaded", downloaded);
        nativePreparing = true;
        // There is no native cancellation API. A JS deadline here would release
        // the service fence while ShipIt can still stage/install. Wait for its
        // terminal event (the coordinator can show a delay hint without retry).
        try {
          updater.setFeedURL({
            url: pathToFileURL(feedPath).href,
            serverType: "json"
          });
          if (!failed) {
            signal.throwIfAborted();
            options.armBeforeStage?.();
            nativeRequested = true;
            onArmed?.();
            updater.checkForUpdates();
          }
        } catch {
          fail();
        }
      });
    } finally {
      nativePreparing = false;
      installing = false;
      if (signal.aborted) discard();
      else {
        try {
          rmSync(feedPath, { force: true });
        } catch {
          // Cleanup cannot replace the native outcome (particularly staged).
          console.warn("Could not remove the temporary macOS update feed.");
        }
      }
    }
  }

  return {
    download,
    install,
    async dispose() {
      lifetime.abort();
      await activeDownload?.catch(() => {});
      // Do not take a feed/ZIP out from under an explicit native handoff.
      if (!nativePreparing) discard();
    }
  };
}
