import type { ArtifactManifestV1 } from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  artifactStorageId,
  encodeSafeFilename,
  queryBrowserStorageEstimate,
  verifyChunkBeforePersist,
  type ChunkStore,
  type ChunkStoreStats,
  type QuotaCheckResult,
} from "./types.js";

export interface OpfsChunkStoreOptions {
  readonly rootDirName?: string;
  readonly maxQuotaBytes?: number;
}

const DEFAULT_OPFS_ROOT = "browser-swarm-ai-chunks-v1";
const DEFAULT_OPFS_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB conservative cap

interface OpfsStorageManager {
  getDirectory?: () => Promise<FileSystemDirectoryHandle>;
}

export class OpfsChunkStore implements ChunkStore {
  public readonly backend = "opfs" as const;
  private readonly rootDirName: string;
  private readonly maxQuotaBytes: number;
  private readonly sizes = new Map<string, number>();
  private totalBytes = 0;

  public constructor(options: OpfsChunkStoreOptions = {}) {
    this.rootDirName = options.rootDirName ?? DEFAULT_OPFS_ROOT;
    this.maxQuotaBytes = options.maxQuotaBytes ?? DEFAULT_OPFS_QUOTA_BYTES;
  }

  private async getRootDir(): Promise<FileSystemDirectoryHandle> {
    const storage = (
      globalThis as { readonly navigator?: { readonly storage?: OpfsStorageManager } }
    ).navigator?.storage;
    if (!storage?.getDirectory) {
      throw new ChunkStorageError("BACKEND_ERROR", "OPFS is unavailable");
    }
    const opfsRoot = await storage.getDirectory();
    return opfsRoot.getDirectoryHandle(this.rootDirName, { create: true });
  }

  private async getArtifactDir(
    artifactId: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | null> {
    const root = await this.getRootDir();
    const dirName = encodeSafeFilename(artifactId);
    try {
      return await root.getDirectoryHandle(dirName, { create });
    } catch {
      return null;
    }
  }

  public async checkQuota(requestedBytes: number): Promise<QuotaCheckResult> {
    const { quotaBytes, usedBytes } = await queryBrowserStorageEstimate(
      this.maxQuotaBytes,
      this.totalBytes,
    );
    const admitted =
      Number.isSafeInteger(requestedBytes) &&
      requestedBytes > 0 &&
      usedBytes + requestedBytes <= quotaBytes;
    return { admitted, quotaBytes, usedBytes, requestedBytes };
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

    const quota = await this.checkQuota(bytes.byteLength);
    if (!quota.admitted) {
      throw new ChunkStorageError(
        "QUOTA_EXCEEDED",
        `OPFS quota exceeded (used ${quota.usedBytes} + ${bytes.byteLength} > ${quota.quotaBytes})`,
      );
    }

    const artifactId = artifactStorageId(manifest);
    const dir = await this.getArtifactDir(artifactId, true);
    if (!dir) {
      throw new ChunkStorageError("BACKEND_ERROR", "unable to open OPFS directory");
    }

    const fileHandle = await dir.getFileHandle(`chunk-${chunkIndex}.bin`, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
      );
    } finally {
      await writable.close();
    }

    const sizeKey = `${artifactId}::${chunkIndex}`;
    const prev = this.sizes.get(sizeKey) ?? 0;
    this.sizes.set(sizeKey, bytes.byteLength);
    this.totalBytes += bytes.byteLength - prev;

    return verified;
  }

  public async getChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<Uint8Array | null> {
    const dir = await this.getArtifactDir(artifactId, false);
    if (!dir) {
      return null;
    }
    try {
      const fileHandle = await dir.getFileHandle(`chunk-${chunkIndex}.bin`);
      const file = await fileHandle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return null;
    }
  }

  public async hasChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<boolean> {
    const dir = await this.getArtifactDir(artifactId, false);
    if (!dir) {
      return false;
    }
    try {
      await dir.getFileHandle(`chunk-${chunkIndex}.bin`);
      return true;
    } catch {
      return false;
    }
  }

  public async deleteArtifact(artifactId: string): Promise<void> {
    const root = await this.getRootDir();
    const dirName = encodeSafeFilename(artifactId);
    try {
      await root.removeEntry(dirName, { recursive: true });
    } catch {
      // Already absent
    }
    const prefix = `${artifactId}::`;
    for (const [k, size] of Array.from(this.sizes.entries())) {
      if (k.startsWith(prefix)) {
        this.totalBytes = Math.max(0, this.totalBytes - size);
        this.sizes.delete(k);
      }
    }
  }

  public async getStats(): Promise<ChunkStoreStats> {
    return {
      backend: this.backend,
      chunkCount: this.sizes.size,
      totalBytes: this.totalBytes,
    };
  }
}
