import {
  createBrowserCapabilityProbe,
  createVisibilityRoleController,
  probeCapabilities,
  type DetectedCapabilityProfile,
  type VisibilityRoleController,
} from "@browser-swarm-ai/capability";
import {
  isSafeIdentifier,
  parseManifest,
  sha256Hex,
  verifyManifestChunk,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import {
  createBrowserRuntime,
  loadAndCompileLiteRt,
  verifyAdapterBytes,
  type AdapterManifestV1,
  type BrowserRuntime,
  type LiteRtCompiledHandle,
  type LiteRtTopKPrediction,
  type LoadedModelHandle,
} from "@browser-swarm-ai/runtime-browser";
import {
  artifactStorageId,
  createChunkStore,
  type ChunkStore,
} from "@browser-swarm-ai/storage";
import {
  WebRtcSwarmClient,
  assembleVerifiedArtifact,
  downloadVerifiedArtifact,
  type DirectoryEntry,
  type DirectoryMode,
} from "@browser-swarm-ai/transport";
import {
  DEMO_MODEL_ID,
  buildDeterministicMicroModelBytes,
  buildDeterministicMicroModelManifest,
  runLocalMicroInference,
  sliceMicroModelChunk,
} from "./micro-model.js";
import {
  REAL_MODEL_CHUNK_SIZE,
  REAL_MODEL_EXPECTED_SHA256,
  REAL_MODEL_ID,
  sliceModelChunk,
} from "./real-model.js";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`missing required DOM element #${id}`);
  }
  return el as T;
}

function resolveSafeFallbackBase(rawFallback: string | null): string {
  const defaultBase = `${window.location.origin}/fallback`;
  if (!rawFallback) {
    return defaultBase;
  }
  try {
    const parsed = new URL(rawFallback, window.location.origin);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin === window.location.origin
    ) {
      return parsed.href.replace(/\/+$/, "");
    }
  } catch {
    // Reject malformed URLs
  }
  return defaultBase;
}

function resolveStoreNamespace(rawNs: string | null): string {
  if (rawNs && isSafeIdentifier(rawNs)) {
    return rawNs;
  }
  const storageKey = "bsa-demo-ns";
  try {
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing && isSafeIdentifier(existing)) {
      return existing;
    }
    const generated = `bsa-demo-${Math.random().toString(16).slice(2, 10)}`;
    window.sessionStorage.setItem(storageKey, generated);
    return generated;
  } catch {
    return `bsa-demo-${Math.random().toString(16).slice(2, 10)}`;
  }
}

function validateTrackerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Tracker WebSocket URL is required (expected ws:// or wss:// URL).";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Invalid Tracker WebSocket URL: must be a full ws:// or wss:// URL.";
  }
  if (
    (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
    !parsed.hostname
  ) {
    return "Invalid Tracker WebSocket URL: protocol must be ws:// or wss://.";
  }
  return null;
}

function validateRoomId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Swarm Room ID is required.";
  }
  if (!isSafeIdentifier(trimmed)) {
    return "Invalid Swarm Room ID: use alphanumeric characters, ':', '.', '_', or '-'.";
  }
  return null;
}

function validatePrompt(raw: string): string | null {
  if (!raw.trim()) {
    return "Inference prompt cannot be empty.";
  }
  return null;
}

function deriveDirectoryModes(
  profile: DetectedCapabilityProfile,
): readonly DirectoryMode[] {
  const modes: DirectoryMode[] = [];
  if (profile.roles.includes("full-worker")) {
    modes.push("mode-a", "mode-e");
  }
  if (profile.roles.includes("chunk-seeder")) {
    modes.push("mode-d");
  }
  return modes;
}

const params = new URLSearchParams(window.location.search);
const isRealModelMode = params.get("model") === "mobilenet-v3-small";
const corruptNextFromQuery = params.get("corruptNext") === "1";
const disconnectAfterChunksRaw = params.get("disconnectAfterChunks");
const disconnectAfterChunks =
  disconnectAfterChunksRaw && /^\d+$/.test(disconnectAfterChunksRaw)
    ? Number.parseInt(disconnectAfterChunksRaw, 10)
    : null;
const minPeersRaw = params.get("minPeers");
const minPeers =
  minPeersRaw && /^\d+$/.test(minPeersRaw)
    ? Math.max(1, Math.min(8, Number.parseInt(minPeersRaw, 10)))
    : 1;
const defaultTrackerUrl =
  params.get("tracker") ??
  `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.hostname}:8787`;
const rawRoom = params.get("room");
const defaultRoomId =
  rawRoom && isSafeIdentifier(rawRoom)
    ? rawRoom
    : isRealModelMode
      ? REAL_MODEL_ID
      : DEMO_MODEL_ID;
const defaultFallbackBase = resolveSafeFallbackBase(
  params.get("fallback") ?? (isRealModelMode ? "/fallback/real" : null),
);
const storeNamespace = resolveStoreNamespace(params.get("ns"));

const trackerInput = byId<HTMLInputElement>("tracker-url");
const roomInput = byId<HTMLInputElement>("room-id");
const promptInput = byId<HTMLInputElement>("prompt-input");
const corruptToggle = byId<HTMLInputElement>("corrupt-toggle");
const corruptInferToggle = byId<HTMLInputElement>("corrupt-infer-toggle");
const fallbackToggle = byId<HTMLInputElement>("fallback-toggle");

const btnSeed = byId<HTMLButtonElement>("btn-seed");
const btnDownload = byId<HTMLButtonElement>("btn-download");
const btnInfer = byId<HTMLButtonElement>("btn-infer");
const btnStartWorker = byId<HTMLButtonElement>("btn-start-worker");
const btnToggleHidden = byId<HTMLButtonElement>("btn-toggle-hidden");
const btnQueryDirectory = byId<HTMLButtonElement>("btn-query-directory");
const btnRemoteInfer = byId<HTMLButtonElement>("btn-remote-infer");
const btnStop = byId<HTMLButtonElement>("btn-stop");
const btnClearCache = byId<HTMLButtonElement>("btn-clear-cache");

