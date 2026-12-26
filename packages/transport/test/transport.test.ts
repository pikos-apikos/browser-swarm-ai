import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES,
  MAX_CHUNK_SIZE_BYTES,
  SCTP_WINDOW_BYTES,
  parseManifest,
  sha256Hex,
} from "@browser-swarm-ai/protocol";
import { MemoryChunkStore, artifactStorageId } from "@browser-swarm-ai/storage";
import {
  FrameType,
  MultiChannelPacer,
  SctpChannelPacer,
  WebRtcSwarmClient,
  assembleVerifiedArtifact,
  decodeFrame,
  downloadVerifiedArtifact,
  encodeFrame,
  type DataChannelLike,
  type PeerChunkSource,
} from "../src/index.js";

class MockDataChannel implements DataChannelLike {
  public readonly label: string;
  public readyState: "connecting" | "open" | "closing" | "closed" = "open";
  public bufferedAmount = 0;
  public bufferedAmountLowThreshold = 0;
  public binaryType = "blob";
  public readonly sent: Uint8Array[] = [];
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  public constructor(label: string) {
    this.label = label;
  }

  public send(data: Uint8Array<ArrayBuffer> | ArrayBuffer): void {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
    this.sent.push(bytes);
    this.bufferedAmount += bytes.byteLength;
  }

  public drainTo(remainingBytes: number): void {
    this.bufferedAmount = remainingBytes;
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.emit("bufferedamountlow");
    }
  }

  public close(): void {
    this.readyState = "closed";
    this.emit("close");
  }

  public addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of set) {
      if (typeof listener === "function") {
        listener(new Event(type));
      } else {
        listener.handleEvent(new Event(type));
      }
    }
  }
}

async function makeMultiChunkArtifact(chunkCount = 4, chunkSize = 4096) {
  const chunks: Uint8Array[] = [];
  const descriptors = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const buf = new Uint8Array(chunkSize);
    for (let j = 0; j < chunkSize; j += 1) {
      buf[j] = (i * 31 + j) & 0xff;
    }
    chunks.push(buf);
    descriptors.push({
      index: i,
      size: buf.byteLength,
      sha256: await sha256Hex(buf),
    });
  }
  const manifest = parseManifest({
    manifestVersion: "1",
    modelId: "model:transport-test",
    version: "1.0.0",
    chunkSize,
    chunks: descriptors,
  });
  return { manifest, chunks };
}

