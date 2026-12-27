import {
  Tensor,
  isWebGPUSupported,
  loadAndCompile,
  loadLiteRt,
  type CompiledModel,
} from "@litertjs/core";
import { sha256Hex } from "@browser-swarm-ai/protocol";

export type LiteRtAccelerator = "webgpu" | "wasm";

export interface LiteRtCompileOptions {
  readonly wasmPath?: string;
  readonly accelerator?: LiteRtAccelerator;
  readonly jspi?: boolean;
}

export interface LiteRtTopKPrediction {
  readonly classId: number;
  readonly logit: number;
  readonly probability: number;
}

export interface LiteRtTensorInferenceResult {
  readonly accelerator: LiteRtAccelerator;
  readonly inputShape: readonly number[];
  readonly inputDtype: string;
  readonly outputShape: readonly number[];
  readonly outputDtype: string;
  readonly coldCompileLatencyMs: number;
  readonly warmInferenceLatencyMs: number;
  readonly logits: Float32Array;
  readonly topK: readonly LiteRtTopKPrediction[];
}

export interface LiteRtCompiledHandle {
  readonly accelerator: LiteRtAccelerator;
  readonly inputShape: readonly number[];
  readonly inputDtype: string;
  readonly outputShape: readonly number[];
  readonly outputDtype: string;
  readonly coldCompileLatencyMs: number;
  readonly modelBytesSha256: string;
  runTensor(
    inputData: Float32Array,
    options?: { readonly topK?: number },
  ): Promise<LiteRtTensorInferenceResult>;
  runDeterministicImage(options?: {
    readonly seed?: number;
    readonly topK?: number;
  }): Promise<LiteRtTensorInferenceResult>;
  dispose(): void;
}

let liteRtInitPromise: Promise<void> | null = null;
let liteRtInitPath: string | null = null;

/**
 * Idempotently initializes the LiteRT.js WebAssembly runtime from a local
 * self-hosted `/wasm/` directory (zero external CDN requests).
 */
export async function ensureLiteRtInitialized(
  wasmPath = "/wasm/",
  options: { readonly jspi?: boolean } = {},
): Promise<void> {
  if (liteRtInitPromise) {
    if (liteRtInitPath === wasmPath) {
      return liteRtInitPromise;
    }
    throw new Error(
      `LiteRT runtime is already initialized with wasmPath "${liteRtInitPath ?? ""}" (cannot reinitialize with "${wasmPath}")`,
    );
  }
  liteRtInitPath = wasmPath;
  // Route LiteRT Emscripten C++ stderr INFO/WARNING lines to console.info/warn
  // while preserving ERROR and all other console.error calls intact.
  const originalConsoleError = console.error;
  const routeLiteRtStderr = (...args: unknown[]): void => {
    const first = args[0];
    if (typeof first === "string") {
      if (first.startsWith("INFO:")) {
        console.info(...args);
        return;
      }
      if (first.startsWith("WARNING:")) {
        console.warn(...args);
        return;
      }
    }
    originalConsoleError.apply(console, args);
  };
  console.error = routeLiteRtStderr;
  liteRtInitPromise = loadLiteRt(wasmPath, {
    ...(options.jspi !== undefined ? { jspi: options.jspi } : {}),
  })
    .then(() => undefined)
    .catch((err) => {
      liteRtInitPromise = null;
      liteRtInitPath = null;
      throw err;
    })
    .finally(() => {
      if (console.error === routeLiteRtStderr) {
        console.error = originalConsoleError;
      }
    });
  return liteRtInitPromise;
}

/**
 * Generates a deterministic synthetic RGB image tensor matching either NCHW
 * `[1, 3, H, W]` or NHWC `[1, H, W, 3]` input shapes.
 */
