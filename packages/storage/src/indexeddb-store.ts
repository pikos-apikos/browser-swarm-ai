import type { ArtifactManifestV1 } from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  artifactStorageId,
  queryBrowserStorageEstimate,
  verifyChunkBeforePersist,
  type ChunkStore,
  type ChunkStoreStats,
  type QuotaCheckResult,
} from "./types.js";

export interface IndexedDbChunkStoreOptions {
  readonly dbName?: string;
  readonly maxQuotaBytes?: number;
}

interface StoredChunkRow {
  readonly key: string;
  readonly artifactId: string;
  readonly chunkIndex: number;
  readonly size: number;
  readonly bytes: ArrayBuffer;
}

const STORE_NAME = "verified_chunks";
const DEFAULT_DB_NAME = "browser-swarm-ai-chunks-v1";
const DEFAULT_IDB_QUOTA_BYTES = 512 * 1024 * 1024; // 512 MiB conservative cap

function makeRowKey(artifactId: string, chunkIndex: number): string {
  return `${artifactId}::${chunkIndex}`;
}

function isValidChunkIndex(chunkIndex: number): boolean {
  return Number.isSafeInteger(chunkIndex) && chunkIndex >= 0;
}

export class IndexedDbChunkStore implements ChunkStore {
  public readonly backend = "indexeddb" as const;
  private readonly dbName: string;
  private readonly maxQuotaBytes: number;
  private readonly sizes = new Map<string, number>();
  private dbPromise: Promise<IDBDatabase> | null = null;
  private localUsedBytes = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  public constructor(options: IndexedDbChunkStoreOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    const quota = options.maxQuotaBytes ?? DEFAULT_IDB_QUOTA_BYTES;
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

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }
    if (typeof indexedDB === "undefined") {
      return Promise.reject(
        new ChunkStorageError("BACKEND_ERROR", "IndexedDB is unavailable"),
      );
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("artifactId", "artifactId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () =>
        reject(
          new ChunkStorageError(
            "BACKEND_ERROR",
            `failed to open IndexedDB: ${req.error?.message ?? "unknown"}`,
          ),
        );
    });
    return this.dbPromise;
  }

  public async checkQuota(requestedBytes: number): Promise<QuotaCheckResult> {
    const { quotaBytes, usedBytes } = await queryBrowserStorageEstimate(
      this.maxQuotaBytes,
      this.localUsedBytes,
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

    return this.enqueueWrite(async () => {
      const artifactId = artifactStorageId(manifest);
      const rowKey = makeRowKey(artifactId, chunkIndex);
      const prevSize = this.sizes.get(rowKey) ?? 0;
      const deltaBytes = bytes.byteLength - prevSize;

      if (deltaBytes > 0) {
        const quota = await this.checkQuota(deltaBytes);
        if (!quota.admitted) {
          throw new ChunkStorageError(
            "QUOTA_EXCEEDED",
            `IndexedDB quota exceeded (used ${quota.usedBytes} + ${deltaBytes} > ${quota.quotaBytes})`,
          );
        }
      }

      const db = await this.openDb();
      const row: StoredChunkRow = {
        key: rowKey,
        artifactId,
        chunkIndex,
        size: bytes.byteLength,
        bytes: bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
      };

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.put(row);
        tx.oncomplete = () => {
          this.sizes.set(rowKey, bytes.byteLength);
          this.localUsedBytes += deltaBytes;
          resolve();
        };
        tx.onerror = () =>
          reject(
            new ChunkStorageError(
              "BACKEND_ERROR",
              `IndexedDB write failed: ${tx.error?.message ?? "unknown"}`,
            ),
          );
      });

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
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(makeRowKey(artifactId, chunkIndex));
      req.onsuccess = () => {
        const row = req.result as StoredChunkRow | undefined;
        resolve(row ? new Uint8Array(row.bytes.slice(0)) : null);
      };
      req.onerror = () =>
        reject(
          new ChunkStorageError(
            "BACKEND_ERROR",
            `IndexedDB read failed: ${req.error?.message ?? "unknown"}`,
          ),
        );
    });
  }

  public async hasChunk(
    artifactId: string,
    chunkIndex: number,
  ): Promise<boolean> {
    if (!isValidChunkIndex(chunkIndex)) {
      return false;
    }
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx
        .objectStore(STORE_NAME)
        .count(makeRowKey(artifactId, chunkIndex));
      req.onsuccess = () => resolve(req.result > 0);
      req.onerror = () =>
        reject(
          new ChunkStorageError(
            "BACKEND_ERROR",
            `IndexedDB count failed: ${req.error?.message ?? "unknown"}`,
          ),
        );
    });
  }

  public async deleteArtifact(artifactId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const db = await this.openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const index = store.index("artifactId");
        const req = index.openCursor(IDBKeyRange.only(artifactId));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const row = cursor.value as StoredChunkRow;
            this.sizes.delete(row.key);
            this.localUsedBytes = Math.max(0, this.localUsedBytes - row.size);
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(
            new ChunkStorageError(
              "BACKEND_ERROR",
              `IndexedDB delete failed: ${tx.error?.message ?? "unknown"}`,
            ),
          );
      });
    });
  }

  public async getStats(): Promise<ChunkStoreStats> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = req.result as StoredChunkRow[];
        let totalBytes = 0;
        this.sizes.clear();
        for (const row of rows) {
          totalBytes += row.size;
          this.sizes.set(row.key, row.size);
        }
        this.localUsedBytes = totalBytes;
        resolve({
          backend: this.backend,
          chunkCount: rows.length,
          totalBytes,
        });
      };
      req.onerror = () =>
        reject(
          new ChunkStorageError(
            "BACKEND_ERROR",
            `IndexedDB stats failed: ${req.error?.message ?? "unknown"}`,
          ),
        );
    });
  }
}
