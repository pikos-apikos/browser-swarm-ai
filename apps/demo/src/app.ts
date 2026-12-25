import {
  createBrowserCapabilityProbe,
  createVisibilityRoleController,
  probeCapabilities,
  type DetectedCapabilityProfile,
  type VisibilityRoleController,
} from "@browser-swarm-ai/capability";
import {
  isSafeIdentifier,
  sha256Hex,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import {
  createBrowserRuntime,
  type BrowserRuntime,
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
  type DirectoryEntry,
  type DirectoryMode,
} from "@browser-swarm-ai/transport";
import {
  DEMO_CHUNK_COUNT,
  DEMO_MODEL_ID,
  buildDeterministicMicroModelBytes,
  buildDeterministicMicroModelManifest,
  runLocalMicroInference,
  sliceMicroModelChunk,
} from "./micro-model.js";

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
const defaultTrackerUrl =
  params.get("tracker") ??
  `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.hostname}:8787`;
const rawRoom = params.get("room");
const defaultRoomId =
  rawRoom && isSafeIdentifier(rawRoom) ? rawRoom : DEMO_MODEL_ID;
const defaultFallbackBase = resolveSafeFallbackBase(params.get("fallback"));
const rawNs = params.get("ns");
const storeNamespace =
  rawNs && isSafeIdentifier(rawNs)
    ? rawNs
    : `bsa-demo-${Math.random().toString(16).slice(2, 10)}`;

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
const logListEl = byId<HTMLElement>("event-log");

trackerInput.value = defaultTrackerUrl;
roomInput.value = defaultRoomId;

let store: ChunkStore | null = null;
let manifest: ArtifactManifestV1 | null = null;
let client: WebRtcSwarmClient | null = null;
let runtime: BrowserRuntime | null = null;
let loadedModelHandle: LoadedModelHandle | null = null;
let visibilityController: VisibilityRoleController | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let workerStarted = false;
let discoveredEntries: readonly DirectoryEntry[] = [];
let assembledBytes: Uint8Array | null = null;
const chunkCells: HTMLElement[] = [];

function appendLog(message: string): void {
  const li = document.createElement("li");
  li.textContent = `${new Date().toISOString().slice(11, 23)} ${message}`;
  logListEl.appendChild(li);
}

function setStatus(text: string): void {
  statusBadge.textContent = text;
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
  await refreshCacheStats();

  manifest = await buildDeterministicMicroModelManifest();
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
  setStatus("ready");
  appendLog(
    `Initialized with ${store.backend} store, ${runtime.backend} runtime, and ${DEMO_CHUNK_COUNT}x64 KiB manifest.`,
  );
}

btnSeed.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest) return;
    btnSeed.disabled = true;
    btnDownload.disabled = true;
    btnStartWorker.disabled = true;
    setStatus("seeding-init");

    const modelBytes = buildDeterministicMicroModelBytes();
    for (let i = 0; i < manifest.chunks.length; i += 1) {
      const slice = sliceMicroModelChunk(modelBytes, i);
      await store.putVerifiedChunk(manifest, i, slice);
      markChunk(i, "seeded", "seeded");
    }
    await refreshCacheStats();

    client = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: ["chunk-seeder"],
      onPeerConnected: (pid) => appendLog(`WebRTC DataChannel open with ${pid}`),
      onPeerDisconnected: (pid, reason) =>
        appendLog(`Peer ${pid} disconnected: ${reason}`),
    });

    if (corruptToggle.checked) {
      client.setInjectCorruptChunkOnce(0);
      appendLog("Corrupt-chunk injection armed for chunk #0.");
    }

    const peerId = await client.connect();
    peerIdEl.textContent = peerId;
    setStatus("seeding");
    appendLog(`Seeder ${peerId} announced ${manifest.chunks.length} verified chunks.`);
  })();
});

