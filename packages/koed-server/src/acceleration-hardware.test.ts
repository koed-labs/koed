import { describe, expect, it, vi } from "vitest";
import {
  inspectAccelerationHardware,
  parseNvidiaDevices,
  visibleNvidiaDevices
} from "./acceleration-hardware.js";
import type { nativeCommand } from "./native-validation-process.js";

const devices =
  "0, GPU-aaaaaaaa-1111, NVIDIA Test One, 8192, 8.6\n1, GPU-bbbbbbbb-2222, NVIDIA Test Two, 16384, 8.9";
const fixture = () => ({
  platform: "linux" as const,
  arch: "x64",
  libc: "2.35",
  resolveNvidiaSmi: vi.fn<() => string | null>(() => "/usr/bin/nvidia-smi"),
  command: vi.fn<typeof nativeCommand>(async () => devices),
  checkCuda: vi.fn(async () => "550.54.14")
});
describe("hardware capability inspection", () => {
  it("reports Metal capability without claiming that the model has run", async () => {
    const f = fixture();
    expect(
      await inspectAccelerationHardware(
        {},
        { ...f, platform: "darwin", arch: "arm64" }
      )
    ).toMatchObject({ backend: "metal", verification: "host" });
    expect(f.command).not.toHaveBeenCalled();
  });
  it.each(["arm64"])(
    "reports the Windows CPU fallback without claiming GPU verification on %s",
    async (arch) => {
      const f = fixture();
      expect(
        await inspectAccelerationHardware({}, { ...f, platform: "win32", arch })
      ).toMatchObject({
        state: "unsupported",
        backend: null,
        name: "CPU processing",
        memoryBytes: null,
        verification: "none"
      });
      expect(f.resolveNvidiaSmi).not.toHaveBeenCalled();
      expect(f.command).not.toHaveBeenCalled();
      expect(f.checkCuda).not.toHaveBeenCalled();
    }
  );
  it("checks Windows NVIDIA hardware without requiring glibc or claiming active CUDA", async () => {
    const f = { ...fixture(), platform: "win32" as const, libc: "" };
    f.resolveNvidiaSmi.mockReturnValue("C:/Windows/System32/nvidia-smi.exe");
    expect(await inspectAccelerationHardware({}, f)).toMatchObject({
      backend: "cuda",
      verification: "host"
    });
    expect(f.command.mock.calls[0]?.[2].cwd).toMatch(/\\System32$/i);
    expect(f.checkCuda).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      "C:/Windows/System32/nvidia-smi.exe",
      "win32"
    );
    f.checkCuda.mockRejectedValueOnce({ reason: "cuda_driver_too_old" });
    const result = await inspectAccelerationHardware({}, f);
    expect(result).toMatchObject({ backend: null, state: "unavailable" });
    expect(result.reason).toContain("551.78");
  });
  it("distinguishes a configured Windows engine from verified hardware", async () => {
    const f = fixture();
    const hardware = await inspectAccelerationHardware(
      { KOED_EMBEDDING_WINDOWS_CUDA_BIN: "C:/cuda/llama-server.exe" },
      { ...f, platform: "win32" }
    );
    expect(hardware).toMatchObject({
      state: "unknown",
      name: "Operator-managed processing",
      backend: null,
      verification: "none"
    });
    expect(f.command).not.toHaveBeenCalled();
  });
  it.each(["", "-1"])(
    "honors hidden devices (%s) before invoking probes",
    async (mask) => {
      const f = fixture();
      const value = await inspectAccelerationHardware(
        { CUDA_VISIBLE_DEVICES: mask },
        f
      );
      expect(value.state).toBe("unavailable");
      expect(f.command).not.toHaveBeenCalled();
    }
  );
  it("resolves UUID masks and does not confuse nvidia-smi with CUDA ordinal ordering", async () => {
    expect(visibleNvidiaDevices(parseNvidiaDevices(devices), "0")).toBeNull();
    expect(
      visibleNvidiaDevices(parseNvidiaDevices(devices), "GPU-bbbb")?.[0]?.name
    ).toBe("NVIDIA Test Two");
    const f = fixture();
    const value = await inspectAccelerationHardware(
      { CUDA_VISIBLE_DEVICES: "GPU-bbbb" },
      f
    );
    expect(value).toMatchObject({
      state: "available",
      backend: "cuda",
      name: "NVIDIA Test Two",
      memoryBytes: 16384 * 1_048_576,
      verification: "host"
    });
    expect(f.checkCuda).toHaveBeenCalledExactlyOnceWith(
      expect.any(AbortSignal),
      "/usr/bin/nvidia-smi",
      "linux"
    );
    expect(f.command.mock.calls[0]?.[2].signal).toBeInstanceOf(AbortSignal);
  });
  it.each(["cuda_driver_too_old", "cuda_driver_library_unavailable"])(
    "reports %s without raw probe output",
    async (reason) => {
      const f = fixture();
      f.checkCuda.mockRejectedValueOnce(
        Object.assign(new Error("raw secret output"), { reason })
      );
      const value = await inspectAccelerationHardware({}, f);
      expect(value.state).toBe("unavailable");
      expect(value.reason).not.toContain("secret");
      expect(value.reason).toContain(
        reason === "cuda_driver_too_old" ? "update" : "library"
      );
    }
  );
  it("keeps missing tools, unsupported libc and failed discovery distinct", async () => {
    const f = fixture();
    expect(
      (await inspectAccelerationHardware({}, { ...f, libc: "2.34" })).state
    ).toBe("unsupported");
    expect(
      (
        await inspectAccelerationHardware(
          {},
          { ...f, resolveNvidiaSmi: () => null }
        )
      ).reason
    ).toContain("tools");
    f.command.mockResolvedValueOnce("malformed");
    expect((await inspectAccelerationHardware({}, f)).state).toBe("unknown");
  });
  it("uses the WSL tool for both hardware discovery and host validation", async () => {
    const f = fixture();
    f.resolveNvidiaSmi.mockReturnValue("/usr/lib/wsl/lib/nvidia-smi");
    expect(await inspectAccelerationHardware({}, f)).toMatchObject({
      state: "available",
      backend: "cuda",
      verification: "host"
    });
    expect(f.command).toHaveBeenCalledExactlyOnceWith(
      "/usr/lib/wsl/lib/nvidia-smi",
      expect.arrayContaining([
        "--query-gpu=index,uuid,name,memory.total,compute_cap"
      ]),
      expect.objectContaining({
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }
      })
    );
    expect(f.checkCuda).toHaveBeenCalledExactlyOnceWith(
      expect.any(AbortSignal),
      "/usr/lib/wsl/lib/nvidia-smi",
      "linux"
    );
  });
  it("respects the architectures admitted by this release rather than assuming every CUDA device is supported", async () => {
    const f = fixture();
    expect(
      (await inspectAccelerationHardware({}, { ...f, architectures: [75] }))
        .state
    ).toBe("unsupported");
    expect(f.checkCuda).not.toHaveBeenCalled();
  });
});
