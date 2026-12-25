import {
  isSafeIdentifier,
  isValidSha256Hex,
  type BucketedCapabilities,
  type ConcurrencyTier,
  type GpuBufferTier,
  type MemoryTier,
  type PeerRole,
  type StorageTier,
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

export type DirectoryExecutionMode = "mode-a" | "mode-d" | "mode-e";

export interface DirectoryModelAdvertisement {
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly modes: readonly DirectoryExecutionMode[];
}

export interface DirectoryEntrySummary {
  readonly peerId: string;
  readonly roomId: string;
  readonly modelId: string;
  readonly version: string;
  readonly modelDigest: string;
  readonly roles: readonly PeerRole[];
  readonly modes: readonly DirectoryExecutionMode[];
  readonly capabilities: BucketedCapabilities;
  readonly lastHeartbeatAt: number;
}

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
    }
  | {
      readonly type: "directory_publish";
      readonly roomId: string;
      readonly roles: readonly PeerRole[];
      readonly capabilities: BucketedCapabilities;
      readonly models: readonly DirectoryModelAdvertisement[];
    }
  | {
      readonly type: "directory_heartbeat";
    }
  | {
      readonly type: "directory_withdraw";
      readonly modelId?: string;
    }
  | {
      readonly type: "directory_query";
      readonly modelId?: string;
      readonly role?: PeerRole;
      readonly mode?: DirectoryExecutionMode;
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
      readonly type: "directory_list";
      readonly entries: readonly DirectoryEntrySummary[];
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

const VALID_DIRECTORY_MODES = new Set<DirectoryExecutionMode>([
  "mode-a",
  "mode-d",
  "mode-e",
]);

const VALID_MEMORY_TIERS = new Set<MemoryTier>([
  "lt-2gb",
  "2gb-4gb",
  "4gb-8gb",
  "8gb-plus",
  "unknown",
]);

const VALID_GPU_BUFFER_TIERS = new Set<GpuBufferTier>([
  "none",
  "lt-256mb",
  "256mb-1gb",
  "1gb-plus",
]);

const VALID_STORAGE_TIERS = new Set<StorageTier>([
  "lt-512mb",
  "512mb-2gb",
  "2gb-8gb",
  "8gb-plus",
  "unknown",
]);

const VALID_CONCURRENCY_TIERS = new Set<ConcurrencyTier>([
  "low",
  "medium",
  "high",
  "unknown",
]);

const MAX_SDP_LENGTH = 32_768;
const MAX_ICE_CANDIDATE_LENGTH = 2_048;
const MAX_CHUNKS_ANNOUNCED = 4_096;
const MAX_DIRECTORY_MODELS_PER_PEER = 16;

function isPlainRecord(
  value: unknown,
):
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; code: TrackerErrorCode; message: string } {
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

const DIRECTORY_PUBLISH_KEYS = new Set([
  "type",
  "roomId",
  "roles",
  "capabilities",
  "models",
]);
const DIRECTORY_HEARTBEAT_KEYS = new Set(["type"]);
const DIRECTORY_WITHDRAW_KEYS = new Set(["type", "modelId"]);
const DIRECTORY_QUERY_KEYS = new Set(["type", "modelId", "role", "mode"]);
const DIRECTORY_MODEL_KEYS = new Set([
  "modelId",
  "version",
  "modelDigest",
  "modes",
]);

const CAPABILITY_KEYS = new Set([
  "runtime",
  "memoryTier",
  "gpuBufferTier",
  "storageTier",
  "concurrencyTier",
  "isNativeBridge",
  "policies",
]);
const CAPABILITY_RUNTIME_KEYS = new Set([
  "webgpu",
  "webnn",
  "wasm",
  "sharedArrayBuffer",
]);
const CAPABILITY_POLICY_KEYS = new Set([
  "coordinatorEnabled",
  "acceptSeeding",
  "acceptInference",
  "acceptAdaptation",
]);

function parseRolesList(
  rawRoles: unknown,
):
  | { ok: true; roles: PeerRole[] }
  | { ok: false; code: TrackerErrorCode; message: string } {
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
  return { ok: true, roles };
}

function parseBucketedCapabilities(
  raw: unknown,
):
  | { ok: true; capabilities: BucketedCapabilities }
  | { ok: false; code: TrackerErrorCode; message: string } {
  const checked = isPlainRecord(raw);
  if (!checked.ok) {
    return checked;
  }
  const rec = checked.record;
  const keysOk = assertAllowedKeys(rec, CAPABILITY_KEYS);
  if (!keysOk.ok) {
    return keysOk;
  }

  const rtChecked = isPlainRecord(rec["runtime"]);
  if (!rtChecked.ok) {
    return rtChecked;
  }
  const rtKeysOk = assertAllowedKeys(rtChecked.record, CAPABILITY_RUNTIME_KEYS);
  if (!rtKeysOk.ok) {
    return rtKeysOk;
  }
  const webgpu = rtChecked.record["webgpu"];
  const webnn = rtChecked.record["webnn"];
  const wasm = rtChecked.record["wasm"];
  const sharedArrayBuffer = rtChecked.record["sharedArrayBuffer"];
  if (
    typeof webgpu !== "boolean" ||
    typeof webnn !== "boolean" ||
    typeof wasm !== "boolean" ||
    typeof sharedArrayBuffer !== "boolean"
  ) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "invalid capabilities.runtime booleans",
    };
  }

  const memoryTier = rec["memoryTier"];
  const gpuBufferTier = rec["gpuBufferTier"];
  const storageTier = rec["storageTier"];
  const concurrencyTier = rec["concurrencyTier"];
  const isNativeBridge = rec["isNativeBridge"];
  if (
    typeof memoryTier !== "string" ||
    !VALID_MEMORY_TIERS.has(memoryTier as MemoryTier) ||
    typeof gpuBufferTier !== "string" ||
    !VALID_GPU_BUFFER_TIERS.has(gpuBufferTier as GpuBufferTier) ||
    typeof storageTier !== "string" ||
    !VALID_STORAGE_TIERS.has(storageTier as StorageTier) ||
    typeof concurrencyTier !== "string" ||
    !VALID_CONCURRENCY_TIERS.has(concurrencyTier as ConcurrencyTier) ||
    typeof isNativeBridge !== "boolean"
  ) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "invalid bucketed capability tier values",
    };
  }

  const polChecked = isPlainRecord(rec["policies"]);
  if (!polChecked.ok) {
    return polChecked;
  }
  const polKeysOk = assertAllowedKeys(polChecked.record, CAPABILITY_POLICY_KEYS);
  if (!polKeysOk.ok) {
    return polKeysOk;
  }
  const coordinatorEnabled = polChecked.record["coordinatorEnabled"];
  const acceptSeeding = polChecked.record["acceptSeeding"];
  const acceptInference = polChecked.record["acceptInference"];
  const acceptAdaptation = polChecked.record["acceptAdaptation"];
  if (
    typeof coordinatorEnabled !== "boolean" ||
    typeof acceptSeeding !== "boolean" ||
    typeof acceptInference !== "boolean" ||
    typeof acceptAdaptation !== "boolean"
  ) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "invalid capabilities.policies booleans",
    };
  }

  return {
    ok: true,
    capabilities: {
      runtime: { webgpu, webnn, wasm, sharedArrayBuffer },
      memoryTier: memoryTier as MemoryTier,
      gpuBufferTier: gpuBufferTier as GpuBufferTier,
      storageTier: storageTier as StorageTier,
      concurrencyTier: concurrencyTier as ConcurrencyTier,
      isNativeBridge,
      policies: {
        coordinatorEnabled,
        acceptSeeding,
        acceptInference,
        acceptAdaptation,
      },
    },
  };
}

