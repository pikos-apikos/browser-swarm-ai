import {
  detectBucketedCapabilities,
  selectPeerRoles,
  type BucketedCapabilities,
  type PeerRole,
  type RawCapabilitySignals,
} from "@browser-swarm-ai/protocol";

export type TabVisibilityState = "visible" | "hidden";

export interface WebGpuProbeResult {
  readonly available: boolean;
  readonly maxStorageBufferBindingSizeBytes?: number;
}

export interface StorageProbeResult {
  readonly quotaBytes?: number;
  readonly usageBytes?: number;
}

/**
 * Pure injectable environment probe adapter for deterministic unit testing
 * in Node/Vitest and safe capability discovery in browsers.
 *
 * Anti-fingerprinting rule: implementations MUST NEVER read or emit raw GPU
 * adapter names, vendor strings, driver versions, or exact hardware serials.
 */
export interface CapabilityProbeAdapter {
  probeWebGpu(): Promise<WebGpuProbeResult>;
  hasWebNn(): boolean;
  hasWasm(): boolean;
  hasSharedArrayBuffer(): boolean;
  getDeviceMemoryGb(): number | undefined;
  getHardwareConcurrency(): number | undefined;
  estimateStorage(): Promise<StorageProbeResult>;
  getTabVisibility(): TabVisibilityState;
  subscribeVisibilityChange?: (
    listener: (visibility: TabVisibilityState) => void,
  ) => () => void;
}

export interface CapabilityPolicy {
  readonly coordinatorEnabled?: boolean;
  readonly acceptSeeding?: boolean;
  readonly acceptInference?: boolean;
  readonly acceptAdaptation?: boolean;
  readonly isNativeBridge?: boolean;
  /**
   * When true, permits a visible tab with WASM and >= 4 GiB RAM tier to serve
   * as an active `full-worker` even when WebGPU is unavailable (e.g., Firefox,
   * Safari, or headless CI). Defaults to false (strict WebGPU + 8 GiB RAM tier).
   */
  readonly allowWasmFullWorker?: boolean;
}

export interface DetectedCapabilityProfile {
  readonly capabilities: BucketedCapabilities;
  readonly tabVisibility: TabVisibilityState;
  readonly activeTabEligible: boolean;
  readonly roles: readonly PeerRole[];
}

export interface VisibilityRoleController {
  getProfile(): DetectedCapabilityProfile;
  setVisibility(visibility: TabVisibilityState): DetectedCapabilityProfile;
  dispose(): void;
}

interface GpuAdapterLike {
  readonly limits?: {
    readonly maxStorageBufferBindingSize?: number;
  };
}

interface GpuLike {
  requestAdapter?: () => Promise<GpuAdapterLike | null>;
}

interface BrowserNavigatorLike {
  readonly gpu?: GpuLike;
  readonly ml?: unknown;
  readonly deviceMemory?: number;
  readonly hardwareConcurrency?: number;
  readonly storage?: {
    readonly estimate?: () => Promise<{ quota?: number; usage?: number }>;
  };
}

