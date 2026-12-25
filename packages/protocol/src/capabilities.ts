export type PeerRole =
  | "client-only"
  | "chunk-seeder"
  | "attention-host"
  | "expert-host"
  | "full-worker"
  | "adaptation-worker"
  | "coordinator"
  | "bridge-peer";

export type MemoryTier =
  | "lt-2gb"
  | "2gb-4gb"
  | "4gb-8gb"
  | "8gb-plus"
  | "unknown";

export type GpuBufferTier = "none" | "lt-256mb" | "256mb-1gb" | "1gb-plus";

export type StorageTier =
  | "lt-512mb"
  | "512mb-2gb"
  | "2gb-8gb"
  | "8gb-plus"
  | "unknown";

export type ConcurrencyTier = "low" | "medium" | "high" | "unknown";

/**
 * Raw hardware and policy signals used locally to compute coarse capability tiers.
 * Raw hardware values (exact RAM, exact quota, GPU adapter strings) are NEVER
 * emitted in `BucketedCapabilities`.
 */
export interface RawCapabilitySignals {
  readonly hasWebGpu?: boolean;
  readonly hasWebNn?: boolean;
  readonly hasWasm?: boolean;
  readonly hasSharedArrayBuffer?: boolean;
  readonly deviceMemoryGb?: number;
  readonly maxStorageBufferBindingSizeBytes?: number;
  readonly storageQuotaBytes?: number;
  readonly storageUsageBytes?: number;
  readonly hardwareConcurrency?: number;
  /** Intentionally ignored to prevent GPU hardware fingerprinting. */
  readonly gpuAdapterDescription?: string;
  /** Intentionally ignored to prevent GPU hardware fingerprinting. */
  readonly gpuVendor?: string;
  readonly isNativeBridge?: boolean;
  readonly coordinatorEnabled?: boolean;
  readonly acceptSeeding?: boolean;
  readonly acceptInference?: boolean;
  readonly acceptAdaptation?: boolean;
}

