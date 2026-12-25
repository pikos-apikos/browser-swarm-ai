import { describe, expect, it } from "vitest";
import {
  DEFAULT_INFER_TIMEOUT_MS,
  MAX_INFER_PROMPT_BYTES,
  MAX_INFER_RESPONSE_BYTES,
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
  validateInferTimeoutMs,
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
      const check = await verifyInferenceResponseIntegrity(
        payload,
        [outputText],
        { expectedModelId: "model:demo-q8", maxTimeoutMs: 5_000 },
      );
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

  it("encodes and decodes a full MAX_INFER_RESPONSE_BYTES (61,440-byte) response cleanly inside the 64 KiB SCTP frame", async () => {
    const maxOutput = "a".repeat(MAX_INFER_RESPONSE_BYTES);
    const responseSha256 = await sha256Hex(new TextEncoder().encode(maxOutput));
    const frame = encodeInferCompleteFrame({
      requestId: "req-max-size",
      modelId: "model:demo-q8",
      modelDigest: "b".repeat(64),
      backend: "wasm-fallback",
      outputText: maxOutput,
      responseSha256,
      elapsedMs: 100,
    });
    const decoded = decodeFrame(frame);
    expect(decoded.type).toBe(FrameType.INFER_COMPLETE);
    if (decoded.type === FrameType.INFER_COMPLETE) {
      const payload = decodeInferCompletePayload(decoded.payload);
      expect(payload.outputText.length).toBe(MAX_INFER_RESPONSE_BYTES);
      const check = await verifyInferenceResponseIntegrity(payload);
      expect(check.ok).toBe(true);
    }
  });

  it("rejects oversized prompts, non-string prompts, bad maxTokens, empty chunks, and prototype pollution fail-closed", () => {
    expect(() =>
      encodeInferRequestFrame({
        requestId: "req-big",
        modelId: "model:demo-q8",
        prompt: "x".repeat(MAX_INFER_PROMPT_BYTES + 1),
      }),
    ).toThrow(/exceeds bounds/);

    expect(() =>
      encodeInferRequestFrame({
        requestId: "req-nonstring",
        modelId: "model:demo-q8",
        prompt: 42 as unknown as string,
      }),
    ).toThrow(/prompt must be a string/);

    expect(() =>
      encodeInferRequestFrame({
        requestId: "req-bad-tokens",
        modelId: "model:demo-q8",
        prompt: "hi",
        maxTokens: Number.NaN,
      }),
    ).toThrow(/maxTokens/);

    expect(() =>
      encodeInferChunkFrame({
        requestId: "req-empty-chunk",
        seq: 0,
        delta: "",
      }),
    ).toThrow(/non-empty/);

    const emptyChunkBytes = new TextEncoder().encode(
      JSON.stringify({ requestId: "req-1", seq: 0, delta: "" }),
    );
    expect(() => decodeInferChunkPayload(emptyChunkBytes)).toThrow(/empty delta/);

    const polluted = new TextEncoder().encode(
      `{"requestId":"req-1","modelId":"model:demo","prompt":"hi","__proto__":{"polluted":true}}`,
    );
    expect(() => decodeInferRequestPayload(polluted)).toThrow(/forbidden key/);
  });

  it("enforces timeout clamping, elapsedMs bounds, modelId binding, and SHA-256 integrity fail-closed", async () => {
    expect(() => validateInferTimeoutMs(Number.NaN)).toThrow();
    expect(() => validateInferTimeoutMs(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => validateInferTimeoutMs(0)).toThrow();
    expect(validateInferTimeoutMs(100)).toBe(500);
    expect(validateInferTimeoutMs(999_999)).toBe(DEFAULT_INFER_TIMEOUT_MS);

    const outputText = "[wasm-fallback] concept=verified";
    const validSha = await sha256Hex(new TextEncoder().encode(outputText));

    // Rejects tampered outputText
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

    // Rejects mismatched modelId
    const wrongModel = await verifyInferenceResponseIntegrity(
      {
        requestId: "req-2",
        modelId: "model:other",
        modelDigest: "a".repeat(64),
        backend: "wasm-fallback",
        outputText,
        responseSha256: validSha,
        elapsedMs: 5,
      },
      undefined,
      { expectedModelId: "model:demo-q8" },
    );
    expect(wrongModel.ok).toBe(false);

    // Rejects elapsedMs > maxTimeoutMs
    const overTimeout = await verifyInferenceResponseIntegrity(
      {
        requestId: "req-2",
        modelId: "model:demo-q8",
        modelDigest: "a".repeat(64),
        backend: "wasm-fallback",
        outputText,
        responseSha256: validSha,
        elapsedMs: 6_000,
      },
      undefined,
      { maxTimeoutMs: 5_000 },
    );
    expect(overTimeout.ok).toBe(false);

    // Rejects mismatched streamed chunks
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
