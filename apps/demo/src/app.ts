import {
  detectBucketedCapabilities,
  isSafeIdentifier,
  selectPeerRoles,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import {
  artifactStorageId,
  createChunkStore,
  type ChunkStore,
} from "@browser-swarm-ai/storage";
import {
  WebRtcSwarmClient,
  assembleVerifiedArtifact,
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
const fallbackToggle = byId<HTMLInputElement>("fallback-toggle");

const btnSeed = byId<HTMLButtonElement>("btn-seed");
const btnDownload = byId<HTMLButtonElement>("btn-download");
const btnInfer = byId<HTMLButtonElement>("btn-infer");

const statusBadge = byId<HTMLElement>("status-badge");
const peerIdEl = byId<HTMLElement>("peer-id");
const storageBackendEl = byId<HTMLElement>("storage-backend");
const cacheStatsEl = byId<HTMLElement>("cache-stats");
const fallbackModeEl = byId<HTMLElement>("fallback-mode");
const capabilitiesEl = byId<HTMLElement>("capabilities-view");
const rolesEl = byId<HTMLElement>("roles-view");
const manifestEl = byId<HTMLElement>("manifest-view");
const chunkGrid = byId<HTMLElement>("chunk-grid");
const inferenceOutputEl = byId<HTMLElement>("inference-output");
const rejectionAlertEl = byId<HTMLElement>("rejection-alert");
const logListEl = byId<HTMLElement>("event-log");

trackerInput.value = defaultTrackerUrl;
roomInput.value = defaultRoomId;

let store: ChunkStore | null = null;
let manifest: ArtifactManifestV1 | null = null;
let client: WebRtcSwarmClient | null = null;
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

function markChunk(index: number, state: "verified" | "rejected" | "seeded", label: string): void {
  const cell = chunkCells[index];
  if (!cell) return;
  cell.className = `chunk-cell ${state}`;
  cell.textContent = `#${index} ${label}`;
}

async function init(): Promise<void> {
  const capabilities = detectBucketedCapabilities({
    acceptSeeding: true,
    acceptInference: true,
    storageQuotaBytes: 2 * 1024 * 1024 * 1024,
  });
  const roles = selectPeerRoles(capabilities);

  capabilitiesEl.textContent = JSON.stringify(capabilities, null, 2);
  rolesEl.textContent = roles.join(", ");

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
  appendLog(`Initialized with ${store.backend} store and ${DEMO_CHUNK_COUNT}x64 KiB manifest.`);
}

btnSeed.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest) return;
    btnSeed.disabled = true;
    btnDownload.disabled = true;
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
      onPeerDisconnected: (pid, reason) => appendLog(`Peer ${pid} disconnected: ${reason}`),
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

btnDownload.addEventListener("click", () => {
  void (async () => {
    if (!store || !manifest) return;
    btnSeed.disabled = true;
    btnDownload.disabled = true;
    rejectionAlertEl.textContent = "";
    setStatus("connecting");

    client = new WebRtcSwarmClient({
      trackerUrl: trackerInput.value.trim(),
      roomId: roomInput.value.trim(),
      manifest,
      store,
      roles: ["client-only"],
      onPeerConnected: (pid) => appendLog(`WebRTC DataChannel open with ${pid}`),
      onPeerDisconnected: (pid, reason) => appendLog(`Peer ${pid} disconnected: ${reason}`),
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
          markChunk(evt.chunkIndex, "verified", `ok (${evt.source === "fallback" ? "http" : "p2p"})`);
          appendLog(`Chunk #${evt.chunkIndex} SHA-256 verified from ${evt.source}`);
        },
        onCorruptChunkRejected: (evt) => {
          markChunk(evt.chunkIndex, "rejected", "corrupt-rejected");
          rejectionAlertEl.textContent = `REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId}: ${evt.reason}`;
          appendLog(`REJECTED corrupt chunk #${evt.chunkIndex} from ${evt.peerId} (peer banned)`);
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

      // Auto-run local deterministic inference once verified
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

void init();
