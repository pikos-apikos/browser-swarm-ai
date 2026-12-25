import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  DEFAULT_DIRECTORY_HEARTBEAT_TTL_MS,
  MAX_CHUNK_SIZE_BYTES,
  type BucketedCapabilities,
  type PeerRole,
} from "@browser-swarm-ai/protocol";
import {
  parseClientMessage,
  type DirectoryEntrySummary,
  type DirectoryExecutionMode,
  type PeerSummary,
  type ServerMessage,
  type TrackerErrorCode,
} from "./messages.js";

export interface TrackerServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly maxFrameBytes?: number;
  readonly maxPeersPerRoom?: number;
  readonly maxGlobalPeers?: number;
  readonly maxRoomsPerPeer?: number;
  readonly rateLimitWindowMs?: number;
  readonly rateLimitMaxMessages?: number;
  readonly heartbeatIntervalMs?: number;
  readonly directoryTtlMs?: number;
  readonly directorySweepIntervalMs?: number;
}

export interface TrackerStats {
  readonly connectedPeers: number;
  readonly activeRooms: number;
  readonly directoryEntries: number;
}

export interface TrackerServer {
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  getStats(): TrackerStats;
}

interface StoredDirectoryEntry {
  readonly peerId: string;
  readonly roomId: string;
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly roles: readonly PeerRole[];
  readonly modes: readonly DirectoryExecutionMode[];
  readonly capabilities: BucketedCapabilities;
  lastHeartbeatAt: number;
}

