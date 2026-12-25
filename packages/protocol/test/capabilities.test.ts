import { describe, expect, it } from "vitest";
import {
  detectBucketedCapabilities,
  selectPeerRoles,
} from "../src/index.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

describe("Privacy-preserving bucketed capabilities and peer role selection", () => {
  it("buckets hardware signals and never leaks raw GPU strings or exact RAM/storage values", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: true,
      hasWebNn: false,
      hasWasm: true,
      hasSharedArrayBuffer: true,
      deviceMemoryGb: 15.73,
      maxStorageBufferBindingSizeBytes: 1_610_612_736, // 1.5 GiB
      storageQuotaBytes: 9_876_543_210,
      storageUsageBytes: 123_456_789,
      hardwareConcurrency: 12,
      gpuAdapterDescription: "NVIDIA GeForce RTX 4090 Super Secret Serial 9981",
      gpuVendor: "nvidia-pci-0x10de",
      acceptSeeding: true,
      acceptInference: true,
    });

    expect(caps.memoryTier).toBe("8gb-plus");
    expect(caps.gpuBufferTier).toBe("1gb-plus");
    expect(caps.storageTier).toBe("8gb-plus");
    expect(caps.concurrencyTier).toBe("high");

    const serialized = JSON.stringify(caps);
    expect(serialized).not.toContain("NVIDIA");
    expect(serialized).not.toContain("4090");
    expect(serialized).not.toContain("0x10de");
    expect(serialized).not.toContain("15.73");
    expect(serialized).not.toContain("1610612736");
    expect(serialized).not.toContain("9876543210");
    expect(serialized).not.toContain("123456789");
    expect(serialized).not.toContain("12");
  });

  it("defaults weak or non-contributing peers to client-only", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: false,
      hasWasm: true,
      deviceMemoryGb: 1,
      storageQuotaBytes: 256 * MIB,
      acceptSeeding: false,
      acceptInference: false,
      acceptAdaptation: false,
    });

    expect(selectPeerRoles(caps)).toEqual(["client-only"]);
  });

  it("selects chunk-seeder for storage-capable peers without GPU", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: false,
      hasWasm: true,
      deviceMemoryGb: 2,
      storageQuotaBytes: 3 * GIB,
      storageUsageBytes: 256 * MIB,
      acceptSeeding: true,
      acceptInference: false,
    });

    expect(selectPeerRoles(caps)).toEqual(["chunk-seeder"]);
  });

  it("selects expert-host for CPU-only WASM peers with >= 4 GiB memory", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: false,
      hasWasm: true,
      deviceMemoryGb: 6,
      storageQuotaBytes: 256 * MIB,
      acceptSeeding: false,
      acceptInference: true,
    });

    expect(selectPeerRoles(caps)).toEqual(["expert-host"]);
  });

  it("selects attention-host for mid-tier WebGPU peers", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: true,
      hasWasm: true,
      deviceMemoryGb: 2,
      maxStorageBufferBindingSizeBytes: 512 * MIB,
      storageQuotaBytes: 256 * MIB,
      acceptSeeding: false,
      acceptInference: true,
    });

    expect(selectPeerRoles(caps)).toEqual(["attention-host"]);
  });

  it("selects full-worker and adaptation-worker for high-tier WebGPU peers", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: true,
      hasWasm: true,
      deviceMemoryGb: 16,
      maxStorageBufferBindingSizeBytes: 2 * GIB,
      storageQuotaBytes: 10 * GIB,
      acceptSeeding: true,
      acceptInference: true,
      acceptAdaptation: true,
    });

    expect(selectPeerRoles(caps)).toEqual([
      "chunk-seeder",
      "attention-host",
      "expert-host",
      "full-worker",
      "adaptation-worker",
    ]);
  });

  it("supports coordinator and bridge-peer roles", () => {
    const caps = detectBucketedCapabilities({
      hasWebGpu: false,
      hasWasm: true,
      isNativeBridge: true,
      coordinatorEnabled: true,
      acceptSeeding: false,
      acceptInference: false,
    });

    expect(selectPeerRoles(caps)).toEqual(["bridge-peer", "coordinator"]);
  });

  it("enforces policy-denial gates on high-spec peers and handles unknown/webnn/sab boundaries", () => {
    const deniedHighSpec = detectBucketedCapabilities({
      hasWebGpu: true,
      hasWebNn: true,
      hasWasm: true,
      hasSharedArrayBuffer: true,
      deviceMemoryGb: 32,
      maxStorageBufferBindingSizeBytes: 4 * GIB,
      storageQuotaBytes: 20 * GIB,
      acceptSeeding: false,
      acceptInference: false,
      acceptAdaptation: false,
      coordinatorEnabled: false,
      isNativeBridge: false,
    });

    expect(deniedHighSpec.runtime).toEqual({
      webgpu: true,
      webnn: true,
      wasm: true,
      sharedArrayBuffer: true,
    });
    expect(selectPeerRoles(deniedHighSpec)).toEqual(["client-only"]);

    // Unknown storage tier cannot become chunk-seeder even when acceptSeeding is true
    const unknownStorage = detectBucketedCapabilities({
      hasWebGpu: false,
      hasWasm: true,
      deviceMemoryGb: 2,
      acceptSeeding: true,
      acceptInference: false,
    });
    expect(unknownStorage.storageTier).toBe("unknown");
    expect(selectPeerRoles(unknownStorage)).toEqual(["client-only"]);
  });
});