const statusBadge = byId<HTMLElement>("status-badge");
const peerIdEl = byId<HTMLElement>("peer-id");
const storageBackendEl = byId<HTMLElement>("storage-backend");
const cacheStatsEl = byId<HTMLElement>("cache-stats");
const fallbackModeEl = byId<HTMLElement>("fallback-mode");
const runtimeBackendEl = byId<HTMLElement>("runtime-backend");
const tabVisibilityEl = byId<HTMLElement>("tab-visibility");
const capabilitiesEl = byId<HTMLElement>("capabilities-view");
const rolesEl = byId<HTMLElement>("roles-view");
const directoryEl = byId<HTMLElement>("directory-view");
const manifestEl = byId<HTMLElement>("manifest-view");
const chunkGrid = byId<HTMLElement>("chunk-grid");
const inferenceOutputEl = byId<HTMLElement>("inference-output");
const remoteInferenceOutputEl = byId<HTMLElement>("remote-inference-output");
const rejectionAlertEl = byId<HTMLElement>("rejection-alert");
const validationErrorEl = byId<HTMLElement>("validation-error");
const logListEl = byId<HTMLElement>("event-log");

trackerInput.value = defaultTrackerUrl;
roomInput.value = defaultRoomId;

let store: ChunkStore | null = null;
let manifest: ArtifactManifestV1 | null = null;
let client: WebRtcSwarmClient | null = null;
let runtime: BrowserRuntime | null = null;
let loadedModelHandle: LoadedModelHandle | null = null;
let liteRtHandle: LiteRtCompiledHandle | null = null;
let visibilityController: VisibilityRoleController | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let workerStarted = false;
let discoveredEntries: readonly DirectoryEntry[] = [];
let assembledBytes: Uint8Array | null = null;
const chunkCells: HTMLElement[] = [];

interface RealInferenceTelemetry {
  readonly modelId: string;
  readonly modelSha256: string;
  readonly accelerator: "webgpu" | "wasm";
  readonly inputShape: readonly number[];
  readonly outputShape: readonly number[];
  readonly coldCompileLatencyMs: number;
  readonly warmInferenceLatencyMs: number;
  readonly logits: readonly number[];
  readonly top5Classes: readonly LiteRtTopKPrediction[];
}

