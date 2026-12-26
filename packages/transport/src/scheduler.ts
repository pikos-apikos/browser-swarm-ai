import {
  verifyManifestChunk,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";
import {
  ChunkStorageError,
  artifactStorageId,
  type ChunkStore,
} from "@browser-swarm-ai/storage";

export interface PeerChunkSource {
  readonly peerId: string;
  isOpen(): boolean;
  hasChunk(chunkIndex: number): boolean;
  requestChunk(chunkIndex: number): Promise<Uint8Array>;
  disconnect(reason: string): void;
}

/**
 * 1:1 wire mapping with `ExecutionFallbackMode` in `specs/swarm-transport-and-roles.allium`:
 * Allium identifiers use `snake_case` (`swarm_multi_peer`, `degraded_single_peer`, `local_only`),
 * while TypeScript wire strings use canonical kebab-case (`"swarm-multi-peer"`,
 * `"degraded-single-peer"`, `"local-only"`), matching the same convention as `PeerRole`
 * (`client_only` <-> `"client-only"`).
 */
export type FallbackMode =
  | "swarm-multi-peer"
  | "degraded-single-peer"
  | "local-only";

export interface CorruptChunkEvent {
  readonly peerId: string;
  readonly chunkIndex: number;
  readonly reason: string;
}

export interface ChunkVerifiedEvent {
  readonly chunkIndex: number;
  readonly source: string;
  readonly sha256: string;
  readonly size: number;
}

export interface SwarmDownloadOptions {
  readonly manifest: ArtifactManifestV1;
  readonly store: ChunkStore;
  readonly peers: ReadonlyMap<string, PeerChunkSource>;
  readonly fallbackFetchChunk?: (chunkIndex: number) => Promise<Uint8Array>;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly onChunkVerified?: (event: ChunkVerifiedEvent) => void;
  readonly onCorruptChunkRejected?: (event: CorruptChunkEvent) => void;
  readonly onFallbackModeChange?: (mode: FallbackMode) => void;
}

export interface SwarmDownloadResult {
  readonly artifactId: string;
  readonly totalChunks: number;
  readonly verifiedChunks: number;
  readonly bytesDownloaded: number;
  readonly bannedPeers: readonly string[];
  readonly fallbackChunksUsed: number;
  readonly fallbackMode: FallbackMode;
}

/**
 * Downloads all chunks of a validated `ArtifactManifestV1` using rarest-first
 * scheduling across available peers, verifying every chunk's SHA-256 BEFORE
 * persisting to `ChunkStore` and revalidating any pre-cached chunks.
 *
 * - Rejects and bans any peer serving a corrupt/tampered chunk, then retries
 *   from a healthy peer or verified degraded fallback.
 * - Falls back cleanly to `fallbackFetchChunk` (`local-only` mode) when no
 *   peers are available.
 */
export async function downloadVerifiedArtifact(
  options: SwarmDownloadOptions,
): Promise<SwarmDownloadResult> {
  const { manifest, store, peers, fallbackFetchChunk, signal } = options;
  const artId = artifactStorageId(manifest);
  const bannedPeers = new Set<string>();
  const pending = new Set<number>();

  const assertNotAborted = () => {
    if (signal?.aborted) {
      throw new Error("download aborted");
    }
  };

  // Zero-trust cache revalidation: only skip a cached chunk if its SHA-256 still matches
  for (const chunk of manifest.chunks) {
    assertNotAborted();
    const cached = await store.getChunk(artId, chunk.index);
    assertNotAborted();
    if (cached) {
      const check = await verifyManifestChunk(manifest, chunk.index, cached);
      assertNotAborted();
      if (check.ok) {
        options.onChunkVerified?.({
          chunkIndex: chunk.index,
          source: "cache",
          sha256: check.sha256,
          size: check.size,
        });
        continue;
      }
    }
    pending.add(chunk.index);
  }

  let bytesDownloaded = 0;
  let fallbackChunksUsed = 0;
  let fallbackMode: FallbackMode =
    pending.size === 0 ? "local-only" : "swarm-multi-peer";

  const updateFallbackMode = (next: FallbackMode) => {
    if (fallbackMode !== next) {
      fallbackMode = next;
      options.onFallbackModeChange?.(next);
    }
  };

  function getActivePeers(): PeerChunkSource[] {
    const active: PeerChunkSource[] = [];
    for (const peer of peers.values()) {
      if (!bannedPeers.has(peer.peerId) && peer.isOpen()) {
        active.push(peer);
      }
    }
    return active;
  }

  function pickRarestChunkAndPeer(
    activePeers: readonly PeerChunkSource[],
    inFlight: ReadonlySet<number>,
  ): { chunkIndex: number; peer: PeerChunkSource } | null {
    let bestChunk: number | null = null;
    let bestCandidates: PeerChunkSource[] = [];

    for (const chunkIndex of pending) {
      if (inFlight.has(chunkIndex)) {
        continue;
      }
      const candidates = activePeers.filter((p) => p.hasChunk(chunkIndex));
      if (candidates.length === 0) {
        continue;
      }
      if (
        bestChunk === null ||
        candidates.length < bestCandidates.length ||
        (candidates.length === bestCandidates.length && chunkIndex < bestChunk)
      ) {
        bestChunk = chunkIndex;
        bestCandidates = candidates;
      }
    }

    if (bestChunk === null || bestCandidates.length === 0) {
      return null;
    }
    return {
      chunkIndex: bestChunk,
      peer: bestCandidates[bestChunk % bestCandidates.length]!,
    };
  }

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  const inFlight = new Set<number>();

  while (pending.size > 0) {
    assertNotAborted();
    const activePeers = getActivePeers();
    if (activePeers.length > 1) {
      updateFallbackMode("swarm-multi-peer");
    } else if (activePeers.length === 1) {
      updateFallbackMode("degraded-single-peer");
    } else {
      updateFallbackMode("local-only");
    }

    const batch: Array<Promise<void>> = [];

    for (let slot = 0; slot < concurrency; slot += 1) {
      const pick = pickRarestChunkAndPeer(activePeers, inFlight);
      if (!pick) {
        break;
      }
      const { chunkIndex, peer } = pick;
      inFlight.add(chunkIndex);

      batch.push(
        (async () => {
          try {
            const rawBytes = await peer.requestChunk(chunkIndex);
            assertNotAborted();
            const verified = await store.putVerifiedChunk(
              manifest,
              chunkIndex,
              rawBytes,
            );
            assertNotAborted();
            pending.delete(chunkIndex);
            bytesDownloaded += verified.size;
            options.onChunkVerified?.({
              chunkIndex,
              source: peer.peerId,
              sha256: verified.sha256,
              size: verified.size,
            });
          } catch (err) {
            if (signal?.aborted) {
              return;
            }
            if (
              err instanceof ChunkStorageError &&
              err.code === "VERIFICATION_FAILED"
            ) {
              bannedPeers.add(peer.peerId);
              peer.disconnect("corrupt chunk rejected");
              options.onCorruptChunkRejected?.({
                peerId: peer.peerId,
                chunkIndex,
                reason: err.message,
              });
            } else if (
              err instanceof ChunkStorageError &&
              err.code === "QUOTA_EXCEEDED"
            ) {
              throw err;
            } else {
              bannedPeers.add(peer.peerId);
              peer.disconnect("chunk request failed");
            }
          } finally {
            inFlight.delete(chunkIndex);
          }
        })(),
      );
    }

    if (batch.length > 0) {
      await Promise.all(batch);
      assertNotAborted();
      continue;
    }

    assertNotAborted();
    if (!fallbackFetchChunk) {
      throw new Error(
        `unable to fetch ${pending.size} remaining chunk(s): no healthy peers and no fallback configured`,
      );
    }

    updateFallbackMode("local-only");
    const nextChunk = pending.values().next().value as number;
    const rawBytes = await fallbackFetchChunk(nextChunk);
    assertNotAborted();
    const verified = await store.putVerifiedChunk(manifest, nextChunk, rawBytes);
    assertNotAborted();
    pending.delete(nextChunk);
    bytesDownloaded += verified.size;
    fallbackChunksUsed += 1;
    options.onChunkVerified?.({
      chunkIndex: nextChunk,
      source: "fallback",
      sha256: verified.sha256,
      size: verified.size,
    });
  }

  return {
    artifactId: artId,
    totalChunks: manifest.chunks.length,
    verifiedChunks: manifest.chunks.length,
    bytesDownloaded,
    bannedPeers: Array.from(bannedPeers),
    fallbackChunksUsed,
    fallbackMode,
  };
}

/**
 * Reassembles a complete artifact from `ChunkStore`, re-verifying EVERY chunk's
 * SHA-256 digest against the manifest before assembly (zero-trust cache read).
 */
export async function assembleVerifiedArtifact(
  manifest: ArtifactManifestV1,
  store: ChunkStore,
): Promise<Uint8Array> {
  const artId = artifactStorageId(manifest);
  const assembled = new Uint8Array(manifest.totalSize);
  let offset = 0;

  for (const desc of manifest.chunks) {
    const chunk = await store.getChunk(artId, desc.index);
    if (!chunk || chunk.byteLength !== desc.size) {
      throw new Error(`missing or incomplete verified chunk ${desc.index}`);
    }
    const verified = await verifyManifestChunk(manifest, desc.index, chunk);
    if (!verified.ok) {
      throw new Error(
        `cached chunk ${desc.index} failed SHA-256 revalidation: ${verified.reason}`,
      );
    }
    assembled.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return assembled;
}
