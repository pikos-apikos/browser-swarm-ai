import {
  MAX_CHUNK_SIZE_BYTES,
  MAX_INFER_PROMPT_BYTES,
  MAX_INFER_RESPONSE_BYTES,
  isSafeIdentifier,
  isValidSha256Hex,
  sha256Hex,
} from "@browser-swarm-ai/protocol";
import { FrameType, encodeFrame } from "./framing.js";

export type InferenceRpcErrorCode =
  | "INVALID_REQUEST"
  | "PAYLOAD_TOO_LARGE"
  | "WORKER_INACTIVE"
  | "MODEL_NOT_LOADED"
  | "EXECUTION_ERROR"
  | "INTEGRITY_MISMATCH"
  | "TIMEOUT"
  | "WORKER_DISCONNECTED";

export interface InferRequestPayload {
  readonly requestId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly maxTokens?: number;
}

export interface InferChunkPayload {
  readonly requestId: string;
  readonly seq: number;
  readonly delta: string;
}

export interface InferCompletePayload {
  readonly requestId: string;
  readonly modelId: string;
  readonly modelDigest: string;
  readonly backend: string;
  readonly outputText: string;
  readonly responseSha256: string;
  readonly elapsedMs: number;
}

export interface InferErrorPayload {
  readonly requestId: string;
  readonly code: InferenceRpcErrorCode;
  readonly message: string;
}

export interface InferHandlerResult {
  readonly modelId: string;
  readonly modelDigest: string;
  readonly backend: string;
  readonly outputText: string;
  readonly responseSha256: string;
  readonly elapsedMs: number;
  readonly chunks?: readonly string[];
}

export interface LocalFallbackInferenceResult {
  readonly outputText: string;
  readonly responseSha256: string;
  readonly backend?: string;
}

export type RemoteInferenceResult =
  | {
      readonly mode: "remote-worker";
      readonly workerPeerId: string;
      readonly requestId: string;
      readonly modelId: string;
      readonly modelDigest: string;
      readonly backend: string;
      readonly outputText: string;
      readonly responseSha256: string;
      readonly elapsedMs: number;
      readonly verifiedIntegrity: true;
    }
  | {
      readonly mode: "local-fallback";
      readonly requestId: string;
      readonly modelId: string;
      readonly backend: string;
      readonly outputText: string;
      readonly responseSha256: string;
      readonly failoverReason: string;
    };

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const REQUEST_KEYS = new Set(["requestId", "modelId", "prompt", "maxTokens"]);
const CHUNK_KEYS = new Set(["requestId", "seq", "delta"]);
const COMPLETE_KEYS = new Set([
  "requestId",
  "modelId",
  "modelDigest",
  "backend",
  "outputText",
  "responseSha256",
  "elapsedMs",
]);
const ERROR_KEYS = new Set(["requestId", "code", "message"]);

