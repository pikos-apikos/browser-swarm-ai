import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createTrackerServer,
  type ServerMessage,
  type TrackerServer,
} from "../src/index.js";

interface TestClient {
  ws: WebSocket;
  peerId: string;
  nextMessage(): Promise<ServerMessage>;
  close(): Promise<void>;
}

async function connectClient(url: string): Promise<TestClient> {
  const ws = new WebSocket(url);
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8")) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(msg);
    } else {
      queue.push(msg);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });

  function nextMessage(): Promise<ServerMessage> {
    const queued = queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for tracker message")),
        3_000,
      );
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  const welcome = await nextMessage();
  if (welcome.type !== "welcome") {
    throw new Error(`expected welcome, got ${welcome.type}`);
  }

  return {
    ws,
    peerId: welcome.peerId,
    nextMessage,
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) {
        return;
      }
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

describe("WebSocket signaling tracker server", () => {
  const servers: TrackerServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
  });

  it("handles announce, peer discovery, SDP/ICE relay, and disconnect pruning", async () => {
    const server = createTrackerServer();
    servers.push(server);
    const { url } = await server.start();

    const a = await connectClient(url);
    const b = await connectClient(url);

    a.ws.send(
      JSON.stringify({
        type: "announce",
        roomId: "model:demo-v1",
        roles: ["chunk-seeder"],
        hasChunks: [0, 1, 2],
      }),
    );
    const aPeers = await a.nextMessage();
    expect(aPeers).toEqual({
      type: "peers",
      roomId: "model:demo-v1",
      peers: [],
    });

    b.ws.send(
      JSON.stringify({
        type: "announce",
        roomId: "model:demo-v1",
        roles: ["client-only"],
        hasChunks: [],
      }),
    );
    const bPeers = await b.nextMessage();
    expect(bPeers).toEqual({
      type: "peers",
      roomId: "model:demo-v1",
      peers: [
        {
          peerId: a.peerId,
          roles: ["chunk-seeder"],
          hasChunks: [0, 1, 2],
        },
      ],
    });

    const aJoined = await a.nextMessage();
    expect(aJoined).toEqual({
      type: "peer-joined",
      roomId: "model:demo-v1",
      peer: {
        peerId: b.peerId,
        roles: ["client-only"],
        hasChunks: [],
      },
    });

    // Relay SDP offer from B -> A
    b.ws.send(
      JSON.stringify({
        type: "signal",
        roomId: "model:demo-v1",
        toPeerId: a.peerId,
        payload: { kind: "offer", sdp: "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\n" },
      }),
    );
    const offerAtA = await a.nextMessage();
    expect(offerAtA).toEqual({
      type: "signal",
      roomId: "model:demo-v1",
      fromPeerId: b.peerId,
      payload: { kind: "offer", sdp: "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\n" },
    });

    // Relay ICE candidate from A -> B
    a.ws.send(
      JSON.stringify({
        type: "signal",
        roomId: "model:demo-v1",
        toPeerId: b.peerId,
        payload: {
          kind: "ice",
          candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 9999 typ host", sdpMid: "0", sdpMLineIndex: 0 },
        },
      }),
    );
    const iceAtB = await b.nextMessage();
    expect(iceAtB.type).toBe("signal");

    // Disconnect pruning
    await b.close();
    const leftAtA = await a.nextMessage();
    expect(leftAtA).toEqual({
      type: "peer-left",
      roomId: "model:demo-v1",
      peerId: b.peerId,
    });

    await a.close();
  });

  it("rejects malformed JSON and prototype-polluting payloads", async () => {
    const server = createTrackerServer();
    servers.push(server);
    const { url } = await server.start();
    const client = await connectClient(url);

    client.ws.send("{not valid json");
    const err1 = await client.nextMessage();
    expect(err1.type).toBe("error");
    if (err1.type === "error") {
      expect(err1.code).toBe("INVALID_JSON");
    }

    client.ws.send('{"type":"announce","roomId":"model:test","__proto__":{"polluted":true}}');
    const err2 = await client.nextMessage();
    expect(err2.type).toBe("error");
    if (err2.type === "error") {
      expect(err2.code).toBe("PROTOTYPE_POLLUTION");
    }

    await client.close();
  });

  it("rejects oversized payloads (> 64 KiB)", async () => {
    const server = createTrackerServer({ maxFrameBytes: 4096 });
    servers.push(server);
    const { url } = await server.start();
    const client = await connectClient(url);

    const closed = new Promise<number>((resolve) => {
      client.ws.once("close", (code) => resolve(code));
    });

    client.ws.send(
      JSON.stringify({
        type: "signal",
        roomId: "model:test",
        toPeerId: "peer-other",
        payload: { kind: "offer", sdp: "x".repeat(5000) },
      }),
    );

    const closeCode = await closed;
    expect(closeCode).toBe(1009);
  });

  it("enforces per-connection rate limiting and room capacity", async () => {
    const server = createTrackerServer({
      rateLimitWindowMs: 5_000,
      rateLimitMaxMessages: 2,
      maxPeersPerRoom: 1,
    });
    servers.push(server);
    const { url } = await server.start();

    const a = await connectClient(url);
    a.ws.send(JSON.stringify({ type: "announce", roomId: "model:cap" }));
    expect((await a.nextMessage()).type).toBe("peers");

    // Second peer hits room capacity
    const b = await connectClient(url);
    b.ws.send(JSON.stringify({ type: "announce", roomId: "model:cap" }));
    const roomFull = await b.nextMessage();
    expect(roomFull.type).toBe("error");
    if (roomFull.type === "error") {
      expect(roomFull.code).toBe("ROOM_FULL");
    }

    // Peer A exceeds rate limit (message #2 ok, #3 rate-limited)
    a.ws.send(JSON.stringify({ type: "leave", roomId: "model:cap" }));
    a.ws.send(JSON.stringify({ type: "announce", roomId: "model:cap" }));
    const rateLimited = await a.nextMessage();
    expect(rateLimited.type).toBe("error");
    if (rateLimited.type === "error") {
      expect(rateLimited.code).toBe("RATE_LIMITED");
    }

    await a.close();
    await b.close();
  });

  it("rate-limits binary frame floods before rejecting unsupported binary frames", async () => {
    const server = createTrackerServer({
      rateLimitWindowMs: 5_000,
      rateLimitMaxMessages: 2,
    });
    servers.push(server);
    const { url } = await server.start();
    const client = await connectClient(url);

    client.ws.send(Buffer.from([0x01, 0x02]));
    const r1 = await client.nextMessage();
    expect(r1).toMatchObject({ type: "error", code: "INVALID_MESSAGE" });

    client.ws.send(Buffer.from([0x03, 0x04]));
    const r2 = await client.nextMessage();
    expect(r2).toMatchObject({ type: "error", code: "INVALID_MESSAGE" });

    // Third binary frame hits rate limit instead of bypassing it
    client.ws.send(Buffer.from([0x05, 0x06]));
    const r3 = await client.nextMessage();
    expect(r3).toMatchObject({ type: "error", code: "RATE_LIMITED" });

    await client.close();
  });
});
