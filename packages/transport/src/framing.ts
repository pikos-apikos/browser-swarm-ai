import { MAX_CHUNK_SIZE_BYTES } from "@browser-swarm-ai/protocol";

export const FRAME_MAGIC = 0x4253; // "BS"
export const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 12;
export const MAX_FRAME_BYTES = FRAME_HEADER_BYTES + MAX_CHUNK_SIZE_BYTES;

export const FrameType = {
  CHUNK_REQUEST: 1,
  CHUNK_RESPONSE: 2,
  CHUNK_NOT_FOUND: 3,
  INFER_REQUEST: 10,
  INFER_CHUNK: 11,
  INFER_COMPLETE: 12,
  INFER_ERROR: 13,
} as const;

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export type SwarmFrame =
  | { readonly type: typeof FrameType.CHUNK_REQUEST; readonly chunkIndex: number }
  | {
      readonly type: typeof FrameType.CHUNK_RESPONSE;
      readonly chunkIndex: number;
      readonly payload: Uint8Array;
    }
  | { readonly type: typeof FrameType.CHUNK_NOT_FOUND; readonly chunkIndex: number }
  | {
      readonly type:
        | typeof FrameType.INFER_REQUEST
        | typeof FrameType.INFER_CHUNK
        | typeof FrameType.INFER_COMPLETE
        | typeof FrameType.INFER_ERROR;
      readonly chunkIndex: number;
      readonly payload: Uint8Array;
    };

function hasPayload(type: FrameTypeCode): boolean {
  return (
    type === FrameType.CHUNK_RESPONSE ||
    type === FrameType.INFER_REQUEST ||
    type === FrameType.INFER_CHUNK ||
    type === FrameType.INFER_COMPLETE ||
    type === FrameType.INFER_ERROR
  );
}

export function encodeFrame(frame: SwarmFrame): Uint8Array {
  if (
    !Number.isSafeInteger(frame.chunkIndex) ||
    frame.chunkIndex < 0 ||
    frame.chunkIndex > 0xffffffff
  ) {
    throw new Error(`invalid chunkIndex: ${frame.chunkIndex}`);
  }

  const payload = hasPayload(frame.type)
    ? (frame as { readonly payload: Uint8Array }).payload
    : new Uint8Array(0);
  if (payload.byteLength > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(
      `frame payload (${payload.byteLength}) exceeds MAX_CHUNK_SIZE_BYTES (${MAX_CHUNK_SIZE_BYTES})`,
    );
  }

  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint16(0, FRAME_MAGIC, false);
  view.setUint8(2, FRAME_VERSION);
  view.setUint8(3, frame.type);
  view.setUint32(4, frame.chunkIndex, false);
  view.setUint32(8, payload.byteLength, false);

  if (payload.byteLength > 0) {
    out.set(payload, FRAME_HEADER_BYTES);
  }
  return out;
}

export function decodeFrame(raw: ArrayBuffer | Uint8Array): SwarmFrame {
  const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
  if (bytes.byteLength < FRAME_HEADER_BYTES || bytes.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`invalid frame byteLength: ${bytes.byteLength}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint16(0, false);
  if (magic !== FRAME_MAGIC) {
    throw new Error("invalid frame magic");
  }
  const version = view.getUint8(2);
  if (version !== FRAME_VERSION) {
    throw new Error(`unsupported frame version: ${version}`);
  }
  const type = view.getUint8(3);
  const chunkIndex = view.getUint32(4, false);
  const payloadLength = view.getUint32(8, false);

  if (payloadLength > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(`frame payload exceeds 64 KiB cap: ${payloadLength}`);
  }
  if (bytes.byteLength !== FRAME_HEADER_BYTES + payloadLength) {
    throw new Error("frame payloadLength does not match actual buffer length");
  }

  if (type === FrameType.CHUNK_REQUEST) {
    if (payloadLength !== 0) {
      throw new Error("CHUNK_REQUEST must have empty payload");
    }
    return { type: FrameType.CHUNK_REQUEST, chunkIndex };
  }

  if (type === FrameType.CHUNK_NOT_FOUND) {
    if (payloadLength !== 0) {
      throw new Error("CHUNK_NOT_FOUND must have empty payload");
    }
    return { type: FrameType.CHUNK_NOT_FOUND, chunkIndex };
  }

  if (
    type === FrameType.CHUNK_RESPONSE ||
    type === FrameType.INFER_REQUEST ||
    type === FrameType.INFER_CHUNK ||
    type === FrameType.INFER_COMPLETE ||
    type === FrameType.INFER_ERROR
  ) {
    const payload = bytes.slice(FRAME_HEADER_BYTES);
    return { type, chunkIndex, payload };
  }

  throw new Error(`unknown frame type: ${type}`);
}
