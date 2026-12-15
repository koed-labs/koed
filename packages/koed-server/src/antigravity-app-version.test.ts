/// <reference types="node" />
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readAntigravityAppVersion } from "./antigravity-app-version.js";

it.each(["linux", "win32"] as const)(
  "reads the %s App version without launching the executable",
  async (platform) => {
    const root = await mkdtemp(path.join(tmpdir(), "antigravity-version-"));
    try {
      const executable = path.join(root, "antigravity");
      const resources = path.join(root, "resources");
      const archive = path.join(resources, "app.asar");
      await mkdir(resources);
      await writeFile(executable, "");
      const manifest = Buffer.from(
        JSON.stringify({ name: "antigravity", version: "2.28.0" })
      );
      const header = Buffer.from(
        JSON.stringify({
          files: { "package.json": { size: manifest.length, offset: "0" } }
        })
      );
      const headerSize = 8 + Math.ceil(header.length / 4) * 4;
      const data = Buffer.alloc(8 + headerSize + manifest.length);
      data.writeUInt32LE(4, 0);
      data.writeUInt32LE(headerSize, 4);
      data.writeUInt32LE(headerSize - 4, 8);
      data.writeInt32LE(header.length, 12);
      header.copy(data, 16);
      manifest.copy(data, 8 + headerSize);
      await writeFile(archive, data);
      expect(readAntigravityAppVersion(executable, platform)).toBe("2.28.0");
      if (platform === "win32") {
        data.write("another-app", data.indexOf("antigravity"));
        await writeFile(archive, data);
        expect(readAntigravityAppVersion(executable, platform)).toBeNull();
      }

      await writeFile(archive, data.subarray(0, 20));
      expect(readAntigravityAppVersion(executable, platform)).toBeNull();
    } finally {
      await rm(root, { recursive: true });
    }
  }
);

it.skipIf(process.platform !== "darwin")(
  "reads the macOS App bundle version",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "antigravity-version-"));
    try {
      const macOS = path.join(root, "Antigravity.app", "Contents", "MacOS");
      const executable = path.join(macOS, "Antigravity");
      await mkdir(macOS, { recursive: true });
      await writeFile(executable, "");
      await writeFile(
        path.resolve(macOS, "..", "Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.28.0</string></dict></plist>'
      );
      expect(readAntigravityAppVersion(executable)).toBe("2.28.0");
    } finally {
      await rm(root, { recursive: true });
    }
  }
);
