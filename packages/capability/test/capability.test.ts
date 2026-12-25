import { describe, expect, it } from "vitest";
import {
  assignPeerRoles,
  createVisibilityRoleController,
  probeCapabilities,
  sanitizeCapabilityAdvertisement,
  type CapabilityProbeAdapter,
  type TabVisibilityState,
} from "../src/index.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function makeAdapter(
  overrides: Partial<CapabilityProbeAdapter> = {},
): CapabilityProbeAdapter {
  return {
    probeWebGpu: async () => ({
      available: true,
      maxStorageBufferBindingSizeBytes: 2 * GIB,
    }),
    hasWebNn: () => false,
    hasWasm: () => true,
    hasSharedArrayBuffer: () => true,
    getDeviceMemoryGb: () => 16,
    getHardwareConcurrency: () => 8,
    estimateStorage: async () => ({
      quotaBytes: 10 * GIB,
      usageBytes: 512 * MIB,
    }),
    getTabVisibility: () => "visible",
    ...overrides,
  };
}

describe("@browser-swarm-ai/capability", () => {
  it("buckets raw hardware signals into coarse privacy-preserving tiers without leaking exact values", async () => {
    const profile = await probeCapabilities(
      { acceptSeeding: true, acceptInference: true },
      makeAdapter({
        probeWebGpu: async () => ({
          available: true,
          maxStorageBufferBindingSizeBytes: 1_512_345_678,
        }),
        getDeviceMemoryGb: () => 16,
        estimateStorage: async () => ({
          quotaBytes: 9_876_543_210,
          usageBytes: 123_456_789,
        }),
      }),
    );

    expect(profile.capabilities.memoryTier).toBe("8gb-plus");
    expect(profile.capabilities.gpuBufferTier).toBe("1gb-plus");
    expect(profile.capabilities.storageTier).toBe("8gb-plus");
    expect(profile.capabilities.concurrencyTier).toBe("high");
    expect(profile.tabVisibility).toBe("visible");
    expect(profile.activeTabEligible).toBe(true);
    expect(profile.roles).toContain("chunk-seeder");
    expect(profile.roles).toContain("full-worker");

    const serialized = JSON.stringify(profile.capabilities);
    expect(serialized).not.toContain("1512345678");
    expect(serialized).not.toContain("9876543210");
    expect(serialized).not.toContain("123456789");
    expect(serialized).not.toContain("gpuVendor");
    expect(serialized).not.toContain("gpuAdapter");
  });

  it("assigns client-only when consent policies are disabled", async () => {
    const profile = await probeCapabilities(
      { acceptSeeding: false, acceptInference: false, acceptAdaptation: false },
      makeAdapter(),
    );

    expect(profile.roles).toEqual(["client-only"]);
  });

  it("enforces active-tab requirement: hidden browser tab MUST NOT serve as full-worker", async () => {
    const hiddenProfile = await probeCapabilities(
      { acceptSeeding: true, acceptInference: true, acceptAdaptation: true },
      makeAdapter({ getTabVisibility: () => "hidden" }),
    );

    expect(hiddenProfile.activeTabEligible).toBe(false);
    expect(hiddenProfile.roles).not.toContain("full-worker");
    expect(hiddenProfile.roles).not.toContain("attention-host");
    expect(hiddenProfile.roles).not.toContain("expert-host");
    expect(hiddenProfile.roles).not.toContain("adaptation-worker");
    expect(hiddenProfile.roles).toContain("chunk-seeder");

    const hiddenNoSeed = await probeCapabilities(
      { acceptSeeding: false, acceptInference: true },
      makeAdapter({ getTabVisibility: () => "hidden" }),
    );
    expect(hiddenNoSeed.roles).toEqual(["client-only"]);
  });

  it("enables WASM full-worker by default on visible tabs (spec parity) and supports strict WebGPU-only override", async () => {
    const adapter = makeAdapter({
      probeWebGpu: async () => ({ available: false }),
      getDeviceMemoryGb: () => 4,
    });

    const defaultWasm = await probeCapabilities({ acceptInference: true }, adapter);
    expect(defaultWasm.roles).toContain("full-worker");

    const strict = await probeCapabilities(
      { acceptInference: true, allowWasmFullWorker: false },
      adapter,
    );
    expect(strict.roles).not.toContain("full-worker");
    expect(strict.roles).toContain("expert-host");
  });

  it("enforces active-tab visibility even for native bridge and strips invalid tier enum values in sanitizeCapabilityAdvertisement", async () => {
    const hiddenBridge = await probeCapabilities(
      { acceptInference: true, isNativeBridge: true },
      makeAdapter({ getTabVisibility: () => "hidden" }),
    );
    expect(hiddenBridge.activeTabEligible).toBe(false);
    expect(hiddenBridge.roles).not.toContain("full-worker");

    const profile = await probeCapabilities({ acceptSeeding: true }, makeAdapter());
    const tainted = {
      ...profile.capabilities,
      memoryTier: "RTX-4090-32GB" as unknown as typeof profile.capabilities.memoryTier,
      gpuBufferTier: "exact-123456" as unknown as typeof profile.capabilities.gpuBufferTier,
      storageTier: "999TB" as unknown as typeof profile.capabilities.storageTier,
      concurrencyTier: "128-cores" as unknown as typeof profile.capabilities.concurrencyTier,
      gpuAdapterName: "NVIDIA GeForce RTX 4090",
    };
    const sanitized = sanitizeCapabilityAdvertisement(tainted);
    expect(sanitized.memoryTier).toBe("unknown");
    expect(sanitized.gpuBufferTier).toBe("none");
    expect(sanitized.storageTier).toBe("unknown");
    expect(sanitized.concurrencyTier).toBe("unknown");
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("NVIDIA");
    expect(serialized).not.toContain("RTX");
    expect(assignPeerRoles(sanitized, "visible")).toEqual(["client-only"]);
  });

  it("demotes and restores full-worker dynamically via VisibilityRoleController", async () => {
    let listener: ((vis: TabVisibilityState) => void) | undefined;
    const adapter = makeAdapter({
      subscribeVisibilityChange: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
    });

    const initial = await probeCapabilities(
      { acceptSeeding: true, acceptInference: true },
      adapter,
    );
    const changes: string[] = [];
    const controller = createVisibilityRoleController(initial, {
      adapter,
      onProfileChange: (p) => changes.push(`${p.tabVisibility}:${p.roles.join(",")}`),
    });

    expect(controller.getProfile().roles).toContain("full-worker");

    listener?.("hidden");
    expect(controller.getProfile().roles).not.toContain("full-worker");
    expect(controller.getProfile().roles).toContain("chunk-seeder");

    listener?.("visible");
    expect(controller.getProfile().roles).toContain("full-worker");
    expect(changes).toHaveLength(2);

    controller.dispose();
    expect(listener).toBeUndefined();
  });

  it("strips extra unallowed properties in sanitizeCapabilityAdvertisement", async () => {
    const profile = await probeCapabilities({ acceptSeeding: true }, makeAdapter());
    const tainted = {
      ...profile.capabilities,
      gpuAdapterName: "NVIDIA GeForce RTX 4090",
      exactRamBytes: 34_359_738_368,
    };
    const sanitized = sanitizeCapabilityAdvertisement(tainted);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("NVIDIA");
    expect(serialized).not.toContain("34359738368");
    expect(assignPeerRoles(sanitized, "visible")).toContain("chunk-seeder");
  });
});
