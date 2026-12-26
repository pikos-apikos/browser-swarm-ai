import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_SIZE_BYTES,
  parseManifest,
  sha256Hex,
} from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  MemoryChunkStore,
  OpfsChunkStore,
  artifactStorageId,
  createChunkStore,
} from "../src/index.js";

async function makeFixtureManifest() {
  const c0 = new TextEncoder().encode("verified-chunk-zero-payload");
  const c1 = new TextEncoder().encode("verified-chunk-one-payload");
  const h0 = await sha256Hex(c0);
  const h1 = await sha256Hex(c1);

  const manifest = parseManifest({
    manifestVersion: "1",
    modelId: "model:storage-test",
    version: "1.0.0",
    chunkSize: MAX_CHUNK_SIZE_BYTES,
    chunks: [
      { index: 0, size: c0.byteLength, sha256: h0 },
      { index: 1, size: c1.byteLength, sha256: h1 },
    ],
  });

  return { manifest, c0, c1, artId: artifactStorageId(manifest) };
}

describe("Quota-checked verified ChunkStore", () => {
  it("verifies, persists, round-trips, and deletes valid chunks", async () => {
    const { manifest, c0, c1, artId } = await makeFixtureManifest();
    const store = new MemoryChunkStore({ maxQuotaBytes: 1024 * 1024 });

    const r0 = await store.putVerifiedChunk(manifest, 0, c0);
    const r1 = await store.putVerifiedChunk(manifest, 1, c1);
    expect(r0.ok).toBe(true);
    expect(r1.ok).toBe(true);

    expect(await store.hasChunk(artId, 0)).toBe(true);
    expect(await store.hasChunk(artId, 1)).toBe(true);
    expect(await store.getChunk(artId, 0)).toEqual(c0);
    expect(await store.getChunk(artId, 1)).toEqual(c1);

    const stats = await store.getStats();
    expect(stats).toEqual({
      backend: "memory",
      chunkCount: 2,
      totalBytes: c0.byteLength + c1.byteLength,
    });

    await store.deleteArtifact(artId);
    expect(await store.hasChunk(artId, 0)).toBe(false);
    expect((await store.getStats()).totalBytes).toBe(0);
  });

  it("rejects tampered chunks and NEVER poisons cache", async () => {
    const { manifest, c0, artId } = await makeFixtureManifest();
    const store = new MemoryChunkStore();

    const tampered = new Uint8Array(c0);
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;

    await expect(store.putVerifiedChunk(manifest, 0, tampered)).rejects.toMatchObject({
      name: "ChunkStorageError",
      code: "VERIFICATION_FAILED",
    });

    expect(await store.hasChunk(artId, 0)).toBe(false);
    expect(await store.getChunk(artId, 0)).toBeNull();
    expect((await store.getStats()).chunkCount).toBe(0);
  });

  it("rejects oversized chunks (> 64 KiB) and out-of-range indices", async () => {
    const { manifest, artId } = await makeFixtureManifest();
    const store = new MemoryChunkStore();

    const oversized = new Uint8Array(MAX_CHUNK_SIZE_BYTES + 1);
    await expect(store.putVerifiedChunk(manifest, 0, oversized)).rejects.toThrowError(
      ChunkStorageError,
    );
    await expect(store.putVerifiedChunk(manifest, 99, new Uint8Array(4))).rejects.toThrowError(
      ChunkStorageError,
    );
    expect(await store.hasChunk(artId, 0)).toBe(false);
  });

  it("enforces quota bounds fail-closed without corrupting existing chunks", async () => {
    const { manifest, c0, c1, artId } = await makeFixtureManifest();
    const store = new MemoryChunkStore({ maxQuotaBytes: c0.byteLength });

    await store.putVerifiedChunk(manifest, 0, c0);
    expect(await store.hasChunk(artId, 0)).toBe(true);

    const quotaBefore = await store.checkQuota(c1.byteLength);
    expect(quotaBefore.admitted).toBe(false);

    await expect(store.putVerifiedChunk(manifest, 1, c1)).rejects.toMatchObject({
      name: "ChunkStorageError",
      code: "QUOTA_EXCEEDED",
    });

    expect(await store.hasChunk(artId, 1)).toBe(false);
    expect(await store.getChunk(artId, 0)).toEqual(c0);
  });

  it("auto-selects a working ChunkStore backend via createChunkStore", async () => {
    const store = await createChunkStore();
    expect(store.backend).toBe("memory");
  });

  it("hydrates OpfsChunkStore.getStats() from persisted OPFS directory entries on reload", async () => {
    const { manifest, c0, c1, artId } = await makeFixtureManifest();

    class MockFileHandle {
      public readonly kind = "file" as const;
      public readonly name: string;
      private data = new Uint8Array(0);
      public constructor(name: string) {
        this.name = name;
      }
      public async createWritable() {
        return {
          write: async (buf: ArrayBuffer) => {
            this.data = new Uint8Array(buf.slice(0));
          },
          close: async () => {},
          abort: async () => {},
        };
      }
      public async getFile() {
        const snapshot = this.data;
        return {
          size: snapshot.byteLength,
          arrayBuffer: async () =>
            snapshot.buffer.slice(
              snapshot.byteOffset,
              snapshot.byteOffset + snapshot.byteLength,
            ),
        };
      }
    }

    class MockDirHandle {
      public readonly kind = "directory" as const;
      public readonly name: string;
      private readonly dirs = new Map<string, MockDirHandle>();
      private readonly files = new Map<string, MockFileHandle>();
      public constructor(name: string) {
        this.name = name;
      }
      public async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        let dir = this.dirs.get(name);
        if (!dir) {
          if (!opts?.create) {
            throw new Error(`directory not found: ${name}`);
          }
          dir = new MockDirHandle(name);
          this.dirs.set(name, dir);
        }
        return dir;
      }
      public async getFileHandle(name: string, opts?: { create?: boolean }) {
        let file = this.files.get(name);
        if (!file) {
          if (!opts?.create) {
            throw new Error(`file not found: ${name}`);
          }
          file = new MockFileHandle(name);
          this.files.set(name, file);
        }
        return file;
      }
      public async removeEntry(name: string) {
        this.dirs.delete(name);
        this.files.delete(name);
      }
      public async *values() {
        for (const d of this.dirs.values()) {
          yield d;
        }
        for (const f of this.files.values()) {
          yield f;
        }
      }
    }

    const mockRoot = new MockDirHandle("opfs-root");
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        storage: {
          getDirectory: async () => mockRoot,
        },
      },
    });

    try {
      const store1 = new OpfsChunkStore({ rootDirName: "opfs-reload-test" });
      await store1.putVerifiedChunk(manifest, 0, c0);
      await store1.putVerifiedChunk(manifest, 1, c1);

      // Simulate page reload with a fresh OpfsChunkStore instance (empty in-memory sizes map)
      const store2 = new OpfsChunkStore({ rootDirName: "opfs-reload-test" });
      const stats = await store2.getStats();
      expect(stats).toEqual({
        backend: "opfs",
        chunkCount: 2,
        totalBytes: c0.byteLength + c1.byteLength,
      });

      await store2.deleteArtifact(artId);
      const afterDelete = await store2.getStats();
      expect(afterDelete).toEqual({
        backend: "opfs",
        chunkCount: 0,
        totalBytes: 0,
      });

      // Concurrent getStats() + putVerifiedChunk() + deleteArtifact() stay serialized and accurate
      const [put0, statsMid, put1, statsConcurrent] = await Promise.all([
        store2.putVerifiedChunk(manifest, 0, c0),
        store2.getStats(),
        store2.putVerifiedChunk(manifest, 1, c1),
        store2.getStats(),
      ]);
      expect(put0.ok).toBe(true);
      expect(put1.ok).toBe(true);
      expect([0, 1, 2]).toContain(statsMid.chunkCount);
      expect([0, 1, 2]).toContain(statsConcurrent.chunkCount);
      const statsEnd = await store2.getStats();
      expect(statsEnd).toEqual({
        backend: "opfs",
        chunkCount: 2,
        totalBytes: c0.byteLength + c1.byteLength,
      });

      // NotFoundError during getFile() inside scanPersistedEntries() is tolerated cleanly
      const storeDir = await mockRoot.getDirectoryHandle("opfs-reload-test");
      const firstSubdir = (await storeDir.values().next()).value as MockDirHandle;
      const vanishedFile = await firstSubdir.getFileHandle("chunk-1.bin");
      vanishedFile.getFile = async () => {
        const err = new Error("entry vanished");
        err.name = "NotFoundError";
        throw err;
      };
      const statsAfterVanish = await store2.getStats();
      expect(statsAfterVanish).toEqual({
        backend: "opfs",
        chunkCount: 1,
        totalBytes: c0.byteLength,
      });
    } finally {
      if (origNavigator) {
        Object.defineProperty(globalThis, "navigator", origNavigator);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});
