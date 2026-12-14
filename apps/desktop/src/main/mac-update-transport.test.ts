import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMacUpdateTransport,
  MacUpdateStagedError,
  maxMacUpdateBytes,
  type MacUpdateAsset,
  type MacUpdateTransport
} from "./mac-update-transport.js";

const bytes = new TextEncoder().encode("test-release-archive");
const assetFor = (payload: Uint8Array): MacUpdateAsset => ({
  version: "1.2.3",
  url: "https://github.com/koed-labs/koed/releases/download/v1.2.3/Koed-1.2.3-arm64.zip",
  size: payload.byteLength,
  sha256: createHash("sha256").update(payload).digest("hex")
});
const asset = assetFor(bytes);
const signal = new AbortController().signal;

describe("macOS update transport", () => {
  let tempRoot: string;
  let transport: MacUpdateTransport;
  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "koed-update-transport-test-"));
  });
  afterEach(async () => {
    await transport?.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  });
  function setup(
    overrides: Partial<Parameters<typeof createMacUpdateTransport>[0]> = {}
  ) {
    const updater = Object.assign(new EventEmitter(), {
      getFeedURL: vi.fn(() => ""),
      setFeedURL:
        vi.fn<
          ({ url, serverType }: { url: string; serverType?: string }) => void
        >(),
      checkForUpdates: vi.fn(),
      quitAndInstall: vi.fn()
    });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(bytes));
    const beforeQuitAndInstall = vi.fn();
    const verifyBundle = vi.fn(async () => {});
    transport = createMacUpdateTransport({
      nativeUpdater: updater,
      fetch: fetcher,
      tempRoot,
      verifyBundle,
      beforeQuitAndInstall,
      ...overrides
    });
    return { updater, fetcher, beforeQuitAndInstall, verifyBundle };
  }

  it("never enters Squirrel on download, including ordinary quit; removes the private ZIP", async () => {
    const { updater, verifyBundle } = setup();
    const progress = vi.fn();
    await transport.download(asset, progress, signal);
    expect(progress.mock.calls.map(([p]) => p)).toEqual([99, 100]);
    expect(verifyBundle).toHaveBeenCalledOnce();
    const [subdir] = await readdir(tempRoot);
    const directory = join(tempRoot, subdir!);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect(await readdir(directory)).toEqual(["update.zip"]);
    expect((await stat(join(directory, "update.zip"))).mode & 0o777).toBe(
      0o600
    );
    expect(await readFile(join(directory, "update.zip"))).toEqual(
      Buffer.from(bytes)
    );
    await transport.dispose();
    expect(await readdir(tempRoot)).toEqual([]);
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("discards a previously verified ZIP when discovery supersedes its release", async () => {
    const { updater } = setup();
    const controller = new AbortController();
    await transport.download(asset, vi.fn(), controller.signal);
    controller.abort();
    expect(await readdir(tempRoot)).toEqual([]);
    await expect(transport.install(asset, signal)).rejects.toThrow(
      "not been verified"
    );
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("serves a private static feed for the exact verified ZIP only on install; observes late native relaunch errors", async () => {
    const confirmHandoff = vi.fn();
    const { updater, beforeQuitAndInstall } = setup({ confirmHandoff });
    await transport.download(asset, vi.fn(), signal);
    await expect(
      transport.install({ ...asset, sha256: "0".repeat(64) }, signal)
    ).rejects.toThrow("not been verified");
    const armed = vi.fn();
    const rejected = expect(
      transport.install(asset, signal, armed)
    ).rejects.toThrow(MacUpdateStagedError);
    await vi.waitFor(() =>
      expect(updater.checkForUpdates).toHaveBeenCalledOnce()
    );
    expect(armed).toHaveBeenCalledBefore(updater.checkForUpdates);
    const [options] = updater.setFeedURL.mock.calls[0]!;
    expect(options.serverType).toBe("json");
    const path = fileURLToPath(options.url);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const feed = JSON.parse(await readFile(path, "utf8"));
    const zipURL = new URL("update.zip", options.url).href;
    expect(feed).toEqual({
      currentRelease: asset.version,
      releases: [
        {
          version: asset.version,
          updateTo: {
            name: asset.version,
            url: zipURL,
            sha256: asset.sha256,
            size: asset.size
          }
        }
      ]
    });
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(confirmHandoff).not.toHaveBeenCalled();
    updater.quitAndInstall.mockImplementation(() => {
      expect(confirmHandoff).toHaveBeenCalledOnce();
      expect(beforeQuitAndInstall).toHaveBeenCalledOnce();
    });
    updater.emit(
      "update-downloaded",
      {},
      "",
      asset.version,
      new Date(),
      zipURL
    );
    updater.emit(
      "update-downloaded",
      {},
      "",
      asset.version,
      new Date(),
      zipURL
    );
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    updater.emit("error", new Error("asynchronous native relaunch error"));
    await rejected;
    expect(updater.listenerCount("update-downloaded")).toBe(0);
    await expect(transport.download(asset, vi.fn(), signal)).rejects.toThrow(
      MacUpdateStagedError
    );
  });

  it("retains staged status if the temporary feed cannot be removed", async () => {
    const { updater } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await transport.download(asset, vi.fn(), signal);
      const rejected = expect(transport.install(asset, signal)).rejects.toThrow(
        MacUpdateStagedError
      );
      await vi.waitFor(() =>
        expect(updater.checkForUpdates).toHaveBeenCalledOnce()
      );
      const [options] = updater.setFeedURL.mock.calls[0]!;
      const feed = fileURLToPath(options.url);
      await rm(feed);
      await mkdir(feed);
      updater.emit(
        "update-downloaded",
        {},
        "",
        asset.version,
        new Date(),
        new URL("update.zip", options.url).href
      );
      updater.emit("error", new Error("native relaunch error"));
      await rejected;
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["stale event", "no update", "signature failure"])(
    "does not quit on %s",
    async (reason) => {
      const { updater, beforeQuitAndInstall } = setup();
      await transport.download(asset, vi.fn(), signal);
      const rejected = expect(transport.install(asset, signal)).rejects.toThrow(
        /native macOS update outcome could not be confirmed/i
      );
      await vi.waitFor(() =>
        expect(updater.checkForUpdates).toHaveBeenCalledOnce()
      );
      if (reason === "stale event")
        updater.emit(
          "update-downloaded",
          {},
          "",
          "1.2.4",
          new Date(),
          "file:///elsewhere.zip"
        );
      else if (reason === "no update") updater.emit("update-not-available");
      else updater.emit("error", new Error(reason));
      await rejected;
      expect(beforeQuitAndInstall).not.toHaveBeenCalled();
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
    }
  );

  it("does not release a foreground install or delete files while native preparation is unresolved", async () => {
    const { updater } = setup();
    await transport.download(asset, vi.fn(), signal);
    const attempt = transport.install(asset, signal);
    const rejected = expect(attempt).rejects.toThrow(
      /update outcome could not be confirmed/i
    );
    await vi.waitFor(() =>
      expect(updater.checkForUpdates).toHaveBeenCalledOnce()
    );
    await expect(transport.install(asset, signal)).rejects.toThrow("busy");
    await transport.dispose();
    const [options] = updater.setFeedURL.mock.calls[0]!;
    expect(await stat(fileURLToPath(options.url))).toBeDefined();
    expect(updater.listenerCount("error")).toBe(1);
    updater.emit("error", new Error("native terminal event"));
    await rejected;
    expect(await readdir(tempRoot)).toEqual([]);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("checks supersession after feed setup and before arming", async () => {
    const controller = new AbortController();
    const armBeforeStage = vi.fn();
    const { updater } = setup({ armBeforeStage });
    updater.setFeedURL.mockImplementation(() => controller.abort());
    updater.checkForUpdates.mockImplementation(() =>
      updater.emit("update-not-available")
    );
    await transport.download(asset, vi.fn(), controller.signal);
    await expect(transport.install(asset, controller.signal)).rejects.toThrow();
    expect(armBeforeStage).not.toHaveBeenCalled();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("can retry a rejected last-mile preparation without redownloading; handles synchronous native feed errors", async () => {
    const verifyBeforeStage = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValue(undefined);
    const armBeforeStage = vi.fn();
    const { updater, fetcher } = setup({ verifyBeforeStage, armBeforeStage });
    await transport.download(asset, vi.fn(), signal);
    await expect(transport.install(asset, signal)).rejects.toThrow("busy");
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    updater.setFeedURL.mockImplementation(() => {
      updater.emit("error", new Error("unavailable"));
    });
    await expect(transport.install(asset, signal)).rejects.toThrow(
      "native macOS updater"
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(armBeforeStage).not.toHaveBeenCalled();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each([
    { url: asset.url.replace("koed-labs", "elsewhere") },
    { url: asset.url.replace("arm64.zip", "x64.zip") },
    { size: maxMacUpdateBytes + 1 },
    { size: 0 },
    { size: NaN },
    { sha256: "sha256:" + asset.sha256 }
  ])(
    "rejects noncanonical or unbounded release metadata before fetching (%j)",
    async (patch) => {
      const { fetcher } = setup();
      await expect(
        transport.download({ ...asset, ...patch }, vi.fn(), signal)
      ).rejects.toThrow("Invalid macOS update asset");
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it.each([
    "http://release-assets.githubusercontent.com/a",
    "https://github.com/elsewhere/a",
    "https://release-assets.githubusercontent.com.example.test/a",
    "https://user@release-assets.githubusercontent.com/a",
    "https://objects.githubusercontent.com:8000/a"
  ])("rejects a redirect to %s", async (location) => {
    const { fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location } })
    );
    await expect(transport.download(asset, vi.fn(), signal)).rejects.toThrow(
      "Untrusted"
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("limits CDN redirects; retries through an approved HTTPS host without credentials", async () => {
    const { fetcher } = setup();
    const destination =
      "https://release-assets.githubusercontent.com/download/asset?sig=temporary";
    const redirect = () =>
      new Response(null, { status: 302, headers: { location: destination } });
    fetcher.mockImplementation(async () => redirect());
    await expect(transport.download(asset, vi.fn(), signal)).rejects.toThrow(
      "download response"
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
    fetcher
      .mockResolvedValueOnce(redirect())
      .mockResolvedValueOnce(new Response(bytes));
    await transport.download(asset, vi.fn(), signal);
    expect(fetcher).toHaveBeenLastCalledWith(
      destination,
      expect.objectContaining({
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer"
      })
    );
  });

  it.each([
    "excess bytes",
    "short body",
    "wrong digest",
    "server error",
    "incorrect content-length"
  ])("discards a partial or invalid archive (%s)", async (reason) => {
    const { fetcher, updater, verifyBundle } = setup();
    const response =
      reason === "excess bytes"
        ? new Response(new Uint8Array(asset.size + 1))
        : reason === "short body"
          ? new Response(bytes.slice(1))
          : reason === "wrong digest"
            ? new Response(new Uint8Array(asset.size))
            : reason === "server error"
              ? new Response(null, { status: 500 })
              : new Response(bytes, { headers: { "Content-Length": "1" } });
    fetcher.mockResolvedValueOnce(response);
    await expect(transport.download(asset, vi.fn(), signal)).rejects.toThrow();
    expect(verifyBundle).not.toHaveBeenCalled();
    expect(await readdir(tempRoot)).toEqual([]);
    await expect(transport.install(asset, signal)).rejects.toThrow(
      "not been verified"
    );
    expect(updater.setFeedURL).not.toHaveBeenCalled();
    await transport.download(asset, vi.fn(), signal);
    expect(verifyBundle).toHaveBeenCalledOnce();
  });

  it("aborts a stalled stream and deletes the partial download", async () => {
    const { fetcher, verifyBundle } = setup();
    const controller = new AbortController();
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(bytes.slice(0, 2));
          },
          cancel
        })
      )
    );
    await expect(
      transport.download(asset, () => controller.abort(), controller.signal)
    ).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
    expect(verifyBundle).not.toHaveBeenCalled();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it
    .runIf(process.platform === "darwin")
    .each(["matching", "wrong version", "wrong bundle ID", "extra bundle"])(
    "checks the actual archived binary Info.plist (%s)",
    async (fixture) => {
      const { updater, fetcher } = setup({ verifyBundle: undefined });
      const root = join(tempRoot, "fixture");
      const contents = join(root, "Koed.app", "Contents");
      await mkdir(contents, { recursive: true });
      const path = join(contents, "Info.plist");
      await writeFile(
        path,
        JSON.stringify({
          CFBundleIdentifier:
            fixture === "wrong bundle ID" ? "not.koed" : "ai.koed.desktop",
          CFBundleShortVersionString:
            fixture === "wrong version" ? "1.2.2" : "1.2.3"
        })
      );
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", path]);
      if (fixture === "extra bundle") {
        const other = join(root, "Other.app", "Contents");
        await mkdir(other, { recursive: true });
        await writeFile(join(other, "Info.plist"), await readFile(path));
      }
      const zip = join(tempRoot, "fixture.zip");
      execFileSync("/usr/bin/zip", ["-qr", zip, "."], { cwd: root });
      const archive = await readFile(zip);
      fetcher.mockResolvedValueOnce(new Response(Uint8Array.from(archive)));
      const attempt = transport.download(assetFor(archive), vi.fn(), signal);
      if (fixture === "matching") await attempt;
      else
        await expect(attempt).rejects.toThrow(/app bundle|identity or version/);
      expect(updater.setFeedURL).not.toHaveBeenCalled();
    }
  );
});