interface TransferTelemetry {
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

let lastRealInference: RealInferenceTelemetry | null = null;
let lastTransferTelemetry: TransferTelemetry | null = null;

function disposeLiteRt(): void {
  if (liteRtHandle) {
    liteRtHandle.dispose();
    liteRtHandle = null;
  }
}

async function fetchRealModelBytesForSeeding(): Promise<Uint8Array> {
  const resp = await fetch("/models/mobilenet-v3-small/model.tflite");
  if (!resp.ok) {
    throw new Error(`failed to fetch real model for seeding: HTTP ${resp.status}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const actualSha = await sha256Hex(bytes);
  if (actualSha !== REAL_MODEL_EXPECTED_SHA256) {
    throw new Error(
      `real model SHA-256 mismatch: expected ${REAL_MODEL_EXPECTED_SHA256}, got ${actualSha}`,
    );
  }
  return bytes;
}

async function compileAndRunRealInference(
  verifiedBytes: Uint8Array,
  seed = 42,
): Promise<RealInferenceTelemetry> {
  if (!liteRtHandle) {
    liteRtHandle = await loadAndCompileLiteRt(verifiedBytes, {
      wasmPath: "/wasm/",
      accelerator: "webgpu",
    });
    runtimeBackendEl.textContent = `litert-${liteRtHandle.accelerator}`;
    // Initial warmup pass so warmInferenceLatencyMs reflects steady-state execution
    await liteRtHandle.runDeterministicImage({ seed, topK: 5 });
  }

  const result = await liteRtHandle.runDeterministicImage({ seed, topK: 5 });
  const telemetry: RealInferenceTelemetry = {
    modelId: manifest?.modelId ?? REAL_MODEL_ID,
    modelSha256: liteRtHandle.modelBytesSha256,
    accelerator: result.accelerator,
    inputShape: result.inputShape,
    outputShape: result.outputShape,
    coldCompileLatencyMs: Number(result.coldCompileLatencyMs.toFixed(2)),
    warmInferenceLatencyMs: Number(result.warmInferenceLatencyMs.toFixed(2)),
    logits: Array.from(result.logits),
    top5Classes: result.topK,
  };
  lastRealInference = telemetry;

  const top5Summary = telemetry.top5Classes
    .map(
      (c) =>
        `#${c.classId}(logit=${c.logit.toFixed(4)},p=${(c.probability * 100).toFixed(2)}%)`,
    )
    .join(", ");
  inferenceOutputEl.textContent = [
    `[litert-${telemetry.accelerator}] model=${telemetry.modelId} sha256=${telemetry.modelSha256}`,
    `inputShape=[${telemetry.inputShape.join(",")}] outputShape=[${telemetry.outputShape.join(",")}]`,
    `coldCompileMs=${telemetry.coldCompileLatencyMs} warmInferMs=${telemetry.warmInferenceLatencyMs}`,
    `top5: ${top5Summary}`,
  ].join("\n");

  return telemetry;
}

declare global {
  interface Window {
    __BSA_DEMO__?: {
      getLastRealInference: () => RealInferenceTelemetry | null;
      getLastTransferTelemetry: () => TransferTelemetry | null;
      runRealInferenceAgain: (seed?: number) => Promise<RealInferenceTelemetry>;
      verifyAdapter: (
        adapterManifest: AdapterManifestV1,
        adapterBytes: number[],
        loadedBaseModelDigest: string,
      ) => ReturnType<typeof verifyAdapterBytes>;
      getAssembledModelSha256: () => Promise<string | null>;
    };
  }
}

window.__BSA_DEMO__ = {
  getLastRealInference: () => lastRealInference,
  getLastTransferTelemetry: () => lastTransferTelemetry,
  runRealInferenceAgain: async (seed = 42) => {
    if (!assembledBytes) {
      throw new Error("no verified model bytes assembled");
    }
    return compileAndRunRealInference(assembledBytes, seed);
  },
  verifyAdapter: async (adapterManifest, adapterBytes, loadedBaseModelDigest) =>
    verifyAdapterBytes(
      adapterManifest,
      new Uint8Array(adapterBytes),
      loadedBaseModelDigest,
    ),
  getAssembledModelSha256: async () =>
    assembledBytes ? sha256Hex(assembledBytes) : null,
};

let sessionGeneration = 0;
let activeAbortController: AbortController | null = null;
let activeOperationPromise: Promise<void> = Promise.resolve();

function isCurrent(gen: number): boolean {
  return gen === sessionGeneration;
}

function appendLog(message: string): void {
  const li = document.createElement("li");
  li.textContent = `${new Date().toISOString().slice(11, 23)} ${message}`;
  logListEl.appendChild(li);
  logListEl.scrollTop = logListEl.scrollHeight;
}

function setStatus(text: string): void {
  statusBadge.textContent = text;
}

function setValidationError(message: string): void {
  validationErrorEl.className = "alert";
  validationErrorEl.textContent = message;
}

function setRejectionAlert(
  message: string,
  severity: "error" | "info" = "error",
): void {
  rejectionAlertEl.className = severity === "info" ? "alert info" : "alert";
  rejectionAlertEl.textContent = message;
}

function setPrimaryActionsDisabled(disabled: boolean): void {
  btnSeed.disabled = disabled;
  btnDownload.disabled = disabled;
  btnStartWorker.disabled = disabled;
}

function disconnectActiveClient(): void {
  if (heartbeatInterval !== null) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  workerStarted = false;
  if (client) {
    const closing = client;
    client = null;
    closing.close();
  }
  peerIdEl.textContent = "unconnected";
  btnStop.disabled = true;
}

function beginNewSession(): { gen: number; signal: AbortSignal } {
  sessionGeneration += 1;
  if (activeAbortController) {
    activeAbortController.abort();
  }
  activeAbortController = new AbortController();
  disconnectActiveClient();
  return { gen: sessionGeneration, signal: activeAbortController.signal };
}

function cancelActiveSession(): number {
  sessionGeneration += 1;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  disconnectActiveClient();
  return sessionGeneration;
}

function trackOperation(task: Promise<void>): void {
  const prev = activeOperationPromise;
  activeOperationPromise = prev.then(
    () => task.catch(() => {}),
    () => task.catch(() => {}),
  );
}

async function refreshCacheStats(): Promise<void> {
  if (!store) return;
  const stats = await store.getStats();
  cacheStatsEl.textContent = `chunks=${stats.chunkCount} bytes=${stats.totalBytes}`;
}

function renderChunkGrid(count: number): void {
  chunkGrid.replaceChildren();
  chunkCells.length = 0;
  for (let i = 0; i < count; i += 1) {
    const cell = document.createElement("div");
    cell.className = "chunk-cell pending";
    cell.dataset["chunkIndex"] = String(i);
    cell.textContent = `#${i} pending`;
    chunkGrid.appendChild(cell);
    chunkCells.push(cell);
  }
}

function markChunk(
  index: number,
  state: "verified" | "rejected" | "seeded",
  label: string,
): void {
  const cell = chunkCells[index];
  if (!cell) return;
  cell.className = `chunk-cell ${state}`;
  cell.textContent = `#${index} ${label}`;
}

async function inspectVerifiedCachedChunks(
  m: ArtifactManifestV1,
  s: ChunkStore,
  gen?: number,
): Promise<number[]> {
  const artId = artifactStorageId(m);
  const verifiedIndices: number[] = [];
  for (const desc of m.chunks) {
    if (gen !== undefined && !isCurrent(gen)) {
      return [];
    }
    const cached = await s.getChunk(artId, desc.index);
    if (gen !== undefined && !isCurrent(gen)) {
      return [];
    }
    if (!cached) continue;
    const check = await verifyManifestChunk(m, desc.index, cached);
    if (gen !== undefined && !isCurrent(gen)) {
      return [];
    }
    if (check.ok) {
      verifiedIndices.push(desc.index);
    }
  }
  return verifiedIndices;
}

function formatChunkLabel(source: string): string {
  if (source === "fallback") return "ok (http)";
  if (source === "cache") return "ok (cache)";
  return "ok (p2p)";
}

function syncWorkerDirectory(profile: DetectedCapabilityProfile): void {
  if (!workerStarted || !client || !manifest || !loadedModelHandle) {
    return;
  }
  if (!profile.activeTabEligible || !profile.roles.includes("full-worker")) {
    client.withdrawDirectory();
    setStatus("worker-demoted");
    appendLog("Tab hidden: withdrew Mode E worker advertisement.");
    return;
  }
  const modes = deriveDirectoryModes(profile);
  if (modes.length === 0) {
    client.withdrawDirectory();
    return;
  }
  client.publishDirectory({
    capabilities: profile.capabilities,
    roles: profile.roles,
    models: [
      {
        modelId: manifest.modelId,
        version: manifest.version,
        modelDigest: loadedModelHandle.modelDigest,
        modes,
      },
    ],
  });
  setStatus("worker-ready");
  appendLog(
    `Published directory entry for ${manifest.modelId} (roles=${profile.roles.join(",")}, modes=${modes.join(",")}).`,
  );
}

async function init(): Promise<void> {
  const probeAdapter = createBrowserCapabilityProbe();
  const detected = await probeCapabilities(
    {
      acceptSeeding: true,
      acceptInference: true,
      allowWasmFullWorker: true,
    },
    probeAdapter,
  );

  visibilityController = createVisibilityRoleController(detected, {
    allowWasmFullWorker: true,
    adapter: probeAdapter,
    onProfileChange: (next) => {
      rolesEl.textContent = next.roles.join(", ");
      tabVisibilityEl.textContent = next.tabVisibility;
      syncWorkerDirectory(next);
    },
  });

  capabilitiesEl.textContent = JSON.stringify(detected.capabilities, null, 2);
  rolesEl.textContent = detected.roles.join(", ");
  tabVisibilityEl.textContent = detected.tabVisibility;

  runtime = createBrowserRuntime({
    hasWebGpu: detected.capabilities.runtime.webgpu,
    hasWasm: detected.capabilities.runtime.wasm,
  });
  runtimeBackendEl.textContent = runtime.backend;

  store = await createChunkStore({ namespace: storeNamespace });
  storageBackendEl.textContent = store.backend;

  if (isRealModelMode) {
    const resp = await fetch("/models/mobilenet-v3-small/manifest.json");
    if (!resp.ok) {
      throw new Error(
        `failed to load real model manifest: HTTP ${resp.status}`,
      );
    }
    manifest = parseManifest(await resp.json());
  } else {
    manifest = await buildDeterministicMicroModelManifest();
  }
  manifestEl.textContent = JSON.stringify(
    {
      modelId: manifest.modelId,
      version: manifest.version,
      chunkSize: manifest.chunkSize,
      totalSize: manifest.totalSize,
      chunks: manifest.chunks.length,
    },
    null,
    2,
  );
  renderChunkGrid(manifest.chunks.length);
  await refreshCacheStats();

  const cachedIndices = await inspectVerifiedCachedChunks(manifest, store);
  for (const idx of cachedIndices) {
    markChunk(idx, "verified", "ok (cache)");
  }
  if (cachedIndices.length === manifest.chunks.length) {
    assembledBytes = await assembleVerifiedArtifact(manifest, store);
    btnInfer.disabled = false;
    fallbackModeEl.textContent = "local-cache";
    appendLog(
      `Hydrated ${cachedIndices.length}/${manifest.chunks.length} verified chunks from local ${store.backend} cache (local-cache).`,
    );
  }

  setStatus("ready");
  appendLog(
    `Initialized with ${store.backend} store, ${runtime.backend} runtime, and ${manifest.chunks.length}x64 KiB manifest (${manifest.modelId}).`,
  );
}

btnSeed.addEventListener("click", () => {
  const task = (async () => {
    if (!store || !manifest) return;
    const trackerErr = validateTrackerUrl(trackerInput.value);
    if (trackerErr) {
      setValidationError(trackerErr);
      appendLog(`Validation error: ${trackerErr}`);
      return;
    }
    const roomErr = validateRoomId(roomInput.value);
    if (roomErr) {
      setValidationError(roomErr);
      appendLog(`Validation error: ${roomErr}`);
      return;
    }

    setValidationError("");
    setRejectionAlert("");
    const { gen } = beginNewSession();
    setPrimaryActionsDisabled(true);
    btnStop.disabled = false;
    setStatus("seeding-init");

    let modelBytes: Uint8Array;
    try {
      modelBytes = isRealModelMode
        ? await fetchRealModelBytesForSeeding()
        : buildDeterministicMicroModelBytes();
      for (let i = 0; i < manifest.chunks.length; i += 1) {
        if (!isCurrent(gen)) return;
        const slice = isRealModelMode
          ? sliceModelChunk(modelBytes, i, REAL_MODEL_CHUNK_SIZE)
          : sliceMicroModelChunk(modelBytes, i);
        await store.putVerifiedChunk(manifest, i, slice);
        if (!isCurrent(gen)) return;
        markChunk(i, "seeded", "seeded");
      }
      await refreshCacheStats();
      if (!isCurrent(gen)) return;
    } catch (err) {
      if (!isCurrent(gen)) return;
      const msg = err instanceof Error ? err.message : String(err);
      setStatus("error");
      setRejectionAlert(`Seeder initialization failed: ${msg}`);
      appendLog(`Seeder initialization failed: ${msg}`);
      setPrimaryActionsDisabled(false);
      btnStop.disabled = true;
      return;
    }
    assembledBytes = modelBytes;
    btnInfer.disabled = false;

    const nextClient = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: ["chunk-seeder"],
      onPeerConnected: (pid) => {
        if (isCurrent(gen)) {
          appendLog(`WebRTC DataChannel open with ${pid}`);
        }
      },
      onPeerDisconnected: (pid, reason) => {
        if (isCurrent(gen)) {
          appendLog(`Peer ${pid} disconnected: ${reason}`);
        }
      },
    });
    client = nextClient;

    if (corruptNextFromQuery) {
      nextClient.setInjectCorruptChunkOnce("next");
      appendLog("Corrupt-chunk injection armed for next served chunk.");
    } else if (corruptToggle.checked) {
      nextClient.setInjectCorruptChunkOnce(0);
      appendLog("Corrupt-chunk injection armed for chunk #0.");
    }
    if (disconnectAfterChunks !== null && disconnectAfterChunks > 0) {
      nextClient.setDisconnectAfterServingChunks(disconnectAfterChunks);
      appendLog(
        `Mid-transfer disconnect armed after serving ${disconnectAfterChunks} chunks.`,
      );
    }

    try {
      const peerId = await nextClient.connect();
      if (!isCurrent(gen)) {
        nextClient.close();
        return;
      }
      peerIdEl.textContent = peerId;
      btnStop.disabled = false;
      setStatus("seeding");
      appendLog(`Seeder ${peerId} announced ${manifest.chunks.length} verified chunks.`);
    } catch (err) {
      nextClient.close();
      if (!isCurrent(gen)) return;
      if (client === nextClient) {
        client = null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setStatus("tracker-error");
      setRejectionAlert(
        `Tracker connection failed (${trackerInput.value.trim()}): ${msg}. Edit the Tracker URL and retry.`,
      );
      appendLog(`Seeder failed to connect to tracker: ${msg}`);
      setPrimaryActionsDisabled(false);
      btnStop.disabled = true;
    }
  })();
  trackOperation(task);
});

btnStartWorker.addEventListener("click", () => {
  const task = (async () => {
    if (!store || !manifest || !runtime || !visibilityController) return;
    const trackerErr = validateTrackerUrl(trackerInput.value);
    if (trackerErr) {
      setValidationError(trackerErr);
      appendLog(`Validation error: ${trackerErr}`);
      return;
    }
    const roomErr = validateRoomId(roomInput.value);
    if (roomErr) {
      setValidationError(roomErr);
      appendLog(`Validation error: ${roomErr}`);
      return;
    }

    setValidationError("");
    setRejectionAlert("");
    const { gen } = beginNewSession();
    setPrimaryActionsDisabled(true);
    btnStop.disabled = false;
    setStatus("worker-init");

    let modelBytes: Uint8Array;
    try {
      modelBytes = isRealModelMode
        ? await fetchRealModelBytesForSeeding()
        : buildDeterministicMicroModelBytes();
      for (let i = 0; i < manifest.chunks.length; i += 1) {
        if (!isCurrent(gen)) return;
        const slice = isRealModelMode
          ? sliceModelChunk(modelBytes, i, REAL_MODEL_CHUNK_SIZE)
          : sliceMicroModelChunk(modelBytes, i);
        await store.putVerifiedChunk(manifest, i, slice);
        if (!isCurrent(gen)) return;
        markChunk(i, "seeded", "seeded");
      }
      await refreshCacheStats();
      if (!isCurrent(gen)) return;
      assembledBytes = modelBytes;
      btnInfer.disabled = false;

      const handle = await runtime.loadFromChunkStore(manifest, store);
      if (!isCurrent(gen)) return;
      loadedModelHandle = handle;
      appendLog(
        `Loaded verified model ${loadedModelHandle.modelId} (${loadedModelHandle.modelDigest.slice(0, 12)}) into ${loadedModelHandle.backend}.`,
      );
      if (isRealModelMode) {
        await compileAndRunRealInference(modelBytes);
        if (!isCurrent(gen)) return;
      }
    } catch (err) {
      if (!isCurrent(gen)) return;
      const msg = err instanceof Error ? err.message : String(err);
      setStatus("error");
      setRejectionAlert(`Worker initialization failed: ${msg}`);
      appendLog(`Worker initialization failed: ${msg}`);
      setPrimaryActionsDisabled(false);
      btnStop.disabled = true;
      return;
    }

    const profile = visibilityController.getProfile();
    const nextClient = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: profile.roles,
      isWorkerActive: () =>
        isCurrent(gen) &&
        (visibilityController?.getProfile().activeTabEligible ?? false),
      inferenceHandler: async (req) => {
        if (!isCurrent(gen) || !loadedModelHandle) {
          throw new Error("runtime unavailable");
        }
        if (req.modelId !== loadedModelHandle.modelId) {
          throw new Error(`model ${req.modelId} is not loaded`);
        }
        if (isRealModelMode) {
          if (!assembledBytes) {
            throw new Error("verified real model bytes unavailable");
          }
          const realOut = await compileAndRunRealInference(assembledBytes);
          const top5Summary = realOut.top5Classes
            .map(
              (c) =>
                `#${c.classId}(logit=${c.logit.toFixed(4)},p=${(c.probability * 100).toFixed(2)}%)`,
            )
            .join(", ");
          const outputText = `[litert-${realOut.accelerator}] model=${realOut.modelId} sha256=${realOut.modelSha256.slice(0, 16)} top1=#${realOut.top5Classes[0]?.classId} top5=[${top5Summary}]`;
          const responseSha256 = await sha256Hex(
            new TextEncoder().encode(outputText),
          );
          const backend =
            realOut.accelerator === "webgpu" ? "webgpu" : "wasm-fallback";
          if (isCurrent(gen)) {
            appendLog(
              `Served Mode A real LiteRT inference ${req.requestId} via litert-${realOut.accelerator} (top1=#${realOut.top5Classes[0]?.classId}).`,
            );
          }
          return {
            modelId: realOut.modelId,
            modelDigest: loadedModelHandle.modelDigest,
            backend,
            outputText,
            responseSha256,
            elapsedMs: Math.round(realOut.warmInferenceLatencyMs),
          };
        }
        if (!runtime) {
          throw new Error("runtime unavailable");
        }
        const out = await runtime.infer({
          prompt: req.prompt,
          ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        });
        if (isCurrent(gen)) {
          appendLog(
            `Served Mode A inference ${req.requestId} via ${out.backend} (${out.topConcept}).`,
          );
        }
        return {
          modelId: out.modelId,
          modelDigest: out.modelDigest,
          backend: out.backend,
          outputText: out.outputText,
          responseSha256: out.responseSha256,
          elapsedMs: out.elapsedMs,
        };
      },
      onPeerConnected: (pid) => {
        if (isCurrent(gen)) {
          appendLog(`WebRTC DataChannel open with ${pid}`);
        }
      },
      onPeerDisconnected: (pid, reason) => {
        if (isCurrent(gen)) {
          appendLog(`Peer ${pid} disconnected: ${reason}`);
        }
      },
    });
    client = nextClient;

    if (corruptInferToggle.checked) {
      nextClient.setInjectCorruptInferenceResponseOnce(true);
      appendLog("Corrupt remote inference response injection armed.");
    }

    try {
      const peerId = await nextClient.connect();
      if (!isCurrent(gen)) {
        nextClient.close();
        return;
      }
      peerIdEl.textContent = peerId;
      workerStarted = true;
      btnStop.disabled = false;
      syncWorkerDirectory(visibilityController.getProfile());

      heartbeatInterval = setInterval(() => {
        if (
          isCurrent(gen) &&
          visibilityController?.getProfile().activeTabEligible
        ) {
          client?.sendDirectoryHeartbeat();
        }
      }, 10_000);
    } catch (err) {
      nextClient.close();
      if (!isCurrent(gen)) return;
      if (client === nextClient) {
        client = null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setStatus("tracker-error");
      setRejectionAlert(
        `Worker failed to connect to tracker (${trackerInput.value.trim()}): ${msg}. Edit the Tracker URL and retry.`,
      );
      appendLog(`Worker failed to connect to tracker: ${msg}`);
      setPrimaryActionsDisabled(false);
      btnStop.disabled = true;
    }
  })();
  trackOperation(task);
});

