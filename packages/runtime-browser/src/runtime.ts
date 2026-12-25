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
export const MIN_RUNTIME_MAX_TOKENS = 1;
export const MAX_RUNTIME_MAX_TOKENS = 1024;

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
  readonly hasWasm?: boolean;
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
export function createDeterministicWasmFallbackEngine(): RuntimeBackendEngine {
  let loadedWeights: Uint8Array | null = null;
  let loadedDigest = "";
  let adapterBias: Uint8Array | null = null;
  let adapterId: string | null = null;

  return {
    kind: "wasm-fallback",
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
      const outputText = `[wasm-fallback] concept=${topConcept} score=${score} digest=${loadedDigest.slice(0, 16)}${adapterTag}`;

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
 * Selects the best available runtime backend:
 * - Uses `webGpuEngine` (kind `"webgpu"`) ONLY when WebGPU is available AND a real
 *   WebGPU / LiteRT.js-compatible `webGpuEngine` is supplied.
 * - Otherwise requires WASM availability (matching spec `FallbackToWasmBackend`)
 *   and selects `fallbackEngine` or the built-in `"wasm-fallback"` engine.
 */
export function selectRuntimeBackend(
  options: CreateBrowserRuntimeOptions = {},
): RuntimeBackendEngine {
  const nav = (globalThis as { readonly navigator?: { readonly gpu?: unknown } })
    .navigator;
  const webGpuAvailable =
    options.hasWebGpu !== undefined ? options.hasWebGpu : Boolean(nav?.gpu);
  const wasmAvailable =
    options.hasWasm !== undefined
      ? options.hasWasm
      : typeof WebAssembly === "object" && WebAssembly !== null;

  if (webGpuAvailable && options.webGpuEngine) {
    return options.webGpuEngine;
  }
  if (!wasmAvailable) {
    throw new Error(
      "no supported runtime backend available (WebGPU engine absent and WebAssembly unavailable)",
    );
  }
  return options.fallbackEngine ?? createDeterministicWasmFallbackEngine();
}

/**
 * Creates a backend-agnostic `BrowserRuntime` that loads verified `Uint8Array`
 * model weights directly from a Phase 1 `ChunkStore` with zero URL coupling,
 * re-verifies every chunk against the manifest before execution, enforces
 * content-addressed adapter verification, and guards async lifecycle against
 * `dispose()` races.
 */
export function createBrowserRuntime(
  options: CreateBrowserRuntimeOptions = {},
): BrowserRuntime {
  const engine = selectRuntimeBackend(options);
  let loadedModel: LoadedModelHandle | null = null;
  let attachedAdapter: AdapterManifestV1 | null = null;
  let generation = 0;
  let disposed = false;
  let engineLoadMutex: Promise<void> = Promise.resolve();

  function runSerializedEngineLoad(fn: () => Promise<void>): Promise<void> {
    const next = engineLoadMutex.then(fn, fn);
    engineLoadMutex = next.then(
      () => {},
      () => {},
    );
    return next;
  }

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
      if (
        !manifest ||
        !Array.isArray(manifest.chunks) ||
        manifest.chunks.length === 0 ||
        !Number.isSafeInteger(manifest.totalSize) ||
        manifest.totalSize < 1
      ) {
        throw new Error(
          "manifest must have a non-empty chunks array and positive safe-integer totalSize",
        );
      }

      const loadGen = ++generation;
      disposed = false;
      const artId = artifactStorageId(manifest);
      const assembled = new Uint8Array(manifest.totalSize);
      let offset = 0;

      for (const chunk of manifest.chunks) {
        if (loadGen !== generation) {
          throw new Error("runtime was disposed or reloaded during model load");
        }
        const bytes = await store.getChunk(artId, chunk.index);
        if (loadGen !== generation) {
          throw new Error("runtime was disposed or reloaded during model load");
        }
        if (!bytes) {
          throw new Error(
            `missing chunk #${chunk.index} for ${artId} in ChunkStore`,
          );
        }
        const check = await verifyManifestChunk(manifest, chunk.index, bytes);
        if (loadGen !== generation) {
          throw new Error("runtime was disposed or reloaded during model load");
        }
        if (!check.ok) {
          throw new Error(
            `chunk #${chunk.index} failed integrity verification before runtime load: ${check.reason}`,
          );
        }
        if (offset + bytes.byteLength > manifest.totalSize) {
          throw new Error(
            `chunk #${chunk.index} overflows declared manifest totalSize (${manifest.totalSize})`,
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
      if (loadGen !== generation || disposed) {
        throw new Error("runtime was disposed or reloaded during model load");
      }

      await runSerializedEngineLoad(async () => {
        if (loadGen !== generation || disposed) {
          throw new Error("runtime was disposed or reloaded during model load");
        }
        await engine.loadWeights(manifest, assembled, modelDigest);
        if (disposed) {
          engine.dispose();
          throw new Error("runtime was disposed during model load");
        }
        if (loadGen !== generation) {
          throw new Error("runtime was reloaded during model load");
        }
      });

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
      const activeGen = generation;
      const snapshot = loadedModel;
      if (!snapshot) {
        return {
          ok: false,
          code: "BASE_MODEL_MISMATCH",
          reason: "no base model loaded in runtime",
        };
      }
      if (adapterManifest.baseModelId !== snapshot.modelId) {
        return {
          ok: false,
          code: "BASE_MODEL_MISMATCH",
          reason: `adapter baseModelId (${adapterManifest.baseModelId}) does not match loaded model (${snapshot.modelId})`,
        };
      }

      const verification = await verifyAdapterBytes(
        adapterManifest,
        adapterBytes,
        snapshot.modelDigest,
        opts,
      );
      if (!verification.ok) {
        return verification;
      }
      if (activeGen !== generation || !loadedModel) {
        return {
          ok: false,
          code: "BASE_MODEL_MISMATCH",
          reason: "runtime was disposed during adapter verification",
        };
      }

      if (engine.attachAdapter) {
        await engine.attachAdapter(adapterManifest, adapterBytes);
        if (activeGen !== generation || !loadedModel) {
          return {
            ok: false,
            code: "BASE_MODEL_MISMATCH",
            reason: "runtime was disposed during adapter attachment",
          };
        }
      }
      attachedAdapter = adapterManifest;
      return verification;
    },

    async infer(input: InferenceInput): Promise<InferenceOutput> {
      const activeGen = generation;
      const snapshot = loadedModel;
      const adapterSnapshot = attachedAdapter;
      if (!snapshot) {
        throw new Error("cannot run inference before loading a verified model");
      }
      if (!input || typeof input.prompt !== "string") {
        throw new Error("inference prompt must be a string");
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

      const maxTokens = input.maxTokens ?? 128;
      if (
        typeof maxTokens !== "number" ||
        !Number.isSafeInteger(maxTokens) ||
        maxTokens < MIN_RUNTIME_MAX_TOKENS ||
        maxTokens > MAX_RUNTIME_MAX_TOKENS
      ) {
        throw new Error(
          `maxTokens must be a safe integer between ${MIN_RUNTIME_MAX_TOKENS} and ${MAX_RUNTIME_MAX_TOKENS}`,
        );
      }

      const start = Date.now();
      const result = await engine.runInference(input.prompt, maxTokens);
      if (activeGen !== generation || !loadedModel) {
        throw new Error("runtime was disposed during inference");
      }
      const elapsedMs = Math.max(0, Date.now() - start);
      const responseSha256 = await sha256Hex(
        new TextEncoder().encode(result.outputText),
      );
      if (activeGen !== generation || !loadedModel) {
        throw new Error("runtime was disposed during inference");
      }

      return Object.freeze({
        modelId: snapshot.modelId,
        modelDigest: snapshot.modelDigest,
        backend: engine.kind,
        prompt: input.prompt,
        outputText: result.outputText,
        topConcept: result.topConcept,
        score: result.score,
        responseSha256,
        ...(adapterSnapshot ? { adapterId: adapterSnapshot.adapterId } : {}),
        elapsedMs,
      });
    },

    dispose(): void {
      generation += 1;
      disposed = true;
      engine.dispose();
      loadedModel = null;
      attachedAdapter = null;
    },
  };
}
