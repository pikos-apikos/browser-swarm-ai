import {
  MAX_CONCURRENT_INFERENCES,
  MAX_INFER_CHUNKS,
  MAX_INFER_RESPONSE_BYTES,
  isSafeIdentifier,
  type ArtifactManifestV1,
  type BucketedCapabilities,
  type PeerRole,
} from "@browser-swarm-ai/protocol";
import { artifactStorageId, type ChunkStore } from "@browser-swarm-ai/storage";
import {
  FrameType,
  MAX_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
} from "./framing.js";
import {
  InferenceRpcError,
  decodeInferChunkPayload,
  decodeInferCompletePayload,
  decodeInferErrorPayload,
  decodeInferRequestPayload,
  encodeInferChunkFrame,
  encodeInferCompleteFrame,
  encodeInferErrorFrame,
  encodeInferRequestFrame,
  validateInferTimeoutMs,
  verifyInferenceResponseIntegrity,
  type InferHandlerResult,
  type InferRequestPayload,
  type LocalFallbackInferenceResult,
  type RemoteInferenceResult,
} from "./inference-rpc.js";
import { MultiChannelPacer, type DataChannelLike } from "./pacer.js";
import {
  downloadVerifiedArtifact,
  type ChunkVerifiedEvent,
  type CorruptChunkEvent,
  type FallbackMode,
  type PeerChunkSource,
  type SwarmDownloadResult,
} from "./scheduler.js";

export type DirectoryMode = "mode-a" | "mode-d" | "mode-e";

export interface DirectoryModelAnnouncement {
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly modes: readonly DirectoryMode[];
}

export interface DirectoryEntry {
  readonly peerId: string;
  readonly roomId: string;
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly roles: readonly PeerRole[];
  readonly modes: readonly DirectoryMode[];
  readonly capabilities: BucketedCapabilities;
  readonly lastHeartbeatAt: number;
}

interface TrackerPeerSummary {
  readonly peerId: string;
  readonly roles: readonly PeerRole[];
  readonly hasChunks: readonly number[];
}

type TrackerSignalPayload =
  | { readonly kind: "offer" | "answer"; readonly sdp: string }
  | {
      readonly kind: "ice";
      readonly candidate: {
        readonly candidate: string;
        readonly sdpMid?: string | null;
        readonly sdpMLineIndex?: number | null;
      };
    };

type TrackerServerMsg =
  | { readonly type: "welcome"; readonly peerId: string }
  | {
      readonly type: "peers";
      readonly roomId: string;
      readonly peers: readonly TrackerPeerSummary[];
    }
  | {
      readonly type: "peer-joined";
      readonly roomId: string;
      readonly peer: TrackerPeerSummary;
    }
  | { readonly type: "peer-left"; readonly roomId: string; readonly peerId: string }
  | {
      readonly type: "signal";
      readonly roomId: string;
      readonly fromPeerId: string;
      readonly payload: TrackerSignalPayload;
    }
  | {
      readonly type: "directory_list";
      readonly entries: readonly DirectoryEntry[];
    }
  | { readonly type: "error"; readonly code: string; readonly message: string };

export interface WebRtcSwarmClientOptions {
  readonly trackerUrl: string;
  readonly roomId: string;
  readonly manifest: ArtifactManifestV1;
  readonly store: ChunkStore;
  readonly roles: readonly PeerRole[];
  readonly channelCount?: number;
  readonly iceServers?: readonly RTCIceServer[];
  readonly requestTimeoutMs?: number;
  readonly inferenceTimeoutMs?: number;
  readonly inferenceHandler?: (
    req: InferRequestPayload,
  ) => Promise<InferHandlerResult>;
  readonly isWorkerActive?: () => boolean;
  readonly onPeerConnected?: (peerId: string) => void;
  readonly onPeerDisconnected?: (peerId: string, reason: string) => void;
  readonly onLog?: (message: string) => void;
}

