import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { detectBucketedCapabilities } from "@browser-swarm-ai/protocol";
import {
  createTrackerServer,
  parseClientMessage,
  type ServerMessage,
  type TrackerServer,
} from "../src/index.js";

function createTestClient(url: string): Promise<{
  ws: WebSocket;
  peerId: string;
  nextMessage: () => Promise<ServerMessage>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: ServerMessage[] = [];
    const waiters: Array<(msg: ServerMessage) => void> = [];

    const nextMessage = () =>
      new Promise<ServerMessage>((res) => {
        const queued = queue.shift();
        if (queued) {
          res(queued);
          return;
        }
        waiters.push(res);
      });

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8")) as ServerMessage;
      const waiter = waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once("error", reject);
    ws.once("open", async () => {
      const welcome = await nextMessage();
      if (welcome.type !== "welcome") {
        reject(new Error("expected welcome message"));
        return;
      }
      resolve({ ws, peerId: welcome.peerId, nextMessage });
    });
  });
}

describe("@browser-swarm-ai/tracker Mode A directory & TTL expiry", () => {
  let server: TrackerServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
  });

  it("publishes bucketed capabilities and models, serves filtered directory_query, and expires stale entries after TTL", async () => {
    server = createTrackerServer({
      host: "127.0.0.1",
      port: 0,
      directoryTtlMs: 120,
      directorySweepIntervalMs: 50,
    });
    const { url } = await server.start();

    const worker = await createTestClient(url);
    const client = await createTestClient(url);

    const caps = detectBucketedCapabilities({
      hasWebGpu: true,
      hasWasm: true,
      deviceMemoryGb: 16,
      maxStorageBufferBindingSizeBytes: 2 * 1024 * 1024 * 1024,
      storageQuotaBytes: 4 * 1024 * 1024 * 1024,
      acceptSeeding: true,
      acceptInference: true,
    });

    worker.ws.send(
      JSON.stringify({
        type: "announce",
        roomId: "model:dir-test",
        roles: ["chunk-seeder", "full-worker"],
        hasChunks: [0],
      }),
    );
    await worker.nextMessage(); // peers

    worker.ws.send(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:dir-test",
        roles: ["chunk-seeder", "full-worker"],
        capabilities: caps,
        models: [
          {
            modelId: "model:dir-test",
            version: "1.0.0",
            modelDigest: "a".repeat(64),
            modes: ["mode-a", "mode-d", "mode-e"],
          },
        ],
      }),
    );

    // Wait briefly for server to process publish
    await new Promise((r) => setTimeout(r, 20));

    client.ws.send(
      JSON.stringify({
        type: "directory_query",
        modelId: "model:dir-test",
        role: "full-worker",
        mode: "mode-a",
      }),
    );
    const list1 = await client.nextMessage();
    expect(list1.type).toBe("directory_list");
    if (list1.type === "directory_list") {
      expect(list1.entries).toHaveLength(1);
      expect(list1.entries[0]?.peerId).toBe(worker.peerId);
      expect(list1.entries[0]?.capabilities.memoryTier).toBe("8gb-plus");
    }

    // Heartbeat keeps entry alive past half TTL
    await new Promise((r) => setTimeout(r, 70));
    worker.ws.send(JSON.stringify({ type: "directory_heartbeat" }));
    await new Promise((r) => setTimeout(r, 70));

    client.ws.send(JSON.stringify({ type: "directory_query" }));
    const list2 = await client.nextMessage();
    expect(list2.type).toBe("directory_list");
    if (list2.type === "directory_list") {
      expect(list2.entries).toHaveLength(1);
    }

    // Wait past TTL without heartbeat -> entry must be evicted
    await new Promise((r) => setTimeout(r, 160));
    client.ws.send(JSON.stringify({ type: "directory_query" }));
    const list3 = await client.nextMessage();
    expect(list3.type).toBe("directory_list");
    if (list3.type === "directory_list") {
      expect(list3.entries).toHaveLength(0);
    }

    worker.ws.close();
    client.ws.close();
  });

  it("evicts directory entries immediately on peer disconnect and on directory_withdraw", async () => {
    server = createTrackerServer({ host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    const worker = await createTestClient(url);
    const client = await createTestClient(url);
    const caps = detectBucketedCapabilities({
      hasWasm: true,
      deviceMemoryGb: 8,
      acceptInference: true,
    });

    worker.ws.send(
      JSON.stringify({
        type: "announce",
        roomId: "model:withdraw-test",
        roles: ["full-worker"],
        hasChunks: [],
      }),
    );
    await worker.nextMessage(); // peers

    worker.ws.send(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:withdraw-test",
        roles: ["full-worker"],
        capabilities: caps,
        models: [
          {
            modelId: "model:withdraw-test",
            version: "1.0.0",
            modelDigest: "b".repeat(64),
            modes: ["mode-a", "mode-e"],
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStats().directoryEntries).toBe(1);

    worker.ws.send(
      JSON.stringify({
        type: "directory_withdraw",
        modelId: "model:withdraw-test",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStats().directoryEntries).toBe(0);

    // Re-publish then leave room -> directory entries for that room must be evicted immediately
    worker.ws.send(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:withdraw-test",
        roles: ["full-worker"],
        capabilities: caps,
        models: [
          {
            modelId: "model:withdraw-test",
            version: "1.0.0",
            modelDigest: "b".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStats().directoryEntries).toBe(1);

    worker.ws.send(
      JSON.stringify({
        type: "leave",
        roomId: "model:withdraw-test",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStats().directoryEntries).toBe(0);

    // Re-publish then disconnect
    worker.ws.send(
      JSON.stringify({
        type: "announce",
        roomId: "model:withdraw-test",
        roles: ["full-worker"],
        hasChunks: [],
      }),
    );
    await worker.nextMessage(); // peers

    worker.ws.send(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:withdraw-test",
        roles: ["full-worker"],
        capabilities: caps,
        models: [
          {
            modelId: "model:withdraw-test",
            version: "1.0.0",
            modelDigest: "b".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.getStats().directoryEntries).toBe(1);

    worker.ws.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(server.getStats().directoryEntries).toBe(0);

    client.ws.close();
  });

  it("rejects directory_publish before room announce with NOT_IN_ROOM", async () => {
    server = createTrackerServer({ host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    const peer = await createTestClient(url);
    const caps = detectBucketedCapabilities({
      hasWasm: true,
      deviceMemoryGb: 8,
      acceptInference: true,
    });

    peer.ws.send(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:unjoined-room",
        roles: ["full-worker"],
        capabilities: caps,
        models: [
          {
            modelId: "model:unjoined-room",
            version: "1.0.0",
            modelDigest: "d".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );

    const errMsg = await peer.nextMessage();
    expect(errMsg.type).toBe("error");
    if (errMsg.type === "error") {
      expect(errMsg.code).toBe("NOT_IN_ROOM");
    }
    expect(server.getStats().directoryEntries).toBe(0);
    peer.ws.close();
  });

  it("fails closed on role-mode mismatch, policy/storage mismatch, raw fingerprint keys, and prototype pollution in directory_publish", () => {
    const caps = detectBucketedCapabilities({ acceptInference: false });

    const roleMismatch = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["client-only"],
        capabilities: caps,
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    expect(roleMismatch.ok).toBe(false);

    const policyMismatch = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["full-worker"],
        capabilities: caps, // acceptInference is false
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    expect(policyMismatch.ok).toBe(false);

    const storageMismatch = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["chunk-seeder"],
        capabilities: detectBucketedCapabilities({
          acceptSeeding: true,
          storageQuotaBytes: 100 * 1024 * 1024, // lt-512mb
        }),
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-d"],
          },
        ],
      }),
    );
    expect(storageMismatch.ok).toBe(false);

    const lowRamFullWorker = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["full-worker"],
        capabilities: detectBucketedCapabilities({
          hasWasm: true,
          deviceMemoryGb: 1, // lt-2gb
          acceptInference: true,
        }),
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    expect(lowRamFullWorker.ok).toBe(false);

    const noComputeFullWorker = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["full-worker"],
        capabilities: detectBucketedCapabilities({
          hasWasm: false,
          hasWebGpu: false,
          deviceMemoryGb: 8,
          acceptInference: true,
        }),
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    expect(noComputeFullWorker.ok).toBe(false);

    const fingerprintLeak = parseClientMessage(
      JSON.stringify({
        type: "directory_publish",
        roomId: "model:bad",
        roles: ["full-worker"],
        capabilities: { ...caps, gpuVendor: "NVIDIA" },
        models: [
          {
            modelId: "model:bad",
            version: "1.0.0",
            modelDigest: "c".repeat(64),
            modes: ["mode-a"],
          },
        ],
      }),
    );
    expect(fingerprintLeak.ok).toBe(false);

    const protoPolluted = parseClientMessage(
      `{"type":"directory_query","__proto__":{"polluted":true}}`,
    );
    expect(protoPolluted.ok).toBe(false);
    if (!protoPolluted.ok) {
      expect(protoPolluted.code).toBe("PROTOTYPE_POLLUTION");
    }
  });
});
