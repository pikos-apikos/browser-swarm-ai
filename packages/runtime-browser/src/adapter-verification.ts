import {
  MANIFEST_VERSION_1,
  MAX_ADAPTER_RANK,
  isSafeIdentifier,
  isValidSha256Hex,
  sha256Hex,
} from "@browser-swarm-ai/protocol";

export const MAX_ADAPTER_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_ADAPTER_DIMENSION = 65_536;
export const MAX_TARGET_MODULES = 64;

export type AdapterDtype = "f16" | "f32" | "q8" | "q4";

export type AdapterErrorCode =
  | "INVALID_JSON"
  | "INVALID_STRUCTURE"
  | "PROTOTYPE_POLLUTION"
  | "UNSUPPORTED_VERSION"
  | "UNKNOWN_FIELD"
  | "INVALID_IDENTIFIER"
  | "INVALID_DIGEST"
  | "INVALID_RANK"
  | "INVALID_SIZE"
  | "INVALID_SHAPE"
  | "INVALID_TARGET_MODULES"
  | "BASE_MODEL_MISMATCH"
  | "BYTES_DIGEST_MISMATCH"
  | "RECEIPT_VERIFICATION_FAILED";

export class AdapterValidationError extends Error {
  public readonly code: AdapterErrorCode;

  public constructor(code: AdapterErrorCode, message: string) {
    super(message);
    this.name = "AdapterValidationError";
    this.code = code;
  }
}

export interface AdapterShape {
  readonly inputDim: number;
  readonly outputDim: number;
  readonly dtype: AdapterDtype;
}

/**
 * Content-addressed LoRA / bounded adaptation manifest contract.
 * Strictly zero tokenomics fields; optional `verifierReceiptDigest` hooks into
 * external zero-AI verification boundaries (e.g. Pnyx/Verify proofs).
 */
export interface AdapterManifestV1 {
  readonly manifestVersion: typeof MANIFEST_VERSION_1;
  readonly adapterId: string;
  readonly baseModelId: string;
  readonly baseModelDigest: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly rank: number;
  readonly targetModules: readonly string[];
  readonly shape: AdapterShape;
  readonly shapeHash?: string;
  readonly verifierReceiptDigest?: string;
}

export type AdapterManifestParseResult =
  | { readonly ok: true; readonly value: AdapterManifestV1 }
  | { readonly ok: false; readonly error: AdapterValidationError };

export type ExternalReceiptVerifier = (
  receiptDigest: string,
  manifest: AdapterManifestV1,
) => Promise<boolean> | boolean;

export type AdapterVerificationResult =
  | {
      readonly ok: true;
      readonly adapterId: string;
      readonly sha256: string;
      readonly baseModelDigest: string;
      readonly receiptVerified: boolean;
    }
  | {
      readonly ok: false;
      readonly code: AdapterErrorCode;
      readonly reason: string;
    };

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_DTYPES = new Set<AdapterDtype>(["f16", "f32", "q8", "q4"]);

const ALLOWED_ADAPTER_MANIFEST_KEYS = new Set([
  "manifestVersion",
  "adapterId",
  "baseModelId",
  "baseModelDigest",
  "sha256",
  "sizeBytes",
  "rank",
  "targetModules",
  "shape",
  "shapeHash",
  "verifierReceiptDigest",
]);

const ALLOWED_SHAPE_KEYS = new Set(["inputDim", "outputDim", "dtype"]);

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

function assertPlainObject(
  value: unknown,
  context: string,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AdapterValidationError(
      "INVALID_STRUCTURE",
      `${context} must be a plain object`,
    );
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new AdapterValidationError(
      "INVALID_STRUCTURE",
      `${context} must not have a custom prototype`,
    );
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new AdapterValidationError(
        "PROTOTYPE_POLLUTION",
        `${context} contains forbidden key "${key}"`,
      );
    }
    if (!allowedKeys.has(key)) {
      throw new AdapterValidationError(
        "UNKNOWN_FIELD",
        `${context} contains unsupported field "${key}"`,
      );
    }
  }
  return value as Record<string, unknown>;
}