btnToggleHidden.addEventListener("click", () => {
  if (!visibilityController) return;
  const current = visibilityController.getProfile().tabVisibility;
  visibilityController.setVisibility(current === "visible" ? "hidden" : "visible");
});

btnQueryDirectory.addEventListener("click", () => {
  const task = (async () => {
    if (!store || !manifest) return;
    const trackerErr = validateTrackerUrl(trackerInput.value);
    if (trackerErr) {
      setValidationError(trackerErr);
      appendLog(`Validation error: ${trackerErr}`);
      return;
    }
    const roomErr = validateRoomId(roomInput.value);
    if (roomErr) {
      setValidationError(roomErr);
      appendLog(`Validation error: ${roomErr}`);
      return;
    }
    setValidationError("");
    setRejectionAlert("");

    let gen = sessionGeneration;
    let activeClient = client;
    let createdNew = false;

    if (!activeClient) {
      const started = beginNewSession();
      gen = started.gen;
      createdNew = true;
      const nextClient = new WebRtcSwarmClient({
        trackerUrl: trackerInput.value.trim(),
        roomId: roomInput.value.trim(),
        manifest,
        store,
        roles: ["client-only"],
        onPeerConnected: (pid) => {
          if (isCurrent(gen)) {
            appendLog(`WebRTC DataChannel open with ${pid}`);
          }
        },
        onPeerDisconnected: (pid, reason) => {
          if (isCurrent(gen)) {
            appendLog(`Peer ${pid} disconnected: ${reason}`);
          }
        },
      });
      client = nextClient;
      activeClient = nextClient;
      btnStop.disabled = false;
    }

    try {
      if (createdNew) {
        const peerId = await activeClient.connect();
        if (!isCurrent(gen)) {
          activeClient.close();
          return;
        }
        peerIdEl.textContent = peerId;
        appendLog(`Client-only peer ${peerId} connected for Mode A directory query.`);
      }

      const entries = await activeClient.queryDirectory({ mode: "mode-a" });
      if (!isCurrent(gen)) return;
      discoveredEntries = entries;
      directoryEl.textContent = JSON.stringify(discoveredEntries, null, 2);
      btnRemoteInfer.disabled = false;
      appendLog(
        `Mode A directory query returned ${discoveredEntries.length} active worker entry(ies).`,
      );
    } catch (err) {
      if (createdNew) {
        activeClient.close();
        if (client === activeClient) {
          client = null;
        }
      }
      if (!isCurrent(gen)) return;
      if (createdNew) {
        btnStop.disabled = true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setRejectionAlert(`Directory query failed: ${msg}`);
      appendLog(`Directory query failed: ${msg}`);
    }
  })();
  trackOperation(task);
});

btnRemoteInfer.addEventListener("click", () => {
  const task = (async () => {
    const activeClient = client;
    if (!activeClient || !manifest) return;
    const promptErr = validatePrompt(promptInput.value);
    if (promptErr) {
      setValidationError(promptErr);
      appendLog(`Validation error: ${promptErr}`);
      return;
    }
    const gen = sessionGeneration;
    setValidationError("");
    setRejectionAlert("");
    setStatus("remote-inferring");

    const preferredPeerId = discoveredEntries[0]?.peerId;
    if (preferredPeerId) {
      await activeClient.waitForPeers(1, 5_000);
      if (!isCurrent(gen)) return;
    }

    try {
      const result = await activeClient.requestRemoteInference({
        ...(preferredPeerId ? { peerId: preferredPeerId } : {}),
        modelId: manifest.modelId,
        prompt: promptInput.value,
        timeoutMs: 5_000,
        localFallback: async (prompt) => {
          const text = `[local-fallback] deterministic-local-reply prompt="${prompt.slice(0, 64)}"`;
          const digest = await sha256Hex(new TextEncoder().encode(text));
          return {
            outputText: text,
            responseSha256: digest,
            backend: runtime?.backend ?? "wasm-fallback",
          };
        },
      });
      if (!isCurrent(gen)) return;

      if (result.mode === "remote-worker") {
        remoteInferenceOutputEl.textContent = `[mode-a-remote] verified=${result.verifiedIntegrity} worker=${result.workerPeerId} backend=${result.backend} output=${result.outputText}`;
        setStatus("remote-verified");
        appendLog(
          `Mode A remote inference verified from ${result.workerPeerId} (${result.responseSha256.slice(0, 12)}).`,
        );
      } else {
        remoteInferenceOutputEl.textContent = `[local-fallback] reason=${result.failoverReason} backend=${result.backend} output=${result.outputText}`;
        setStatus("fallback-verified");
        appendLog(
          `Mode A failover triggered (${result.failoverReason}); completed via local fallback.`,
        );
      }
    } catch (err) {
      if (!isCurrent(gen)) return;
      const msg = err instanceof Error ? err.message : String(err);
      setRejectionAlert(`REJECTED remote inference: ${msg}`);
      remoteInferenceOutputEl.textContent = `[remote-rejected] ${msg}`;
      setStatus("remote-rejected");
      appendLog(`Remote inference rejected fail-closed: ${msg}`);
    }
  })();
  trackOperation(task);
});

btnDownload.addEventListener("click", () => {
  const task = (async () => {
    if (!store || !manifest) return;
    const trackerErr = validateTrackerUrl(trackerInput.value);
    if (trackerErr) {
      setValidationError(trackerErr);
      appendLog(`Validation error: ${trackerErr}`);
      return;
    }
    const roomErr = validateRoomId(roomInput.value);
    if (roomErr) {
      setValidationError(roomErr);
      appendLog(`Validation error: ${roomErr}`);
      return;
    }

    setValidationError("");
    setRejectionAlert("");
    const { gen, signal } = beginNewSession();
    setPrimaryActionsDisabled(true);
    btnStop.disabled = false;

    // Check local OPFS/IDB cache FIRST before waiting for remote WebRTC peers (BSA-003)
    const cachedIndices = await inspectVerifiedCachedChunks(manifest, store, gen);
    if (!isCurrent(gen)) return;
    if (cachedIndices.length === manifest.chunks.length) {
      try {
        for (const idx of cachedIndices) {
          markChunk(idx, "verified", "ok (cache)");
        }
        fallbackModeEl.textContent = "local-cache";
        const bytes = await assembleVerifiedArtifact(manifest, store);
        if (!isCurrent(gen)) return;
        assembledBytes = bytes;
        await refreshCacheStats();
        if (!isCurrent(gen)) return;
        lastTransferTelemetry = {
          totalChunks: manifest.chunks.length,
          totalBytes: manifest.totalSize,
          p2pChunks: 0,
          fallbackChunks: 0,
          cacheChunks: manifest.chunks.length,
          bannedPeers: [],
          corruptRejections: [],
          transferLatencyMs: 0,
          throughputKBps: 0,
        };
        appendLog(
          `Verified ${manifest.chunks.length}/${manifest.chunks.length} chunks directly from local ${store.backend} cache (local-cache, 0 peers needed).`,
        );
        if (isRealModelMode) {
          setStatus("compiling");
          disposeLiteRt();
          const realOut = await compileAndRunRealInference(assembledBytes);
          if (!isCurrent(gen)) return;
          appendLog(
            `LiteRT (${realOut.accelerator}) compiled from warm cache in ${realOut.coldCompileLatencyMs}ms, warm inference ${realOut.warmInferenceLatencyMs}ms, top1=#${realOut.top5Classes[0]?.classId}.`,
          );
        } else if (promptInput.value.trim()) {
          const out = await runLocalMicroInference(
            assembledBytes,
            promptInput.value,
          );
          if (!isCurrent(gen)) return;
          inferenceOutputEl.textContent = out.summary;
        }
        setStatus("verified");
        btnInfer.disabled = false;
        btnStop.disabled = true;
        setPrimaryActionsDisabled(false);
      } catch (err) {
        if (!isCurrent(gen)) return;
        const message = err instanceof Error ? err.message : String(err);
        setStatus("failed-closed");
        setRejectionAlert(`Warm-cache verification/inference failed: ${message}`);
        appendLog(`Warm-cache verification/inference failed: ${message}`);
        setPrimaryActionsDisabled(false);
        btnStop.disabled = true;
      }
      return;
    }

    setStatus("connecting");
    const useFallback = fallbackToggle.checked;
    const fallbackFetchChunk = useFallback
      ? async (chunkIndex: number): Promise<Uint8Array> => {
          if (signal.aborted || !isCurrent(gen)) {
            throw new Error("download aborted");
          }
          const resp = await fetch(
            `${defaultFallbackBase}/chunks/${chunkIndex}`,
            { signal },
          );
          if (!resp.ok) {
            throw new Error(`fallback HTTP ${resp.status} for chunk ${chunkIndex}`);
          }
          const buf = await resp.arrayBuffer();
          if (signal.aborted || !isCurrent(gen)) {
            throw new Error("download aborted");
          }
          return new Uint8Array(buf);
        }
      : undefined;

    const nextClient = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: ["client-only"],
      onPeerConnected: (pid) => {
        if (isCurrent(gen)) {
          appendLog(`WebRTC DataChannel open with ${pid}`);
        }
      },
      onPeerDisconnected: (pid, reason) => {
        if (isCurrent(gen)) {
          appendLog(`Peer ${pid} disconnected: ${reason}`);
        }
      },
    });
    client = nextClient;

    let trackerConnected = false;
    try {
      const peerId = await nextClient.connect();
      if (!isCurrent(gen)) {
        nextClient.close();
        return;
      }
      trackerConnected = true;
      peerIdEl.textContent = peerId;
      btnStop.disabled = false;
      appendLog(`Leecher ${peerId} joined room ${roomInput.value.trim()}.`);
    } catch (err) {
      nextClient.close();
      if (client === nextClient) {
        client = null;
      }
      if (!isCurrent(gen)) return;
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`Tracker connection failed (${trackerInput.value.trim()}): ${msg}`);
      if (!useFallback) {
        setStatus("tracker-error");
        setRejectionAlert(
          `Tracker connection failed (${trackerInput.value.trim()}): ${msg}. Check the Tracker URL or enable Degraded HTTP Fallback and retry.`,
        );
        setPrimaryActionsDisabled(false);
        btnStop.disabled = true;
        return;
      }
      appendLog(
        `Tracker unreachable; falling back cleanly to verified HTTP download (${defaultFallbackBase}/chunks/*).`,
      );
    }

    let hadCorruptRejection = false;
    let corruptChunkIndex: number | null = null;
    let corruptPeerId: string | null = null;
    const corruptRejections: {
      readonly peerId: string;
      readonly chunkIndex: number;
      readonly reason: string;
    }[] = [];
    let p2pChunks = 0;
    let fallbackChunks = 0;
    let cacheChunks = 0;

    if (trackerConnected && client === nextClient) {
      const waitMs = useFallback
        ? isRealModelMode
          ? 2_500
          : 500
        : 8_000;
      const connectedPeers = await nextClient.waitForPeers(minPeers, waitMs);
      if (!isCurrent(gen)) return;
      appendLog(`Discovered ${connectedPeers.length} connected WebRTC peer(s).`);
    }

    if (!isCurrent(gen)) return;
    setStatus("downloading");
    const transferStartMs = performance.now();

    try {
      const onChunkVerified = (evt: { chunkIndex: number; source: string }) => {
        if (!isCurrent(gen)) return;
        if (evt.source === "fallback") {
          fallbackChunks += 1;
        } else if (evt.source === "cache") {
          cacheChunks += 1;
        } else {
          p2pChunks += 1;
        }
        markChunk(evt.chunkIndex, "verified", formatChunkLabel(evt.source));
        appendLog(`Chunk #${evt.chunkIndex} SHA-256 verified from ${evt.source}`);
      };
      const onCorruptChunkRejected = (evt: {
        peerId: string;
        chunkIndex: number;
        reason: string;
      }) => {
        if (!isCurrent(gen)) return;
        hadCorruptRejection = true;
        corruptChunkIndex = evt.chunkIndex;
        corruptPeerId = evt.peerId;
        corruptRejections.push(evt);
        markChunk(evt.chunkIndex, "rejected", "corrupt-rejected");
        setRejectionAlert(
          `REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId}: ${evt.reason}`,
          "error",
        );
        appendLog(
          `REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId} (peer banned)`,
        );
      };
      const onFallbackModeChange = (mode: string) => {
        if (!isCurrent(gen)) return;
        fallbackModeEl.textContent =
          mode === "local-only" && useFallback ? "http-fallback" : mode;
      };

      const result =
        trackerConnected && client === nextClient
          ? await nextClient.downloadArtifact({
              ...(fallbackFetchChunk ? { fallbackFetchChunk } : {}),
              signal,
              onChunkVerified,
              onCorruptChunkRejected,
              onFallbackModeChange,
            })
          : await downloadVerifiedArtifact({
              manifest,
              store,
              peers: new Map(),
              ...(fallbackFetchChunk ? { fallbackFetchChunk } : {}),
              signal,
              onChunkVerified,
              onCorruptChunkRejected,
              onFallbackModeChange,
            });

      if (!isCurrent(gen)) return;

      const transferLatencyMs = Math.max(0.01, performance.now() - transferStartMs);
      const throughputKBps = Number(
        (result.bytesDownloaded / 1024 / (transferLatencyMs / 1000)).toFixed(2),
      );
      lastTransferTelemetry = {
        totalChunks: result.totalChunks,
        totalBytes: manifest.totalSize,
        p2pChunks,
        fallbackChunks,
        cacheChunks,
        bannedPeers: result.bannedPeers,
        corruptRejections,
        transferLatencyMs: Number(transferLatencyMs.toFixed(2)),
        throughputKBps,
      };

      if (result.fallbackChunksUsed > 0) {
        fallbackModeEl.textContent = "http-fallback";
      } else if (result.bytesDownloaded === 0) {
        fallbackModeEl.textContent = "local-cache";
      } else {
        fallbackModeEl.textContent = result.fallbackMode;
      }

      const bytes = await assembleVerifiedArtifact(manifest, store);
      if (!isCurrent(gen)) return;
      assembledBytes = bytes;
      const cachedCheck = await store.hasChunk(artifactStorageId(manifest), 0);
      await refreshCacheStats();
      if (!isCurrent(gen)) return;
      appendLog(
        `Verified ${result.verifiedChunks}/${result.totalChunks} chunks (fallback=${result.fallbackChunksUsed}, cached=${cachedCheck}).`,
      );
      if (hadCorruptRejection) {
        setRejectionAlert(
          `Recovered chunk #${corruptChunkIndex ?? 0} cleanly after banning corrupt peer ${corruptPeerId ?? "unknown"}; all ${result.verifiedChunks}/${result.totalChunks} chunks verified.`,
          "info",
        );
      }

      if (isRealModelMode) {
        setStatus("compiling");
        disposeLiteRt();
        const realOut = await compileAndRunRealInference(assembledBytes);
        if (!isCurrent(gen)) return;
        appendLog(
          `LiteRT (${realOut.accelerator}) compiled in ${realOut.coldCompileLatencyMs}ms, warm inference ${realOut.warmInferenceLatencyMs}ms, top1=#${realOut.top5Classes[0]?.classId}.`,
        );
      } else if (promptInput.value.trim()) {
        const out = await runLocalMicroInference(assembledBytes, promptInput.value);
        if (!isCurrent(gen)) return;
        inferenceOutputEl.textContent = out.summary;
      }

      setStatus("verified");
      btnInfer.disabled = false;
      setPrimaryActionsDisabled(false);
    } catch (err) {
      if (!isCurrent(gen)) return;
      await refreshCacheStats();
      if (!isCurrent(gen)) return;
      disconnectActiveClient();
      const message = err instanceof Error ? err.message : String(err);
      setStatus("failed-closed");
      if (!rejectionAlertEl.textContent) {
        setRejectionAlert(message, "error");
      }
      appendLog(`Download halted fail-closed: ${message}`);
      setPrimaryActionsDisabled(false);
    }
  })();
  trackOperation(task);
});