interface PendingInferCall {
  readonly requestId: string;
  readonly modelId: string;
  readonly maxTimeoutMs: number;
  readonly chunks: string[];
  totalStreamedBytes: number;
  readonly onChunk?: (delta: string, seq: number) => void;
  readonly resolve: (
    res: Extract<RemoteInferenceResult, { mode: "remote-worker" }>,
  ) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface RemotePeerSession extends PeerChunkSource {
  readonly pc: RTCPeerConnection;
  readonly pacer: MultiChannelPacer;
  readonly roles: Set<PeerRole>;
  readonly availableChunks: Set<number>;
  readonly pendingRequests: Map<
    number,
    {
      resolve: (bytes: Uint8Array) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  readonly pendingInferences: Map<string, PendingInferCall>;
  readonly readyPromise: Promise<void>;
  notifyConnected: () => void;
  rejectPendingRequests: (reason: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function tryExtractSafeRequestId(rawPayload: Uint8Array): string {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawPayload)) as unknown;
    if (isPlainObject(parsed) && isSafeIdentifier(parsed["requestId"])) {
      return parsed["requestId"];
    }
  } catch {
    // Fallback below
  }
  return "invalid-request";
}

/**
 * Browser WebRTC `RTCDataChannel` swarm client with multi-channel SCTP pacing,
 * WebSocket tracker signaling, Mode A remote inference directory & RPC,
 * Mode D verified seeding, Mode E active-tab worker serving, and fail-closed leeching.
 */
export class WebRtcSwarmClient {
  private readonly options: WebRtcSwarmClientOptions;
  private readonly artId: string;
  private readonly channelCount: number;
  private readonly requestTimeoutMs: number;
  private readonly inferenceTimeoutMs: number;
  private readonly peers = new Map<string, RemotePeerSession>();
  private readonly pendingDirectoryQueries: Array<{
    resolve: (entries: readonly DirectoryEntry[]) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private ws: WebSocket | null = null;
  private localPeerId: string | null = null;
  private closed = false;
  private readonly peerWaiters: Array<() => void> = [];
  private corruptChunkOnceIndex: number | "next" | null = null;
  private disconnectAfterServingChunks: number | null = null;
  private servedChunkCount = 0;
  private corruptInferenceOnce = false;
  private inferSeqCounter = 0;
  private inFlightInferences = 0;

  public constructor(options: WebRtcSwarmClientOptions) {
    this.options = options;
    this.artId = artifactStorageId(options.manifest);
    this.channelCount = Math.max(1, Math.min(options.channelCount ?? 2, 4));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 10_000);
    this.inferenceTimeoutMs = validateInferTimeoutMs(options.inferenceTimeoutMs);
  }

  public getPeerId(): string | null {
    return this.localPeerId;
  }

  public getConnectedPeerIds(): string[] {
    return Array.from(this.peers.values())
      .filter((p) => p.isOpen())
      .map((p) => p.peerId);
  }

  /**
   * Test hook for the Corrupt-Chunk Injection Demo: flips 1 bit on the next
   * outgoing CHUNK_RESPONSE for `chunkIndex` (or `"next"` for whichever chunk
   * is requested next) so Leecher SHA-256 rejection can be observed live over
   * a real WebRTC DataChannel.
   */
  public setInjectCorruptChunkOnce(chunkIndex: number | "next" | null): void {
    this.corruptChunkOnceIndex = chunkIndex;
  }

  /**
   * Chaos test hook: closes this peer's WebRTC connections abruptly after
   * serving `limit` chunks so mid-transfer failover can be verified deterministically.
   */
  public setDisconnectAfterServingChunks(limit: number | null): void {
    this.disconnectAfterServingChunks = limit;
    this.servedChunkCount = 0;
  }

  /**
   * Test hook for tampered Mode A inference response verification: mutates
   * `outputText` (without updating `responseSha256`) on the next outgoing
   * `INFER_COMPLETE` so the client's fail-closed integrity rejection can be
   * verified live over WebRTC.
   */
  public setInjectCorruptInferenceResponseOnce(enabled: boolean): void {
    this.corruptInferenceOnce = enabled;
  }