btnStartWorker.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest || !runtime || !visibilityController) return;
    btnSeed.disabled = true;
    btnDownload.disabled = true;
    btnStartWorker.disabled = true;
    setStatus("worker-init");

    const modelBytes = buildDeterministicMicroModelBytes();
    for (let i = 0; i < manifest.chunks.length; i += 1) {
      const slice = sliceMicroModelChunk(modelBytes, i);
      await store.putVerifiedChunk(manifest, i, slice);
      markChunk(i, "seeded", "seeded");
    }
    await refreshCacheStats();

    loadedModelHandle = await runtime.loadFromChunkStore(manifest, store);
    appendLog(
      `Loaded verified model ${loadedModelHandle.modelId} (${loadedModelHandle.modelDigest.slice(0, 12)}) into ${loadedModelHandle.backend}.`,
    );

    const profile = visibilityController.getProfile();
    client = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: profile.roles,
      isWorkerActive: () =>
        visibilityController?.getProfile().activeTabEligible ?? false,
      inferenceHandler: async (req) => {
        if (!runtime || !loadedModelHandle) {
          throw new Error("runtime unavailable");
        }
        if (req.modelId !== loadedModelHandle.modelId) {
          throw new Error(`model ${req.modelId} is not loaded`);
        }
        const out = await runtime.infer({
          prompt: req.prompt,
          ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        });
        appendLog(
          `Served Mode A inference ${req.requestId} via ${out.backend} (${out.topConcept}).`,
        );
        return {
          modelId: out.modelId,
          modelDigest: out.modelDigest,
          backend: out.backend,
          outputText: out.outputText,
          responseSha256: out.responseSha256,
          elapsedMs: out.elapsedMs,
        };
      },
      onPeerConnected: (pid) => appendLog(`WebRTC DataChannel open with ${pid}`),
      onPeerDisconnected: (pid, reason) =>
        appendLog(`Peer ${pid} disconnected: ${reason}`),
    });

    if (corruptInferToggle.checked) {
      client.setInjectCorruptInferenceResponseOnce(true);
      appendLog("Corrupt remote inference response injection armed.");
    }

    const peerId = await client.connect();
    peerIdEl.textContent = peerId;
    workerStarted = true;
    syncWorkerDirectory(visibilityController.getProfile());

    heartbeatInterval = setInterval(() => {
      if (visibilityController?.getProfile().activeTabEligible) {
        client?.sendDirectoryHeartbeat();
      }
    }, 10_000);
  })();
});

btnToggleHidden.addEventListener("click", () => {
  if (!visibilityController) return;
  const current = visibilityController.getProfile().tabVisibility;
  visibilityController.setVisibility(current === "visible" ? "hidden" : "visible");
});

btnQueryDirectory.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest) return;
    if (!client) {
      client = new WebRtcSwarmClient({
        trackerUrl: trackerInput.value.trim(),
        roomId: roomInput.value.trim(),
        manifest,
        store,
        roles: ["client-only"],
        onPeerConnected: (pid) => appendLog(`WebRTC DataChannel open with ${pid}`),
        onPeerDisconnected: (pid, reason) =>
          appendLog(`Peer ${pid} disconnected: ${reason}`),
      });
      const peerId = await client.connect();
      peerIdEl.textContent = peerId;
      appendLog(`Client-only peer ${peerId} connected for Mode A directory query.`);
    }

    discoveredEntries = await client.queryDirectory({ mode: "mode-a" });
    directoryEl.textContent = JSON.stringify(discoveredEntries, null, 2);
    btnRemoteInfer.disabled = false;
    appendLog(
      `Mode A directory query returned ${discoveredEntries.length} active worker entry(ies).`,
    );
  })();
});