export function buildDeterministicRgbTensor(
  shape: readonly number[],
  seed = 42,
): Float32Array {
  if (shape.length === 0 || shape.some((d) => !Number.isInteger(d) || d <= 0)) {
    throw new Error(`invalid tensor shape: [${shape.join(", ")}]`);
  }
  const total = shape.reduce((acc, d) => acc * d, 1);
  const data = new Float32Array(total);

  if (shape.length === 4 && shape[0] === 1 && shape[1] === 3) {
    // NCHW: [1, 3, H, W]
    const height = shape[2]!;
    const width = shape[3]!;
    const plane = height * width;
    for (let y = 0; y < height; y += 1) {
      const ny = y / Math.max(1, height - 1);
      for (let x = 0; x < width; x += 1) {
        const nx = x / Math.max(1, width - 1);
        const dx = nx - 0.5;
        const dy = ny - 0.5;
        const radial = Math.exp(-8 * (dx * dx + dy * dy));
        const stripe = ((x >> 4) + (y >> 4) + seed) % 2 === 0 ? 0.15 : -0.15;
        const r = Math.min(1, Math.max(0, 0.25 + 0.55 * nx + 0.2 * radial + stripe));
        const g = Math.min(1, Math.max(0, 0.2 + 0.5 * ny + 0.3 * radial));
        const b = Math.min(
          1,
          Math.max(0, 0.3 + 0.4 * (1 - nx) * ny + 0.25 * Math.sin((nx + ny + seed) * Math.PI)),
        );
        const idx = y * width + x;
        data[idx] = r;
        data[plane + idx] = g;
        data[2 * plane + idx] = b;
      }
    }
    return data;
  }

  if (shape.length === 4 && shape[0] === 1 && shape[3] === 3) {
    // NHWC: [1, H, W, 3]
    const height = shape[1]!;
    const width = shape[2]!;
    for (let y = 0; y < height; y += 1) {
      const ny = y / Math.max(1, height - 1);
      for (let x = 0; x < width; x += 1) {
        const nx = x / Math.max(1, width - 1);
        const dx = nx - 0.5;
        const dy = ny - 0.5;
        const radial = Math.exp(-8 * (dx * dx + dy * dy));
        const stripe = ((x >> 4) + (y >> 4) + seed) % 2 === 0 ? 0.15 : -0.15;
        const r = Math.min(1, Math.max(0, 0.25 + 0.55 * nx + 0.2 * radial + stripe));
        const g = Math.min(1, Math.max(0, 0.2 + 0.5 * ny + 0.3 * radial));
        const b = Math.min(
          1,
          Math.max(0, 0.3 + 0.4 * (1 - nx) * ny + 0.25 * Math.sin((nx + ny + seed) * Math.PI)),
        );
        const base = (y * width + x) * 3;
        data[base] = r;
        data[base + 1] = g;
        data[base + 2] = b;
      }
    }
    return data;
  }

  // Generic deterministic fallback for non-4D shapes
  let state = (seed ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < total; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[i] = (state >>> 0) / 0xffffffff;
  }
  return data;
}

/**
 * Computes numerically stable softmax probabilities and returns the top-K
 * predictions sorted descending by logit value.
 */
export function computeTopKFromLogits(
  logits: ArrayLike<number>,
  k = 5,
): readonly LiteRtTopKPrediction[] {
  const n = logits.length;
  if (n === 0) {
    throw new Error("cannot compute top-K over empty logits");
  }
  let maxLogit = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = logits[i]!;
    if (!Number.isFinite(v)) {
      throw new Error(`non-finite logit at index ${i}: ${String(v)}`);
    }
    if (v > maxLogit) {
      maxLogit = v;
    }
  }

  const exps = new Float64Array(n);
  let sumExp = 0;
  for (let i = 0; i < n; i += 1) {
    const e = Math.exp(logits[i]! - maxLogit);
    exps[i] = e;
    sumExp += e;
  }

  const topCount = Math.max(1, Math.min(k, n));
  const indices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    indices.push(i);
  }
  indices.sort((a, b) => logits[b]! - logits[a]!);

  return Object.freeze(
    indices.slice(0, topCount).map((classId) =>
      Object.freeze({
        classId,
        logit: logits[classId]!,
        probability: exps[classId]! / sumExp,
      }),
    ),
  );
}

/**
 * Computes the maximum absolute difference between two numeric vectors.
 */
export function maxAbsDiff(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): number {
  if (a.length !== b.length) {
    throw new Error(
      `vector length mismatch: ${a.length} !== ${b.length}`,
    );
  }
  let maxDiff = 0;
  for (let i = 0; i < a.length; i += 1) {
    const diff = Math.abs(a[i]! - b[i]!);
    if (!Number.isFinite(diff)) {
      return Number.POSITIVE_INFINITY;
    }
    if (diff > maxDiff) {
      maxDiff = diff;
    }
  }
  return maxDiff;
}

/**
 * Compiles verified `.tflite` model bytes directly in `@litertjs/core` with
 * automatic WebGPU -> WASM fallback (zero URL coupling, zero external CDN).
 */