interface PeerConnection {
  readonly peerId: string;
  readonly socket: WebSocket;
  readonly rooms: Set<string>;
  rolesByRoom: Map<string, readonly PeerRole[]>;
  chunksByRoom: Map<string, readonly number[]>;
  messageTimestamps: number[];
  isAlive: boolean;
}

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) {
    return data.byteLength;
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const buf of data) {
      total += buf.byteLength;
    }
    return total;
  }
  return data.byteLength;
}

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function sendJson(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

function sendError(
  socket: WebSocket,
  code: TrackerErrorCode,
  message: string,
): void {
  sendJson(socket, { type: "error", code, message });
}

/**
 * Creates a minimal, hardened WebSocket signaling, swarm discovery, and Mode A
 * remote inference directory server. Never logs prompts or sensitive payloads;
 * enforces strict frame bounds, per-connection rate limiting, room/global caps,
 * heartbeat TTL expiry, and dead-socket pruning.
 */
export function createTrackerServer(
  options: TrackerServerOptions = {},
): TrackerServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const maxFrameBytes = Math.min(
    Math.max(1024, options.maxFrameBytes ?? MAX_CHUNK_SIZE_BYTES),
    MAX_CHUNK_SIZE_BYTES,
  );
  const maxPeersPerRoom = Math.max(1, options.maxPeersPerRoom ?? 64);
  const maxGlobalPeers = Math.max(1, options.maxGlobalPeers ?? 512);
  const maxRoomsPerPeer = Math.max(1, options.maxRoomsPerPeer ?? 8);
  const rateLimitWindowMs = Math.max(100, options.rateLimitWindowMs ?? 1_000);
  const rateLimitMaxMessages = Math.max(1, options.rateLimitMaxMessages ?? 40);
  const heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? 15_000);
  const directoryTtlMs = Math.max(
    50,
    options.directoryTtlMs ?? DEFAULT_DIRECTORY_HEARTBEAT_TTL_MS,
  );
  const directorySweepIntervalMs = Math.max(
    50,
    options.directorySweepIntervalMs ?? Math.min(5_000, directoryTtlMs),
  );

  let wss: WebSocketServer | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let directorySweepTimer: ReturnType<typeof setInterval> | null = null;

  const peers = new Map<string, PeerConnection>();
  const rooms = new Map<string, Set<string>>();
  // peerId -> (modelId -> StoredDirectoryEntry)
  const directoryByPeer = new Map<string, Map<string, StoredDirectoryEntry>>();

  function buildPeerSummary(conn: PeerConnection, roomId: string): PeerSummary {
    return {
      peerId: conn.peerId,
      roles: conn.rolesByRoom.get(roomId) ?? ["client-only"],
      hasChunks: conn.chunksByRoom.get(roomId) ?? [],
    };
  }

  function pruneExpiredDirectoryEntries(now: number): void {
    for (const [peerId, modelsMap] of Array.from(directoryByPeer.entries())) {
      for (const [modelId, entry] of Array.from(modelsMap.entries())) {
        if (now - entry.lastHeartbeatAt > directoryTtlMs) {
          modelsMap.delete(modelId);
        }
      }
      if (modelsMap.size === 0) {
        directoryByPeer.delete(peerId);
      }
    }
  }

  function countDirectoryEntries(now: number): number {
    pruneExpiredDirectoryEntries(now);
    let count = 0;
    for (const modelsMap of directoryByPeer.values()) {
      count += modelsMap.size;
    }
    return count;
  }

  function removePeerFromRoom(conn: PeerConnection, roomId: string): void {
    const memberIds = rooms.get(roomId);
    if (!memberIds || !memberIds.has(conn.peerId)) {
      return;
    }
    memberIds.delete(conn.peerId);
    conn.rooms.delete(roomId);
    conn.rolesByRoom.delete(roomId);
    conn.chunksByRoom.delete(roomId);

    const modelsMap = directoryByPeer.get(conn.peerId);
    if (modelsMap) {
      for (const [modelId, entry] of Array.from(modelsMap.entries())) {
        if (entry.roomId === roomId) {
          modelsMap.delete(modelId);
        }
      }
      if (modelsMap.size === 0) {
        directoryByPeer.delete(conn.peerId);
      }
    }

    for (const otherId of memberIds) {
      const other = peers.get(otherId);
      if (other) {
        sendJson(other.socket, {
          type: "peer-left",
          roomId,
          peerId: conn.peerId,
        });
      }
    }

    if (memberIds.size === 0) {
      rooms.delete(roomId);
    }
  }

  function cleanupPeer(conn: PeerConnection): void {
    for (const roomId of Array.from(conn.rooms)) {
      removePeerFromRoom(conn, roomId);
    }
    directoryByPeer.delete(conn.peerId);
    peers.delete(conn.peerId);
  }

  function checkRateLimit(conn: PeerConnection, now: number): boolean {
    const cutoff = now - rateLimitWindowMs;
    while (
      conn.messageTimestamps.length > 0 &&
      conn.messageTimestamps[0]! < cutoff
    ) {
      conn.messageTimestamps.shift();
    }
    if (conn.messageTimestamps.length >= rateLimitMaxMessages) {
      return false;
    }
    conn.messageTimestamps.push(now);
    return true;
  }

  function handleMessage(conn: PeerConnection, data: RawData): void {
    if (rawDataByteLength(data) > maxFrameBytes) {
      sendError(
        conn.socket,
        "PAYLOAD_TOO_LARGE",
        `frame exceeds ${maxFrameBytes} byte limit`,
      );
      conn.socket.close(1009, "payload too large");
      return;
    }

    const parsed = parseClientMessage(rawDataToUtf8(data));
    if (!parsed.ok) {
      sendError(conn.socket, parsed.code, parsed.message);
      return;
    }

    const msg = parsed.message;
    if (msg.type === "announce") {
      let memberIds = rooms.get(msg.roomId);
      const alreadyInRoom = memberIds?.has(conn.peerId) ?? false;

      if (!alreadyInRoom) {
        if (conn.rooms.size >= maxRoomsPerPeer) {
          sendError(conn.socket, "ROOM_FULL", "peer room membership limit reached");
          return;
        }
        if (memberIds && memberIds.size >= maxPeersPerRoom) {
          sendError(conn.socket, "ROOM_FULL", "room peer limit reached");
          return;
        }
        if (!memberIds) {
          memberIds = new Set<string>();
          rooms.set(msg.roomId, memberIds);
        }
        memberIds.add(conn.peerId);
        conn.rooms.add(msg.roomId);
      }

      conn.rolesByRoom.set(msg.roomId, msg.roles);
      conn.chunksByRoom.set(msg.roomId, msg.hasChunks);

      const otherPeers: PeerSummary[] = [];
      for (const otherId of memberIds!) {
        if (otherId === conn.peerId) {
          continue;
        }
        const other = peers.get(otherId);
        if (other) {
          otherPeers.push(buildPeerSummary(other, msg.roomId));
        }
      }

      sendJson(conn.socket, {
        type: "peers",
        roomId: msg.roomId,
        peers: otherPeers,
      });

      const selfSummary = buildPeerSummary(conn, msg.roomId);
      for (const otherId of memberIds!) {
        if (otherId === conn.peerId) {
          continue;
        }
        const other = peers.get(otherId);
        if (other) {
          sendJson(other.socket, {
            type: "peer-joined",
            roomId: msg.roomId,
            peer: selfSummary,
          });
        }
      }
      return;
    }

    if (msg.type === "signal") {
      const memberIds = rooms.get(msg.roomId);
      if (!memberIds || !memberIds.has(conn.peerId)) {
        sendError(conn.socket, "NOT_IN_ROOM", "peer must announce in room before signaling");
        return;
      }
      if (!memberIds.has(msg.toPeerId) || msg.toPeerId === conn.peerId) {
        sendError(conn.socket, "PEER_NOT_FOUND", "target peer is not in room");
        return;
      }
      const target = peers.get(msg.toPeerId);
      if (!target) {
        sendError(conn.socket, "PEER_NOT_FOUND", "target peer disconnected");
        return;
      }
      sendJson(target.socket, {
        type: "signal",
        roomId: msg.roomId,
        fromPeerId: conn.peerId,
        payload: msg.payload,
      });
      return;
    }

    if (msg.type === "leave") {
      removePeerFromRoom(conn, msg.roomId);
      return;
    }

    if (msg.type === "directory_publish") {
      const memberIds = rooms.get(msg.roomId);
      if (!memberIds || !memberIds.has(conn.peerId)) {
        sendError(
          conn.socket,
          "NOT_IN_ROOM",
          "peer must announce in room before publishing to directory",
        );
        return;
      }
      const now = Date.now();
      const modelsMap = new Map<string, StoredDirectoryEntry>();
      for (const model of msg.models) {
        modelsMap.set(model.modelId, {
          peerId: conn.peerId,
          roomId: msg.roomId,
          modelId: model.modelId,
          version: model.version,
          modelDigest: model.modelDigest,
          roles: msg.roles,
          modes: model.modes,
          capabilities: msg.capabilities,
          lastHeartbeatAt: now,
        });
      }
      directoryByPeer.set(conn.peerId, modelsMap);
      return;
    }

    if (msg.type === "directory_heartbeat") {
      const now = Date.now();
      const modelsMap = directoryByPeer.get(conn.peerId);
      if (modelsMap) {
        for (const entry of modelsMap.values()) {
          entry.lastHeartbeatAt = now;
        }
      }
      return;
    }

    if (msg.type === "directory_withdraw") {
      if (msg.modelId === undefined) {
        directoryByPeer.delete(conn.peerId);
      } else {
        const modelsMap = directoryByPeer.get(conn.peerId);
        if (modelsMap) {
          modelsMap.delete(msg.modelId);
          if (modelsMap.size === 0) {
            directoryByPeer.delete(conn.peerId);
          }
        }
      }
      return;
    }

    if (msg.type === "directory_query") {
      const MAX_DIRECTORY_QUERY_RESULTS = 100;
      const now = Date.now();
      pruneExpiredDirectoryEntries(now);

      const entries: DirectoryEntrySummary[] = [];
      outer: for (const modelsMap of directoryByPeer.values()) {
        for (const entry of modelsMap.values()) {
          if (msg.modelId !== undefined && entry.modelId !== msg.modelId) {
            continue;
          }
          if (msg.role !== undefined && !entry.roles.includes(msg.role)) {
            continue;
          }
          if (msg.mode !== undefined && !entry.modes.includes(msg.mode)) {
            continue;
          }
          entries.push({
            peerId: entry.peerId,
            roomId: entry.roomId,
            modelId: entry.modelId,
            version: entry.version,
            modelDigest: entry.modelDigest,
            roles: entry.roles,
            modes: entry.modes,
            capabilities: entry.capabilities,
            lastHeartbeatAt: entry.lastHeartbeatAt,
          });
          if (entries.length >= MAX_DIRECTORY_QUERY_RESULTS) {
            break outer;
          }
        }
      }

      sendJson(conn.socket, {
        type: "directory_list",
        entries,
      });
    }
  }

  return {
    async start() {
      if (wss) {
        throw new Error("tracker server is already running");
      }

      return new Promise((resolve, reject) => {
        const server = new WebSocketServer({
          host,
          port,
          maxPayload: maxFrameBytes,
        });

        server.once("error", (err) => {
          reject(err);
        });

        server.once("listening", () => {
          wss = server;
          const addr = server.address() as AddressInfo;

          heartbeatTimer = setInterval(() => {
            for (const conn of peers.values()) {
              if (!conn.isAlive) {
                conn.socket.terminate();
                continue;
              }
              conn.isAlive = false;
              conn.socket.ping();
            }
          }, heartbeatIntervalMs);
          heartbeatTimer.unref();

          directorySweepTimer = setInterval(() => {
            pruneExpiredDirectoryEntries(Date.now());
          }, directorySweepIntervalMs);
          directorySweepTimer.unref();

          resolve({
            host: addr.address,
            port: addr.port,
            url: `ws://${addr.address}:${addr.port}`,
          });
        });

        server.on("connection", (socket) => {
          if (peers.size >= maxGlobalPeers) {
            sendError(socket, "SERVER_FULL", "tracker peer capacity reached");
            socket.close(1013, "server full");
            return;
          }

          const peerId = `peer-${randomBytes(12).toString("hex")}`;
          const conn: PeerConnection = {
            peerId,
            socket,
            rooms: new Set(),
            rolesByRoom: new Map(),
            chunksByRoom: new Map(),
            messageTimestamps: [],
            isAlive: true,
          };
          peers.set(peerId, conn);

          sendJson(socket, { type: "welcome", peerId });

          socket.on("pong", () => {
            conn.isAlive = true;
          });

          socket.on("message", (data, isBinary) => {
            if (!checkRateLimit(conn, Date.now())) {
              sendError(conn.socket, "RATE_LIMITED", "message rate limit exceeded");
              return;
            }
            if (isBinary) {
              sendError(
                conn.socket,
                "INVALID_MESSAGE",
                "binary signaling frames are not supported",
              );
              return;
            }
            handleMessage(conn, data);
          });

          socket.on("close", () => {
            cleanupPeer(conn);
          });

          socket.on("error", () => {
            cleanupPeer(conn);
          });
        });
      });
    },

    async stop() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (directorySweepTimer) {
        clearInterval(directorySweepTimer);
        directorySweepTimer = null;
      }
      if (!wss) {
        return;
      }
      const server = wss;
      wss = null;
      for (const conn of peers.values()) {
        conn.socket.terminate();
      }
      peers.clear();
      rooms.clear();
      directoryByPeer.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },

    getStats(): TrackerStats {
      return {
        connectedPeers: peers.size,
        activeRooms: rooms.size,
        directoryEntries: countDirectoryEntries(Date.now()),
      };
    },
  };
}
