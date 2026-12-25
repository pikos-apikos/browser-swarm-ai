import type { ArtifactManifestV1, PeerRole } from "@browser-swarm-ai/protocol";
import { artifactStorageId, type ChunkStore } from "@browser-swarm-ai/storage";
import {
  FrameType,
  MAX_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
} from "./framing.js";
import { MultiChannelPacer, type DataChannelLike } from "./pacer.js";
import {
  downloadVerifiedArtifact,
  type ChunkVerifiedEvent,
  type CorruptChunkEvent,
  type FallbackMode,
  type PeerChunkSource,
  type SwarmDownloadResult,
} from "./scheduler.js";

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
  readonly onPeerConnected?: (peerId: string) => void;
  readonly onPeerDisconnected?: (peerId: string, reason: string) => void;
  readonly onLog?: (message: string) => void;
}

interface RemotePeerSession extends PeerChunkSource {
  readonly pc: RTCPeerConnection;
  readonly pacer: MultiChannelPacer;
  readonly availableChunks: Set<number>;
  readonly pendingRequests: Map<
    number,
    {
      resolve: (bytes: Uint8Array) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  readonly readyPromise: Promise<void>;
  markReady: () => void;
  rejectPendingRequests: (reason: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Browser WebRTC `RTCDataChannel` swarm client with multi-channel SCTP pacing,
 * WebSocket tracker signaling, verified seeding, and fail-closed leeching.
 */
export class WebRtcSwarmClient {
  private readonly options: WebRtcSwarmClientOptions;
  private readonly artId: string;
  private readonly channelCount: number;
  private readonly requestTimeoutMs: number;
  private readonly peers = new Map<string, RemotePeerSession>();
  private ws: WebSocket | null = null;
  private localPeerId: string | null = null;
  private corruptChunkOnceIndex: number | null = null;

  public constructor(options: WebRtcSwarmClientOptions) {
    this.options = options;
    this.artId = artifactStorageId(options.manifest);
    this.channelCount = Math.max(1, Math.min(options.channelCount ?? 2, 4));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 10_000);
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
   * outgoing CHUNK_RESPONSE for `chunkIndex` so Leecher SHA-256 rejection can
   * be observed live over a real WebRTC DataChannel.
   */
  public setInjectCorruptChunkOnce(chunkIndex: number | null): void {
    this.corruptChunkOnceIndex = chunkIndex;
  }

  public async connect(): Promise<string> {
    if (this.ws) {
      throw new Error("swarm client is already connected");
    }

    const ownedChunks: number[] = [];
    for (const c of this.options.manifest.chunks) {
      if (await this.options.store.hasChunk(this.artId, c.index)) {
        ownedChunks.push(c.index);
      }
    }

    return new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(this.options.trackerUrl);
      this.ws = ws;
      let settled = false;

      const failConnect = (reason: string) => {
        if (!settled) {
          settled = true;
          this.ws = null;
          reject(new Error(reason));
        }
      };

      ws.addEventListener("error", () => {
        failConnect("WebSocket tracker connection error");
      });

      ws.addEventListener("close", () => {
        failConnect("WebSocket tracker closed before welcome");
      });

      ws.addEventListener("message", (evt) => {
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

  public async waitForPeers(minPeers = 1, timeoutMs = 10_000): Promise<string[]> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const open = this.getConnectedPeerIds();
      if (open.length >= minPeers) {
        return open;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return this.getConnectedPeerIds();
  }

  public async downloadArtifact(params: {
    readonly fallbackFetchChunk?: (chunkIndex: number) => Promise<Uint8Array>;
    readonly onChunkVerified?: (event: ChunkVerifiedEvent) => void;
    readonly onCorruptChunkRejected?: (event: CorruptChunkEvent) => void;
    readonly onFallbackModeChange?: (mode: FallbackMode) => void;
  } = {}): Promise<SwarmDownloadResult> {
    return downloadVerifiedArtifact({
      manifest: this.options.manifest,
      store: this.options.store,
      peers: this.peers,
      ...(params.fallbackFetchChunk
        ? { fallbackFetchChunk: params.fallbackFetchChunk }
        : {}),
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

  public close(): void {
    for (const peer of Array.from(this.peers.values())) {
      peer.disconnect("client closed");
    }
    this.peers.clear();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.sendTracker({ type: "leave", roomId: this.options.roomId });
      }
      this.ws.close();
      this.ws = null;
    }
  }

  private sendTracker(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async handleTrackerMessage(msg: TrackerServerMsg): Promise<void> {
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
        this.peers.delete(msg.peerId);
      }
      return;
    }

    if (msg.type === "signal") {
      let session = this.peers.get(msg.fromPeerId);
      if (!session) {
        session = this.createPeerSession(msg.fromPeerId, []);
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
    if (!this.localPeerId || summary.peerId === this.localPeerId) {
      return;
    }
    let session = this.peers.get(summary.peerId);
    if (!session) {
      session = this.createPeerSession(summary.peerId, summary.hasChunks);
    } else {
      for (const idx of summary.hasChunks) {
        session.availableChunks.add(idx);
      }
    }

    // Deterministic tie-breaker: lexicographically smaller peerId creates offer & channels
    if (this.localPeerId < summary.peerId && session.pc.signalingState === "stable") {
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
    hasChunks: readonly number[],
  ): RemotePeerSession {
    const pc = new RTCPeerConnection({
      iceServers: this.options.iceServers ? [...this.options.iceServers] : [],
    });
    const pacer = new MultiChannelPacer();
    const availableChunks = new Set<number>(hasChunks);
    const pendingRequests = new Map<
      number,
      {
        resolve: (bytes: Uint8Array) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();

    let markReady = () => {};
    const readyPromise = new Promise<void>((resolve) => {
      markReady = resolve;
    });

    const rejectPendingRequests = (reason: string) => {
      for (const [idx, req] of Array.from(pendingRequests.entries())) {
        clearTimeout(req.timer);
        pendingRequests.delete(idx);
        req.reject(new Error(`peer ${peerId} disconnected: ${reason}`));
      }
    };

    const session: RemotePeerSession = {
      peerId,
      pc,
      pacer,
      availableChunks,
      pendingRequests,
      readyPromise,
      markReady,
      rejectPendingRequests,
      isOpen: () => pacer.getOpenChannelCount() > 0,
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
            reject(new Error(`chunk ${chunkIndex} request to ${peerId} timed out`));
          }, this.requestTimeoutMs);
          pendingRequests.set(chunkIndex, { resolve, reject, timer });
        });
        // Prevent unhandled rejection if the channel closes while sendFrame awaits backpressure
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
        rejectPendingRequests(reason);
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
        rejectPendingRequests(`peer connection ${state || iceState}`);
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
      session.markReady();
      this.options.onPeerConnected?.(session.peerId);
    });

    dc.addEventListener("close", () => {
      if (session.pacer.getOpenChannelCount() === 0) {
        session.rejectPendingRequests("all data channels closed");
      }
    });

    dc.addEventListener("message", (evt) => {
      this.handleChannelMessage(session, evt.data).catch(() => {
        // Guard against unhandled rejections during teardown
      });
    });
  }

  private async handleChannelMessage(
    session: RemotePeerSession,
    rawData: unknown,
  ): Promise<void> {
    let buffer: ArrayBuffer;
    if (rawData instanceof ArrayBuffer) {
      if (rawData.byteLength > MAX_FRAME_BYTES) {
        session.disconnect("oversized binary frame");
        return;
      }
      buffer = rawData;
    } else if (rawData instanceof Blob) {
      if (rawData.size > MAX_FRAME_BYTES) {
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
        if (this.corruptChunkOnceIndex === frame.chunkIndex) {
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
        pending.reject(new Error(`peer does not have chunk ${frame.chunkIndex}`));
      }
    }
  }
}