interface BrowserDocumentLike {
  readonly visibilityState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

/**
 * Default browser probe adapter reading WebGPU limits (never adapter info),
 * WebNN, WASM, SharedArrayBuffer, coarse deviceMemory, storage estimate,
 * and active-tab visibilityState.
 */
export function createBrowserCapabilityProbe(): CapabilityProbeAdapter {
  const nav = (globalThis as { readonly navigator?: BrowserNavigatorLike }).navigator;
  const doc = (globalThis as { readonly document?: BrowserDocumentLike }).document;

  return {
    async probeWebGpu(): Promise<WebGpuProbeResult> {
      const gpu = nav?.gpu;
      if (!gpu || typeof gpu.requestAdapter !== "function") {
        return { available: false };
      }
      try {
        const adapter = await gpu.requestAdapter();
        if (!adapter) {
          return { available: false };
        }
        const maxBuf = adapter.limits?.maxStorageBufferBindingSize;
        if (typeof maxBuf === "number" && Number.isFinite(maxBuf) && maxBuf > 0) {
          return { available: true, maxStorageBufferBindingSizeBytes: maxBuf };
        }
        return { available: true };
      } catch {
        return { available: false };
      }
    },

    hasWebNn(): boolean {
      return Boolean(nav?.ml);
    },

    hasWasm(): boolean {
      return typeof WebAssembly === "object" && WebAssembly !== null;
    },

    hasSharedArrayBuffer(): boolean {
      return typeof SharedArrayBuffer === "function";
    },

    getDeviceMemoryGb(): number | undefined {
      return typeof nav?.deviceMemory === "number" ? nav.deviceMemory : undefined;
    },

    getHardwareConcurrency(): number | undefined {
      return typeof nav?.hardwareConcurrency === "number"
        ? nav.hardwareConcurrency
        : undefined;
    },

    async estimateStorage(): Promise<StorageProbeResult> {
      const estimate = nav?.storage?.estimate;
      if (typeof estimate !== "function") {
        return {};
      }
      try {
        const result = await estimate.call(nav?.storage);
        return {
          ...(typeof result?.quota === "number" ? { quotaBytes: result.quota } : {}),
          ...(typeof result?.usage === "number" ? { usageBytes: result.usage } : {}),
        };
      } catch {
        return {};
      }
    },

    getTabVisibility(): TabVisibilityState {
      if (!doc || typeof doc.visibilityState !== "string") {
        return "visible";
      }
      return doc.visibilityState === "hidden" ? "hidden" : "visible";
    },

    subscribeVisibilityChange(
      listener: (visibility: TabVisibilityState) => void,
    ): () => void {
      if (
        !doc ||
        typeof doc.addEventListener !== "function" ||
        typeof doc.removeEventListener !== "function"
      ) {
        return () => {};
      }
      const onChange = () => {
        listener(doc.visibilityState === "hidden" ? "hidden" : "visible");
      };
      doc.addEventListener("visibilitychange", onChange);
      return () => {
        doc.removeEventListener?.("visibilitychange", onChange);
      };
    },
  };
}

const ACTIVE_TAB_COMPUTE_ROLES = new Set<PeerRole>([
  "full-worker",
  "attention-host",
  "expert-host",
  "adaptation-worker",
]);

/**
 * Deterministic role assignment enforcing privacy-preserving bucketed tiers,
 * explicit consent policies, and the active-tab requirement for browser workers.
 *
 * Hidden browser tabs MUST NOT serve as active `full-worker` (or other compute
 * worker roles) because browsers aggressively throttle background execution.
 */
export function assignPeerRoles(
  capabilities: BucketedCapabilities,
  tabVisibility: TabVisibilityState,
  options: { readonly allowWasmFullWorker?: boolean } = {},
): readonly PeerRole[] {
  const baseRoles = Array.from(selectPeerRoles(capabilities));
  const activeTabEligible = tabVisibility === "visible" || capabilities.isNativeBridge;

  if (
    activeTabEligible &&
    options.allowWasmFullWorker &&
    capabilities.policies.acceptInference &&
    capabilities.runtime.wasm &&
    (capabilities.memoryTier === "4gb-8gb" ||
      capabilities.memoryTier === "8gb-plus" ||
      capabilities.isNativeBridge) &&
    !baseRoles.includes("full-worker")
  ) {
    const clientOnlyIdx = baseRoles.indexOf("client-only");
    if (clientOnlyIdx !== -1) {
      baseRoles.splice(clientOnlyIdx, 1);
    }
    baseRoles.push("full-worker");
  }

  if (!activeTabEligible) {
    const filtered = baseRoles.filter((role) => !ACTIVE_TAB_COMPUTE_ROLES.has(role));
    if (filtered.length === 0) {
      return Object.freeze(["client-only"] as const);
    }
    return Object.freeze(filtered);
  }

  if (baseRoles.length === 0) {
    return Object.freeze(["client-only"] as const);
  }
  return Object.freeze(baseRoles);
}

/**
 * Produces a strictly sanitized capability advertisement object containing only
 * coarse bucketed fields. Guarantees no raw hardware strings or exact bytes
 * can ever leak into signaling or directory advertisements.
 */
export function sanitizeCapabilityAdvertisement(
  capabilities: BucketedCapabilities,
): BucketedCapabilities {
  return Object.freeze({
    runtime: Object.freeze({
      webgpu: Boolean(capabilities.runtime.webgpu),
      webnn: Boolean(capabilities.runtime.webnn),
      wasm: Boolean(capabilities.runtime.wasm),
      sharedArrayBuffer: Boolean(capabilities.runtime.sharedArrayBuffer),
    }),
    memoryTier: capabilities.memoryTier,
    gpuBufferTier: capabilities.gpuBufferTier,
    storageTier: capabilities.storageTier,
    concurrencyTier: capabilities.concurrencyTier,
    isNativeBridge: Boolean(capabilities.isNativeBridge),
    policies: Object.freeze({
      coordinatorEnabled: Boolean(capabilities.policies.coordinatorEnabled),
      acceptSeeding: Boolean(capabilities.policies.acceptSeeding),
      acceptInference: Boolean(capabilities.policies.acceptInference),
      acceptAdaptation: Boolean(capabilities.policies.acceptAdaptation),
    }),
  });
}

/**
 * Probes the current environment (or an injected test adapter), buckets raw
 * hardware signals into coarse privacy-preserving tiers, and deterministically
 * computes eligible peer roles respecting tab visibility and consent policies.
 */
export async function probeCapabilities(
  policy: CapabilityPolicy = {},
  adapter: CapabilityProbeAdapter = createBrowserCapabilityProbe(),
): Promise<DetectedCapabilityProfile> {
  const [webgpu, storage] = await Promise.all([
    adapter.probeWebGpu(),
    adapter.estimateStorage(),
  ]);

  const deviceMemoryGb = adapter.getDeviceMemoryGb();
  const hardwareConcurrency = adapter.getHardwareConcurrency();
  const tabVisibility = adapter.getTabVisibility();

  const rawSignals: RawCapabilitySignals = {
    hasWebGpu: webgpu.available,
    hasWebNn: adapter.hasWebNn(),
    hasWasm: adapter.hasWasm(),
    hasSharedArrayBuffer: adapter.hasSharedArrayBuffer(),
    ...(webgpu.maxStorageBufferBindingSizeBytes !== undefined
      ? { maxStorageBufferBindingSizeBytes: webgpu.maxStorageBufferBindingSizeBytes }
      : {}),
    ...(deviceMemoryGb !== undefined ? { deviceMemoryGb } : {}),
    ...(hardwareConcurrency !== undefined ? { hardwareConcurrency } : {}),
    ...(storage.quotaBytes !== undefined ? { storageQuotaBytes: storage.quotaBytes } : {}),
    ...(storage.usageBytes !== undefined ? { storageUsageBytes: storage.usageBytes } : {}),
    ...(policy.isNativeBridge !== undefined
      ? { isNativeBridge: policy.isNativeBridge }
      : {}),
    ...(policy.coordinatorEnabled !== undefined
      ? { coordinatorEnabled: policy.coordinatorEnabled }
      : {}),
    ...(policy.acceptSeeding !== undefined
      ? { acceptSeeding: policy.acceptSeeding }
      : {}),
    ...(policy.acceptInference !== undefined
      ? { acceptInference: policy.acceptInference }
      : {}),
    ...(policy.acceptAdaptation !== undefined
      ? { acceptAdaptation: policy.acceptAdaptation }
      : {}),
  };

  const capabilities = sanitizeCapabilityAdvertisement(
    detectBucketedCapabilities(rawSignals),
  );
  const roles = assignPeerRoles(capabilities, tabVisibility, {
    ...(policy.allowWasmFullWorker !== undefined
      ? { allowWasmFullWorker: policy.allowWasmFullWorker }
      : {}),
  });

  return Object.freeze({
    capabilities,
    tabVisibility,
    activeTabEligible: tabVisibility === "visible" || capabilities.isNativeBridge,
    roles,
  });
}

/**
 * Tracks tab visibility transitions and recomputes deterministic roles so a
 * browser worker immediately demotes when its tab becomes hidden and recovers
 * when visible again.
 */
export function createVisibilityRoleController(
  initialProfile: DetectedCapabilityProfile,
  options: {
    readonly allowWasmFullWorker?: boolean;
    readonly adapter?: CapabilityProbeAdapter;
    readonly onProfileChange?: (profile: DetectedCapabilityProfile) => void;
  } = {},
): VisibilityRoleController {
  let current = initialProfile;

  const updateVisibility = (
    visibility: TabVisibilityState,
  ): DetectedCapabilityProfile => {
    const roles = assignPeerRoles(current.capabilities, visibility, {
      ...(options.allowWasmFullWorker !== undefined
        ? { allowWasmFullWorker: options.allowWasmFullWorker }
        : {}),
    });
    const next: DetectedCapabilityProfile = Object.freeze({
      capabilities: current.capabilities,
      tabVisibility: visibility,
      activeTabEligible: visibility === "visible" || current.capabilities.isNativeBridge,
      roles,
    });
    const changed =
      next.tabVisibility !== current.tabVisibility ||
      next.roles.join(",") !== current.roles.join(",");
    current = next;
    if (changed) {
      options.onProfileChange?.(next);
    }
    return current;
  };

  const unsubscribe =
    options.adapter?.subscribeVisibilityChange?.((vis) => {
      updateVisibility(vis);
    }) ?? (() => {});

  return {
    getProfile: () => current,
    setVisibility: updateVisibility,
    dispose: unsubscribe,
  };
}
