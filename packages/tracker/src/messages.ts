import {
  isSafeIdentifier,
  type PeerRole,
} from "@browser-swarm-ai/protocol";

export type TrackerErrorCode =
  | "INVALID_JSON"
  | "INVALID_MESSAGE"
  | "PROTOTYPE_POLLUTION"
  | "PAYLOAD_TOO_LARGE"
  | "RATE_LIMITED"
  | "ROOM_FULL"
  | "SERVER_FULL"
  | "NOT_IN_ROOM"
  | "PEER_NOT_FOUND";

export type SignalPayload =
  | {
      readonly kind: "offer" | "answer";
      readonly sdp: string;
    }
  | {
      readonly kind: "ice";
      readonly candidate: {
        readonly candidate: string;
        readonly sdpMid?: string | null;
        readonly sdpMLineIndex?: number | null;
      };
    };

export interface PeerSummary {
  readonly peerId: string;
  readonly roles: readonly PeerRole[];
  readonly hasChunks: readonly number[];
}

export type ClientMessage =
  | {
      readonly type: "announce";
      readonly roomId: string;
      readonly roles: readonly PeerRole[];
      readonly hasChunks: readonly number[];
    }
  | {
      readonly type: "signal";
      readonly roomId: string;
      readonly toPeerId: string;
      readonly payload: SignalPayload;
    }
  | {
      readonly type: "leave";
      readonly roomId: string;
    };

export type ServerMessage =
  | {
      readonly type: "welcome";
      readonly peerId: string;
    }
  | {
      readonly type: "peers";
      readonly roomId: string;
      readonly peers: readonly PeerSummary[];
    }
  | {
      readonly type: "peer-joined";
      readonly roomId: string;
      readonly peer: PeerSummary;
    }
  | {
      readonly type: "peer-left";
      readonly roomId: string;
      readonly peerId: string;
    }
  | {
      readonly type: "signal";
      readonly roomId: string;
      readonly fromPeerId: string;
      readonly payload: SignalPayload;
    }
  | {
      readonly type: "error";
      readonly code: TrackerErrorCode;
      readonly message: string;
    };

export type ParseClientMessageResult =
  | { readonly ok: true; readonly message: ClientMessage }
  | {
      readonly ok: false;
      readonly code: TrackerErrorCode;
      readonly message: string;
    };

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const VALID_ROLES = new Set<PeerRole>([
  "client-only",
  "chunk-seeder",
  "attention-host",
  "expert-host",
  "full-worker",
  "adaptation-worker",
  "coordinator",
  "bridge-peer",
]);

const MAX_SDP_LENGTH = 32_768;
const MAX_ICE_CANDIDATE_LENGTH = 2_048;
const MAX_CHUNKS_ANNOUNCED = 4_096;

function isPlainRecord(
  value: unknown,
): { ok: true; record: Record<string, unknown> } | { ok: false; code: TrackerErrorCode; message: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "message must be a plain JSON object",
    };
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "message must not have a custom prototype",
    };
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return {
        ok: false,
        code: "PROTOTYPE_POLLUTION",
        message: `forbidden key "${key}" rejected`,
      };
    }
  }
  return { ok: true, record: value as Record<string, unknown> };
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; code: TrackerErrorCode; message: string } {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: `unsupported field "${key}"`,
      };
    }
  }
  return { ok: true };
}

const ANNOUNCE_KEYS = new Set(["type", "roomId", "roles", "hasChunks"]);
const SIGNAL_KEYS = new Set(["type", "roomId", "toPeerId", "payload"]);
const LEAVE_KEYS = new Set(["type", "roomId"]);
const SDP_PAYLOAD_KEYS = new Set(["kind", "sdp"]);
const ICE_PAYLOAD_KEYS = new Set(["kind", "candidate"]);
const ICE_CANDIDATE_KEYS = new Set(["candidate", "sdpMid", "sdpMLineIndex"]);