describe("Binary framing & SCTP-aware backpressure pacing", () => {
  it("encodes and decodes 64 KiB chunk frames and rejects malformed frames", () => {
    const payload = new Uint8Array(MAX_CHUNK_SIZE_BYTES);
    payload[0] = 0xab;
    payload[payload.length - 1] = 0xcd;

    const encoded = encodeFrame({
      type: FrameType.CHUNK_RESPONSE,
      chunkIndex: 7,
      payload,
    });
    const decoded = decodeFrame(encoded);
    expect(decoded.type).toBe(FrameType.CHUNK_RESPONSE);
    if (decoded.type === FrameType.CHUNK_RESPONSE) {
      expect(decoded.chunkIndex).toBe(7);
      expect(decoded.payload).toEqual(payload);
    }

    // Reject truncated or bad-magic frames
    expect(() => decodeFrame(new Uint8Array(4))).toThrow();
    const badMagic = new Uint8Array(encoded);
    badMagic[0] = 0x00;
    expect(() => decodeFrame(badMagic)).toThrow();
  });

  it("enforces bufferedAmountLowThreshold pacing and waits on bufferedamountlow", async () => {
    const dc = new MockDataChannel("swarm-ch-0");
    const pacer = new SctpChannelPacer(dc);
    expect(dc.bufferedAmountLowThreshold).toBe(DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES);
    expect(dc.binaryType).toBe("arraybuffer");

    const frame = new Uint8Array(65_548); // 12B header + 64 KiB chunk
    await pacer.sendFrame(frame); // bufferedAmount = 65,548 (> 65,536 threshold)
    expect(dc.sent).toHaveLength(1);

    // Second frame (65,548 + 65,548 > 128 KiB SCTP window) must pause until bufferedamountlow fires
    let secondDone = false;
    const secondPromise = pacer.sendFrame(frame).then(() => {
      secondDone = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(secondDone).toBe(false);
    expect(pacer.getMetrics().state).toBe("backpressured");
    expect(pacer.getMetrics().backpressureWaits).toBe(1);

    dc.drainTo(0);
    await secondPromise;
    expect(secondDone).toBe(true);
    expect(dc.sent).toHaveLength(2);
    expect(pacer.getMetrics().state).toBe("open");

    // Rejects frames > 128 KiB SCTP window
    await expect(pacer.sendFrame(new Uint8Array(SCTP_WINDOW_BYTES + 1))).rejects.toThrow();
  });

  it("serializes concurrent 64 KiB sends without overshooting SCTP_WINDOW_BYTES and rejects cleanly on close", async () => {
    const dc = new MockDataChannel("swarm-ch-concurrent");
    let peakBuffered = 0;
    const origSend = dc.send.bind(dc);
    dc.send = (data) => {
      origSend(data);
      if (dc.bufferedAmount > peakBuffered) {
        peakBuffered = dc.bufferedAmount;
      }
    };

    const pacer = new SctpChannelPacer(dc);
    const frame = new Uint8Array(65_548); // 12B header + 64 KiB chunk

    // Fire 3 concurrent sends simultaneously on the same pacer
    const p1 = pacer.sendFrame(frame);
    const p2 = pacer.sendFrame(frame);
    const p3 = pacer.sendFrame(frame);

    await new Promise((r) => setTimeout(r, 15));
    expect(peakBuffered).toBeLessThanOrEqual(SCTP_WINDOW_BYTES);
    expect(dc.sent).toHaveLength(1);

    // Drain after first frame -> second frame sends, third stays queued
    dc.drainTo(0);
    await p1;
    await new Promise((r) => setTimeout(r, 15));
    expect(peakBuffered).toBeLessThanOrEqual(SCTP_WINDOW_BYTES);
    expect(dc.sent).toHaveLength(2);

    // Close channel while p3 is awaiting bufferedamountlow -> rejects promptly without hanging
    dc.close();
    await p2;
    await expect(p3).rejects.toThrow(/closed|not open/);
    expect(peakBuffered).toBeLessThanOrEqual(SCTP_WINDOW_BYTES);
  });

  it("rejects cleanly with zero unhandled rejections when channel closes during requestChunk sendFrame", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const dc = new MockDataChannel("swarm-ch-close-during-send");
      const pacer = new SctpChannelPacer(dc);
      // Fill buffer to lowThresholdBytes (65536) so next sendFrame awaits bufferedamountlow
      await pacer.sendFrame(new Uint8Array(65_536));

      const pendingRequests = new Map<
        number,
        { reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
      >();

      const requestPromise = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const responsePromise = new Promise<Uint8Array>((_resolve, reject) => {
          timer = setTimeout(() => {
            pendingRequests.delete(0);
            reject(new Error("timeout"));
          }, 5_000);
          pendingRequests.set(0, { reject, timer });
        });
        responsePromise.catch(() => {});
        try {
          await pacer.sendFrame(encodeFrame({ type: FrameType.CHUNK_REQUEST, chunkIndex: 0 }));
        } catch (err) {
          if (timer !== undefined) clearTimeout(timer);
          pendingRequests.delete(0);
          throw err;
        }
        return await responsePromise;
      })();

      await new Promise((r) => setTimeout(r, 15));
      // Simulate channel close triggering both pacer close rejection and pendingRequests rejection
      for (const [idx, req] of Array.from(pendingRequests.entries())) {
        clearTimeout(req.timer);
        pendingRequests.delete(idx);
        req.reject(new Error("peer disconnected: channel closed"));
      }
      dc.close();

      await expect(requestPromise).rejects.toThrow(/closed|not open|disconnected/);
      // Flush microtask & macrotask queue to confirm zero unhandledRejection events
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(pendingRequests.size).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stripes frames across multiple parallel data channels via MultiChannelPacer", async () => {
    const ch0 = new MockDataChannel("swarm-ch-0");
    const ch1 = new MockDataChannel("swarm-ch-1");
    const multi = new MultiChannelPacer();
    multi.addChannel(ch0);
    multi.addChannel(ch1);

    const frame = new Uint8Array(16_384);
    await multi.sendFrame(frame); // goes to ch0 (0 vs 0)
    await multi.sendFrame(frame); // goes to ch1 (16384 vs 0)

    expect(ch0.sent).toHaveLength(1);
    expect(ch1.sent).toHaveLength(1);
  });
});

