import {
  DEFAULT_INFER_TIMEOUT_MS,
  MAX_CHUNK_SIZE_BYTES,
  MAX_INFER_CHUNKS,
  MAX_INFER_PROMPT_BYTES,
  MAX_INFER_RESPONSE_BYTES,
  MIN_INFER_TIMEOUT_MS,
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

export class InferenceRpcError extends Error {
  public readonly code: InferenceRpcErrorCode;
  public readonly failoverEligible: boolean;

  public constructor(
    code: InferenceRpcErrorCode,
    message: string,
    failoverEligible: boolean,
  ) {
    super(message);
    this.name = "InferenceRpcError";
    this.code = code;
    this.failoverEligible = failoverEligible;
  }
}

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
const CHUNK_META_KEYS = new Set(["requestId", "seq"]);
const COMPLETE_META_KEYS = new Set([
  "requestId",
  "modelId",
  "modelDigest",
  "backend",
  "responseSha256",
  "elapsedMs",
]);
const ERROR_KEYS = new Set(["requestId", "code", "message"]);
const MAX_META_JSON_BYTES = 2_048;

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

/**
 * Normalizes and validates an inference timeout in milliseconds into
 * `[MIN_INFER_TIMEOUT_MS, DEFAULT_INFER_TIMEOUT_MS]` (500..30,000 ms).
 * Rejects `NaN`, `Infinity`, or non-positive numbers fail-closed.
 */
export function validateInferTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_INFER_TIMEOUT_MS;
  }
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new InferenceRpcError(
      "INVALID_REQUEST",
      `invalid inference timeoutMs: ${String(timeoutMs)}`,
      false,
    );
  }
  return Math.max(
    MIN_INFER_TIMEOUT_MS,
    Math.min(Math.floor(timeoutMs), DEFAULT_INFER_TIMEOUT_MS),
  );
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
  if (typeof payload.prompt !== "string") {
    throw new Error("prompt must be a string");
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
  if (
    payload.maxTokens !== undefined &&
    (typeof payload.maxTokens !== "number" ||
      !Number.isSafeInteger(payload.maxTokens) ||
      payload.maxTokens < 1 ||
      payload.maxTokens > 1024)
  ) {
    throw new Error("maxTokens must be a safe integer between 1 and 1024");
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

function encodeMetaTextEnvelope(
  meta: Record<string, unknown>,
  rawTextBytes: Uint8Array,
  label: string,
): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  if (metaBytes.byteLength > MAX_META_JSON_BYTES) {
    throw new Error(`${label} metadata exceeds ${MAX_META_JSON_BYTES} bytes`);
  }
  const out = new Uint8Array(4 + metaBytes.byteLength + rawTextBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  out.set(rawTextBytes, 4 + metaBytes.byteLength);
  return out;
}

function decodeMetaTextEnvelope(
  bytes: Uint8Array,
  allowedMetaKeys: ReadonlySet<string>,
  label: string,
): { readonly meta: Record<string, unknown>; readonly text: string } {
  if (bytes.byteLength < 6 || bytes.byteLength > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(`${label} envelope byte length out of bounds`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(0, false);
  if (
    metaLen < 2 ||
    metaLen > MAX_META_JSON_BYTES ||
    4 + metaLen >= bytes.byteLength
  ) {
    throw new Error(`${label} metadata length out of bounds`);
  }
  const metaBytes = bytes.subarray(4, 4 + metaLen);
  const textBytes = bytes.subarray(4 + metaLen);
  if (
    textBytes.byteLength === 0 ||
    textBytes.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    throw new Error(`${label} raw text byte length out of bounds`);
  }
  const meta = parseJsonObject(metaBytes, allowedMetaKeys, label);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(textBytes);
  } catch {
    throw new Error(`${label} raw text is not valid UTF-8`);
  }
  return { meta, text };
}

export function encodeInferChunkFrame(payload: InferChunkPayload): Uint8Array {
  if (!isSafeIdentifier(payload.requestId)) {
    throw new Error("invalid requestId in INFER_CHUNK");
  }
  if (
    typeof payload.seq !== "number" ||
    !Number.isSafeInteger(payload.seq) ||
    payload.seq < 0 ||
    payload.seq >= MAX_INFER_CHUNKS
  ) {
    throw new Error("invalid seq in INFER_CHUNK");
  }
  if (typeof payload.delta !== "string" || payload.delta.length === 0) {
    throw new Error("INFER_CHUNK delta must be a non-empty string");
  }
  const deltaBytes = new TextEncoder().encode(payload.delta);
  if (deltaBytes.byteLength > MAX_INFER_RESPONSE_BYTES) {
    throw new Error("INFER_CHUNK delta exceeds MAX_INFER_RESPONSE_BYTES");
  }
  const envelope = encodeMetaTextEnvelope(
    { requestId: payload.requestId, seq: payload.seq },
    deltaBytes,
    "INFER_CHUNK",
  );
  return encodeFrame({
    type: FrameType.INFER_CHUNK,
    chunkIndex: payload.seq,
    payload: envelope,
  });
}

export function decodeInferChunkPayload(bytes: Uint8Array): InferChunkPayload {
  const { meta: rec, text: delta } = decodeMetaTextEnvelope(
    bytes,
    CHUNK_META_KEYS,
    "INFER_CHUNK",
  );
  const requestId = rec["requestId"];
  const seq = rec["seq"];

  if (!isSafeIdentifier(requestId)) {
    throw new Error("invalid requestId in INFER_CHUNK");
  }
  if (
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    seq >= MAX_INFER_CHUNKS
  ) {
    throw new Error("invalid seq in INFER_CHUNK");
  }
  if (delta.length === 0) {
    throw new Error("invalid or empty delta in INFER_CHUNK");
  }
  return { requestId, seq, delta };
}

export function encodeInferCompleteFrame(
  payload: InferCompletePayload,
): Uint8Array {
  if (
    !isSafeIdentifier(payload.requestId) ||
    !isSafeIdentifier(payload.modelId)
  ) {
    throw new Error("invalid requestId or modelId in INFER_COMPLETE");
  }
  if (
    !isValidSha256Hex(payload.modelDigest) ||
    !isValidSha256Hex(payload.responseSha256)
  ) {
    throw new Error("invalid SHA-256 digest in INFER_COMPLETE");
  }
  const outBytes = new TextEncoder().encode(payload.outputText);
  if (
    outBytes.byteLength === 0 ||
    outBytes.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    throw new Error("INFER_COMPLETE outputText out of bounds");
  }
  if (
    typeof payload.elapsedMs !== "number" ||
    !Number.isFinite(payload.elapsedMs) ||
    payload.elapsedMs < 0 ||
    payload.elapsedMs > DEFAULT_INFER_TIMEOUT_MS
  ) {
    throw new Error("INFER_COMPLETE elapsedMs out of bounds");
  }
  const envelope = encodeMetaTextEnvelope(
    {
      requestId: payload.requestId,
      modelId: payload.modelId,
      modelDigest: payload.modelDigest,
      backend: payload.backend,
      responseSha256: payload.responseSha256,
      elapsedMs: payload.elapsedMs,
    },
    outBytes,
    "INFER_COMPLETE",
  );
  return encodeFrame({
    type: FrameType.INFER_COMPLETE,
    chunkIndex: 0,
    payload: envelope,
  });
}

export function decodeInferCompletePayload(
  bytes: Uint8Array,
): InferCompletePayload {
  const { meta: rec, text: outputText } = decodeMetaTextEnvelope(
    bytes,
    COMPLETE_META_KEYS,
    "INFER_COMPLETE",
  );
  const requestId = rec["requestId"];
  const modelId = rec["modelId"];
  const modelDigest = rec["modelDigest"];
  const backend = rec["backend"];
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
  if (
    typeof elapsedMs !== "number" ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    elapsedMs > DEFAULT_INFER_TIMEOUT_MS
  ) {
    throw new Error("invalid or over-limit elapsedMs in INFER_COMPLETE");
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
 * Verifies that a completed Mode A remote inference response:
 * 1. Fits within `MAX_INFER_RESPONSE_BYTES`
 * 2. Has `elapsedMs <= maxTimeoutMs` (<= `DEFAULT_INFER_TIMEOUT_MS`)
 * 3. Matches expected `modelId` (when supplied)
 * 4. Matches streamed chunks (when streamed)
 * 5. Matches its declared SHA-256 integrity digest (constant-time)
 */
export async function verifyInferenceResponseIntegrity(
  complete: InferCompletePayload,
  streamedChunks?: readonly string[],
  options: {
    readonly expectedModelId?: string;
    readonly maxTimeoutMs?: number;
  } = {},
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const encoded = new TextEncoder().encode(complete.outputText);
  if (
    encoded.byteLength === 0 ||
    encoded.byteLength > MAX_INFER_RESPONSE_BYTES
  ) {
    return { ok: false, reason: "response byte length out of bounds" };
  }

  const maxTimeoutMs = Math.min(
    options.maxTimeoutMs ?? DEFAULT_INFER_TIMEOUT_MS,
    DEFAULT_INFER_TIMEOUT_MS,
  );
  if (
    typeof complete.elapsedMs !== "number" ||
    !Number.isFinite(complete.elapsedMs) ||
    complete.elapsedMs < 0 ||
    complete.elapsedMs > maxTimeoutMs
  ) {
    return {
      ok: false,
      reason: `response elapsedMs (${String(complete.elapsedMs)}) exceeds timeout bound (${maxTimeoutMs})`,
    };
  }

  if (
    options.expectedModelId !== undefined &&
    complete.modelId !== options.expectedModelId
  ) {
    return {
      ok: false,
      reason: `response modelId (${complete.modelId}) does not match requested modelId (${options.expectedModelId})`,
    };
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