function parseDirectoryModels(
  raw: unknown,
  roles: readonly PeerRole[],
):
  | { ok: true; models: DirectoryModelAdvertisement[] }
  | { ok: false; code: TrackerErrorCode; message: string } {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_DIRECTORY_MODELS_PER_PEER
  ) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "models must be a non-empty array (max 16 entries)",
    };
  }

  const hasFullWorker = roles.includes("full-worker");
  const hasChunkSeeder = roles.includes("chunk-seeder");
  const seenModelIds = new Set<string>();
  const models: DirectoryModelAdvertisement[] = [];

  for (const item of raw) {
    const checked = isPlainRecord(item);
    if (!checked.ok) {
      return checked;
    }
    const keysOk = assertAllowedKeys(checked.record, DIRECTORY_MODEL_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }

    const modelId = checked.record["modelId"];
    const version = checked.record["version"];
    const modelDigest = checked.record["modelDigest"];
    const rawModes = checked.record["modes"];

    if (!isSafeIdentifier(modelId) || !isSafeIdentifier(version)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid modelId or version in directory advertisement",
      };
    }
    if (seenModelIds.has(modelId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: `duplicate modelId "${modelId}" in directory advertisement`,
      };
    }
    seenModelIds.add(modelId);

    if (!isValidSha256Hex(modelDigest)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "modelDigest must be a 64-character lowercase hex digest",
      };
    }

    if (!Array.isArray(rawModes) || rawModes.length === 0 || rawModes.length > 3) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "modes must be a non-empty array of valid execution modes",
      };
    }

    const modes: DirectoryExecutionMode[] = [];
    const seenModes = new Set<DirectoryExecutionMode>();
    for (const m of rawModes) {
      if (
        typeof m !== "string" ||
        !VALID_DIRECTORY_MODES.has(m as DirectoryExecutionMode)
      ) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "unsupported directory execution mode",
        };
      }
      const mode = m as DirectoryExecutionMode;
      if ((mode === "mode-a" || mode === "mode-e") && !hasFullWorker) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "mode-a/mode-e advertisement requires full-worker role",
        };
      }
      if (mode === "mode-d" && !hasChunkSeeder) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "mode-d advertisement requires chunk-seeder role",
        };
      }
      if (!seenModes.has(mode)) {
        seenModes.add(mode);
        modes.push(mode);
      }
    }

    models.push({ modelId, version, modelDigest, modes });
  }

  return { ok: true, models };
}

