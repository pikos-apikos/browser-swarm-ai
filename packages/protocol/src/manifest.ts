import {
  MANIFEST_VERSION_1,
  MAX_ADAPTER_RANK,
  MAX_CHUNK_SIZE_BYTES,
  MAX_IDENTIFIER_LENGTH,
  MIN_CHUNK_SIZE_BYTES,
} from "./constants.js";

export type ManifestErrorCode =
  | "INVALID_JSON"
  | "INVALID_STRUCTURE"
  | "PROTOTYPE_POLLUTION"
  | "UNSUPPORTED_VERSION"
  | "UNKNOWN_FIELD"
  | "INVALID_IDENTIFIER"
  | "INVALID_CHUNK_SIZE"
  | "INVALID_CHUNKS"
  | "INVALID_CHUNK_INDEX"
  | "INVALID_CHUNK_HASH"
  | "TOTAL_SIZE_MISMATCH"
  | "INVALID_ADAPTER";

export class ManifestValidationError extends Error {
  public readonly code: ManifestErrorCode;

  public constructor(code: ManifestErrorCode, message: string) {
    super(message);
    this.name = "ManifestValidationError";
    this.code = code;
  }
}

export interface ChunkDescriptor {
  readonly index: number;
  readonly size: number;
  readonly sha256: string;
}

export interface AdapterDescriptor {
  readonly adapterId: string;
  readonly baseModelId: string;
  readonly sha256: string;
  readonly rank: number;
  readonly shapeHash?: string;
  readonly evalReceiptHash?: string;
}

export interface ArtifactManifestV1 {
  readonly manifestVersion: typeof MANIFEST_VERSION_1;
  readonly modelId: string;
  readonly version: string;
  readonly chunkSize: number;
  readonly totalSize: number;
  readonly chunks: readonly ChunkDescriptor[];
  readonly adapters?: readonly AdapterDescriptor[];
}

export type ManifestParseResult =
  | { readonly ok: true; readonly value: ArtifactManifestV1 }
  | { readonly ok: false; readonly error: ManifestValidationError };

const SHA256_LOWERCASE_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_MANIFEST_KEYS = new Set([
  "manifestVersion",
  "modelId",
  "version",
  "chunkSize",
  "totalSize",
  "chunks",
  "adapters",
]);

const ALLOWED_CHUNK_KEYS = new Set(["index", "size", "sha256"]);

const ALLOWED_ADAPTER_KEYS = new Set([
  "adapterId",
  "baseModelId",
  "sha256",
  "rank",
  "shapeHash",
  "evalReceiptHash",
]);

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_LOWERCASE_HEX_RE.test(value);
}

export function isSafeIdentifier(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    return false;
  }
  if (
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    return false;
  }
  return SAFE_IDENTIFIER_RE.test(value);
}

function assertPlainObject(
  value: unknown,
  context: string,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManifestValidationError(
      "INVALID_STRUCTURE",
      `${context} must be a plain object`,
    );
  }

  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new ManifestValidationError(
      "INVALID_STRUCTURE",
      `${context} must be a plain object without custom prototype`,
    );
  }

  const ownNames = Object.getOwnPropertyNames(value);
  for (const key of ownNames) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ManifestValidationError(
        "PROTOTYPE_POLLUTION",
        `${context} contains forbidden key "${key}"`,
      );
    }
    if (!allowedKeys.has(key)) {
      throw new ManifestValidationError(
        "UNKNOWN_FIELD",
        `${context} contains unsupported field "${key}"`,
      );
    }
  }

  return value as Record<string, unknown>;
}

function assertSafeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
  code: ManifestErrorCode,
  label: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ManifestValidationError(code, `${label} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new ManifestValidationError(
      code,
      `${label} must be between ${min} and ${max} (received ${value})`,
    );
  }
  return value;
}

function parseChunk(
  raw: unknown,
  expectedIndex: number,
  chunkSize: number,
): ChunkDescriptor {
  const obj = assertPlainObject(
    raw,
    `chunks[${expectedIndex}]`,
    ALLOWED_CHUNK_KEYS,
  );

  const index = obj["index"];
  if (
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index !== expectedIndex
  ) {
    throw new ManifestValidationError(
      "INVALID_CHUNK_INDEX",
      `chunks[${expectedIndex}].index must equal ${expectedIndex}`,
    );
  }

  const size = assertSafeIntegerInRange(
    obj["size"],
    MIN_CHUNK_SIZE_BYTES,
    chunkSize,
    "INVALID_CHUNK_SIZE",
    `chunks[${expectedIndex}].size`,
  );

  const sha256 = obj["sha256"];
  if (!isValidSha256Hex(sha256)) {
    throw new ManifestValidationError(
      "INVALID_CHUNK_HASH",
      `chunks[${expectedIndex}].sha256 must be a 64-character lowercase hex digest`,
    );
  }

  return Object.freeze({ index, size, sha256 });
}

function parseAdapters(
  raw: unknown,
  modelId: string,
): readonly AdapterDescriptor[] {
  if (!Array.isArray(raw)) {
    throw new ManifestValidationError(
      "INVALID_ADAPTER",
      "adapters must be an array",
    );
  }

  const seenIds = new Set<string>();
  const adapters: AdapterDescriptor[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const obj = assertPlainObject(raw[i], `adapters[${i}]`, ALLOWED_ADAPTER_KEYS);

    const adapterId = obj["adapterId"];
    if (!isSafeIdentifier(adapterId)) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `adapters[${i}].adapterId is invalid`,
      );
    }
    if (seenIds.has(adapterId)) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `duplicate adapterId "${adapterId}"`,
      );
    }
    seenIds.add(adapterId);

    const baseModelId = obj["baseModelId"];
    if (!isSafeIdentifier(baseModelId) || baseModelId !== modelId) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `adapters[${i}].baseModelId must match manifest modelId "${modelId}"`,
      );
    }

    const sha256 = obj["sha256"];
    if (!isValidSha256Hex(sha256)) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `adapters[${i}].sha256 must be a 64-character lowercase hex digest`,
      );
    }

    const rank = assertSafeIntegerInRange(
      obj["rank"],
      1,
      MAX_ADAPTER_RANK,
      "INVALID_ADAPTER",
      `adapters[${i}].rank`,
    );

    const shapeHash = obj["shapeHash"];
    if (shapeHash !== undefined && !isValidSha256Hex(shapeHash)) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `adapters[${i}].shapeHash must be a 64-character lowercase hex digest`,
      );
    }

    const evalReceiptHash = obj["evalReceiptHash"];
    if (evalReceiptHash !== undefined && !isValidSha256Hex(evalReceiptHash)) {
      throw new ManifestValidationError(
        "INVALID_ADAPTER",
        `adapters[${i}].evalReceiptHash must be a 64-character lowercase hex digest`,
      );
    }

    const descriptor: AdapterDescriptor = {
      adapterId,
      baseModelId,
      sha256,
      rank,
      ...(shapeHash !== undefined ? { shapeHash } : {}),
      ...(evalReceiptHash !== undefined ? { evalReceiptHash } : {}),
    };
    adapters.push(Object.freeze(descriptor));
  }

  return Object.freeze(adapters);
}

/**
 * Parses and validates a Manifest v1 JSON string or plain object.
 * Fails closed on any structural, integrity, bounds, or safety violation.
 */
export function parseManifest(input: unknown): ArtifactManifestV1 {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch {
      throw new ManifestValidationError(
        "INVALID_JSON",
        "manifest input is not valid JSON",
      );
    }
  }

  const obj = assertPlainObject(raw, "manifest", ALLOWED_MANIFEST_KEYS);

  const hasManifestVersion = Object.prototype.hasOwnProperty.call(
    obj,
    "manifestVersion",
  );
  const manifestVersion = hasManifestVersion
    ? obj["manifestVersion"]
    : MANIFEST_VERSION_1;
  if (manifestVersion !== MANIFEST_VERSION_1) {
    throw new ManifestValidationError(
      "UNSUPPORTED_VERSION",
      `unsupported manifestVersion "${String(manifestVersion)}"`,
    );
  }

  const modelId = obj["modelId"];
  if (!isSafeIdentifier(modelId)) {
    throw new ManifestValidationError(
      "INVALID_IDENTIFIER",
      "manifest.modelId must be a safe identifier",
    );
  }

  const version = obj["version"];
  if (!isSafeIdentifier(version)) {
    throw new ManifestValidationError(
      "INVALID_IDENTIFIER",
      "manifest.version must be a safe identifier",
    );
  }

  const chunkSize = assertSafeIntegerInRange(
    obj["chunkSize"],
    MIN_CHUNK_SIZE_BYTES,
    MAX_CHUNK_SIZE_BYTES,
    "INVALID_CHUNK_SIZE",
    "manifest.chunkSize",
  );

  const rawChunks = obj["chunks"];
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    throw new ManifestValidationError(
      "INVALID_CHUNKS",
      "manifest.chunks must be a non-empty array",
    );
  }

  const chunks: ChunkDescriptor[] = [];
  let computedTotalSize = 0;

  for (let i = 0; i < rawChunks.length; i += 1) {
    const chunk = parseChunk(rawChunks[i], i, chunkSize);
    computedTotalSize += chunk.size;
    if (!Number.isSafeInteger(computedTotalSize)) {
      throw new ManifestValidationError(
        "TOTAL_SIZE_MISMATCH",
        "manifest total size exceeds safe integer range",
      );
    }
    chunks.push(chunk);
  }

  const declaredTotalSize = obj["totalSize"];
  if (declaredTotalSize !== undefined) {
    if (
      typeof declaredTotalSize !== "number" ||
      !Number.isSafeInteger(declaredTotalSize) ||
      declaredTotalSize !== computedTotalSize
    ) {
      throw new ManifestValidationError(
        "TOTAL_SIZE_MISMATCH",
        `manifest.totalSize (${String(declaredTotalSize)}) does not match sum of chunk sizes (${computedTotalSize})`,
      );
    }
  }

  const adapters =
    obj["adapters"] !== undefined
      ? parseAdapters(obj["adapters"], modelId)
      : undefined;

  const manifest: ArtifactManifestV1 = {
    manifestVersion: MANIFEST_VERSION_1,
    modelId,
    version,
    chunkSize,
    totalSize: computedTotalSize,
    chunks: Object.freeze(chunks),
    ...(adapters !== undefined ? { adapters } : {}),
  };

  return Object.freeze(manifest);
}

/**
 * Non-throwing wrapper around `parseManifest`.
 */
export function safeParseManifest(input: unknown): ManifestParseResult {
  try {
    return { ok: true, value: parseManifest(input) };
  } catch (err) {
    if (err instanceof ManifestValidationError) {
      return { ok: false, error: err };
    }
    return {
      ok: false,
      error: new ManifestValidationError(
        "INVALID_STRUCTURE",
        "unexpected manifest validation failure",
      ),
    };
  }
}
