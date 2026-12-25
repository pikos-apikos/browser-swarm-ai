import { describe, expect, it } from "vitest";
import {
  MAX_INFER_PROMPT_BYTES,
  sha256Hex,
} from "@browser-swarm-ai/protocol";
import {
  FrameType,
  decodeFrame,
  decodeInferChunkPayload,
  decodeInferCompletePayload,
  decodeInferErrorPayload,
  decodeInferRequestPayload,
  encodeInferChunkFrame,
  encodeInferCompleteFrame,
  encodeInferErrorFrame,
  encodeInferRequestFrame,
  verifyInferenceResponseIntegrity,
} from "../src/index.js";

describe("@browser-swarm-ai/transport Mode A remote inference RPC", () => {
  it("encodes and decodes INFER_REQUEST / INFER_CHUNK / INFER_COMPLETE / INFER_ERROR frames within 64 KiB cap", async () => {
    const reqFrame = encodeInferRequestFrame({
      requestId: "req-1",
      modelId: "model:demo-q8",
      prompt: "Hello remote full-worker",
      maxTokens: 64,
    });
    const decodedReqFrame = decodeFrame(reqFrame);
    expect(decodedReqFrame.type).toBe(FrameType.INFER_REQUEST);
    if (decodedReqFrame.type === FrameType.INFER_REQUEST) {
      const payload = decodeInferRequestPayload(decodedReqFrame.payload);
      expect(payload.requestId).toBe("req-1");
      expect(payload.prompt).toBe("Hello remote full-worker");
      expect(payload.maxTokens).toBe(64);
    }

    const chunkFrame = encodeInferChunkFrame({
      requestId: "req-1",
      seq: 0,
      delta: "[wasm-fallback] ok",
    });
    const decodedChunk = decodeFrame(chunkFrame);
    expect(decodedChunk.type).toBe(FrameType.INFER_CHUNK);
    if (decodedChunk.type === FrameType.INFER_CHUNK) {
      const payload = decodeInferChunkPayload(decodedChunk.payload);
      expect(payload.delta).toBe("[wasm-fallback] ok");
    }

    const outputText = "[wasm-fallback] ok";
    const responseSha256 = await sha256Hex(new TextEncoder().encode(outputText));
    const completeFrame = encodeInferCompleteFrame({
      requestId: "req-1",
      modelId: "model:demo-q8",
      modelDigest: "a".repeat(64),
      backend: "wasm-fallback",
      outputText,
      responseSha256,
      elapsedMs: 12,
    });
    const decodedComplete = decodeFrame(completeFrame);
    expect(decodedComplete.type).toBe(FrameType.INFER_COMPLETE);
    if (decodedComplete.type === FrameType.INFER_COMPLETE) {
      const payload = decodeInferCompletePayload(decodedComplete.payload);
      const check = await verifyInferenceResponseIntegrity(payload, [outputText]);
      expect(check.ok).toBe(true);
    }

    const errFrame = encodeInferErrorFrame({
      requestId: "req-1",
      code: "WORKER_INACTIVE",
      message: "worker tab is hidden",
    });
    const decodedErr = decodeFrame(errFrame);
    expect(decodedErr.type).toBe(FrameType.INFER_ERROR);
    if (decodedErr.type === FrameType.INFER_ERROR) {
      const payload = decodeInferErrorPayload(decodedErr.payload);
      expect(payload.code).toBe("WORKER_INACTIVE");
    }
  });

  it("rejects oversized prompts and prototype-polluted JSON payloads fail-closed", () => {
    expect(() =>
      encodeInferRequestFrame({
        requestId: "req-big",
        modelId: "model:demo-q8",
        prompt: "x".repeat(MAX_INFER_PROMPT_BYTES + 1),
      }),
    ).toThrow(/exceeds bounds/);

    const polluted = new TextEncoder().encode(
      `{"requestId":"req-1","modelId":"model:demo","prompt":"hi","__proto__":{"polluted":true}}`,
    );
    expect(() => decodeInferRequestPayload(polluted)).toThrow(/forbidden key/);
  });

  it("rejects tampered response outputText or mismatched streamed chunks in verifyInferenceResponseIntegrity", async () => {
    const outputText = "[wasm-fallback] concept=verified";
    const validSha = await sha256Hex(new TextEncoder().encode(outputText));

    const tampered = await verifyInferenceResponseIntegrity({
      requestId: "req-2",
      modelId: "model:demo-q8",
      modelDigest: "a".repeat(64),
      backend: "wasm-fallback",
      outputText: `${outputText}!`,
      responseSha256: validSha,
      elapsedMs: 5,
    });
    expect(tampered.ok).toBe(false);

    const mismatchedChunks = await verifyInferenceResponseIntegrity(
      {
        requestId: "req-2",
        modelId: "model:demo-q8",
        modelDigest: "a".repeat(64),
        backend: "wasm-fallback",
        outputText,
        responseSha256: validSha,
        elapsedMs: 5,
      },
      ["[wasm-fallback] ", "different"],
    );
    expect(mismatchedChunks.ok).toBe(false);
  });
});