function assertSafeIntInRange(
  value: unknown,
  min: number,
  max: number,
  code: AdapterErrorCode,
  label: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new AdapterValidationError(code, `${label} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new AdapterValidationError(
      code,
      `${label} must be between ${min} and ${max}`,
    );
  }
  return value;
}

export function parseAdapterManifest(input: unknown): AdapterManifestV1 {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch {
      throw new AdapterValidationError(
        "INVALID_JSON",
        "adapter manifest is not valid JSON",
      );
    }
  }

  const obj = assertPlainObject(
    raw,
    "adapterManifest",
    ALLOWED_ADAPTER_MANIFEST_KEYS,
  );

  const manifestVersion = Object.prototype.hasOwnProperty.call(
    obj,
    "manifestVersion",
  )
    ? obj["manifestVersion"]
    : MANIFEST_VERSION_1;
  if (manifestVersion !== MANIFEST_VERSION_1) {
    throw new AdapterValidationError(
      "UNSUPPORTED_VERSION",
      `unsupported adapter manifestVersion "${String(manifestVersion)}"`,
    );
  }

  const adapterId = obj["adapterId"];
  if (!isSafeIdentifier(adapterId)) {
    throw new AdapterValidationError(
      "INVALID_IDENTIFIER",
      "adapterId must be a safe identifier",
    );
  }

  const baseModelId = obj["baseModelId"];
  if (!isSafeIdentifier(baseModelId)) {
    throw new AdapterValidationError(
      "INVALID_IDENTIFIER",
      "baseModelId must be a safe identifier",
    );
  }

  const baseModelDigest = obj["baseModelDigest"];
  if (!isValidSha256Hex(baseModelDigest)) {
    throw new AdapterValidationError(
      "INVALID_DIGEST",
      "baseModelDigest must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const sha256 = obj["sha256"];
  if (!isValidSha256Hex(sha256)) {
    throw new AdapterValidationError(
      "INVALID_DIGEST",
      "sha256 must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const sizeBytes = assertSafeIntInRange(
    obj["sizeBytes"],
    1,
    MAX_ADAPTER_BYTES,
    "INVALID_SIZE",
    "sizeBytes",
  );

  const rank = assertSafeIntInRange(
    obj["rank"],
    1,
    MAX_ADAPTER_RANK,
    "INVALID_RANK",
    "rank",
  );

  const rawModules = obj["targetModules"];
  if (
    !Array.isArray(rawModules) ||
    rawModules.length === 0 ||
    rawModules.length > MAX_TARGET_MODULES
  ) {
    throw new AdapterValidationError(
      "INVALID_TARGET_MODULES",
      "targetModules must be a non-empty array of safe identifiers",
    );
  }
  const seenModules = new Set<string>();
  const targetModules: string[] = [];
  for (let i = 0; i < rawModules.length; i += 1) {
    const mod = rawModules[i];
    if (!isSafeIdentifier(mod)) {
      throw new AdapterValidationError(
        "INVALID_TARGET_MODULES",
        `targetModules[${i}] must be a safe identifier`,
      );
    }
    if (!seenModules.has(mod)) {
      seenModules.add(mod);
      targetModules.push(mod);
    }
  }

  const shapeObj = assertPlainObject(
    obj["shape"],
    "adapterManifest.shape",
    ALLOWED_SHAPE_KEYS,
  );
  const inputDim = assertSafeIntInRange(
    shapeObj["inputDim"],
    1,
    MAX_ADAPTER_DIMENSION,
    "INVALID_SHAPE",
    "shape.inputDim",
  );
  const outputDim = assertSafeIntInRange(
    shapeObj["outputDim"],
    1,
    MAX_ADAPTER_DIMENSION,
    "INVALID_SHAPE",
    "shape.outputDim",
  );
  const dtype = shapeObj["dtype"];
  if (typeof dtype !== "string" || !VALID_DTYPES.has(dtype as AdapterDtype)) {
    throw new AdapterValidationError(
      "INVALID_SHAPE",
      "shape.dtype must be one of f16, f32, q8, q4",
    );
  }
  if (rank > Math.min(inputDim, outputDim)) {
    throw new AdapterValidationError(
      "INVALID_SHAPE",
      `adapter rank (${rank}) exceeds min(inputDim, outputDim)`,
    );
  }

  const shapeHash = obj["shapeHash"];
  if (shapeHash !== undefined && !isValidSha256Hex(shapeHash)) {
    throw new AdapterValidationError(
      "INVALID_DIGEST",
      "shapeHash must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  const verifierReceiptDigest = obj["verifierReceiptDigest"];
  if (
    verifierReceiptDigest !== undefined &&
    !isValidSha256Hex(verifierReceiptDigest)
  ) {
    throw new AdapterValidationError(
      "INVALID_DIGEST",
      "verifierReceiptDigest must be a 64-character lowercase SHA-256 hex digest",
    );
  }

  return Object.freeze({
    manifestVersion: MANIFEST_VERSION_1,
    adapterId,
    baseModelId,
    baseModelDigest,
    sha256,
    sizeBytes,
    rank,
    targetModules: Object.freeze(targetModules),
    shape: Object.freeze({
      inputDim,
      outputDim,
      dtype: dtype as AdapterDtype,
    }),
    ...(shapeHash !== undefined ? { shapeHash } : {}),
    ...(verifierReceiptDigest !== undefined ? { verifierReceiptDigest } : {}),
  });
}

export function safeParseAdapterManifest(
  input: unknown,
): AdapterManifestParseResult {
  try {
    return { ok: true, value: parseAdapterManifest(input) };
  } catch (err) {
    if (err instanceof AdapterValidationError) {
      return { ok: false, error: err };
    }
    return {
      ok: false,
      error: new AdapterValidationError(
        "INVALID_STRUCTURE",
        "unexpected adapter manifest validation failure",
      ),
    };
  }
}

/**
 * Verifies adapter bytes against an `AdapterManifestV1`, checking:
 * 1. Full structural/bounds/rank/shape validation via `safeParseAdapterManifest`
 * 2. Base-model digest compatibility
 * 3. Exact byte-length and max adapter size bounds
 * 4. Web Crypto SHA-256 content hash
 * 5. Fail-closed external verifier receipt digest hook (Pnyx/Verify compatible):
 *    when `verifierReceiptDigest` is declared, an `externalReceiptVerifier` MUST
 *    be provided and return true without throwing.
 */
export async function verifyAdapterBytes(
  manifest: AdapterManifestV1,
  adapterBytes: Uint8Array,
  loadedBaseModelDigest: string,
  options: {
    readonly externalReceiptVerifier?: ExternalReceiptVerifier;
  } = {},
): Promise<AdapterVerificationResult> {
  const parsedManifest = safeParseAdapterManifest(manifest);
  if (!parsedManifest.ok) {
    return {
      ok: false,
      code: parsedManifest.error.code,
      reason: parsedManifest.error.message,
    };
  }
  const validated = parsedManifest.value;

  if (!isValidSha256Hex(loadedBaseModelDigest)) {
    return {
      ok: false,
      code: "INVALID_DIGEST",
      reason: "loadedBaseModelDigest is not a valid SHA-256 hex digest",
    };
  }

  if (!constantTimeEqual(validated.baseModelDigest, loadedBaseModelDigest)) {
    return {
      ok: false,
      code: "BASE_MODEL_MISMATCH",
      reason: "adapter baseModelDigest does not match loaded base model digest",
    };
  }

  if (
    adapterBytes.byteLength !== validated.sizeBytes ||
    adapterBytes.byteLength < 1 ||
    adapterBytes.byteLength > MAX_ADAPTER_BYTES
  ) {
    return {
      ok: false,
      code: "INVALID_SIZE",
      reason: `adapter byteLength (${adapterBytes.byteLength}) does not match declared sizeBytes (${validated.sizeBytes})`,
    };
  }

  const actualSha256 = await sha256Hex(adapterBytes);
  if (!constantTimeEqual(actualSha256, validated.sha256)) {
    return {
      ok: false,
      code: "BYTES_DIGEST_MISMATCH",
      reason: "adapter bytes SHA-256 does not match manifest sha256",
    };
  }

  let receiptVerified = false;
  if (validated.verifierReceiptDigest !== undefined) {
    if (typeof options.externalReceiptVerifier !== "function") {
      return {
        ok: false,
        code: "RECEIPT_VERIFICATION_FAILED",
        reason:
          "verifierReceiptDigest is present but no externalReceiptVerifier was provided",
      };
    }
    try {
      const verified = await options.externalReceiptVerifier(
        validated.verifierReceiptDigest,
        validated,
      );
      if (verified !== true) {
        return {
          ok: false,
          code: "RECEIPT_VERIFICATION_FAILED",
          reason: "external verifier rejected verifierReceiptDigest",
        };
      }
      receiptVerified = true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: "RECEIPT_VERIFICATION_FAILED",
        reason: `external verifier threw while checking receipt: ${detail}`,
      };
    }
  }

  return {
    ok: true,
    adapterId: validated.adapterId,
    sha256: actualSha256,
    baseModelDigest: validated.baseModelDigest,
    receiptVerified,
  };
}
