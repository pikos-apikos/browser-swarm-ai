import {
  computeArtifactDigest,
  sha256Hex,
  verifyManifestChunk,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import { artifactStorageId, type ChunkStore } from "@browser-swarm-ai/storage";
import {
  verifyAdapterBytes,
  type AdapterManifestV1,
  type AdapterVerificationResult,
  type ExternalReceiptVerifier,
} from "./adapter-verification.js";

export type SelectedRuntimeBackend = "webgpu" | "wasm-fallback";

export const MAX_RUNTIME_PROMPT_BYTES = 16_384;

export interface LoadedModelHandle {
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly totalBytes: number;
  readonly backend: SelectedRuntimeBackend;
}

export interface InferenceInput {
  readonly prompt: string;
  readonly maxTokens?: number;
}

export interface InferenceOutput {
  readonly modelId: string;
  readonly modelDigest: string;
  readonly backend: SelectedRuntimeBackend;
  readonly prompt: string;
  readonly outputText: string;
  readonly topConcept: string;
  readonly score: number;
  readonly responseSha256: string;
  readonly adapterId?: string;
  readonly elapsedMs: number;
}

/**
 * Pluggable backend engine contract (e.g. WebGPU / LiteRT.js engine or
 * deterministic WASM/CPU fallback engine).
 */
export interface RuntimeBackendEngine {
  readonly kind: SelectedRuntimeBackend;
  loadWeights(
    manifest: ArtifactManifestV1,
    verifiedBytes: Uint8Array,
    modelDigest: string,
  ): Promise<void>;
  attachAdapter?(
    adapterManifest: AdapterManifestV1,
    verifiedAdapterBytes: Uint8Array,
  ): Promise<void>;
  runInference(
    prompt: string,
    maxTokens: number,
  ): Promise<{
    readonly outputText: string;
    readonly topConcept: string;
    readonly score: number;
  }>;
  dispose(): void;
}

export interface BrowserRuntime {
  readonly backend: SelectedRuntimeBackend;
  getLoadedModel(): LoadedModelHandle | null;
  getAttachedAdapter(): AdapterManifestV1 | null;
  loadFromChunkStore(
    manifest: ArtifactManifestV1,
    store: ChunkStore,
  ): Promise<LoadedModelHandle>;
  verifyAndAttachAdapter(
    adapterManifest: AdapterManifestV1,
    adapterBytes: Uint8Array,
    options?: { readonly externalReceiptVerifier?: ExternalReceiptVerifier },
  ): Promise<AdapterVerificationResult>;
  infer(input: InferenceInput): Promise<InferenceOutput>;
  dispose(): void;
}

export interface CreateBrowserRuntimeOptions {
  readonly hasWebGpu?: boolean;
  readonly webGpuEngine?: RuntimeBackendEngine;
  readonly fallbackEngine?: RuntimeBackendEngine;
}

const CONCEPTS = [
  "decentralized-local-inference",
  "content-addressed-weights",
  "sctp-paced-webrtc-swarm",
  "zero-trust-chunk-verification",
  "privacy-preserving-capabilities",
  "quota-bounded-browser-cache",
  "attention-ffn-split-ready",
  "verifiable-bounded-adaptation",
] as const;

/**
 * Built-in deterministic quantized projection engine used as the portable
 * WASM/CPU fallback (works identically in headless CI, Firefox, Safari, and Node).
 */
export function createDeterministicWasmFallbackEngine(
  kind: SelectedRuntimeBackend = "wasm-fallback",
): RuntimeBackendEngine {
  let loadedWeights: Uint8Array | null = null;
  let loadedDigest = "";
  let adapterBias: Uint8Array | null = null;
  let adapterId: string | null = null;

  return {
    kind,
    async loadWeights(_manifest, verifiedBytes, modelDigest) {
      loadedWeights = new Uint8Array(verifiedBytes);
      loadedDigest = modelDigest;
      adapterBias = null;
      adapterId = null;
    },
    async attachAdapter(manifest, verifiedAdapterBytes) {
      adapterBias = new Uint8Array(verifiedAdapterBytes);
      adapterId = manifest.adapterId;
    },
    async runInference(prompt) {
      if (!loadedWeights) {
        throw new Error("no verified model loaded in runtime");
      }
      const promptBytes = new TextEncoder().encode(prompt.trim() || "hello swarm");
      const dim = 64;
      const headerOffset = loadedWeights.byteLength >= 16 ? 16 : 0;
      const scores: number[] = [];

      for (let c = 0; c < CONCEPTS.length; c += 1) {
        let acc = 0;
        for (let i = 0; i < dim; i += 1) {
          const pByte = promptBytes[i % promptBytes.length]!;
          const idx = (headerOffset + c * dim * 16 + i) % loadedWeights.byteLength;
          const wRaw = loadedWeights[idx]!;
          const wSigned = wRaw > 127 ? wRaw - 256 : wRaw;
          let delta = 0;
          if (adapterBias && adapterBias.byteLength > 0) {
            const aRaw = adapterBias[(c * dim + i) % adapterBias.byteLength]!;
            delta = (aRaw > 127 ? aRaw - 256 : aRaw) >> 3;
          }
          acc += (pByte - 64) * (wSigned + delta);
        }
        scores.push(acc);
      }

      let bestIdx = 0;
      for (let i = 1; i < scores.length; i += 1) {
        if (scores[i]! > scores[bestIdx]!) {
          bestIdx = i;
        }
      }

      const topConcept = CONCEPTS[bestIdx]!;
      const score = scores[bestIdx]!;
      const adapterTag = adapterId ? ` adapter=${adapterId}` : "";
      const outputText = `[${kind}] concept=${topConcept} score=${score} digest=${loadedDigest.slice(0, 16)}${adapterTag}`;

      return { outputText, topConcept, score };
    },
    dispose() {
      loadedWeights = null;
      loadedDigest = "";
      adapterBias = null;
      adapterId = null;
    },
  };
}

/**
 * Selects the best available runtime backend: prefers WebGPU (or a LiteRT.js-
 * compatible WebGPU engine slot) when available, and falls back deterministically
 * to `"wasm-fallback"` when WebGPU is absent.
 */
export function selectRuntimeBackend(
  options: CreateBrowserRuntimeOptions = {},
): RuntimeBackendEngine {
  const nav = (globalThis as { readonly navigator?: { readonly gpu?: unknown } })
    .navigator;
  const webGpuAvailable =
    options.hasWebGpu !== undefined ? options.hasWebGpu : Boolean(nav?.gpu);

  if (webGpuAvailable && options.webGpuEngine) {
    return options.webGpuEngine;
  }
  if (webGpuAvailable) {
    return createDeterministicWasmFallbackEngine("webgpu");
  }
  return options.fallbackEngine ?? createDeterministicWasmFallbackEngine("wasm-fallback");
}

/**
 * Creates a backend-agnostic `BrowserRuntime` that loads verified `Uint8Array`
 * model weights directly from a Phase 1 `ChunkStore` with zero URL coupling,
 * re-verifies every chunk against the manifest before execution, and enforces
 * content-addressed adapter verification.
 */
export function createBrowserRuntime(
  options: CreateBrowserRuntimeOptions = {},
): BrowserRuntime {
  const engine = selectRuntimeBackend(options);
  let loadedModel: LoadedModelHandle | null = null;
  let attachedAdapter: AdapterManifestV1 | null = null;

  return {
    backend: engine.kind,

    getLoadedModel(): LoadedModelHandle | null {
      return loadedModel;
    },

    getAttachedAdapter(): AdapterManifestV1 | null {
      return attachedAdapter;
    },

    async loadFromChunkStore(
      manifest: ArtifactManifestV1,
      store: ChunkStore,
    ): Promise<LoadedModelHandle> {
      const artId = artifactStorageId(manifest);
      const assembled = new Uint8Array(manifest.totalSize);
      let offset = 0;

      for (const chunk of manifest.chunks) {
        const bytes = await store.getChunk(artId, chunk.index);
        if (!bytes) {
          throw new Error(
            `missing chunk #${chunk.index} for ${artId} in ChunkStore`,
          );
        }
        const check = await verifyManifestChunk(manifest, chunk.index, bytes);
        if (!check.ok) {
          throw new Error(
            `chunk #${chunk.index} failed integrity verification before runtime load: ${check.reason}`,
          );
        }
        assembled.set(bytes, offset);
        offset += bytes.byteLength;
      }

      if (offset !== manifest.totalSize) {
        throw new Error(
          `assembled byte length (${offset}) does not match manifest totalSize (${manifest.totalSize})`,
        );
      }

      const modelDigest = await computeArtifactDigest(manifest.chunks);
      await engine.loadWeights(manifest, assembled, modelDigest);

      attachedAdapter = null;
      loadedModel = Object.freeze({
        modelId: manifest.modelId,
        version: manifest.version,
        modelDigest,
        totalBytes: manifest.totalSize,
        backend: engine.kind,
      });
      return loadedModel;
    },

    async verifyAndAttachAdapter(
      adapterManifest: AdapterManifestV1,
      adapterBytes: Uint8Array,
      opts: { readonly externalReceiptVerifier?: ExternalReceiptVerifier } = {},
    ): Promise<AdapterVerificationResult> {
      if (!loadedModel) {
        return {
          ok: false,
          code: "BASE_MODEL_MISMATCH",
          reason: "no base model loaded in runtime",
        };
      }
      if (adapterManifest.baseModelId !== loadedModel.modelId) {
        return {
          ok: false,
          code: "BASE_MODEL_MISMATCH",
          reason: `adapter baseModelId (${adapterManifest.baseModelId}) does not match loaded model (${loadedModel.modelId})`,
        };
      }

      const verification = await verifyAdapterBytes(
        adapterManifest,
        adapterBytes,
        loadedModel.modelDigest,
        opts,
      );
      if (!verification.ok) {
        return verification;
      }

      if (engine.attachAdapter) {
        await engine.attachAdapter(adapterManifest, adapterBytes);
      }
      attachedAdapter = adapterManifest;
      return verification;
    },

    async infer(input: InferenceInput): Promise<InferenceOutput> {
      if (!loadedModel) {
        throw new Error("cannot run inference before loading a verified model");
      }
      const promptBytes = new TextEncoder().encode(input.prompt);
      if (
        promptBytes.byteLength === 0 ||
        promptBytes.byteLength > MAX_RUNTIME_PROMPT_BYTES
      ) {
        throw new Error(
          `prompt byte length (${promptBytes.byteLength}) must be between 1 and ${MAX_RUNTIME_PROMPT_BYTES}`,
        );
      }

      const maxTokens = Math.max(1, Math.min(input.maxTokens ?? 128, 1024));
      const start = Date.now();
      const result = await engine.runInference(input.prompt, maxTokens);
      const elapsedMs = Math.max(0, Date.now() - start);
      const responseSha256 = await sha256Hex(
        new TextEncoder().encode(result.outputText),
      );

      return Object.freeze({
        modelId: loadedModel.modelId,
        modelDigest: loadedModel.modelDigest,
        backend: engine.kind,
        prompt: input.prompt,
        outputText: result.outputText,
        topConcept: result.topConcept,
        score: result.score,
        responseSha256,
        ...(attachedAdapter ? { adapterId: attachedAdapter.adapterId } : {}),
        elapsedMs,
      });
    },

    dispose(): void {
      engine.dispose();
      loadedModel = null;
      attachedAdapter = null;
    },
  };
}
