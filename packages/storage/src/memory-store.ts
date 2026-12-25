import type { ArtifactManifestV1 } from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  artifactStorageId,
  verifyChunkBeforePersist,
  type ChunkStore,
  type ChunkStoreStats,
  type QuotaCheckResult,
} from "./types.js";

export interface MemoryChunkStoreOptions {
  readonly maxQuotaBytes?: number;
}

const DEFAULT_MEMORY_QUOTA_BYTES = 128 * 1024 * 1024; // 128 MiB

export class MemoryChunkStore implements ChunkStore {
  public readonly backend = "memory" as const;
  private readonly maxQuotaBytes: number;
  private readonly artifacts = new Map<string, Map<number, Uint8Array>>();
  private totalBytes = 0;

  public constructor(options: MemoryChunkStoreOptions = {}) {
    const quota = options.maxQuotaBytes ?? DEFAULT_MEMORY_QUOTA_BYTES;
    if (!Number.isSafeInteger(quota) || quota < 0) {
      throw new ChunkStorageError(
        "BACKEND_ERROR",
        "maxQuotaBytes must be a non-negative safe integer",
      );
    }
    this.maxQuotaBytes = quota;
  }

  public async checkQuota(requestedBytes: number): Promise<QuotaCheckResult> {
    const admitted =
      Number.isSafeInteger(requestedBytes) &&
      requestedBytes > 0 &&
      this.totalBytes + requestedBytes <= this.maxQuotaBytes;

    return {
      admitted,
      quotaBytes: this.maxQuotaBytes,
      usedBytes: this.totalBytes,
      requestedBytes,
    };
  }

  public async putVerifiedChunk(
    manifest: ArtifactManifestV1,
    chunkIndex: number,
    data: Uint8Array | ArrayBuffer,
  ) {
    const { bytes, verified } = await verifyChunkBeforePersist(
      manifest,
      chunkIndex,
      data,
    );
    const artId = artifactStorageId(manifest);
    let bucket = this.artifacts.get(artId);
    const existing = bucket?.get(chunkIndex);
    const deltaBytes = bytes.byteLength - (existing?.byteLength ?? 0);

    if (deltaBytes > 0) {
      const quota = await this.checkQuota(deltaBytes);
      if (!quota.admitted) {
        throw new ChunkStorageError(
          "QUOTA_EXCEEDED",
          `cannot store ${deltaBytes} bytes (used ${quota.usedBytes} / quota ${quota.quotaBytes})`,
        );
      }
    }

    if (!bucket) {
      bucket = new Map();
      this.artifacts.set(artId, bucket);
    }
    bucket.set(chunkIndex, bytes);
    this.totalBytes += deltaBytes;

    return verified;
  }

  public async getChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<Uint8Array | null> {
    const stored = this.artifacts.get(artifactId)?.get(chunkIndex);
    if (!stored) {
      return null;
    }
    const copy = new Uint8Array(stored.byteLength);
    copy.set(stored);
    return copy;
  }

  public async hasChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<boolean> {
    return this.artifacts.get(artifactId)?.has(chunkIndex) ?? false;
  }

  public async deleteArtifact(artifactId: string): Promise<void> {
    const bucket = this.artifacts.get(artifactId);
    if (!bucket) {
      return;
    }
    for (const chunk of bucket.values()) {
      this.totalBytes -= chunk.byteLength;
    }
    this.artifacts.delete(artifactId);
  }

  public async getStats(): Promise<ChunkStoreStats> {
    let chunkCount = 0;
    for (const bucket of this.artifacts.values()) {
      chunkCount += bucket.size;
    }
    return {
      backend: this.backend,
      chunkCount,
      totalBytes: this.totalBytes,
    };
  }
}
