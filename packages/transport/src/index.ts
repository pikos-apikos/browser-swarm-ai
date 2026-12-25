export {
  FRAME_HEADER_BYTES,
  FRAME_MAGIC,
  FRAME_VERSION,
  FrameType,
  MAX_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
  type FrameTypeCode,
  type SwarmFrame,
} from "./framing.js";

export {
  InferenceRpcError,
  decodeInferChunkPayload,
  decodeInferCompletePayload,
  decodeInferErrorPayload,
  decodeInferRequestPayload,
  encodeInferChunkFrame,
  encodeInferCompleteFrame,
  encodeInferErrorFrame,
  encodeInferRequestFrame,
  validateInferTimeoutMs,
  verifyInferenceResponseIntegrity,
  type InferChunkPayload,
  type InferCompletePayload,
  type InferErrorPayload,
  type InferHandlerResult,
  type InferRequestPayload,
  type InferenceRpcErrorCode,
  type LocalFallbackInferenceResult,
  type RemoteInferenceResult,
} from "./inference-rpc.js";

export {
  MultiChannelPacer,
  SctpChannelPacer,
  type DataChannelLike,
  type PacerMetrics,
  type PacingState,
  type SctpChannelPacerOptions,
} from "./pacer.js";

export {
  assembleVerifiedArtifact,
  downloadVerifiedArtifact,
  type ChunkVerifiedEvent,
  type CorruptChunkEvent,
  type FallbackMode,
  type PeerChunkSource,
  type SwarmDownloadOptions,
  type SwarmDownloadResult,
} from "./scheduler.js";

export {
  WebRtcSwarmClient,
  type DirectoryEntry,
  type DirectoryMode,
  type DirectoryModelAnnouncement,
  type WebRtcSwarmClientOptions,
} from "./webrtc-client.js";
