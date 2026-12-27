import { MAX_CHUNK_SIZE_BYTES, MIN_CHUNK_SIZE_BYTES } from "./constants.js";
import {
  isValidSha256Hex,
  type ArtifactManifestV1,
  type ChunkDescriptor,
} from "./manifest.js";

export type ChunkRejectionReason =
  | "INVALID_MAX_CHUNK_SIZE"
  | "INVALID_EXPECTED_DESCRIPTOR"
  | "CHUNK_INDEX_OUT_OF_RANGE"
  | "CHUNK_OVERSIZED"
  | "SIZE_MISMATCH"
  | "DIGEST_MISMATCH";

export type ChunkVerificationResult =
  | {
      readonly ok: true;
      readonly index: number;
      readonly size: number;
      readonly sha256: string;
    }
  | {
      readonly ok: false;
      readonly index: number;
      readonly reason: ChunkRejectionReason;
      readonly expectedSha256: string;
      readonly actualSha256?: string;
    };

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (globalThis.crypto.subtle) is unavailable");
  }
  return subtle;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toBufferSource(data: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data) as Uint8Array<ArrayBuffer>;
  }
  if (data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(
      data.buffer,
      data.byteOffset,
      data.byteLength,
    ) as Uint8Array<ArrayBuffer>;
  }
  // Copy if backed by SharedArrayBuffer so Web Crypto digest accepts it cleanly.
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength)) as Uint8Array<ArrayBuffer>;
  copy.set(data);
  return copy;
}

/**
 * Computes a lowercase 64-character SHA-256 hex digest using Web Crypto API.
 * Works identically in Node.js 22+ and modern browsers with zero external deps.
 */
export async function sha256Hex(
  data: Uint8Array | ArrayBuffer,
): Promise<string> {
  const subtle = getSubtleCrypto();
  const digest = await subtle.digest("SHA-256", toBufferSource(data));
  return bytesToLowerHex(new Uint8Array(digest));
}

/**
 * Verifies a received chunk against its manifest descriptor before caching or assembly.
 * Fails closed on invalid maxChunkSize, oversized chunks, byte-length mismatches,
 * invalid descriptors, or hash mismatches.
 */
export async function verifyChunk(
  data: Uint8Array,
  expected: ChunkDescriptor,
  maxChunkSize: number = MAX_CHUNK_SIZE_BYTES,
): Promise<ChunkVerificationResult> {
  if (
    typeof maxChunkSize !== "number" ||
    !Number.isFinite(maxChunkSize) ||
    !Number.isSafeInteger(maxChunkSize) ||
    maxChunkSize < MIN_CHUNK_SIZE_BYTES
  ) {
    return {
      ok: false,
      index: expected.index,
      reason: "INVALID_MAX_CHUNK_SIZE",
      expectedSha256: expected.sha256,
    };
  }

  const effectiveMax = Math.min(maxChunkSize, MAX_CHUNK_SIZE_BYTES);

  if (
    !Number.isSafeInteger(expected.index) ||
    expected.index < 0 ||
    !Number.isSafeInteger(expected.size) ||
    expected.size < MIN_CHUNK_SIZE_BYTES ||
    !(expected.size <= effectiveMax) ||
    !isValidSha256Hex(expected.sha256)
  ) {
    return {
      ok: false,
      index: expected.index,
      reason: "INVALID_EXPECTED_DESCRIPTOR",
      expectedSha256: expected.sha256,
    };
  }

  if (!(data.byteLength <= effectiveMax)) {
    return {
      ok: false,
      index: expected.index,
      reason: "CHUNK_OVERSIZED",
      expectedSha256: expected.sha256,
    };
  }

  if (data.byteLength !== expected.size) {
    return {
      ok: false,
      index: expected.index,
      reason: "SIZE_MISMATCH",
      expectedSha256: expected.sha256,
    };
  }

  const actualSha256 = await sha256Hex(data);
  if (!constantTimeEqual(actualSha256, expected.sha256)) {
    return {
      ok: false,
      index: expected.index,
      reason: "DIGEST_MISMATCH",
      expectedSha256: expected.sha256,
      actualSha256,
    };
  }

  return {
    ok: true,
    index: expected.index,
    size: expected.size,
    sha256: actualSha256,
  };
}

/**
 * Verifies a received chunk against a validated `ArtifactManifestV1` by index.
 * Enforces `0 <= chunkIndex < manifest.chunks.length` and `manifest.chunkSize <= MAX_CHUNK_SIZE_BYTES`
 * before delegating to `verifyChunk`.
 */
export async function verifyManifestChunk(
  manifest: ArtifactManifestV1,
  chunkIndex: number,
  data: Uint8Array | ArrayBuffer,
): Promise<ChunkVerificationResult> {
  if (
    typeof chunkIndex !== "number" ||
    !Number.isSafeInteger(chunkIndex) ||
    chunkIndex < 0 ||
    chunkIndex >= manifest.chunks.length
  ) {
    return {
      ok: false,
      index: chunkIndex,
      reason: "CHUNK_INDEX_OUT_OF_RANGE",
      expectedSha256: "",
    };
  }

  const descriptor = manifest.chunks[chunkIndex]!;
  if (
    !Number.isSafeInteger(manifest.chunkSize) ||
    manifest.chunkSize < MIN_CHUNK_SIZE_BYTES ||
    manifest.chunkSize > MAX_CHUNK_SIZE_BYTES
  ) {
    return {
      ok: false,
      index: chunkIndex,
      reason: "INVALID_MAX_CHUNK_SIZE",
      expectedSha256: descriptor.sha256,
    };
  }

  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  return verifyChunk(bytes, descriptor, manifest.chunkSize);
}

/**
 * Computes a deterministic, domain-separated SHA-256 artifact digest over
 * an ordered list of verified chunk descriptors.
 */
export async function computeArtifactDigest(
  chunks: readonly ChunkDescriptor[],
): Promise<string> {
  if (chunks.length === 0) {
    throw new Error("chunks must be non-empty");
  }

  const lines: string[] = ["browser-swarm-ai:artifact-v1"];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    if (
      chunk.index !== i ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size < MIN_CHUNK_SIZE_BYTES ||
      chunk.size > MAX_CHUNK_SIZE_BYTES ||
      !isValidSha256Hex(chunk.sha256)
    ) {
      throw new Error(`invalid chunk descriptor at index ${i}`);
    }
    lines.push(`${chunk.index}:${chunk.size}:${chunk.sha256}`);
  }

  const encoded = new TextEncoder().encode(lines.join("\n"));
  return sha256Hex(encoded);
}
