import { IndexedDbChunkStore } from "./indexeddb-store.js";
import { MemoryChunkStore } from "./memory-store.js";
import { OpfsChunkStore } from "./opfs-store.js";
import type { ChunkStore, ChunkStoreBackend } from "./types.js";

export interface CreateChunkStoreOptions {
  readonly preferredBackend?: ChunkStoreBackend;
  readonly maxQuotaBytes?: number;
  readonly namespace?: string;
}

async function canUseOpfs(): Promise<boolean> {
  const storage = (
    globalThis as {
      readonly navigator?: {
        readonly storage?: {
          readonly getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        };
      };
    }
  ).navigator?.storage;
  if (!storage?.getDirectory) {
    return false;
  }
  try {
    await storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

function canUseIndexedDb(): boolean {
  return typeof indexedDB !== "undefined" && typeof indexedDB.open === "function";
}

/**
 * Auto-selects the best available verified chunk storage backend:
 * OPFS -> IndexedDB -> MemoryChunkStore.
 */
export async function createChunkStore(
  options: CreateChunkStoreOptions = {},
): Promise<ChunkStore> {
  const quotaOpt =
    options.maxQuotaBytes !== undefined
      ? { maxQuotaBytes: options.maxQuotaBytes }
      : {};

  if (options.preferredBackend === "memory") {
    return new MemoryChunkStore(quotaOpt);
  }

  if (
    (options.preferredBackend === undefined ||
      options.preferredBackend === "opfs") &&
    (await canUseOpfs())
  ) {
    return new OpfsChunkStore({
      ...quotaOpt,
      ...(options.namespace ? { rootDirName: options.namespace } : {}),
    });
  }

  if (
    (options.preferredBackend === undefined ||
      options.preferredBackend === "indexeddb") &&
    canUseIndexedDb()
  ) {
    return new IndexedDbChunkStore({
      ...quotaOpt,
      ...(options.namespace ? { dbName: options.namespace } : {}),
    });
  }

  return new MemoryChunkStore(quotaOpt);
}

export {
  ChunkStorageError,
  artifactStorageId,
  encodeSafeFilename,
  type ChunkStorageErrorCode,
  type ChunkStore,
  type ChunkStoreBackend,
  type ChunkStoreStats,
  type QuotaCheckResult,
} from "./types.js";
export { MemoryChunkStore, type MemoryChunkStoreOptions } from "./memory-store.js";
export {
  IndexedDbChunkStore,
  type IndexedDbChunkStoreOptions,
} from "./indexeddb-store.js";
export { OpfsChunkStore, type OpfsChunkStoreOptions } from "./opfs-store.js";