const VALID_ERROR_CODES = new Set<InferenceRpcErrorCode>([
  "INVALID_REQUEST",
  "PAYLOAD_TOO_LARGE",
  "WORKER_INACTIVE",
  "MODEL_NOT_LOADED",
  "EXECUTION_ERROR",
  "INTEGRITY_MISMATCH",
  "TIMEOUT",
  "WORKER_DISCONNECTED",
]);

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function parseJsonObject(
  bytes: Uint8Array,
  allowedKeys: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(`${label} payload byte length out of bounds`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error(`${label} payload is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} payload must be a plain object`);
  }
  const proto = Object.getPrototypeOf(parsed) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${label} payload must not have a custom prototype`);
  }
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${label} payload contains forbidden key "${key}"`);
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} payload contains unsupported field "${key}"`);
    }
  }
  return parsed as Record<string, unknown>;
}

export function encodeInferRequestFrame(payload: InferRequestPayload): Uint8Array {
  if (!isSafeIdentifier(payload.requestId) || !isSafeIdentifier(payload.modelId)) {
    throw new Error("invalid requestId or modelId");
  }
  const promptBytes = new TextEncoder().encode(payload.prompt);
  if (
    promptBytes.byteLength === 0 ||
    promptBytes.byteLength > MAX_INFER_PROMPT_BYTES
  ) {
    throw new Error(
      `prompt size (${promptBytes.byteLength}) exceeds bounds (1..${MAX_INFER_PROMPT_BYTES})`,
    );
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return encodeFrame({
    type: FrameType.INFER_REQUEST,
    chunkIndex: 0,
    payload: jsonBytes,
  });
}

export function decodeInferRequestPayload(bytes: Uint8Array): InferRequestPayload {
  const rec = parseJsonObject(bytes, REQUEST_KEYS, "INFER_REQUEST");
  const requestId = rec["requestId"];
  const modelId = rec["modelId"];
  const prompt = rec["prompt"];
  const maxTokens = rec["maxTokens"];

  if (!isSafeIdentifier(requestId) || !isSafeIdentifier(modelId)) {
    throw new Error("invalid requestId or modelId in INFER_REQUEST");
  }
  if (typeof prompt !== "string") {
    throw new Error("prompt must be a string");
  }
  const promptBytes = new TextEncoder().encode(prompt);
  if (
    promptBytes.byteLength === 0 ||
    promptBytes.byteLength > MAX_INFER_PROMPT_BYTES
  ) {
    throw new Error("INFER_REQUEST prompt size out of bounds");
  }
  if (
    maxTokens !== undefined &&
    (typeof maxTokens !== "number" ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > 1024)
  ) {
    throw new Error("invalid maxTokens in INFER_REQUEST");
  }

  return {
    requestId,
    modelId,
    prompt,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

export function encodeInferChunkFrame(payload: InferChunkPayload): Uint8Array {
  if (!isSafeIdentifier(payload.requestId)) {
    throw new Error("invalid requestId in INFER_CHUNK");
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return encodeFrame({
    type: FrameType.INFER_CHUNK,
    chunkIndex: payload.seq,
    payload: jsonBytes,
  });
}

export function decodeInferChunkPayload(bytes: Uint8Array): InferChunkPayload {
  const rec = parseJsonObject(bytes, CHUNK_KEYS, "INFER_CHUNK");
  const requestId = rec["requestId"];
  const seq = rec["seq"];
  const delta = rec["delta"];

  if (!isSafeIdentifier(requestId)) {
    throw new Error("invalid requestId in INFER_CHUNK");
  }
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    throw new Error("invalid seq in INFER_CHUNK");
  }
  if (
    typeof delta !== "string" ||
    new TextEncoder().encode(delta).byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    throw new Error("invalid delta in INFER_CHUNK");
  }
  return { requestId, seq, delta };
}

export function encodeInferCompleteFrame(
  payload: InferCompletePayload,
): Uint8Array {
  const outBytes = new TextEncoder().encode(payload.outputText);
  if (
    outBytes.byteLength === 0 ||
    outBytes.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    throw new Error("INFER_COMPLETE outputText out of bounds");
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return encodeFrame({
    type: FrameType.INFER_COMPLETE,
    chunkIndex: 0,
    payload: jsonBytes,
  });
}

export function decodeInferCompletePayload(
  bytes: Uint8Array,
): InferCompletePayload {
  const rec = parseJsonObject(bytes, COMPLETE_KEYS, "INFER_COMPLETE");
  const requestId = rec["requestId"];
  const modelId = rec["modelId"];
  const modelDigest = rec["modelDigest"];
  const backend = rec["backend"];
  const outputText = rec["outputText"];
  const responseSha256 = rec["responseSha256"];
  const elapsedMs = rec["elapsedMs"];

  if (!isSafeIdentifier(requestId) || !isSafeIdentifier(modelId)) {
    throw new Error("invalid requestId or modelId in INFER_COMPLETE");
  }
  if (!isValidSha256Hex(modelDigest) || !isValidSha256Hex(responseSha256)) {
    throw new Error("invalid SHA-256 digest in INFER_COMPLETE");
  }
  if (typeof backend !== "string" || backend.length === 0 || backend.length > 64) {
    throw new Error("invalid backend in INFER_COMPLETE");
  }
  if (typeof outputText !== "string") {
    throw new Error("invalid outputText in INFER_COMPLETE");
  }
  const outBytes = new TextEncoder().encode(outputText);
  if (
    outBytes.byteLength === 0 ||
    outBytes.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    throw new Error("INFER_COMPLETE outputText exceeds response cap");
  }
  if (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new Error("invalid elapsedMs in INFER_COMPLETE");
  }

  return {
    requestId,
    modelId,
    modelDigest,
    backend,
    outputText,
    responseSha256,
    elapsedMs,
  };
}

export function encodeInferErrorFrame(payload: InferErrorPayload): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return encodeFrame({
    type: FrameType.INFER_ERROR,
    chunkIndex: 0,
    payload: jsonBytes,
  });
}

export function decodeInferErrorPayload(bytes: Uint8Array): InferErrorPayload {
  const rec = parseJsonObject(bytes, ERROR_KEYS, "INFER_ERROR");
  const requestId = rec["requestId"];
  const code = rec["code"];
  const message = rec["message"];

  if (!isSafeIdentifier(requestId)) {
    throw new Error("invalid requestId in INFER_ERROR");
  }
  if (
    typeof code !== "string" ||
    !VALID_ERROR_CODES.has(code as InferenceRpcErrorCode)
  ) {
    throw new Error("invalid code in INFER_ERROR");
  }
  if (typeof message !== "string" || message.length > 512) {
    throw new Error("invalid message in INFER_ERROR");
  }
  return {
    requestId,
    code: code as InferenceRpcErrorCode,
    message,
  };
}

/**
 * Verifies that a completed Mode A remote inference response matches its
 * declared SHA-256 integrity digest and fits within `MAX_INFER_RESPONSE_BYTES`.
 */
export async function verifyInferenceResponseIntegrity(
  complete: InferCompletePayload,
  streamedChunks?: readonly string[],
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const encoded = new TextEncoder().encode(complete.outputText);
  if (
    encoded.byteLength === 0 ||
    encoded.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    return { ok: false, reason: "response byte length out of bounds" };
  }
  if (streamedChunks && streamedChunks.length > 0) {
    if (streamedChunks.join("") !== complete.outputText) {
      return {
        ok: false,
        reason: "streamed chunks do not match final outputText",
      };
    }
  }
  const computed = await sha256Hex(encoded);
  if (!constantTimeEqual(computed, complete.responseSha256)) {
    return {
      ok: false,
      reason: "response SHA-256 digest does not match outputText",
    };
  }
  return { ok: true };
}