btnRemoteInfer.addEventListener("click", () => {
  void (async () => {
    if (!client || !manifest) return;
    rejectionAlertEl.textContent = "";
    setStatus("remote-inferring");

    const preferredPeerId = discoveredEntries[0]?.peerId;
    if (preferredPeerId) {
      await client.waitForPeers(1, 5_000);
    }

    try {
      const result = await client.requestRemoteInference({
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
      const msg = err instanceof Error ? err.message : String(err);
      rejectionAlertEl.textContent = `REJECTED remote inference: ${msg}`;
      remoteInferenceOutputEl.textContent = `[remote-rejected] ${msg}`;
      setStatus("remote-rejected");
      appendLog(`Remote inference rejected fail-closed: ${msg}`);
    }
  })();
});

btnDownload.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest) return;
    btnSeed.disabled = true;
    btnDownload.disabled = true;
    btnStartWorker.disabled = true;
    rejectionAlertEl.textContent = "";
    setStatus("connecting");

    client = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: ["client-only"],
      onPeerConnected: (pid) => appendLog(`WebRTC DataChannel open with ${pid}`),
      onPeerDisconnected: (pid, reason) =>
        appendLog(`Peer ${pid} disconnected: ${reason}`),
    });

    const peerId = await client.connect();
    peerIdEl.textContent = peerId;
    appendLog(`Leecher ${peerId} joined room ${roomInput.value.trim()}.`);

    const waitMs = fallbackToggle.checked ? 500 : 8_000;
    const connectedPeers = await client.waitForPeers(1, waitMs);
    appendLog(`Discovered ${connectedPeers.length} connected WebRTC peer(s).`);
    setStatus("downloading");

    const useFallback = fallbackToggle.checked;
    const fallbackFetchChunk = useFallback
      ? async (chunkIndex: number): Promise<Uint8Array> => {
          const resp = await fetch(`${defaultFallbackBase}/chunks/${chunkIndex}`);
          if (!resp.ok) {
            throw new Error(`fallback HTTP ${resp.status} for chunk ${chunkIndex}`);
          }
          return new Uint8Array(await resp.arrayBuffer());
        }
      : undefined;

    try {
      const result = await client.downloadArtifact({
        ...(fallbackFetchChunk ? { fallbackFetchChunk } : {}),
        onChunkVerified: (evt) => {
          markChunk(
            evt.chunkIndex,
            "verified",
            `ok (${evt.source === "fallback" ? "http" : "p2p"})`,
          );
          appendLog(`Chunk #${evt.chunkIndex} SHA-256 verified from ${evt.source}`);
        },
        onCorruptChunkRejected: (evt) => {
          markChunk(evt.chunkIndex, "rejected", "corrupt-rejected");
          rejectionAlertEl.textContent = `REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId}: ${evt.reason}`;
          appendLog(
            `REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId} (peer banned)`,
          );
        },
        onFallbackModeChange: (mode) => {
          fallbackModeEl.textContent = mode;
        },
      });

      fallbackModeEl.textContent = result.fallbackMode;
      assembledBytes = await assembleVerifiedArtifact(manifest, store);
      const cachedCheck = await store.hasChunk(artifactStorageId(manifest), 0);
      await refreshCacheStats();
      appendLog(
        `Verified ${result.verifiedChunks}/${result.totalChunks} chunks (fallback=${result.fallbackChunksUsed}, cached=${cachedCheck}).`,
      );
      setStatus("verified");
      btnInfer.disabled = false;

      const out = await runLocalMicroInference(assembledBytes, promptInput.value);
      inferenceOutputEl.textContent = out.summary;
    } catch (err) {
      await refreshCacheStats();
      const message = err instanceof Error ? err.message : String(err);
      setStatus("failed-closed");
      if (!rejectionAlertEl.textContent) {
        rejectionAlertEl.textContent = message;
      }
      appendLog(`Download halted fail-closed: ${message}`);
    }
  })();
});

btnInfer.addEventListener("click", () => {
  void (async () => {
    if (!assembledBytes) return;
    const out = await runLocalMicroInference(assembledBytes, promptInput.value);
    inferenceOutputEl.textContent = out.summary;
    appendLog(`Local inference complete: ${out.topConcept}`);
  })();
});

window.addEventListener("beforeunload", () => {
  if (heartbeatInterval !== null) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  visibilityController?.dispose();
  client?.close();
  runtime?.dispose();
});

void init();
