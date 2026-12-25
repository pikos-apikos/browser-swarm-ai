import {
  MAX_CHUNK_SIZE_BYTES,
  parseManifest,
  sha256Hex,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";

export const DEMO_MODEL_ID = "model:micro-q8-swarm-demo";
export const DEMO_MODEL_VERSION = "1.0.0";
export const DEMO_CHUNK_COUNT = 8; // 8 x 64 KiB = 512 KiB
export const DEMO_CHUNK_SIZE = MAX_CHUNK_SIZE_BYTES;
export const DEMO_TOTAL_BYTES = DEMO_CHUNK_COUNT * DEMO_CHUNK_SIZE;

const MAGIC_HEADER = new TextEncoder().encode("BSAI-Q8-V1\0\0\0\0\0\0"); // 16 bytes

/**
 * Generates a deterministic 512 KiB (8 x 64 KiB) synthetic INT8 quantized
 * micro-model weight bundle using a reproducible xorshift32 PRNG.
 */
export function buildDeterministicMicroModelBytes(): Uint8Array {
  const bytes = new Uint8Array(DEMO_TOTAL_BYTES);
  bytes.set(MAGIC_HEADER, 0);

  let state = 0x5f3759df;
  for (let i = MAGIC_HEADER.byteLength; i < bytes.byteLength; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

export function sliceMicroModelChunk(
  modelBytes: Uint8Array,
  chunkIndex: number,
): Uint8Array {
  const start = chunkIndex * DEMO_CHUNK_SIZE;
  const end = Math.min(start + DEMO_CHUNK_SIZE, modelBytes.byteLength);
  return modelBytes.subarray(start, end);
}

export async function buildDeterministicMicroModelManifest(
  modelBytes: Uint8Array = buildDeterministicMicroModelBytes(),
): Promise<ArtifactManifestV1> {
  const chunks = [];
  for (let i = 0; i < DEMO_CHUNK_COUNT; i += 1) {
    const slice = sliceMicroModelChunk(modelBytes, i);
    const digest = await sha256Hex(slice);
    chunks.push({
      index: i,
      size: slice.byteLength,
      sha256: digest,
    });
  }

  return parseManifest({
    manifestVersion: "1",
    modelId: DEMO_MODEL_ID,
    version: DEMO_MODEL_VERSION,
    chunkSize: DEMO_CHUNK_SIZE,
    totalSize: modelBytes.byteLength,
    chunks,
  });
}

const RESPONSE_CONCEPTS = [
  "decentralized-local-inference",
  "content-addressed-weights",
  "sctp-paced-webrtc-swarm",
  "zero-trust-chunk-verification",
  "privacy-preserving-capabilities",
  "quota-bounded-browser-cache",
  "attention-ffn-split-ready",
  "verifiable-bounded-adaptation",
] as const;

export interface MicroInferenceResult {
  readonly prompt: string;
  readonly topConcept: string;
  readonly score: number;
  readonly checksumHex: string;
  readonly summary: string;
}

/**
 * Deterministic local quantized linear-projection inference over the verified
 * 512 KiB artifact bytes. Runs completely locally in-browser with zero external calls.
 */
export async function runLocalMicroInference(
  verifiedArtifactBytes: Uint8Array,
  prompt: string,
): Promise<MicroInferenceResult> {
  if (verifiedArtifactBytes.byteLength !== DEMO_TOTAL_BYTES) {
    throw new Error("invalid micro-model artifact byte length");
  }
  for (let i = 0; i < MAGIC_HEADER.byteLength; i += 1) {
    if (verifiedArtifactBytes[i] !== MAGIC_HEADER[i]) {
      throw new Error("invalid micro-model header magic");
    }
  }

  const promptBytes = new TextEncoder().encode(prompt.trim() || "hello swarm");
  const scores: number[] = [];
  const dim = 64;

  for (let c = 0; c < RESPONSE_CONCEPTS.length; c += 1) {
    const weightOffset = MAGIC_HEADER.byteLength + c * dim * 16;
    let acc = 0;
    for (let i = 0; i < dim; i += 1) {
      const pByte = promptBytes[i % promptBytes.length]!;
      const wRaw = verifiedArtifactBytes[weightOffset + i]!;
      const wSigned = wRaw > 127 ? wRaw - 256 : wRaw; // INT8 dequantize
      acc += (pByte - 64) * wSigned;
    }
    scores.push(acc);
  }

  let bestIdx = 0;
  for (let i = 1; i < scores.length; i += 1) {
    if (scores[i]! > scores[bestIdx]!) {
      bestIdx = i;
    }
  }

  const digest = await sha256Hex(verifiedArtifactBytes);
  const topConcept = RESPONSE_CONCEPTS[bestIdx]!;
  const score = scores[bestIdx]!;

  return {
    prompt,
    topConcept,
    score,
    checksumHex: digest.slice(0, 16),
    summary: `[local-q8] concept=${topConcept} score=${score} weights=${digest.slice(0, 16)}`,
  };
}
