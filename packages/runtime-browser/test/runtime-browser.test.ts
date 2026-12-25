import { describe, expect, it } from "vitest";
import {
  computeArtifactDigest,
  parseManifest,
  sha256Hex,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import { MemoryChunkStore, type ChunkStore } from "@browser-swarm-ai/storage";
import {
  createBrowserRuntime,
  parseAdapterManifest,
  safeParseAdapterManifest,
  verifyAdapterBytes,
} from "../src/index.js";

async function buildTestArtifact(): Promise<{
  manifest: ArtifactManifestV1;
  chunks: Uint8Array[];
  digest: string;
}> {
  const chunk0 = new Uint8Array(1024).fill(0x2a);
  const chunk1 = new Uint8Array(1024).fill(0x55);
  const h0 = await sha256Hex(chunk0);
  const h1 = await sha256Hex(chunk1);
  const manifest = parseManifest({
    manifestVersion: "1",
    modelId: "model:test-runtime-q8",
    version: "1.0.0",
    chunkSize: 1024,
    totalSize: 2048,
    chunks: [
      { index: 0, size: 1024, sha256: h0 },
      { index: 1, size: 1024, sha256: h1 },
    ],
  });
  const digest = await computeArtifactDigest(manifest.chunks);
  return { manifest, chunks: [chunk0, chunk1], digest };
}

describe("@browser-swarm-ai/runtime-browser", () => {
  it("selects wasm-fallback when WebGPU is unavailable and webgpu when available", () => {
    const fallbackRt = createBrowserRuntime({ hasWebGpu: false });
    expect(fallbackRt.backend).toBe("wasm-fallback");

    const webGpuRt = createBrowserRuntime({ hasWebGpu: true });
    expect(webGpuRt.backend).toBe("webgpu");
  });

  it("loads verified model bytes directly from ChunkStore with zero URL coupling and runs deterministic inference", async () => {
    const { manifest, chunks, digest } = await buildTestArtifact();
    const store = new MemoryChunkStore();
    await store.putVerifiedChunk(manifest, 0, chunks[0]!);
    await store.putVerifiedChunk(manifest, 1, chunks[1]!);

    const runtime = createBrowserRuntime({ hasWebGpu: false });
    const handle = await runtime.loadFromChunkStore(manifest, store);
    expect(handle.modelId).toBe(manifest.modelId);
    expect(handle.modelDigest).toBe(digest);
    expect(handle.totalBytes).toBe(2048);

    const out = await runtime.infer({ prompt: "Explain peer-assisted AI" });
    expect(out.modelId).toBe(manifest.modelId);
    expect(out.backend).toBe("wasm-fallback");
    expect(out.outputText).toContain("[wasm-fallback]");
    expect(out.responseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex(new TextEncoder().encode(out.outputText))).toBe(
      out.responseSha256,
    );
  });

  it("fails closed when a chunk is missing or tampered in ChunkStore", async () => {
    const { manifest, chunks } = await buildTestArtifact();
    const store = new MemoryChunkStore();
    await store.putVerifiedChunk(manifest, 0, chunks[0]!);

    const runtime = createBrowserRuntime({ hasWebGpu: false });
    await expect(runtime.loadFromChunkStore(manifest, store)).rejects.toThrow(
      /missing chunk #1/,
    );

    // Tampered ChunkStore wrapper returning corrupted bytes on read
    const tamperedStore: ChunkStore = {
      ...store,
      backend: "memory",
      putVerifiedChunk: store.putVerifiedChunk.bind(store),
      hasChunk: store.hasChunk.bind(store),
      deleteArtifact: store.deleteArtifact.bind(store),
      getStats: store.getStats.bind(store),
      checkQuota: store.checkQuota.bind(store),
      async getChunk(_artId, idx) {
        if (idx === 0) {
          const bad = new Uint8Array(chunks[0]!);
          bad[0] = bad[0]! ^ 0xff;
          return bad;
        }
        return chunks[1]!;
      },
    };
    await expect(
      runtime.loadFromChunkStore(manifest, tamperedStore),
    ).rejects.toThrow(/failed integrity verification/);
  });

  it("validates AdapterManifest strictly (rejects prototype pollution, unknown/tokenomics fields, bad rank/shape)", async () => {
    const validHash = "a".repeat(64);
    const valid = parseAdapterManifest({
      manifestVersion: "1",
      adapterId: "lora-personal-v1",
      baseModelId: "model:test-runtime-q8",
      baseModelDigest: validHash,
      sha256: validHash,
      sizeBytes: 256,
      rank: 16,
      targetModules: ["q_proj", "v_proj"],
      shape: { inputDim: 512, outputDim: 512, dtype: "q8" },
      verifierReceiptDigest: "b".repeat(64),
    });
    expect(valid.adapterId).toBe("lora-personal-v1");

    const protoPolluted = safeParseAdapterManifest(
      `{"manifestVersion":"1","__proto__":{"admin":true},"adapterId":"a","baseModelId":"m","baseModelDigest":"${validHash}","sha256":"${validHash}","sizeBytes":10,"rank":4,"targetModules":["q_proj"],"shape":{"inputDim":16,"outputDim":16,"dtype":"q8"}}`,
    );
    expect(protoPolluted.ok).toBe(false);
    if (!protoPolluted.ok) {
      expect(protoPolluted.error.code).toBe("PROTOTYPE_POLLUTION");
    }

    const tokenomicsField = safeParseAdapterManifest({
      manifestVersion: "1",
      adapterId: "lora-bad",
      baseModelId: "model:test",
      baseModelDigest: validHash,
      sha256: validHash,
      sizeBytes: 10,
      rank: 4,
      targetModules: ["q_proj"],
      shape: { inputDim: 16, outputDim: 16, dtype: "q8" },
      tokenReward: 100,
    });
    expect(tokenomicsField.ok).toBe(false);
    if (!tokenomicsField.ok) {
      expect(tokenomicsField.error.code).toBe("UNKNOWN_FIELD");
    }

    const rankTooHigh = safeParseAdapterManifest({
      manifestVersion: "1",
      adapterId: "lora-bad-rank",
      baseModelId: "model:test",
      baseModelDigest: validHash,
      sha256: validHash,
      sizeBytes: 10,
      rank: 300,
      targetModules: ["q_proj"],
      shape: { inputDim: 512, outputDim: 512, dtype: "q8" },
    });
    expect(rankTooHigh.ok).toBe(false);
    if (!rankTooHigh.ok) {
      expect(rankTooHigh.error.code).toBe("INVALID_RANK");
    }
  });

  it("verifies adapter bytes SHA-256, base-model digest binding, and optional external receipt verifier hook", async () => {
    const { manifest, chunks, digest } = await buildTestArtifact();
    const store = new MemoryChunkStore();
    await store.putVerifiedChunk(manifest, 0, chunks[0]!);
    await store.putVerifiedChunk(manifest, 1, chunks[1]!);

    const runtime = createBrowserRuntime({ hasWebGpu: false });
    await runtime.loadFromChunkStore(manifest, store);

    const adapterBytes = new Uint8Array(512).fill(0x11);
    const adapterSha = await sha256Hex(adapterBytes);
    const receiptDigest = "c".repeat(64);

    const adapterManifest = parseAdapterManifest({
      manifestVersion: "1",
      adapterId: "lora-verified-v1",
      baseModelId: manifest.modelId,
      baseModelDigest: digest,
      sha256: adapterSha,
      sizeBytes: adapterBytes.byteLength,
      rank: 8,
      targetModules: ["q_proj", "v_proj"],
      shape: { inputDim: 64, outputDim: 64, dtype: "q8" },
      verifierReceiptDigest: receiptDigest,
    });

    // Rejects when external receipt verifier returns false
    const rejectedReceipt = await verifyAdapterBytes(
      adapterManifest,
      adapterBytes,
      digest,
      { externalReceiptVerifier: async () => false },
    );
    expect(rejectedReceipt.ok).toBe(false);
    if (!rejectedReceipt.ok) {
      expect(rejectedReceipt.code).toBe("RECEIPT_VERIFICATION_FAILED");
    }

    // Rejects tampered adapter bytes
    const tampered = new Uint8Array(adapterBytes);
    tampered[0] = 0x99;
    const badBytes = await runtime.verifyAndAttachAdapter(adapterManifest, tampered);
    expect(badBytes.ok).toBe(false);
    if (!badBytes.ok) {
      expect(badBytes.code).toBe("BYTES_DIGEST_MISMATCH");
    }

    // Accepts valid adapter bytes + passing external receipt hook
    const accepted = await runtime.verifyAndAttachAdapter(
      adapterManifest,
      adapterBytes,
      { externalReceiptVerifier: async (d) => d === receiptDigest },
    );
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.receiptVerified).toBe(true);
    }

    const out = await runtime.infer({ prompt: "Test adapter inference" });
    expect(out.adapterId).toBe("lora-verified-v1");
    expect(out.outputText).toContain("adapter=lora-verified-v1");
  });
});
