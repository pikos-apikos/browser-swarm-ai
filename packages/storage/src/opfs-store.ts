import { isSafeIdentifier, type ArtifactManifestV1 } from "@browser-swarm-ai/protocol";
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

interface IterableDirectoryHandle extends FileSystemDirectoryHandle {
  values?: () => AsyncIterableIterator<FileSystemHandle>;
}

const CHUNK_FILE_RE = /^chunk-(\d+)\.bin$/;
const MAX_SCANNED_OPFS_ENTRIES = 10_000;

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { readonly name?: unknown }).name;
  return name === "NotFoundError";
}

function isValidChunkIndex(chunkIndex: number): boolean {
  return Number.isSafeInteger(chunkIndex) && chunkIndex >= 0;
}

export class OpfsChunkStore implements ChunkStore {
  public readonly backend = "opfs" as const;
  private readonly rootDirName: string;
  private readonly maxQuotaBytes: number;
  private readonly sizes = new Map<string, number>();
  private totalBytes = 0;
  private hydrated = false;
  private writeQueue: Promise<void> = Promise.resolve();

  public constructor(options: OpfsChunkStoreOptions = {}) {
    const rawRoot = options.rootDirName ?? DEFAULT_OPFS_ROOT;
    this.rootDirName = isSafeIdentifier(rawRoot)
      ? rawRoot
      : `ns-${encodeSafeFilename(rawRoot).slice(0, 64)}`;

    const quota = options.maxQuotaBytes ?? DEFAULT_OPFS_QUOTA_BYTES;
    if (!Number.isSafeInteger(quota) || quota < 0) {
      throw new ChunkStorageError(
        "BACKEND_ERROR",
        "maxQuotaBytes must be a non-negative safe integer",
      );
    }
    this.maxQuotaBytes = quota;
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async getRootDir(create = true): Promise<FileSystemDirectoryHandle | null> {
    const storage = (
      globalThis as { readonly navigator?: { readonly storage?: OpfsStorageManager } }
    ).navigator?.storage;
    if (!storage?.getDirectory) {
      throw new ChunkStorageError("BACKEND_ERROR", "OPFS is unavailable");
    }
    const opfsRoot = await storage.getDirectory();
    try {
      return await opfsRoot.getDirectoryHandle(this.rootDirName, { create });
    } catch {
      if (!create) {
        return null;
      }
      throw new ChunkStorageError("BACKEND_ERROR", "unable to open OPFS root directory");
    }
  }

  private async getArtifactDir(
    artifactId: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | null> {
    const root = await this.getRootDir(create);
    if (!root) {
      return null;
    }
    const dirName = encodeSafeFilename(artifactId);
    try {
      return await root.getDirectoryHandle(dirName, { create });
    } catch {
      return null;
    }
  }

  private async scanPersistedEntries(): Promise<ChunkStoreStats> {
    const root = (await this.getRootDir(false)) as IterableDirectoryHandle | null;
    if (!root) {
      this.sizes.clear();
      this.totalBytes = 0;
      this.hydrated = true;
      return { backend: this.backend, chunkCount: 0, totalBytes: 0 };
    }
    if (typeof root.values !== "function") {
      this.hydrated = true;
      return {
        backend: this.backend,
        chunkCount: this.sizes.size,
        totalBytes: this.totalBytes,
      };
    }

    const nextSizes = new Map<string, number>();
    let nextTotalBytes = 0;
    let scannedEntries = 0;
    try {
      for await (const entry of root.values()) {
        if (scannedEntries >= MAX_SCANNED_OPFS_ENTRIES) {
          break;
        }
        scannedEntries += 1;
        if (entry.kind !== "directory") {
          continue;
        }
        const artifactDir = entry as IterableDirectoryHandle;
        if (typeof artifactDir.values !== "function") {
          continue;
        }
        try {
          for await (const child of artifactDir.values()) {
            if (scannedEntries >= MAX_SCANNED_OPFS_ENTRIES) {
              break;
            }
            scannedEntries += 1;
            if (child.kind !== "file") {
              continue;
            }
            const match = CHUNK_FILE_RE.exec(child.name);
            if (!match) {
              continue;
            }
            try {
              const file = await (child as FileSystemFileHandle).getFile();
              nextSizes.set(`${entry.name}::${match[1]}`, file.size);
              nextTotalBytes += file.size;
            } catch (err) {
              if (isNotFoundError(err)) {
                continue;
              }
              throw err;
            }
          }
        } catch (err) {
          if (isNotFoundError(err)) {
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }

    this.sizes.clear();
    for (const [key, size] of nextSizes.entries()) {
      this.sizes.set(key, size);
    }
    this.totalBytes = nextTotalBytes;
    this.hydrated = true;
    return {
      backend: this.backend,
      chunkCount: this.sizes.size,
      totalBytes: this.totalBytes,
    };
  }

  private async checkQuotaUnlocked(
    requestedBytes: number,
  ): Promise<QuotaCheckResult> {
    if (!this.hydrated) {
      await this.scanPersistedEntries();
    }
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

  public async checkQuota(requestedBytes: number): Promise<QuotaCheckResult> {
    return this.enqueueWrite(() => this.checkQuotaUnlocked(requestedBytes));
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

    return this.enqueueWrite(async () => {
      if (!this.hydrated) {
        await this.scanPersistedEntries();
      }
      const artifactId = artifactStorageId(manifest);
      const encodedArtifact = encodeSafeFilename(artifactId);
      const sizeKey = `${encodedArtifact}::${chunkIndex}`;
      const prevSize = this.sizes.get(sizeKey) ?? 0;
      const deltaBytes = bytes.byteLength - prevSize;

      if (deltaBytes > 0) {
        const quota = await this.checkQuotaUnlocked(deltaBytes);
        if (!quota.admitted) {
          throw new ChunkStorageError(
            "QUOTA_EXCEEDED",
            `OPFS quota exceeded (used ${quota.usedBytes} + ${deltaBytes} > ${quota.quotaBytes})`,
          );
        }
      }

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
        await writable.close();
      } catch (err) {
        await writable.abort().catch(() => {});
        throw err;
      }

      this.sizes.set(sizeKey, bytes.byteLength);
      this.totalBytes += deltaBytes;

      return verified;
    });
  }

  public async getChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<Uint8Array | null> {
    if (!isValidChunkIndex(chunkIndex)) {
      return null;
    }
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
    if (!isValidChunkIndex(chunkIndex)) {
      return false;
    }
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
    await this.enqueueWrite(async () => {
      const root = await this.getRootDir(false);
      const dirName = encodeSafeFilename(artifactId);
      if (root) {
        try {
          await root.removeEntry(dirName, { recursive: true });
        } catch {
          // Already absent
        }
      }
      const prefix = `${dirName}::`;
      for (const [k, size] of Array.from(this.sizes.entries())) {
        if (k.startsWith(prefix)) {
          this.totalBytes = Math.max(0, this.totalBytes - size);
          this.sizes.delete(k);
        }
      }
    });
  }

  public async getStats(): Promise<ChunkStoreStats> {
    return this.enqueueWrite(() => this.scanPersistedEntries());
  }
}