function parseSignalPayload(
  raw: unknown,
):
  | { ok: true; payload: SignalPayload }
  | { ok: false; code: TrackerErrorCode; message: string } {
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
    if (
      sdpMid !== undefined &&
      sdpMid !== null &&
      (typeof sdpMid !== "string" || sdpMid.length > 64)
    ) {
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

    const rolesResult = parseRolesList(rec["roles"]);
    if (!rolesResult.ok) {
      return rolesResult;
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
        roles: rolesResult.roles,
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

  if (type === "directory_publish") {
    const keysOk = assertAllowedKeys(rec, DIRECTORY_PUBLISH_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const roomId = rec["roomId"];
    if (!isSafeIdentifier(roomId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid roomId in directory_publish",
      };
    }
    const rolesResult = parseRolesList(rec["roles"]);
    if (!rolesResult.ok) {
      return rolesResult;
    }
    const capsResult = parseBucketedCapabilities(rec["capabilities"]);
    if (!capsResult.ok) {
      return capsResult;
    }

    // Cross-check advertised roles against bucketed policies, compute, RAM, and storage tier
    const caps = capsResult.capabilities;
    if (rolesResult.roles.includes("full-worker")) {
      if (!caps.policies.acceptInference) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message:
            "full-worker role requires capabilities.policies.acceptInference=true",
        };
      }
      if (!caps.runtime.wasm && !caps.runtime.webgpu) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message:
            "full-worker role requires wasm or webgpu runtime capability",
        };
      }
      if (
        caps.memoryTier !== "4gb-8gb" &&
        caps.memoryTier !== "8gb-plus" &&
        !caps.isNativeBridge
      ) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message:
            "full-worker role requires sufficient memoryTier (4gb-8gb or 8gb-plus)",
        };
      }
    }
    if (rolesResult.roles.includes("chunk-seeder")) {
      if (!caps.policies.acceptSeeding) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "chunk-seeder role requires capabilities.policies.acceptSeeding=true",
        };
      }
      if (
        caps.storageTier !== "512mb-2gb" &&
        caps.storageTier !== "2gb-8gb" &&
        caps.storageTier !== "8gb-plus"
      ) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "chunk-seeder role requires eligible storageTier (>= 512mb)",
        };
      }
    }

    const modelsResult = parseDirectoryModels(rec["models"], rolesResult.roles);
    if (!modelsResult.ok) {
      return modelsResult;
    }
    return {
      ok: true,
      message: {
        type: "directory_publish",
        roomId,
        roles: rolesResult.roles,
        capabilities: capsResult.capabilities,
        models: modelsResult.models,
      },
    };
  }

  if (type === "directory_heartbeat") {
    const keysOk = assertAllowedKeys(rec, DIRECTORY_HEARTBEAT_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    return { ok: true, message: { type: "directory_heartbeat" } };
  }

  if (type === "directory_withdraw") {
    const keysOk = assertAllowedKeys(rec, DIRECTORY_WITHDRAW_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const modelId = rec["modelId"];
    if (modelId !== undefined && !isSafeIdentifier(modelId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid modelId in directory_withdraw",
      };
    }
    return {
      ok: true,
      message: {
        type: "directory_withdraw",
        ...(modelId !== undefined ? { modelId } : {}),
      },
    };
  }

  if (type === "directory_query") {
    const keysOk = assertAllowedKeys(rec, DIRECTORY_QUERY_KEYS);
    if (!keysOk.ok) {
      return keysOk;
    }
    const modelId = rec["modelId"];
    if (modelId !== undefined && !isSafeIdentifier(modelId)) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid modelId filter in directory_query",
      };
    }
    const role = rec["role"];
    if (
      role !== undefined &&
      (typeof role !== "string" || !VALID_ROLES.has(role as PeerRole))
    ) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid role filter in directory_query",
      };
    }
    const mode = rec["mode"];
    if (
      mode !== undefined &&
      (typeof mode !== "string" ||
        !VALID_DIRECTORY_MODES.has(mode as DirectoryExecutionMode))
    ) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "invalid mode filter in directory_query",
      };
    }
    return {
      ok: true,
      message: {
        type: "directory_query",
        ...(modelId !== undefined ? { modelId } : {}),
        ...(role !== undefined ? { role: role as PeerRole } : {}),
        ...(mode !== undefined ? { mode: mode as DirectoryExecutionMode } : {}),
      },
    };
  }

  return {
    ok: false,
    code: "INVALID_MESSAGE",
    message: "unsupported message type",
  };
}