export async function loadAndCompileLiteRt(
  verifiedModelBytes: Uint8Array,
  options: LiteRtCompileOptions = {},
): Promise<LiteRtCompiledHandle> {
  if (!(verifiedModelBytes instanceof Uint8Array) || verifiedModelBytes.byteLength === 0) {
    throw new Error("verifiedModelBytes must be a non-empty Uint8Array");
  }

  const wasmPath = options.wasmPath ?? "/wasm/";
  const preferredAccelerator = options.accelerator ?? "webgpu";
  const modelBytesSha256 = await sha256Hex(verifiedModelBytes);

  await ensureLiteRtInitialized(wasmPath, {
    ...(options.jspi !== undefined ? { jspi: options.jspi } : {}),
  });

  const compileStart = performance.now();
  let compiled: CompiledModel | null = null;
  let actualAccelerator: LiteRtAccelerator = "wasm";

  if (preferredAccelerator === "webgpu" && isWebGPUSupported()) {
    try {
      compiled = await loadAndCompile(verifiedModelBytes, {
        accelerator: "webgpu",
      });
      actualAccelerator = "webgpu";
    } catch {
      // Automatic fallback to WASM in headless/software WebGPU environments
      compiled = null;
    }
  }

  if (!compiled) {
    compiled = await loadAndCompile(verifiedModelBytes, {
      accelerator: "wasm",
    });
    actualAccelerator = "wasm";
  }

  const coldCompileLatencyMs = Math.max(0, performance.now() - compileStart);

  const inputDetails = compiled.getInputDetails();
  const outputDetails = compiled.getOutputDetails();
  if (inputDetails.length === 0 || outputDetails.length === 0) {
    compiled.delete();
    throw new Error("compiled LiteRT model exposes no input or output tensors");
  }

  const primaryInput = inputDetails[0]!;
  const primaryOutput = outputDetails[0]!;
  const inputShape = Object.freeze(Array.from(primaryInput.shape));
  const outputShape = Object.freeze(Array.from(primaryOutput.shape));
  const inputDtype = String(primaryInput.dtype);
  const outputDtype = String(primaryOutput.dtype);
  const expectedInputElements = inputShape.reduce((acc, d) => acc * d, 1);

  let disposed = false;

  async function runTensor(
    inputData: Float32Array,
    runOptions: { readonly topK?: number } = {},
  ): Promise<LiteRtTensorInferenceResult> {
    if (disposed || !compiled) {
      throw new Error("LiteRT compiled model has been disposed");
    }
    if (inputData.length !== expectedInputElements) {
      throw new Error(
        `input tensor length (${inputData.length}) does not match model shape [${inputShape.join(", ")}] (${expectedInputElements} elements)`,
      );
    }

    const hostInput = new Tensor(inputData, [...inputShape]);
    let execInput: Tensor = hostInput;
    let outputs: Tensor[] = [];
    let hostOutput: Tensor | null = null;

    try {
      if (actualAccelerator === "webgpu") {
        execInput = await hostInput.moveTo("webgpu");
      }

      const inferStart = performance.now();
      outputs = await compiled.run(execInput);
      const firstOut = outputs[0];
      if (!firstOut) {
        throw new Error("LiteRT model produced zero output tensors");
      }

      hostOutput =
        firstOut.accelerator === "wasm"
          ? firstOut
          : await firstOut.moveTo("wasm");
      const rawTyped = hostOutput.toTypedArray();
      const warmInferenceLatencyMs = Math.max(0, performance.now() - inferStart);

      const logits = new Float32Array(rawTyped.length);
      for (let i = 0; i < rawTyped.length; i += 1) {
        logits[i] = Number(rawTyped[i]);
      }

      const topK = computeTopKFromLogits(logits, runOptions.topK ?? 5);

      return Object.freeze({
        accelerator: actualAccelerator,
        inputShape,
        inputDtype,
        outputShape,
        outputDtype,
        coldCompileLatencyMs,
        warmInferenceLatencyMs,
        logits,
        topK,
      });
    } finally {
      if (hostOutput && hostOutput !== outputs[0]) {
        hostOutput.delete();
      }
      for (const out of outputs) {
        out.delete();
      }
      if (execInput !== hostInput) {
        execInput.delete();
      }
      hostInput.delete();
    }
  }

  return {
    accelerator: actualAccelerator,
    inputShape,
    inputDtype,
    outputShape,
    outputDtype,
    coldCompileLatencyMs,
    modelBytesSha256,
    runTensor,
    async runDeterministicImage(runOptions = {}) {
      const inputTensor = buildDeterministicRgbTensor(
        inputShape,
        runOptions.seed ?? 42,
      );
      return runTensor(inputTensor, runOptions);
    },
    dispose(): void {
      if (!disposed && compiled) {
        disposed = true;
        compiled.delete();
      }
    },
  };
}
