import { describe, expect, it, vi } from "vitest";
import {
  createFreshIndependentWindowsHome,
  reopenWindowsPrivateHome,
  type WindowsPrivateHomeBinding,
  type WindowsPrivateHomeScope
} from "./windows-private-home-internal.js";

const paths = {
  koedHome: "C:\\protected\\home",
  desktopData: "C:\\protected\\desktop"
};
function fixture() {
  const scope: WindowsPrivateHomeScope = {
    createExclusive: vi.fn(() => paths),
    openExisting: vi.fn(() => paths),
    revalidate: vi.fn(() => true),
    close: vi.fn()
  };
  const binding: WindowsPrivateHomeBinding = { open: vi.fn(() => scope) };
  return { binding, scope };
}

describe("Windows private home", () => {
  it("creates an exclusive home and releases it once", () => {
    const { binding, scope } = fixture();
    const lease = createFreshIndependentWindowsHome(binding);
    expect(scope.createExclusive).toHaveBeenCalledOnce();
    expect(lease).toMatchObject(paths);
    lease.revalidate();
    lease.close();
    lease.close();
    expect(scope.close).toHaveBeenCalledOnce();
    expect(() => lease.revalidate()).toThrow();
  });
  it("reopens only through the authenticated existing-profile operation", () => {
    const { binding, scope } = fixture();
    const lease = reopenWindowsPrivateHome(binding);
    expect(scope.openExisting).toHaveBeenCalledOnce();
    expect(scope.createExclusive).not.toHaveBeenCalled();
    lease.close();
  });
  it("rejects malformed locations and releases the scope", () => {
    const { binding, scope } = fixture();
    vi.mocked(scope.createExclusive).mockReturnValue({
      koedHome: paths.koedHome,
      desktopData: "D:\\unrelated"
    });
    expect(() => createFreshIndependentWindowsHome(binding)).toThrow();
    expect(scope.close).toHaveBeenCalledOnce();
  });
  it("preserves operation and cleanup failures", () => {
    const { binding, scope } = fixture();
    const operation = Error("operation"),
      cleanup = Error("cleanup");
    vi.mocked(scope.createExclusive).mockImplementation(() => {
      throw operation;
    });
    vi.mocked(scope.close).mockImplementation(() => {
      throw cleanup;
    });
    try {
      createFreshIndependentWindowsHome(binding);
      throw Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([operation, cleanup]);
    }
  });
});