export interface BucketedCapabilities {
  readonly runtime: {
    readonly webgpu: boolean;
    readonly webnn: boolean;
    readonly wasm: boolean;
    readonly sharedArrayBuffer: boolean;
  };
  readonly memoryTier: MemoryTier;
  readonly gpuBufferTier: GpuBufferTier;
  readonly storageTier: StorageTier;
  readonly concurrencyTier: ConcurrencyTier;
  readonly isNativeBridge: boolean;
  readonly policies: {
    readonly coordinatorEnabled: boolean;
    readonly acceptSeeding: boolean;
    readonly acceptInference: boolean;
    readonly acceptAdaptation: boolean;
  };
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function bucketMemoryGb(memoryGb: number | undefined): MemoryTier {
  if (memoryGb === undefined || !Number.isFinite(memoryGb) || memoryGb <= 0) {
    return "unknown";
  }
  if (memoryGb < 2) {
    return "lt-2gb";
  }
  if (memoryGb < 4) {
    return "2gb-4gb";
  }
  if (memoryGb < 8) {
    return "4gb-8gb";
  }
  return "8gb-plus";
}

function bucketGpuBufferBytes(
  hasWebGpu: boolean,
  maxBytes: number | undefined,
): GpuBufferTier {
  if (!hasWebGpu) {
    return "none";
  }
  if (maxBytes === undefined || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return "lt-256mb";
  }
  if (maxBytes < 256 * MIB) {
    return "lt-256mb";
  }
  if (maxBytes < GIB) {
    return "256mb-1gb";
  }
  return "1gb-plus";
}

function bucketAvailableStorageBytes(
  quotaBytes: number | undefined,
  usageBytes: number | undefined,
): StorageTier {
  if (quotaBytes === undefined || !Number.isFinite(quotaBytes) || quotaBytes <= 0) {
    return "unknown";
  }
  const safeUsage =
    usageBytes !== undefined && Number.isFinite(usageBytes) && usageBytes >= 0
      ? usageBytes
      : 0;
  const available = Math.max(0, quotaBytes - safeUsage);

  if (available < 512 * MIB) {
    return "lt-512mb";
  }
  if (available < 2 * GIB) {
    return "512mb-2gb";
  }
  if (available < 8 * GIB) {
    return "2gb-8gb";
  }
  return "8gb-plus";
}

function bucketConcurrency(cores: number | undefined): ConcurrencyTier {
  if (cores === undefined || !Number.isFinite(cores) || cores <= 0) {
    return "unknown";
  }
  if (cores <= 2) {
    return "low";
  }
  if (cores <= 6) {
    return "medium";
  }
  return "high";
}

interface NavigatorLike {
  readonly gpu?: unknown;
  readonly ml?: unknown;
  readonly deviceMemory?: number;
  readonly hardwareConcurrency?: number;
}

function readEnvironmentDefaults(): RawCapabilitySignals {
  const nav = (globalThis as { readonly navigator?: NavigatorLike }).navigator;
  return {
    hasWebGpu: Boolean(nav?.gpu),
    hasWebNn: Boolean(nav?.ml),
    hasWasm: typeof WebAssembly === "object" && WebAssembly !== null,
    hasSharedArrayBuffer: typeof SharedArrayBuffer === "function",
    ...(typeof nav?.deviceMemory === "number"
      ? { deviceMemoryGb: nav.deviceMemory }
      : {}),
    ...(typeof nav?.hardwareConcurrency === "number"
      ? { hardwareConcurrency: nav.hardwareConcurrency }
      : {}),
  };
}

/**
 * Produces a privacy-preserving, coarsely bucketed capability advertisement.
 * Never exposes raw GPU adapter strings, vendor names, exact RAM, or exact storage bytes.
 */
export function detectBucketedCapabilities(
  signals?: RawCapabilitySignals,
): BucketedCapabilities {
  const env = readEnvironmentDefaults();
  const merged: RawCapabilitySignals = signals ? { ...env, ...signals } : env;

  const hasWebGpu = Boolean(merged.hasWebGpu);
  const hasWebNn = Boolean(merged.hasWebNn);
  const hasWasm = Boolean(merged.hasWasm);
  const hasSharedArrayBuffer = Boolean(merged.hasSharedArrayBuffer);

  return Object.freeze({
    runtime: Object.freeze({
      webgpu: hasWebGpu,
      webnn: hasWebNn,
      wasm: hasWasm,
      sharedArrayBuffer: hasSharedArrayBuffer,
    }),
    memoryTier: bucketMemoryGb(merged.deviceMemoryGb),
    gpuBufferTier: bucketGpuBufferBytes(
      hasWebGpu,
      merged.maxStorageBufferBindingSizeBytes,
    ),
    storageTier: bucketAvailableStorageBytes(
      merged.storageQuotaBytes,
      merged.storageUsageBytes,
    ),
    concurrencyTier: bucketConcurrency(merged.hardwareConcurrency),
    isNativeBridge: Boolean(merged.isNativeBridge),
    policies: Object.freeze({
      coordinatorEnabled: Boolean(merged.coordinatorEnabled),
      acceptSeeding: Boolean(merged.acceptSeeding),
      acceptInference: Boolean(merged.acceptInference),
      acceptAdaptation: Boolean(merged.acceptAdaptation),
    }),
  });
}

/**
 * Selects eligible peer roles based strictly on bucketed capabilities and explicit user policies.
 * Defaults to `["client-only"]` when a peer cannot or chooses not to contribute resources.
 */
export function selectPeerRoles(
  capabilities: BucketedCapabilities,
): readonly PeerRole[] {
  const roles: PeerRole[] = [];

  if (capabilities.isNativeBridge) {
    roles.push("bridge-peer");
  }

  if (capabilities.policies.coordinatorEnabled) {
    roles.push("coordinator");
  }

  if (
    capabilities.policies.acceptSeeding &&
    (capabilities.storageTier === "512mb-2gb" ||
      capabilities.storageTier === "2gb-8gb" ||
      capabilities.storageTier === "8gb-plus")
  ) {
    roles.push("chunk-seeder");
  }

  if (capabilities.policies.acceptInference) {
    if (
      capabilities.runtime.webgpu &&
      (capabilities.gpuBufferTier === "256mb-1gb" ||
        capabilities.gpuBufferTier === "1gb-plus")
    ) {
      roles.push("attention-host");
    }

    if (
      capabilities.runtime.wasm &&
      (capabilities.memoryTier === "4gb-8gb" ||
        capabilities.memoryTier === "8gb-plus" ||
        capabilities.isNativeBridge)
    ) {
      roles.push("expert-host");
    }

    if (
      capabilities.runtime.webgpu &&
      capabilities.gpuBufferTier === "1gb-plus" &&
      capabilities.memoryTier === "8gb-plus"
    ) {
      roles.push("full-worker");
    }
  }

  if (
    capabilities.policies.acceptAdaptation &&
    capabilities.runtime.webgpu &&
    capabilities.gpuBufferTier === "1gb-plus" &&
    capabilities.memoryTier === "8gb-plus"
  ) {
    roles.push("adaptation-worker");
  }

  if (roles.length === 0) {
    roles.push("client-only");
  }

  return Object.freeze(roles);
}
