import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { sha256Hex } from "@browser-swarm-ai/protocol";
import { maxAbsDiff } from "@browser-swarm-ai/runtime-browser";
import { createTrackerServer, type TrackerServer } from "@browser-swarm-ai/tracker";
import { REAL_MODEL_EXPECTED_SHA256, REAL_MODEL_ID } from "../src/real-model.js";
import { createDemoHttpServer, type DemoHttpServer } from "../src/server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "../dist");

interface RealInferenceSnapshot {
  readonly modelId: string;
  readonly modelSha256: string;
  readonly accelerator: "webgpu" | "wasm";
  readonly inputShape: readonly number[];
  readonly outputShape: readonly number[];
  readonly coldCompileLatencyMs: number;
  readonly warmInferenceLatencyMs: number;
  readonly logits: readonly number[];
  readonly top5Classes: readonly {
    readonly classId: number;
    readonly logit: number;
    readonly probability: number;
  }[];
}

interface TransferSnapshot {
  readonly totalChunks: number;
  readonly totalBytes: number;
  readonly p2pChunks: number;
  readonly fallbackChunks: number;
  readonly cacheChunks: number;
  readonly bannedPeers: readonly string[];
  readonly corruptRejections: readonly {
    readonly peerId: string;
    readonly chunkIndex: number;
    readonly reason: string;
  }[];
  readonly transferLatencyMs: number;
  readonly throughputKBps: number;
}

function attachCollectors(page: Page, allowedOrigin: string) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];
  const requestedPaths: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("request", (req) => {
    const url = req.url();
    if (url.startsWith("http://") || url.startsWith("https://")) {
      const parsed = new URL(url);
      if (parsed.origin !== allowedOrigin) {
        externalRequests.push(url);
      } else {
        requestedPaths.push(parsed.pathname);
      }
    }
  });

  return { consoleErrors, pageErrors, externalRequests, requestedPaths };
}

function assertValidMobileNetLogits(inference: RealInferenceSnapshot): void {
  expect(inference.modelSha256).toBe(REAL_MODEL_EXPECTED_SHA256);
  expect(["webgpu", "wasm"]).toContain(inference.accelerator);
  expect(inference.inputShape.length).toBe(4);
  expect(inference.inputShape.reduce((a, b) => a * b, 1)).toBe(3 * 224 * 224);
  expect(inference.logits.length).toBeGreaterThanOrEqual(1000);
  expect(inference.top5Classes.length).toBe(5);

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const v of inference.logits) {
    expect(Number.isFinite(v)).toBe(true);
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  // Non-trivial real neural network logits span a real numerical dynamic range
  expect(maxVal - minVal).toBeGreaterThan(1.0);
  expect(inference.top5Classes[0]!.probability).toBeGreaterThan(0);
  expect(inference.top5Classes[0]!.probability).toBeLessThanOrEqual(1);
}