btnInfer.addEventListener("click", () => {
  void (async () => {
    if (!assembledBytes) return;
    try {
      if (isRealModelMode) {
        setValidationError("");
        const realOut = await compileAndRunRealInference(assembledBytes);
        appendLog(
          `Real LiteRT inference complete: top1=#${realOut.top5Classes[0]?.classId} (${realOut.warmInferenceLatencyMs}ms)`,
        );
        return;
      }
      const promptErr = validatePrompt(promptInput.value);
      if (promptErr) {
        setValidationError(promptErr);
        appendLog(`Validation error: ${promptErr}`);
        return;
      }
      setValidationError("");
      const out = await runLocalMicroInference(assembledBytes, promptInput.value);
      inferenceOutputEl.textContent = out.summary;
      appendLog(`Local inference complete: ${out.topConcept}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRejectionAlert(`Local inference failed: ${msg}`);
      appendLog(`Local inference failed: ${msg}`);
    }
  })();
});

btnStop.addEventListener("click", () => {
  cancelActiveSession();
  btnRemoteInfer.disabled = true;
  fallbackModeEl.textContent = assembledBytes ? "local-cache" : "idle";
  setPrimaryActionsDisabled(false);
  setStatus("ready");
  appendLog("Stopped active swarm session and disconnected from tracker.");
});

btnClearCache.addEventListener("click", () => {
  const gen = cancelActiveSession();
  const clearTask = (async () => {
    if (!store || !manifest) return;
    // Wait for any cancelled in-flight operation to settle before deleting OPFS/IDB entries
    await activeOperationPromise.catch(() => {});
    if (!isCurrent(gen)) return;
    await store.deleteArtifact(artifactStorageId(manifest));
    if (!isCurrent(gen)) return;
    assembledBytes = null;
    loadedModelHandle = null;
    disposeLiteRt();
    lastRealInference = null;
    lastTransferTelemetry = null;
    btnInfer.disabled = true;
    btnRemoteInfer.disabled = true;
    fallbackModeEl.textContent = "idle";
    renderChunkGrid(manifest.chunks.length);
    await refreshCacheStats();
    if (!isCurrent(gen)) return;
    setValidationError("");
    setRejectionAlert("");
    inferenceOutputEl.textContent = "waiting for verified artifact...";
    setPrimaryActionsDisabled(false);
    setStatus("ready");
    appendLog(`Cleared local ${store.backend} chunk cache.`);
  })();
  void clearTask;
});

window.addEventListener("beforeunload", () => {
  cancelActiveSession();
  disposeLiteRt();
  visibilityController?.dispose();
  runtime?.dispose();
});

void init();