function parseSignalPayload(
  raw: unknown,
): { ok: true; payload: SignalPayload } | { ok: false; code: TrackerErrorCode; message: string } {
  const checked = isPlainRecord(raw);
  if (!checked.ok) {
    return checked;
  }
  const rec = checked.record;
  const kind = rec["kind"];
  if (kind === "offer" || kind === "answer") {
    const keysOk = assertAllowedKeys(rec, SDP_PAYLOAD_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const sdp = rec["sdp"];
    if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_LENGTH) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid SDP payload",
      };
    }
    return { ok: true, payload: { kind, sdp } };
  }

  if (kind === "ice") {
    const keysOk = assertAllowedKeys(rec, ICE_PAYLOAD_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const candChecked = isPlainRecord(rec["candidate"]);
    if (!candChecked.ok) {
      return candChecked;
    }
    const candKeysOk = assertAllowedKeys(candChecked.record, ICE_CANDIDATE_KEYS);
    if (!candKeysOk.ok) {
      return candKeysOk;
    }
    const candidate = candChecked.record["candidate"];
    if (
      typeof candidate !== "string" ||
      candidate.length > MAX_ICE_CANDIDATE_LENGTH
    ) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid ICE candidate string",
      };
    }
    const sdpMid = candChecked.record["sdpMid"];
    if (sdpMid !== undefined && sdpMid !== null && (typeof sdpMid !== "string" || sdpMid.length > 64)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid ICE sdpMid",
      };
    }
    const sdpMLineIndex = candChecked.record["sdpMLineIndex"];
    if (
      sdpMLineIndex !== undefined &&
      sdpMLineIndex !== null &&
      (typeof sdpMLineIndex !== "number" ||
        !Number.isSafeInteger(sdpMLineIndex) ||
        sdpMLineIndex < 0 ||
        sdpMLineIndex > 1024)
    ) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid ICE sdpMLineIndex",
      };
    }

    return {
      ok: true,
      payload: {
        kind: "ice",
        candidate: {
          candidate,
          ...(sdpMid !== undefined ? { sdpMid } : {}),
          ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
        },
      },
    };
  }

  return {
    ok: false,
    code: "INVALID_MESSAGE",
    message: "unsupported signal payload kind",
  };
}

export function parseClientMessage(rawText: string): ParseClientMessageResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      message: "frame is not valid JSON",
    };
  }

  const checked = isPlainRecord(parsed);
  if (!checked.ok) {
    return checked;
  }
  const rec = checked.record;
  const type = rec["type"];

  if (type === "announce") {
    const keysOk = assertAllowedKeys(rec, ANNOUNCE_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const roomId = rec["roomId"];
    if (!isSafeIdentifier(roomId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid roomId",
      };
    }

    const rawRoles = rec["roles"];
    const roles: PeerRole[] = [];
    if (rawRoles !== undefined) {
      if (!Array.isArray(rawRoles) || rawRoles.length > 8) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "invalid roles list",
        };
      }
      const seen = new Set<PeerRole>();
      for (const item of rawRoles) {
        if (typeof item !== "string" || !VALID_ROLES.has(item as PeerRole)) {
          return {
            ok: false,
            code: "INVALID_MESSAGE",
            message: "unsupported peer role",
          };
        }
        const role = item as PeerRole;
        if (!seen.has(role)) {
          seen.add(role);
          roles.push(role);
        }
      }
    }
    if (roles.length === 0) {
      roles.push("client-only");
    }

    const rawChunks = rec["hasChunks"];
    const hasChunks: number[] = [];
    if (rawChunks !== undefined) {
      if (!Array.isArray(rawChunks) || rawChunks.length > MAX_CHUNKS_ANNOUNCED) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "invalid hasChunks list",
        };
      }
      const seenChunks = new Set<number>();
      for (const idx of rawChunks) {
        if (
          typeof idx !== "number" ||
          !Number.isSafeInteger(idx) ||
          idx < 0 ||
          idx >= MAX_CHUNKS_ANNOUNCED
        ) {
          return {
            ok: false,
            code: "INVALID_MESSAGE",
            message: "invalid chunk index in hasChunks",
          };
        }
        if (!seenChunks.has(idx)) {
          seenChunks.add(idx);
          hasChunks.push(idx);
        }
      }
    }

    return {
      ok: true,
      message: {
        type: "announce",
        roomId,
        roles,
        hasChunks,
      },
    };
  }

  if (type === "signal") {
    const keysOk = assertAllowedKeys(rec, SIGNAL_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const roomId = rec["roomId"];
    const toPeerId = rec["toPeerId"];
    if (!isSafeIdentifier(roomId) || !isSafeIdentifier(toPeerId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid roomId or toPeerId",
      };
    }
    const payloadResult = parseSignalPayload(rec["payload"]);
    if (!payloadResult.ok) {
      return payloadResult;
    }
    return {
      ok: true,
      message: {
        type: "signal",
        roomId,
        toPeerId,
        payload: payloadResult.payload,
      },
    };
  }

  if (type === "leave") {
    const keysOk = assertAllowedKeys(rec, LEAVE_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const roomId = rec["roomId"];
    if (!isSafeIdentifier(roomId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid roomId",
      };
    }
    return {
      ok: true,
      message: {
        type: "leave",
        roomId,
      },
    };
  }

  return {
    ok: false,
    code: "INVALID_MESSAGE",
    message: "unsupported message type",
  };
}