test.describe.serial("Day 3 Real Quantized MobileNet-v3-small LiteRT.js WebRTC P2P & Chaos E2E", () => {
  let tracker: TrackerServer;
  let demoServer: DemoHttpServer;
  let trackerUrl: string;
  let demoUrl: string;

  let goldenLogits: readonly number[] = [];
  let totalConsoleErrors = 0;
  let totalPageErrors = 0;

  const benchmark: {
    modelId: string;
    modelSha256: string;
    accelerator: string;
    inputShape: readonly number[];
    chunkCount: number;
    totalBytes: number;
    p2pTransferLatencyMs: number;
    p2pThroughputKBps: number;
    coldCompileLatencyMs: number;
    warmInferenceLatencyMs: number;
    top5Classes: readonly {
      readonly classId: number;
      readonly logit: number;
      readonly probability: number;
    }[];
    maliciousPeerRecoveryMs: number;
    midTransferDisconnectRecoveryMs: number;
    consoleErrors: number;
    pageErrors: number;
  } = {
    modelId: REAL_MODEL_ID,
    modelSha256: "",
    accelerator: "",
    inputShape: [],
    chunkCount: 0,
    totalBytes: 0,
    p2pTransferLatencyMs: 0,
    p2pThroughputKBps: 0,
    coldCompileLatencyMs: 0,
    warmInferenceLatencyMs: 0,
    top5Classes: [],
    maliciousPeerRecoveryMs: 0,
    midTransferDisconnectRecoveryMs: 0,
    consoleErrors: 0,
    pageErrors: 0,
  };

  test.beforeAll(async () => {
    tracker = createTrackerServer({ host: "127.0.0.1", port: 0 });
    const tAddr = await tracker.start();
    trackerUrl = tAddr.url;

    demoServer = createDemoHttpServer({ distDir, host: "127.0.0.1", port: 0 });
    const dAddr = await demoServer.start();
    demoUrl = dAddr.url;
  });

  test.afterAll(async () => {
    benchmark.consoleErrors = totalConsoleErrors;
    benchmark.pageErrors = totalPageErrors;

    const benchmarkOut = process.env["BENCHMARK_OUT"];
    if (benchmarkOut) {
      await mkdir(dirname(benchmarkOut), { recursive: true });
      await writeFile(
        benchmarkOut,
        `${JSON.stringify(benchmark, null, 2)}\n`,
        "utf8",
      );
    }

    await demoServer.stop();
    await tracker.stop();
  });

  test("1. Heterogeneous P2P real MobileNet-v3-small INT8 transfer, SHA-256 verification, and LiteRT.js tensor inference", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const room = "model:e2e-real-mobilenet-p2p";
    const seederCtx = await browser.newContext();
    const leecherCtx = await browser.newContext();
    const seederPage = await seederCtx.newPage();
    const leecherPage = await leecherCtx.newPage();

    const seederCol = attachCollectors(seederPage, demoUrl);
    const leecherCol = attachCollectors(leecherPage, demoUrl);

    const seederUrl = `${demoUrl}/?model=mobilenet-v3-small&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-real-seeder`;
    const leecherUrl = `${demoUrl}/?model=mobilenet-v3-small&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-real-leecher`;

    await seederPage.goto(seederUrl);
    await leecherPage.goto(leecherUrl);

    await expect(seederPage.locator("#status-badge")).toHaveText("ready", {
      timeout: 15_000,
    });
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready", {
      timeout: 15_000,
    });

    // Tab A starts as Full Worker + Seeder: seeds all 42 real 64 KiB chunks, publishes bucketed capabilities, runs LiteRT.js
    await seederPage.locator("#btn-start-worker").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("worker-ready", {
      timeout: 30_000,
    });
    await expect(seederPage.locator(".chunk-cell.seeded")).toHaveCount(42);

    // Confirm bucketed capabilities contain no raw GPU fingerprint fields
    const capsText = await seederPage.locator("#capabilities-view").textContent();
    expect(capsText).toContain("memoryTier");
    expect(capsText).not.toContain("gpuAdapterDescription");
    expect(capsText).not.toContain("gpuVendor");

    const seederInfer = await seederPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastRealInference(),
    );
    expect(seederInfer).not.toBeNull();
    assertValidMobileNetLogits(seederInfer!);

    // Tab B starts with empty cache and downloads ALL 42 chunks over real WebRTC P2P
    await expect(leecherPage.locator("#cache-stats")).toHaveText("chunks=0 bytes=0");
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 45_000,
    });
    await expect(leecherPage.locator(".chunk-cell.verified")).toHaveCount(42);

    // Zero external CDN requests and Tab B never fetched raw model.tflite or HTTP fallback
    expect(seederCol.externalRequests).toEqual([]);
    expect(leecherCol.externalRequests).toEqual([]);
    expect(
      leecherCol.requestedPaths.some((p) => p.endsWith("/model.tflite")),
    ).toBe(false);
    expect(
      leecherCol.requestedPaths.some((p) => p.startsWith("/fallback/")),
    ).toBe(false);

    const transfer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastTransferTelemetry(),
    );
    expect(transfer).not.toBeNull();
    expect(transfer!.totalChunks).toBe(42);
    expect(transfer!.p2pChunks).toBe(42);
    expect(transfer!.fallbackChunks).toBe(0);

    const assembledSha = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getAssembledModelSha256(),
    );
    expect(assembledSha).toBe(REAL_MODEL_EXPECTED_SHA256);

    const leecherInfer1 = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastRealInference(),
    );
    expect(leecherInfer1).not.toBeNull();
    assertValidMobileNetLogits(leecherInfer1!);

    // Reproducibility: second forward pass on Tab B matches first pass (maxAbsDiff <= 1e-5)
    const leecherInfer2 = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.runRealInferenceAgain(42),
    );
    expect(maxAbsDiff(leecherInfer1!.logits, leecherInfer2.logits)).toBeLessThanOrEqual(
      1e-5,
    );

    // Cross-peer reproducibility: Tab B logits match Tab A golden logits (maxAbsDiff <= 1e-5)
    expect(maxAbsDiff(seederInfer!.logits, leecherInfer1!.logits)).toBeLessThanOrEqual(
      1e-5,
    );
    goldenLogits = leecherInfer1!.logits;

    // Mode A remote inference over WebRTC against real-mode Full Worker (Tab A) returns real LiteRT output
    await leecherPage.locator("#btn-query-directory").click();
    await expect(leecherPage.locator("#directory-view")).toContainText(
      REAL_MODEL_ID,
      { timeout: 10_000 },
    );
    await leecherPage.locator("#btn-remote-infer").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("remote-verified", {
      timeout: 20_000,
    });
    const remoteOut = await leecherPage.locator("#remote-inference-output").textContent();
    expect(remoteOut).toContain("[mode-a-remote] verified=true");
    expect(remoteOut).toContain("[litert-");
    expect(remoteOut).toContain(`top1=#${leecherInfer1!.top5Classes[0]!.classId}`);
    expect(remoteOut).not.toContain("[wasm-fallback]");

    // Warm-cache reload: reload Tab B and click Start Swarm Download -> compiles & runs real LiteRT from local OPFS/IDB cache
    await leecherPage.reload();
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready", {
      timeout: 15_000,
    });
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 30_000,
    });
    await expect(leecherPage.locator("#fallback-mode")).toHaveText("local-cache");
    const warmTransfer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastTransferTelemetry(),
    );
    expect(warmTransfer).not.toBeNull();
    expect(warmTransfer!.cacheChunks).toBe(42);
    expect(warmTransfer!.p2pChunks).toBe(0);
    const warmInfer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastRealInference(),
    );
    expect(warmInfer).not.toBeNull();
    assertValidMobileNetLogits(warmInfer!);
    expect(maxAbsDiff(goldenLogits, warmInfer!.logits)).toBeLessThanOrEqual(1e-5);

    // Record benchmark metrics
    benchmark.modelSha256 = leecherInfer1!.modelSha256;
    benchmark.accelerator = leecherInfer1!.accelerator;
    benchmark.inputShape = leecherInfer1!.inputShape;
    benchmark.chunkCount = transfer!.totalChunks;
    benchmark.totalBytes = transfer!.totalBytes;
    benchmark.p2pTransferLatencyMs = transfer!.transferLatencyMs;
    benchmark.p2pThroughputKBps = transfer!.throughputKBps;
    benchmark.coldCompileLatencyMs = leecherInfer1!.coldCompileLatencyMs;
    benchmark.warmInferenceLatencyMs = leecherInfer1!.warmInferenceLatencyMs;
    benchmark.top5Classes = leecherInfer1!.top5Classes;

    totalConsoleErrors +=
      seederCol.consoleErrors.length + leecherCol.consoleErrors.length;
    totalPageErrors +=
      seederCol.pageErrors.length + leecherCol.pageErrors.length;
    expect(seederCol.consoleErrors).toEqual([]);
    expect(seederCol.pageErrors).toEqual([]);
    expect(leecherCol.consoleErrors).toEqual([]);
    expect(leecherCol.pageErrors).toEqual([]);

    await seederCtx.close();
    await leecherCtx.close();
  });

  test("2. Adversarial Malicious Peer: rejects 1-bit flipped .tflite chunk via Web Crypto SHA-256, bans peer, recovers from honest Tab A, matches golden logits", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const room = "model:e2e-real-malicious-peer";
    const maliciousCtx = await browser.newContext();
    const honestCtx = await browser.newContext();
    const leecherCtx = await browser.newContext();

    const maliciousPage = await maliciousCtx.newPage();
    const honestPage = await honestCtx.newPage();
    const leecherPage = await leecherCtx.newPage();

    const maliciousCol = attachCollectors(maliciousPage, demoUrl);
    const honestCol = attachCollectors(honestPage, demoUrl);
    const leecherCol = attachCollectors(leecherPage, demoUrl);

    await maliciousPage.goto(
      `${demoUrl}/?model=mobilenet-v3-small&corruptNext=1&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-mal-m`,
    );
    await honestPage.goto(
      `${demoUrl}/?model=mobilenet-v3-small&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-mal-a`,
    );
    await leecherPage.goto(
      `${demoUrl}/?model=mobilenet-v3-small&minPeers=2&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-mal-b`,
    );

    await expect(maliciousPage.locator("#status-badge")).toHaveText("ready");
    await expect(honestPage.locator("#status-badge")).toHaveText("ready");
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready");

    // Start malicious peer M and honest peer A
    await maliciousPage.locator("#btn-seed").click();
    await honestPage.locator("#btn-seed").click();
    await expect(maliciousPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 20_000,
    });
    await expect(honestPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 20_000,
    });

    // Tab B downloads with fallback OFF -> MUST reject M's corrupt chunk, ban M, recover from honest A
    const startMs = Date.now();
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 45_000,
    });
    benchmark.maliciousPeerRecoveryMs = Date.now() - startMs;

    const transfer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastTransferTelemetry(),
    );
    expect(transfer).not.toBeNull();
    expect(transfer!.corruptRejections.length).toBeGreaterThanOrEqual(1);
    expect(transfer!.corruptRejections[0]!.reason).toContain("DIGEST_MISMATCH");
    expect(transfer!.bannedPeers.length).toBeGreaterThanOrEqual(1);
    expect(transfer!.fallbackChunks).toBe(0);
    expect(transfer!.p2pChunks).toBe(42);

    // Exact model SHA-256 and identical golden logits
    const assembledSha = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getAssembledModelSha256(),
    );
    expect(assembledSha).toBe(REAL_MODEL_EXPECTED_SHA256);

    const infer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastRealInference(),
    );
    expect(infer).not.toBeNull();
    assertValidMobileNetLogits(infer!);
    expect(maxAbsDiff(goldenLogits, infer!.logits)).toBeLessThanOrEqual(1e-5);

    totalConsoleErrors +=
      maliciousCol.consoleErrors.length +
      honestCol.consoleErrors.length +
      leecherCol.consoleErrors.length;
    totalPageErrors +=
      maliciousCol.pageErrors.length +
      honestCol.pageErrors.length +
      leecherCol.pageErrors.length;
    expect(maliciousCol.consoleErrors).toEqual([]);
    expect(maliciousCol.pageErrors).toEqual([]);
    expect(honestCol.consoleErrors).toEqual([]);
    expect(honestCol.pageErrors).toEqual([]);
    expect(leecherCol.consoleErrors).toEqual([]);
    expect(leecherCol.pageErrors).toEqual([]);

    await maliciousCtx.close();
    await honestCtx.close();
    await leecherCtx.close();
  });

  test("3. Chaos Mid-Transfer Peer Disconnect: Tab A drops after chunk #5, Tab B fails over cleanly and produces identical golden MobileNet-v3-small logits", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const room = "model:e2e-real-mid-disconnect";
    const seederCtx = await browser.newContext();
    const leecherCtx = await browser.newContext();

    const seederPage = await seederCtx.newPage();
    const leecherPage = await leecherCtx.newPage();

    const seederCol = attachCollectors(seederPage, demoUrl);
    const leecherCol = attachCollectors(leecherPage, demoUrl);

    // Tab A abruptly closes its WebRTC peer connection after serving 5 real chunks
    await seederPage.goto(
      `${demoUrl}/?model=mobilenet-v3-small&disconnectAfterChunks=5&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-disc-a`,
    );
    await leecherPage.goto(
      `${demoUrl}/?model=mobilenet-v3-small&tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-disc-b`,
    );

    await expect(seederPage.locator("#status-badge")).toHaveText("ready");
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready");

    await seederPage.locator("#btn-seed").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 20_000,
    });

    // Enable verified HTTP fallback on Tab B so mid-transfer drop fails over deterministically
    await leecherPage.locator("#fallback-toggle").check();
    const startMs = Date.now();
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 45_000,
    });
    benchmark.midTransferDisconnectRecoveryMs = Date.now() - startMs;

    const transfer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastTransferTelemetry(),
    );
    expect(transfer).not.toBeNull();
    expect(transfer!.totalChunks).toBe(42);
    expect(transfer!.p2pChunks).toBeGreaterThanOrEqual(1);
    expect(transfer!.fallbackChunks).toBeGreaterThanOrEqual(1);
    expect(transfer!.p2pChunks + transfer!.fallbackChunks).toBe(42);

    const assembledSha = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getAssembledModelSha256(),
    );
    expect(assembledSha).toBe(REAL_MODEL_EXPECTED_SHA256);

    const infer = await leecherPage.evaluate(() =>
      window.__BSA_DEMO__!.getLastRealInference(),
    );
    expect(infer).not.toBeNull();
    assertValidMobileNetLogits(infer!);
    expect(maxAbsDiff(goldenLogits, infer!.logits)).toBeLessThanOrEqual(1e-5);

    totalConsoleErrors +=
      seederCol.consoleErrors.length + leecherCol.consoleErrors.length;
    totalPageErrors +=
      seederCol.pageErrors.length + leecherCol.pageErrors.length;
    expect(seederCol.consoleErrors).toEqual([]);
    expect(seederCol.pageErrors).toEqual([]);
    expect(leecherCol.consoleErrors).toEqual([]);
    expect(leecherCol.pageErrors).toEqual([]);

    await seederCtx.close();
    await leecherCtx.close();
  });

  test("4. Adversarial Tampered AdapterManifest & Wrong Base-Model Digest fail closed before runtime load", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const col = attachCollectors(page, demoUrl);

    await page.goto(`${demoUrl}/?model=mobilenet-v3-small&ns=e2e-adapter-sec`);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    const adapterPayload = new Uint8Array(256).fill(0x3c);
    const validAdapterSha = await sha256Hex(adapterPayload);
    const wrongBaseDigest = "f".repeat(64);

    // 1. Mismatched baseModelDigest -> BASE_MODEL_MISMATCH
    const wrongBaseResult = await page.evaluate(
      async ({ payload, sha, wrongBase, realBase }) =>
        window.__BSA_DEMO__!.verifyAdapter(
          {
            manifestVersion: "1",
            adapterId: "lora-mobilenet-v1",
            baseModelId: "model:mobilenet-v3-small-wi8",
            baseModelDigest: wrongBase,
            sha256: sha,
            sizeBytes: payload.length,
            rank: 8,
            targetModules: ["conv_pw", "classifier"],
            shape: { inputDim: 576, outputDim: 1000, dtype: "q8" },
          },
          payload,
          realBase,
        ),
      {
        payload: Array.from(adapterPayload),
        sha: validAdapterSha,
        wrongBase: wrongBaseDigest,
        realBase: REAL_MODEL_EXPECTED_SHA256,
      },
    );
    expect(wrongBaseResult.ok).toBe(false);
    if (!wrongBaseResult.ok) {
      expect(wrongBaseResult.code).toBe("BASE_MODEL_MISMATCH");
    }

    // 2. Tampered payload bytes (1 flipped bit) -> BYTES_DIGEST_MISMATCH
    const tamperedPayload = Array.from(adapterPayload);
    tamperedPayload[0] = (tamperedPayload[0]! ^ 0x01) & 0xff;
    const tamperedBytesResult = await page.evaluate(
      async ({ payload, sha, realBase }) =>
        window.__BSA_DEMO__!.verifyAdapter(
          {
            manifestVersion: "1",
            adapterId: "lora-mobilenet-v1",
            baseModelId: "model:mobilenet-v3-small-wi8",
            baseModelDigest: realBase,
            sha256: sha,
            sizeBytes: payload.length,
            rank: 8,
            targetModules: ["conv_pw", "classifier"],
            shape: { inputDim: 576, outputDim: 1000, dtype: "q8" },
          },
          payload,
          realBase,
        ),
      {
        payload: tamperedPayload,
        sha: validAdapterSha,
        realBase: REAL_MODEL_EXPECTED_SHA256,
      },
    );
    expect(tamperedBytesResult.ok).toBe(false);
    if (!tamperedBytesResult.ok) {
      expect(tamperedBytesResult.code).toBe("BYTES_DIGEST_MISMATCH");
    }

    // 3. Valid adapter manifest & matching payload -> passes verification cleanly
    const validResult = await page.evaluate(
      async ({ payload, sha, realBase }) =>
        window.__BSA_DEMO__!.verifyAdapter(
          {
            manifestVersion: "1",
            adapterId: "lora-mobilenet-v1",
            baseModelId: "model:mobilenet-v3-small-wi8",
            baseModelDigest: realBase,
            sha256: sha,
            sizeBytes: payload.length,
            rank: 8,
            targetModules: ["conv_pw", "classifier"],
            shape: { inputDim: 576, outputDim: 1000, dtype: "q8" },
          },
          payload,
          realBase,
        ),
      {
        payload: Array.from(adapterPayload),
        sha: validAdapterSha,
        realBase: REAL_MODEL_EXPECTED_SHA256,
      },
    );
    expect(validResult.ok).toBe(true);

    totalConsoleErrors += col.consoleErrors.length;
    totalPageErrors += col.pageErrors.length;
    expect(col.consoleErrors).toEqual([]);
    expect(col.pageErrors).toEqual([]);

    await context.close();
  });
});
