import {
  MAX_CHUNK_SIZE_BYTES,
  parseManifest,
  sha256Hex,
  type ArtifactManifestV1,
} from "@browser-swarm-ai/protocol";

export const REAL_MODEL_ID = "model:mobilenet-v3-small-wi8";
export const REAL_MODEL_VERSION = "1.0.0";
export const REAL_MODEL_CHUNK_SIZE = MAX_CHUNK_SIZE_BYTES;
export const REAL_MODEL_EXPECTED_SHA256 =
  "a93f73c57e09b1f0224ee9965ae92af6c7da16373b2b02f9db232721f5b0ced6";

export function sliceModelChunk(
  modelBytes: Uint8Array,
  chunkIndex: number,
  chunkSize = REAL_MODEL_CHUNK_SIZE,
): Uint8Array {
  const start = chunkIndex * chunkSize;
  const end = Math.min(start + chunkSize, modelBytes.byteLength);
  return modelBytes.subarray(start, end);
}

export async function buildManifestFromModelBytes(
  modelBytes: Uint8Array,
  options: {
    readonly modelId?: string;
    readonly version?: string;
    readonly chunkSize?: number;
  } = {},
): Promise<ArtifactManifestV1> {
  const chunkSize = options.chunkSize ?? REAL_MODEL_CHUNK_SIZE;
  const chunkCount = Math.ceil(modelBytes.byteLength / chunkSize);
  const chunks = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const slice = sliceModelChunk(modelBytes, i, chunkSize);
    const digest = await sha256Hex(slice);
    chunks.push({
      index: i,
      size: slice.byteLength,
      sha256: digest,
    });
  }

  return parseManifest({
    manifestVersion: "1",
    modelId: options.modelId ?? REAL_MODEL_ID,
    version: options.version ?? REAL_MODEL_VERSION,
    chunkSize,
    totalSize: modelBytes.byteLength,
    chunks,
  });
}
