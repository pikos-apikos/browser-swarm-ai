/**
 * Browser WebRTC SCTP transport and integrity constants.
 *
 * Chrome and Firefox enforce a 128 KiB SCTP window size; chunks are capped
 * at 64 KiB (65,536 bytes) to leave headroom for protocol framing and pacing.
 */
export const SCTP_WINDOW_BYTES = 131_072;
export const MAX_CHUNK_SIZE_BYTES = 65_536;
export const MIN_CHUNK_SIZE_BYTES = 1;
export const DEFAULT_BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES = 65_536;

export const SHA256_HEX_LENGTH = 64;
export const MAX_IDENTIFIER_LENGTH = 128;
export const MAX_ADAPTER_RANK = 256;

export const DEFAULT_DIRECTORY_HEARTBEAT_TTL_MS = 30_000;
export const MAX_INFER_PROMPT_BYTES = 16_384;
export const MAX_INFER_RESPONSE_BYTES = 61_440;
export const MIN_INFER_TIMEOUT_MS = 500;
export const DEFAULT_INFER_TIMEOUT_MS = 30_000;
export const MAX_INFER_CHUNKS = 256;
export const MAX_CONCURRENT_INFERENCES = 4;

export const MANIFEST_VERSION_1 = "1" as const;
