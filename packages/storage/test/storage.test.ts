import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_SIZE_BYTES,
  parseManifest,
  sha256Hex,
} from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  MemoryChunkStore,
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
});