  public async connect(): Promise<string> {
    if (this.closed) {
      throw new Error("swarm client is closed");
    }
    if (this.ws) {
      throw new Error("swarm client is already connected");
    }

    const ownedChunks: number[] = [];
    for (const c of this.options.manifest.chunks) {
      if (this.closed) {
        throw new Error("swarm client is closed");
      }
      if (await this.options.store.hasChunk(this.artId, c.index)) {
        ownedChunks.push(c.index);
      }
    }
    if (this.closed) {
      throw new Error("swarm client is closed");
    }

    return new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(this.options.trackerUrl);
      this.ws = ws;
      let settled = false;

      const failConnect = (reason: string) => {
        if (!settled) {
          settled = true;
          if (this.ws === ws) {
            this.ws = null;
          }
          reject(new Error(reason));
        }
      };

      ws.addEventListener("error", () => {
        failConnect(this.closed ? "client closed" : "WebSocket tracker connection error");
      });

      ws.addEventListener("close", () => {
        for (const q of this.pendingDirectoryQueries.splice(0)) {
          clearTimeout(q.timer);
          q.reject(new Error("tracker connection closed"));
        }
        failConnect(this.closed ? "client closed" : "WebSocket tracker closed before welcome");
      });

      ws.addEventListener("message", (evt) => {
        if (this.closed) {
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(evt.data)) as unknown;
        } catch {
          this.options.onLog?.("Ignored malformed JSON message from tracker");
          return;
        }
        if (!isPlainObject(parsed) || typeof parsed["type"] !== "string") {
          this.options.onLog?.("Ignored non-object message from tracker");
          return;
        }
        const msg = parsed as unknown as TrackerServerMsg;
        if (msg.type === "welcome" && typeof msg.peerId === "string") {
          this.localPeerId = msg.peerId;
          this.sendTracker({
            type: "announce",
            roomId: this.options.roomId,
            roles: this.options.roles,
            hasChunks: ownedChunks,
          });
          if (!settled) {
            settled = true;
            resolve(msg.peerId);
          }
          return;
        }
        this.handleTrackerMessage(msg).catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          this.options.onLog?.(`Signaling handler error: ${detail}`);
        });
      });
    });
  }

  public publishDirectory(params: {
    readonly capabilities: BucketedCapabilities;
    readonly roles: readonly PeerRole[];
    readonly models: readonly DirectoryModelAnnouncement[];
  }): void {
    this.sendTracker({
      type: "directory_publish",
      roomId: this.options.roomId,
      roles: params.roles,
      capabilities: params.capabilities,
      models: params.models,
    });
  }

  public sendDirectoryHeartbeat(): void {
    this.sendTracker({ type: "directory_heartbeat" });
  }

  public withdrawDirectory(modelId?: string): void {
    this.sendTracker({
      type: "directory_withdraw",
      ...(modelId !== undefined ? { modelId } : {}),
    });
  }

  public async queryDirectory(
    filter: {
      readonly modelId?: string;
      readonly role?: PeerRole;
      readonly mode?: DirectoryMode;
    } = {},
    timeoutMs = 5_000,
  ): Promise<readonly DirectoryEntry[]> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("cannot query directory before connecting to tracker");
    }
    return new Promise<readonly DirectoryEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingDirectoryQueries.findIndex(
          (q) => q.timer === timer,
        );
        if (idx !== -1) {
          this.pendingDirectoryQueries.splice(idx, 1);
        }
        reject(new Error("directory_query timed out"));
      }, timeoutMs);

      this.pendingDirectoryQueries.push({ resolve, reject, timer });
      this.sendTracker({
        type: "directory_query",
        ...(filter.modelId !== undefined ? { modelId: filter.modelId } : {}),
        ...(filter.role !== undefined ? { role: filter.role } : {}),
        ...(filter.mode !== undefined ? { mode: filter.mode } : {}),
      });
    });
  }

  private wakePeerWaiters(): void {
    for (const wake of this.peerWaiters.splice(0)) {
      wake();
    }
  }

  public async waitForPeers(minPeers = 1, timeoutMs = 10_000): Promise<string[]> {
    const start = Date.now();
    while (!this.closed) {
      const open = this.getConnectedPeerIds();
      if (open.length >= minPeers) {
        return open;
      }
      const remainingMs = timeoutMs - (Date.now() - start);
      if (remainingMs <= 0) {
        return open;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = this.peerWaiters.indexOf(wake);
          if (idx !== -1) {
            this.peerWaiters.splice(idx, 1);
          }
          resolve();
        }, Math.min(50, remainingMs));
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.peerWaiters.push(wake);
      });
    }
    return [];
  }

  public async downloadArtifact(
    params: {
      readonly fallbackFetchChunk?: (chunkIndex: number) => Promise<Uint8Array>;
      readonly signal?: AbortSignal;
      readonly onChunkVerified?: (event: ChunkVerifiedEvent) => void;
      readonly onCorruptChunkRejected?: (event: CorruptChunkEvent) => void;
      readonly onFallbackModeChange?: (mode: FallbackMode) => void;
    } = {},
  ): Promise<SwarmDownloadResult> {
    return downloadVerifiedArtifact({
      manifest: this.options.manifest,
      store: this.options.store,
      peers: this.peers,
      ...(params.fallbackFetchChunk
        ? { fallbackFetchChunk: params.fallbackFetchChunk }
        : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onChunkVerified
        ? { onChunkVerified: params.onChunkVerified }
        : {}),
      ...(params.onCorruptChunkRejected
        ? { onCorruptChunkRejected: params.onCorruptChunkRejected }
        : {}),
      ...(params.onFallbackModeChange
        ? { onFallbackModeChange: params.onFallbackModeChange }
        : {}),
    });
  }

  /**
   * Executes a bounded Mode A remote inference request over an open WebRTC
   * DataChannel to a `full-worker` peer, verifying response SHA-256 integrity
   * and modelId binding.
   *
   * Failover policy (aligned with `specs/capability-and-runtime.allium`):
   * - Gracefully fails over to `localFallback` ONLY when no worker is available
   *   or the worker disconnects/becomes inactive (`WORKER_DISCONNECTED` / `WORKER_INACTIVE`).
   * - Fails closed (rejects) on integrity mismatch, timeout, invalid request,
   *   model mismatch, or execution errors so tampered/invalid responses are
   *   never silently masked by fallback.
   */
  public async requestRemoteInference(params: {
    readonly peerId?: string;
    readonly modelId: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly timeoutMs?: number;
    readonly onChunk?: (delta: string, seq: number) => void;
    readonly localFallback?: (
      prompt: string,
    ) => Promise<LocalFallbackInferenceResult>;
  }): Promise<RemoteInferenceResult> {
    this.inferSeqCounter += 1;
    const requestId = `req-${Date.now().toString(36)}-${this.inferSeqCounter}`;

    const effectiveTimeout = validateInferTimeoutMs(
      params.timeoutMs ?? this.inferenceTimeoutMs,
    );

    const tryFallback = async (
      reason: string,
    ): Promise<RemoteInferenceResult> => {
      if (!params.localFallback) {
        throw new InferenceRpcError(
          "WORKER_DISCONNECTED",
          `remote inference failed (${reason}) and no localFallback provided`,
          true,
        );
      }
      const fb = await params.localFallback(params.prompt);
      return {
        mode: "local-fallback",
        requestId,
        modelId: params.modelId,
        backend: fb.backend ?? "wasm-fallback",
        outputText: fb.outputText,
        responseSha256: fb.responseSha256,
        failoverReason: reason,
      };
    };

    let frame: Uint8Array;
    try {
      frame = encodeInferRequestFrame({
        requestId,
        modelId: params.modelId,
        prompt: params.prompt,
        ...(params.maxTokens !== undefined
          ? { maxTokens: params.maxTokens }
          : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new InferenceRpcError(
        "INVALID_REQUEST",
        `invalid remote inference request: ${msg}`,
        false,
      );
    }

    const target = this.selectWorkerSession(params.peerId);
    if (!target) {
      return tryFallback("no open full-worker peer available");
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const responsePromise = new Promise<
      Extract<RemoteInferenceResult, { mode: "remote-worker" }>
    >((resolve, reject) => {
      timer = setTimeout(() => {
        target.pendingInferences.delete(requestId);
        reject(
          new InferenceRpcError(
            "TIMEOUT",
            `remote inference request ${requestId} timed out after ${effectiveTimeout}ms`,
            false,
          ),
        );
      }, effectiveTimeout);

      target.pendingInferences.set(requestId, {
        requestId,
        modelId: params.modelId,
        maxTimeoutMs: effectiveTimeout,
        chunks: [],
        totalStreamedBytes: 0,
        ...(params.onChunk ? { onChunk: params.onChunk } : {}),
        resolve,
        reject,
        timer,
      });
    });
    // Prevent unhandled rejection if channel closes while sendFrame awaits backpressure
    responsePromise.catch(() => {});

    try {
      await target.pacer.sendFrame(frame);
      return await responsePromise;
    } catch (err) {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      target.pendingInferences.delete(requestId);
      if (err instanceof InferenceRpcError) {
        if (err.failoverEligible) {
          return tryFallback(err.message);
        }
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      // Channel send failures indicate worker disconnect/closure -> eligible for failover
      return tryFallback(reason);
    }
  }

  public close(): void {
    this.closed = true;
    this.wakePeerWaiters();
    for (const q of this.pendingDirectoryQueries.splice(0)) {
      clearTimeout(q.timer);
      q.reject(new Error("client closed"));
    }
    for (const peer of Array.from(this.peers.values())) {
      peer.disconnect("client closed");
    }
    this.peers.clear();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.sendTracker({ type: "directory_withdraw" });
        this.sendTracker({ type: "leave", roomId: this.options.roomId });
      }
      this.ws.close();
      this.ws = null;
    }
  }

  private selectWorkerSession(
    preferredPeerId?: string,
  ): RemotePeerSession | null {
    if (preferredPeerId) {
      const exact = this.peers.get(preferredPeerId);
      return exact && exact.isOpen() ? exact : null;
    }
    for (const session of this.peers.values()) {
      if (session.isOpen() && session.roles.has("full-worker")) {
        return session;
      }
    }
    return null;
  }

  private sendTracker(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async handleTrackerMessage(msg: TrackerServerMsg): Promise<void> {
    if (this.closed) {
      return;
    }
    if (msg.type === "directory_list") {
      const waiter = this.pendingDirectoryQueries.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        if (!Array.isArray(msg.entries)) {
          waiter.reject(new Error("malformed directory_list response from tracker"));
          return;
        }
        waiter.resolve(msg.entries);
      }
      return;
    }

    if (msg.type === "peers") {
      for (const summary of msg.peers) {
        await this.ensurePeerConnection(summary);
      }
      return;
    }

    if (msg.type === "peer-joined") {
      await this.ensurePeerConnection(msg.peer);
      return;
    }

    if (msg.type === "peer-left") {
      const existing = this.peers.get(msg.peerId);
      if (existing) {
        existing.disconnect("peer left room");
      }
      return;
    }

    if (msg.type === "signal") {
      let session = this.peers.get(msg.fromPeerId);
      if (!session) {
        session = this.createPeerSession(msg.fromPeerId, [], []);
      }

      if (msg.payload.kind === "offer") {
        await session.pc.setRemoteDescription({
          type: "offer",
          sdp: msg.payload.sdp,
        });
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        if (answer.sdp) {
          this.sendTracker({
            type: "signal",
            roomId: this.options.roomId,
            toPeerId: msg.fromPeerId,
            payload: { kind: "answer", sdp: answer.sdp },
          });
        }
      } else if (msg.payload.kind === "answer") {
        await session.pc.setRemoteDescription({
          type: "answer",
          sdp: msg.payload.sdp,
        });
      } else if (msg.payload.kind === "ice") {
        try {
          await session.pc.addIceCandidate(msg.payload.candidate);
        } catch {
          // Ignore stale ICE candidates during teardown
        }
      }
    }
  }

  private async ensurePeerConnection(summary: TrackerPeerSummary): Promise<void> {
    if (this.closed || !this.localPeerId || summary.peerId === this.localPeerId) {
      return;
    }
    let session = this.peers.get(summary.peerId);
    if (!session) {
      session = this.createPeerSession(
        summary.peerId,
        summary.roles,
        summary.hasChunks,
      );
    } else {
      for (const role of summary.roles) {
        session.roles.add(role);
      }
      for (const idx of summary.hasChunks) {
        session.availableChunks.add(idx);
      }
    }

    // Deterministic tie-breaker: lexicographically smaller peerId creates offer & channels
    if (
      this.localPeerId < summary.peerId &&
      session.pc.signalingState === "stable"
    ) {
      for (let i = 0; i < this.channelCount; i += 1) {
        const dc = session.pc.createDataChannel(`swarm-ch-${i}`, {
          ordered: true,
        });
        this.attachDataChannel(session, dc);
      }
      const offer = await session.pc.createOffer();
      await session.pc.setLocalDescription(offer);
      if (offer.sdp) {
        this.sendTracker({
          type: "signal",
          roomId: this.options.roomId,
          toPeerId: summary.peerId,
          payload: { kind: "offer", sdp: offer.sdp },
        });
      }
    }
  }

  private createPeerSession(
    peerId: string,
    roles: readonly PeerRole[],
    hasChunks: readonly number[],
  ): RemotePeerSession {
    const pc = new RTCPeerConnection({
      iceServers: this.options.iceServers ? [...this.options.iceServers] : [],
    });
    const pacer = new MultiChannelPacer();
    const roleSet = new Set<PeerRole>(roles);
    const availableChunks = new Set<number>(hasChunks);
    const pendingRequests = new Map<
      number,
      {
        resolve: (bytes: Uint8Array) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const pendingInferences = new Map<string, PendingInferCall>();
    let disconnected = false;
    let connectedNotified = false;

    let markReady = () => {};
    const readyPromise = new Promise<void>((resolve) => {
      markReady = resolve;
    });

    const notifyConnected = () => {
      if (this.closed || connectedNotified || disconnected) {
        return;
      }
      connectedNotified = true;
      markReady();
      this.wakePeerWaiters();
      this.options.onPeerConnected?.(peerId);
    };

    const rejectPendingRequests = (reason: string) => {
      for (const [idx, req] of Array.from(pendingRequests.entries())) {
        clearTimeout(req.timer);
        pendingRequests.delete(idx);
        req.reject(new Error(`peer ${peerId} disconnected: ${reason}`));
      }
      for (const [reqId, inf] of Array.from(pendingInferences.entries())) {
        clearTimeout(inf.timer);
        pendingInferences.delete(reqId);
        inf.reject(
          new InferenceRpcError(
            "WORKER_DISCONNECTED",
            `worker ${peerId} disconnected: ${reason}`,
            true,
          ),
        );
      }
    };

    const session: RemotePeerSession = {
      peerId,
      pc,
      pacer,
      roles: roleSet,
      availableChunks,
      pendingRequests,
      pendingInferences,
      readyPromise,
      notifyConnected,
      rejectPendingRequests,
      isOpen: () => !disconnected && pacer.getOpenChannelCount() > 0,
      hasChunk: (idx: number) => availableChunks.has(idx),
      requestChunk: async (chunkIndex: number) => {
        if (!session.isOpen()) {
          throw new Error(`peer ${peerId} has no open data channels`);
        }
        const frame = encodeFrame({
          type: FrameType.CHUNK_REQUEST,
          chunkIndex,
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const responsePromise = new Promise<Uint8Array>((resolve, reject) => {
          timer = setTimeout(() => {
            pendingRequests.delete(chunkIndex);
            reject(
              new Error(`chunk ${chunkIndex} request to ${peerId} timed out`),
            );
          }, this.requestTimeoutMs);
          pendingRequests.set(chunkIndex, { resolve, reject, timer });
        });
        responsePromise.catch(() => {});
        try {
          await pacer.sendFrame(frame);
        } catch (err) {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          pendingRequests.delete(chunkIndex);
          throw err;
        }
        return await responsePromise;
      },
      disconnect: (reason: string) => {
        if (disconnected) {
          return;
        }
        disconnected = true;
        rejectPendingRequests(reason);
        if (this.peers.get(peerId) === session) {
          this.peers.delete(peerId);
        }
        pc.close();
        this.options.onPeerDisconnected?.(peerId, reason);
      },
    };

    pc.addEventListener("icecandidate", (evt) => {
      if (evt.candidate) {
        this.sendTracker({
          type: "signal",
          roomId: this.options.roomId,
          toPeerId: peerId,
          payload: {
            kind: "ice",
            candidate: {
              candidate: evt.candidate.candidate,
              sdpMid: evt.candidate.sdpMid,
              sdpMLineIndex: evt.candidate.sdpMLineIndex,
            },
          },
        });
      }
    });

    const handleConnectionTearDown = () => {
      const state = pc.connectionState;
      const iceState = pc.iceConnectionState;
      if (
        state === "failed" ||
        state === "closed" ||
        state === "disconnected" ||
        iceState === "failed" ||
        iceState === "closed" ||
        iceState === "disconnected"
      ) {
        session.disconnect(`peer connection ${state || iceState}`);
      }
    };

    pc.addEventListener("connectionstatechange", handleConnectionTearDown);
    pc.addEventListener("iceconnectionstatechange", handleConnectionTearDown);

    pc.addEventListener("datachannel", (evt) => {
      this.attachDataChannel(session, evt.channel);
    });

    this.peers.set(peerId, session);
    return session;
  }

  private attachDataChannel(
    session: RemotePeerSession,
    dc: RTCDataChannel,
  ): void {
    const channelLike = dc as unknown as DataChannelLike;
    session.pacer.addChannel(channelLike);

    dc.addEventListener("open", () => {
      if (this.closed) {
        return;
      }
      session.notifyConnected();
    });

    dc.addEventListener("close", () => {
      if (this.closed) {
        return;
      }
      if (session.pacer.getOpenChannelCount() === 0) {
        session.disconnect("all data channels closed");
      }
    });

    dc.addEventListener("message", (evt) => {
      if (this.closed) {
        return;
      }
      this.handleChannelMessage(session, evt.data).catch(() => {
        // Guard against unhandled rejections during teardown
      });
    });
  }

  private rejectPendingInferencesNonFailover(
    session: RemotePeerSession,
    reason: string,
  ): void {
    for (const [reqId, inf] of Array.from(session.pendingInferences.entries())) {
      clearTimeout(inf.timer);
      session.pendingInferences.delete(reqId);
      inf.reject(new InferenceRpcError("INTEGRITY_MISMATCH", reason, false));
    }
  }

  private async handleChannelMessage(
    session: RemotePeerSession,
    rawData: unknown,
  ): Promise<void> {
    let buffer: ArrayBuffer;
    if (rawData instanceof ArrayBuffer) {
      if (rawData.byteLength > MAX_FRAME_BYTES) {
        this.rejectPendingInferencesNonFailover(session, "oversized binary frame");
        session.disconnect("oversized binary frame");
        return;
      }
      buffer = rawData;
    } else if (rawData instanceof Blob) {
      if (rawData.size > MAX_FRAME_BYTES) {
        this.rejectPendingInferencesNonFailover(session, "oversized Blob frame");
        session.disconnect("oversized Blob frame");
        return;
      }
      buffer = await rawData.arrayBuffer();
    } else {
      return;
    }

    let frame;
    try {
      frame = decodeFrame(buffer);
    } catch {
      this.rejectPendingInferencesNonFailover(session, "malformed binary frame");
      session.disconnect("malformed binary frame");
      return;
    }

    if (frame.type === FrameType.CHUNK_REQUEST) {
      const chunk = await this.options.store.getChunk(
        this.artId,
        frame.chunkIndex,
      );
      try {
        if (!chunk) {
          await session.pacer.sendFrame(
            encodeFrame({
              type: FrameType.CHUNK_NOT_FOUND,
              chunkIndex: frame.chunkIndex,
            }),
          );
          return;
        }

        let payload = chunk;
        if (
          this.corruptChunkOnceIndex === "next" ||
          this.corruptChunkOnceIndex === frame.chunkIndex
        ) {
          this.corruptChunkOnceIndex = null;
          payload = new Uint8Array(chunk);
          payload[0] = (payload[0]! ^ 0x01) & 0xff;
        }

        await session.pacer.sendFrame(
          encodeFrame({
            type: FrameType.CHUNK_RESPONSE,
            chunkIndex: frame.chunkIndex,
            payload,
          }),
        );

        if (this.disconnectAfterServingChunks !== null) {
          this.servedChunkCount += 1;
          if (this.servedChunkCount >= this.disconnectAfterServingChunks) {
            this.disconnectAfterServingChunks = null;
            this.close();
          }
        }
      } catch {
        // Remote peer disconnected or closed DataChannel while serving chunk
      }
      return;
    }

    if (frame.type === FrameType.CHUNK_RESPONSE) {
      const pending = session.pendingRequests.get(frame.chunkIndex);
      if (pending) {
        clearTimeout(pending.timer);
        session.pendingRequests.delete(frame.chunkIndex);
        pending.resolve(frame.payload);
      }
      return;
    }

    if (frame.type === FrameType.CHUNK_NOT_FOUND) {
      const pending = session.pendingRequests.get(frame.chunkIndex);
      if (pending) {
        clearTimeout(pending.timer);
        session.pendingRequests.delete(frame.chunkIndex);
        pending.reject(
          new Error(`peer does not have chunk ${frame.chunkIndex}`),
        );
      }
      return;
    }

    if (frame.type === FrameType.INFER_REQUEST) {
      await this.handleIncomingInferRequest(session, frame.payload);
      return;
    }

    if (frame.type === FrameType.INFER_CHUNK) {
      let chunkPayload;
      try {
        chunkPayload = decodeInferChunkPayload(frame.payload);
      } catch {
        this.rejectPendingInferencesNonFailover(session, "malformed INFER_CHUNK frame");
        session.disconnect("malformed INFER_CHUNK frame");
        return;
      }
      const pending = session.pendingInferences.get(chunkPayload.requestId);
      if (!pending) {
        return;
      }
      if (
        chunkPayload.seq !== pending.chunks.length ||
        chunkPayload.seq !== frame.chunkIndex ||
        pending.chunks.length >= MAX_INFER_CHUNKS
      ) {
        clearTimeout(pending.timer);
        session.pendingInferences.delete(chunkPayload.requestId);
        pending.reject(
          new InferenceRpcError(
            "INTEGRITY_MISMATCH",
            `invalid INFER_CHUNK sequence (${chunkPayload.seq}, expected ${pending.chunks.length})`,
            false,
          ),
        );
        return;
      }
      const deltaBytes = new TextEncoder().encode(chunkPayload.delta).byteLength;
      pending.totalStreamedBytes += deltaBytes;
      if (pending.totalStreamedBytes > MAX_INFER_RESPONSE_BYTES) {
        clearTimeout(pending.timer);
        session.pendingInferences.delete(chunkPayload.requestId);
        pending.reject(
          new InferenceRpcError(
            "PAYLOAD_TOO_LARGE",
            "remote inference stream exceeded response cap",
            false,
          ),
        );
        return;
      }
      pending.chunks.push(chunkPayload.delta);
      pending.onChunk?.(chunkPayload.delta, chunkPayload.seq);
      return;
    }

    if (frame.type === FrameType.INFER_COMPLETE) {
      let completePayload;
      try {
        completePayload = decodeInferCompletePayload(frame.payload);
      } catch {
        this.rejectPendingInferencesNonFailover(session, "malformed INFER_COMPLETE frame");
        session.disconnect("malformed INFER_COMPLETE frame");
        return;
      }
      const pending = session.pendingInferences.get(completePayload.requestId);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      session.pendingInferences.delete(completePayload.requestId);

      const integrity = await verifyInferenceResponseIntegrity(
        completePayload,
        pending.chunks.length > 0 ? pending.chunks : undefined,
        {
          expectedModelId: pending.modelId,
          maxTimeoutMs: pending.maxTimeoutMs,
        },
      );
      if (!integrity.ok) {
        pending.reject(
          new InferenceRpcError(
            "INTEGRITY_MISMATCH",
            `remote inference integrity check failed: ${integrity.reason}`,
            false,
          ),
        );
        return;
      }

      pending.resolve({
        mode: "remote-worker",
        workerPeerId: session.peerId,
        requestId: completePayload.requestId,
        modelId: completePayload.modelId,
        modelDigest: completePayload.modelDigest,
        backend: completePayload.backend,
        outputText: completePayload.outputText,
        responseSha256: completePayload.responseSha256,
        elapsedMs: completePayload.elapsedMs,
        verifiedIntegrity: true,
      });
      return;
    }

    if (frame.type === FrameType.INFER_ERROR) {
      let errorPayload;
      try {
        errorPayload = decodeInferErrorPayload(frame.payload);
      } catch {
        this.rejectPendingInferencesNonFailover(session, "malformed INFER_ERROR frame");
        session.disconnect("malformed INFER_ERROR frame");
        return;
      }
      const pending = session.pendingInferences.get(errorPayload.requestId);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      session.pendingInferences.delete(errorPayload.requestId);
      const failoverEligible =
        errorPayload.code === "WORKER_INACTIVE" ||
        errorPayload.code === "WORKER_DISCONNECTED";
      pending.reject(
        new InferenceRpcError(
          errorPayload.code,
          `worker error [${errorPayload.code}]: ${errorPayload.message}`,
          failoverEligible,
        ),
      );
    }
  }

  private async handleIncomingInferRequest(
    session: RemotePeerSession,
    rawPayload: Uint8Array,
  ): Promise<void> {
    const sendErr = async (
      requestId: string,
      code:
        | "INVALID_REQUEST"
        | "WORKER_INACTIVE"
        | "MODEL_NOT_LOADED"
        | "EXECUTION_ERROR",
      message: string,
    ) => {
      try {
        await session.pacer.sendFrame(
          encodeInferErrorFrame({
            requestId,
            code,
            message: message.slice(0, 256),
          }),
        );
      } catch {
        // Peer disconnected while sending error
      }
    };

    let req: InferRequestPayload;
    try {
      req = decodeInferRequestPayload(rawPayload);
    } catch (err) {
      // Non-destructive rejection: reply with INFER_ERROR instead of tearing down peer connection
      const requestId = tryExtractSafeRequestId(rawPayload);
      const msg = err instanceof Error ? err.message : "invalid inference request";
      await sendErr(requestId, "INVALID_REQUEST", msg);
      return;
    }

    if (!this.options.inferenceHandler) {
      await sendErr(
        req.requestId,
        "WORKER_INACTIVE",
        "peer is not configured as a full-worker",
      );
      return;
    }
    if (this.options.isWorkerActive && !this.options.isWorkerActive()) {
      await sendErr(
        req.requestId,
        "WORKER_INACTIVE",
        "worker tab is hidden or inactive and cannot serve Mode A inference",
      );
      return;
    }
    if (req.modelId !== this.options.manifest.modelId) {
      await sendErr(
        req.requestId,
        "MODEL_NOT_LOADED",
        `requested modelId "${req.modelId}" is not loaded on this worker`,
      );
      return;
    }
    if (this.inFlightInferences >= MAX_CONCURRENT_INFERENCES) {
      await sendErr(
        req.requestId,
        "WORKER_INACTIVE",
        `worker concurrency limit (${MAX_CONCURRENT_INFERENCES}) reached`,
      );
      return;
    }

    this.inFlightInferences += 1;
    try {
      const result = await this.options.inferenceHandler(req);
      let outputText = result.outputText;
      let chunks =
        result.chunks && result.chunks.length > 0
          ? [...result.chunks]
          : [outputText];

      if (this.corruptInferenceOnce) {
        this.corruptInferenceOnce = false;
        outputText = `${outputText}[tampered]`;
        chunks = [outputText];
      }

      for (let seq = 0; seq < chunks.length; seq += 1) {
        await session.pacer.sendFrame(
          encodeInferChunkFrame({
            requestId: req.requestId,
            seq,
            delta: chunks[seq]!,
          }),
        );
      }

      await session.pacer.sendFrame(
        encodeInferCompleteFrame({
          requestId: req.requestId,
          modelId: result.modelId,
          modelDigest: result.modelDigest,
          backend: result.backend,
          outputText,
          responseSha256: result.responseSha256,
          elapsedMs: result.elapsedMs,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await sendErr(req.requestId, "EXECUTION_ERROR", msg);
    } finally {
      this.inFlightInferences -= 1;
    }
  }
}
