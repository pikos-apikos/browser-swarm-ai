import { describe, expect, it } from "vitest";
import {
  computeArtifactDigest,
  parseManifest,
  sha256Hex,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import { MemoryChunkStore, type ChunkStore } from "@browser-swarm-ai/storage";
import {
  buildDeterministicRgbTensor,
  computeTopKFromLogits,
  createBrowserRuntime,
  maxAbsDiff,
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
  it("reports webgpu only when a real webGpuEngine is supplied, falls back to wasm-fallback otherwise, and fails when WASM is absent", () => {
    const fallbackRt = createBrowserRuntime({ hasWebGpu: false, hasWasm: true });
    expect(fallbackRt.backend).toBe("wasm-fallback");

    // Honest backend reporting: hasWebGpu=true without a real webGpuEngine still uses wasm-fallback
    const honestFallbackRt = createBrowserRuntime({ hasWebGpu: true, hasWasm: true });
    expect(honestFallbackRt.backend).toBe("wasm-fallback");

    const customWebGpuEngine = {
      kind: "webgpu" as const,
      async loadWeights() {},
      async runInference() {
        return { outputText: "[webgpu] ok", topConcept: "ok", score: 1 };
      },
      dispose() {},
    };
    const webGpuRt = createBrowserRuntime({
      hasWebGpu: true,
      webGpuEngine: customWebGpuEngine,
    });
    expect(webGpuRt.backend).toBe("webgpu");

    expect(() =>
      createBrowserRuntime({ hasWebGpu: false, hasWasm: false }),
    ).toThrow(/no supported runtime backend/);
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

    // Rejects when verifierReceiptDigest is present but no external verifier is provided (fail-closed)
    const missingVerifier = await verifyAdapterBytes(
      adapterManifest,
      adapterBytes,
      digest,
    );
    expect(missingVerifier.ok).toBe(false);
    if (!missingVerifier.ok) {
      expect(missingVerifier.code).toBe("RECEIPT_VERIFICATION_FAILED");
    }

    // Rejects when external receipt verifier throws
    const throwingVerifier = await verifyAdapterBytes(
      adapterManifest,
      adapterBytes,
      digest,
      {
        externalReceiptVerifier: async () => {
          throw new Error("verifier offline");
        },
      },
    );
    expect(throwingVerifier.ok).toBe(false);
    if (!throwingVerifier.ok) {
      expect(throwingVerifier.code).toBe("RECEIPT_VERIFICATION_FAILED");
    }

    // Rejects unparsed manifest with out-of-bounds rank even when passed directly to verifyAdapterBytes
    const badUnparsed = await verifyAdapterBytes(
      { ...adapterManifest, rank: 999 },
      adapterBytes,
      digest,
      { externalReceiptVerifier: async () => true },
    );
    expect(badUnparsed.ok).toBe(false);
    if (!badUnparsed.ok) {
      expect(badUnparsed.code).toBe("INVALID_RANK");
    }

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

  it("validates infer() prompt/maxTokens fail-closed and guards dispose() races during loadFromChunkStore() and infer()", async () => {
    const { manifest, chunks } = await buildTestArtifact();
    const store = new MemoryChunkStore();
    await store.putVerifiedChunk(manifest, 0, chunks[0]!);
    await store.putVerifiedChunk(manifest, 1, chunks[1]!);

    const runtime = createBrowserRuntime({ hasWebGpu: false });
    await runtime.loadFromChunkStore(manifest, store);

    await expect(
      runtime.infer({ prompt: 123 as unknown as string }),
    ).rejects.toThrow(/prompt must be a string/);
    await expect(
      runtime.infer({ prompt: "hi", maxTokens: Number.NaN }),
    ).rejects.toThrow(/maxTokens/);
    await expect(
      runtime.infer({ prompt: "hi", maxTokens: 1.5 }),
    ).rejects.toThrow(/maxTokens/);
    await expect(
      runtime.infer({ prompt: "hi", maxTokens: 0 }),
    ).rejects.toThrow(/maxTokens/);
    await expect(
      runtime.infer({ prompt: "hi", maxTokens: 2048 }),
    ).rejects.toThrow(/maxTokens/);

    // dispose() during async infer() fails cleanly without resurrecting state
    let resolveEngine!: () => void;
    const slowEngine = {
      kind: "wasm-fallback" as const,
      async loadWeights() {},
      async runInference() {
        await new Promise<void>((r) => {
          resolveEngine = r;
        });
        return { outputText: "late", topConcept: "late", score: 1 };
      },
      dispose() {},
    };
    const raceRt = createBrowserRuntime({
      hasWebGpu: false,
      fallbackEngine: slowEngine,
    });
    await raceRt.loadFromChunkStore(manifest, store);
    const inferPromise = raceRt.infer({ prompt: "hello" });
    await new Promise((r) => setTimeout(r, 10));
    raceRt.dispose();
    resolveEngine();
    await expect(inferPromise).rejects.toThrow(/disposed during inference/);
    expect(raceRt.getLoadedModel()).toBeNull();

    // dispose() during loadFromChunkStore() never resurrects loadedModel
    let resolveLoad!: () => void;
    const slowLoadStore: ChunkStore = {
      ...store,
      backend: "memory",
      putVerifiedChunk: store.putVerifiedChunk.bind(store),
      hasChunk: store.hasChunk.bind(store),
      deleteArtifact: store.deleteArtifact.bind(store),
      getStats: store.getStats.bind(store),
      checkQuota: store.checkQuota.bind(store),
      async getChunk(artId, idx) {
        if (idx === 1) {
          await new Promise<void>((r) => {
            resolveLoad = r;
          });
        }
        return store.getChunk(artId, idx);
      },
    };
    const loadRaceRt = createBrowserRuntime({ hasWebGpu: false });
    const loadPromise = loadRaceRt.loadFromChunkStore(manifest, slowLoadStore);
    await new Promise((r) => setTimeout(r, 10));
    loadRaceRt.dispose();
    resolveLoad();
    await expect(loadPromise).rejects.toThrow(/disposed or reloaded/);
    expect(loadRaceRt.getLoadedModel()).toBeNull();

    // dispose() followed by a fresh loadFromChunkStore() succeeds and runs infer()
    const reloaded = await loadRaceRt.loadFromChunkStore(manifest, store);
    expect(reloaded.modelId).toBe(manifest.modelId);
    const postDisposeOut = await loadRaceRt.infer({ prompt: "after dispose reload" });
    expect(postDisposeOut.outputText).toContain("[wasm-fallback]");

    // Overlapping loads: slow load A + fast load B -> B remains usable for infer() after A settles
    let resolveSlowA!: () => void;
    const slowAStore: ChunkStore = {
      ...store,
      backend: "memory",
      putVerifiedChunk: store.putVerifiedChunk.bind(store),
      hasChunk: store.hasChunk.bind(store),
      deleteArtifact: store.deleteArtifact.bind(store),
      getStats: store.getStats.bind(store),
      checkQuota: store.checkQuota.bind(store),
      async getChunk(artId, idx) {
        if (idx === 1) {
          await new Promise<void>((r) => {
            resolveSlowA = r;
          });
        }
        return store.getChunk(artId, idx);
      },
    };
    const overlapRt = createBrowserRuntime({ hasWebGpu: false });
    const loadA = overlapRt.loadFromChunkStore(manifest, slowAStore);
    await new Promise((r) => setTimeout(r, 10));
    const loadB = overlapRt.loadFromChunkStore(manifest, store);
    const handleB = await loadB;
    expect(handleB.modelId).toBe(manifest.modelId);
    resolveSlowA();
    await expect(loadA).rejects.toThrow(/disposed or reloaded/);
    const afterOverlapOut = await overlapRt.infer({ prompt: "B still alive" });
    expect(afterOverlapOut.outputText).toContain("[wasm-fallback]");
  });

  it("generates deterministic NCHW/NHWC RGB tensors, computes stable softmax top-K, and measures maxAbsDiff", () => {
    const nchwA = buildDeterministicRgbTensor([1, 3, 224, 224], 42);
    const nchwB = buildDeterministicRgbTensor([1, 3, 224, 224], 42);
    expect(nchwA.length).toBe(1 * 3 * 224 * 224);
    expect(maxAbsDiff(nchwA, nchwB)).toBe(0);

    const nhwc = buildDeterministicRgbTensor([1, 224, 224, 3], 42);
    expect(nhwc.length).toBe(1 * 224 * 224 * 3);
    // Same pixel (0,0) RGB values across NCHW and NHWC layouts
    expect(nhwc[0]).toBeCloseTo(nchwA[0]!, 6);
    expect(nhwc[1]).toBeCloseTo(nchwA[224 * 224]!, 6);
    expect(nhwc[2]).toBeCloseTo(nchwA[2 * 224 * 224]!, 6);

    const top3 = computeTopKFromLogits([0.1, 4.5, -1.2, 2.3, 4.51], 3);
    expect(top3.map((p) => p.classId)).toEqual([4, 1, 3]);
    expect(top3[0]!.probability).toBeGreaterThan(0.4);
    expect(top3[0]!.probability).toBeLessThanOrEqual(1);

    expect(() => computeTopKFromLogits([1, Number.NaN])).toThrow(/non-finite/);
    expect(maxAbsDiff([1.0, 2.0], [1.000001, 2.0])).toBeLessThanOrEqual(1e-5);
  });
});
