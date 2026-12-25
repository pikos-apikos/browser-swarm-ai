import {
  isSafeIdentifier,
  verifyManifestChunk,
  type ArtifactManifestV1,
  type ChunkVerificationResult,
} from "@browser-swarm-ai/protocol";

export type ChunkStoreBackend = "opfs" | "indexeddb" | "memory";

export type ChunkStorageErrorCode =
  | "VERIFICATION_FAILED"
  | "QUOTA_EXCEEDED"
  | "INVALID_KEY"
  | "BACKEND_ERROR";

export class ChunkStorageError extends Error {
  public readonly code: ChunkStorageErrorCode;

  public constructor(code: ChunkStorageErrorCode, message: string) {
    super(message);
    this.name = "ChunkStorageError";
    this.code = code;
  }
}

export interface QuotaCheckResult {
  readonly admitted: boolean;
  readonly quotaBytes: number;
  readonly usedBytes: number;
  readonly requestedBytes: number;
}

export interface ChunkStoreStats {
  readonly backend: ChunkStoreBackend;
  readonly chunkCount: number;
  readonly totalBytes: number;
}

export interface ChunkStore {
  readonly backend: ChunkStoreBackend;
  putVerifiedChunk(
    manifest: ArtifactManifestV1,
    chunkIndex: number,
    data: Uint8Array | ArrayBuffer,
  ): Promise<Extract<ChunkVerificationResult, { ok: true }>>;
  getChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<Uint8Array | null>;
  hasChunk(artifactId: string, chunkIndex: number): Promise<boolean>;
  deleteArtifact(artifactId: string): Promise<void>;
  getStats(): Promise<ChunkStoreStats>;
  checkQuota(requestedBytes: number): Promise<QuotaCheckResult>;
}

export function artifactStorageId(
  manifest: Pick<ArtifactManifestV1, "modelId" | "version">,
): string {
  if (!isSafeIdentifier(manifest.modelId) || !isSafeIdentifier(manifest.version)) {
    throw new ChunkStorageError(
      "INVALID_KEY",
      "artifact modelId and version must be safe identifiers",
    );
  }
  return `${manifest.modelId}@${manifest.version}`;
}

export function encodeSafeFilename(input: string): string {
  // Hex-encode arbitrary safe identifiers so OPFS filenames never contain ":" or "."
  const bytes = new TextEncoder().encode(input);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export async function verifyChunkBeforePersist(
  manifest: ArtifactManifestV1,
  chunkIndex: number,
  data: Uint8Array | ArrayBuffer,
): Promise<{
  bytes: Uint8Array;
  verified: Extract<ChunkVerificationResult, { ok: true }>;
}> {
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

  const verification = await verifyManifestChunk(manifest, chunkIndex, bytes);
  if (!verification.ok) {
    throw new ChunkStorageError(
      "VERIFICATION_FAILED",
      `chunk ${chunkIndex} failed verification: ${verification.reason}`,
    );
  }

  // Copy bytes so caller mutation after put cannot poison stored memory
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return { bytes: copy, verified: verification };
}

interface StorageManagerLike {
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
  getDirectory?: () => Promise<FileSystemDirectoryHandle>;
}

export async function queryBrowserStorageEstimate(
  fallbackQuotaBytes: number,
  localUsedBytes: number,
): Promise<{ quotaBytes: number; usedBytes: number }> {
  const nav = (globalThis as { readonly navigator?: { readonly storage?: StorageManagerLike } })
    .navigator;
  if (nav?.storage?.estimate) {
    try {
      const est = await nav.storage.estimate();
      const quotaBytes =
        typeof est.quota === "number" && Number.isFinite(est.quota) && est.quota > 0
          ? Math.min(est.quota, fallbackQuotaBytes)
          : fallbackQuotaBytes;
      const usedBytes =
        typeof est.usage === "number" && Number.isFinite(est.usage) && est.usage >= 0
          ? Math.max(est.usage, localUsedBytes)
          : localUsedBytes;
      return { quotaBytes, usedBytes };
    } catch {
      // Fall back to local accounting if estimate() is blocked
    }
  }
  return { quotaBytes: fallbackQuotaBytes, usedBytes: localUsedBytes };
}