describe("Swarm downloader: bad-peer rejection and degraded fallback", () => {
  it("rejects a corrupt chunk, bans the malicious peer, and completes via healthy peer", async () => {
    const { manifest, chunks } = await makeMultiChunkArtifact(4, 2048);
    const store = new MemoryChunkStore();
    const corruptEvents: Array<{ peerId: string; chunkIndex: number }> = [];

    let maliciousDisconnected = false;
    const maliciousPeer: PeerChunkSource = {
      peerId: "peer-malicious",
      isOpen: () => !maliciousDisconnected,
      hasChunk: (idx) => idx === 0, // Only advertises chunk 0 so it's picked rarest-first
      requestChunk: async (idx) => {
        const tampered = new Uint8Array(chunks[idx]!);
        tampered[0] = (tampered[0]! ^ 0x01) & 0xff;
        return tampered;
      },
      disconnect: () => {
        maliciousDisconnected = true;
      },
    };

    const healthyPeer: PeerChunkSource = {
      peerId: "peer-healthy",
      isOpen: () => true,
      hasChunk: () => true,
      requestChunk: async (idx) => new Uint8Array(chunks[idx]!),
      disconnect: () => {},
    };

    const peers = new Map<string, PeerChunkSource>([
      [maliciousPeer.peerId, maliciousPeer],
      [healthyPeer.peerId, healthyPeer],
    ]);

    // Give malicious peer exclusive chunk 0 first? No, both have chunk 0 so test deterministic pick
    // Make maliciousPeer have ALL chunks while healthyPeer has chunks 0..3; force chunk 0 to hit malicious first
    // by having maliciousPeer as the only peer for chunk 0 initially? Even cleaner:
    // Make maliciousPeer advertise chunk 1 only? Wait: rarest-first picks chunk with FEWEST peers!
    // If maliciousPeer has ONLY chunk 0 and healthyPeer has chunks 1,2,3 initially?
    // Then after malicious is banned, fallback or healthyPeer can serve chunk 0!
    // Better: make healthyPeer have [0,1,2,3] and maliciousPeer have [0] — wait, chunk 0 has 2 peers, chunks 1,2,3 have 1 peer.
    // Let's have maliciousPeer have [0] and healthyPeer have [0,1,2,3] — with pick index % len, chunk 0 % 2 === 0 picks maliciousPeer FIRST!
    const result = await downloadVerifiedArtifact({
      manifest,
      store,
      peers,
      onCorruptChunkRejected: (evt) => {
        corruptEvents.push({ peerId: evt.peerId, chunkIndex: evt.chunkIndex });
      },
    });

    expect(maliciousDisconnected).toBe(true);
    expect(result.bannedPeers).toContain("peer-malicious");
    expect(corruptEvents).toEqual([{ peerId: "peer-malicious", chunkIndex: 0 }]);
    expect(result.verifiedChunks).toBe(4);
    expect(result.fallbackChunksUsed).toBe(0);

    const assembled = await assembleVerifiedArtifact(manifest, store);
    expect(assembled.byteLength).toBe(manifest.totalSize);
    expect(await store.hasChunk(artifactStorageId(manifest), 0)).toBe(true);
  });

  it("falls back cleanly to verified HTTP/local fallback when no swarm peers are online", async () => {
    const { manifest, chunks } = await makeMultiChunkArtifact(3, 1024);
    const store = new MemoryChunkStore();
    const modes: string[] = [];

    const result = await downloadVerifiedArtifact({
      manifest,
      store,
      peers: new Map(),
      fallbackFetchChunk: async (idx) => new Uint8Array(chunks[idx]!),
      onFallbackModeChange: (m) => modes.push(m),
    });

    expect(result.verifiedChunks).toBe(3);
    expect(result.fallbackChunksUsed).toBe(3);
    expect(result.fallbackMode).toBe("local-only");
    expect(modes).toContain("local-only");

    const assembled = await assembleVerifiedArtifact(manifest, store);
    expect(assembled.byteLength).toBe(3 * 1024);
  });

  it("revalidates cached chunks on assembleVerifiedArtifact and fails closed on tampered cache", async () => {
    const { manifest, chunks } = await makeMultiChunkArtifact(2, 1024);
    const store = new MemoryChunkStore();
    await store.putVerifiedChunk(manifest, 0, chunks[0]!);
    await store.putVerifiedChunk(manifest, 1, chunks[1]!);

    // Simulate tampered storage returning corrupted bytes for chunk 1
    const tamperedStore = {
      ...store,
      backend: store.backend,
      putVerifiedChunk: store.putVerifiedChunk.bind(store),
      hasChunk: store.hasChunk.bind(store),
      deleteArtifact: store.deleteArtifact.bind(store),
      getStats: store.getStats.bind(store),
      checkQuota: store.checkQuota.bind(store),
      getChunk: async (artId: string, idx: number) => {
        const bytes = await store.getChunk(artId, idx);
        if (bytes && idx === 1) {
          bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
        }
        return bytes;
      },
    };

    await expect(
      assembleVerifiedArtifact(manifest, tamperedStore),
    ).rejects.toThrow(/failed SHA-256 revalidation/);
  });

  it("reports local-only mode and cache source when all chunks are already verified locally", async () => {
    const { manifest, chunks } = await makeMultiChunkArtifact(3, 1024);
    const store = new MemoryChunkStore();
    for (let i = 0; i < chunks.length; i += 1) {
      await store.putVerifiedChunk(manifest, i, chunks[i]!);
    }

    const sources: string[] = [];
    const result = await downloadVerifiedArtifact({
      manifest,
      store,
      peers: new Map(),
      onChunkVerified: (evt) => sources.push(evt.source),
    });

    expect(result.verifiedChunks).toBe(3);
    expect(result.bytesDownloaded).toBe(0);
    expect(result.fallbackChunksUsed).toBe(0);
    expect(result.fallbackMode).toBe("local-only");
    expect(sources).toEqual(["cache", "cache", "cache"]);
  });

  it("WebRtcSwarmClient.close() immediately unblocks waitForPeers()", async () => {
    const { manifest } = await makeMultiChunkArtifact(2, 1024);
    const store = new MemoryChunkStore();
    const client = new WebRtcSwarmClient({
      trackerUrl: "ws://127.0.0.1:1",
      roomId: "model:close-unblock",
      manifest,
      store,
      roles: ["client-only"],
    });

    const startedAt = Date.now();
    const waitPromise = client.waitForPeers(1, 8_000);
    setTimeout(() => {
      client.close();
    }, 25);

    const peers = await waitPromise;
    const elapsedMs = Date.now() - startedAt;
    expect(peers).toEqual([]);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
