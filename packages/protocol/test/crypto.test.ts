import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_SIZE_BYTES,
  computeArtifactDigest,
  sha256Hex,
  verifyChunk,
} from "../src/index.js";

describe("Web Crypto SHA-256 chunk verification", () => {
  it("computes standard NIST SHA-256 test vectors", async () => {
    const emptyDigest = await sha256Hex(new Uint8Array(0));
    expect(emptyDigest).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );

    const abcDigest = await sha256Hex(new TextEncoder().encode("abc"));
    expect(abcDigest).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("verifies an intact 64 KiB chunk", async () => {
    const payload = new Uint8Array(MAX_CHUNK_SIZE_BYTES);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = i & 0xff;
    }
    const digest = await sha256Hex(payload);

    const result = await verifyChunk(payload, {
      index: 0,
      size: payload.byteLength,
      sha256: digest,
    });

    expect(result).toEqual({
      ok: true,
      index: 0,
      size: MAX_CHUNK_SIZE_BYTES,
      sha256: digest,
    });
  });

  it("fails closed on a single-bit tampered chunk", async () => {
    const payload = new TextEncoder().encode("verified model weights chunk");
    const digest = await sha256Hex(payload);

    const tampered = new Uint8Array(payload);
    tampered[0] = (tampered[0]! ^ 0x01) & 0xff;

    const result = await verifyChunk(tampered, {
      index: 0,
      size: payload.byteLength,
      sha256: digest,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("DIGEST_MISMATCH");
      expect(result.expectedSha256).toBe(digest);
      expect(result.actualSha256).toBeDefined();
      expect(result.actualSha256).not.toBe(digest);
    }
  });

  it("fails closed on oversized chunks (> 64 KiB)", async () => {
    const oversized = new Uint8Array(MAX_CHUNK_SIZE_BYTES + 1);
    const validHash = "a".repeat(64);

    const result = await verifyChunk(oversized, {
      index: 0,
      size: MAX_CHUNK_SIZE_BYTES,
      sha256: validHash,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("CHUNK_OVERSIZED");
    }
  });

  it("fails closed on size mismatch and invalid expected descriptor", async () => {
    const payload = new Uint8Array(32);
    const digest = await sha256Hex(payload);

    const sizeMismatch = await verifyChunk(payload.subarray(0, 16), {
      index: 0,
      size: 32,
      sha256: digest,
    });
    expect(sizeMismatch.ok).toBe(false);
    if (!sizeMismatch.ok) {
      expect(sizeMismatch.reason).toBe("SIZE_MISMATCH");
    }

    const badDescriptor = await verifyChunk(payload, {
      index: 0,
      size: MAX_CHUNK_SIZE_BYTES + 1,
      sha256: digest,
    });
    expect(badDescriptor.ok).toBe(false);
    if (!badDescriptor.ok) {
      expect(badDescriptor.reason).toBe("INVALID_EXPECTED_DESCRIPTOR");
    }
  });

  it("computes deterministic artifact digests over ordered chunks", async () => {
    const c0 = new TextEncoder().encode("chunk-zero");
    const c1 = new TextEncoder().encode("chunk-one");
    const h0 = await sha256Hex(c0);
    const h1 = await sha256Hex(c1);

    const d1 = await computeArtifactDigest([
      { index: 0, size: c0.byteLength, sha256: h0 },
      { index: 1, size: c1.byteLength, sha256: h1 },
    ]);
    const d2 = await computeArtifactDigest([
      { index: 0, size: c0.byteLength, sha256: h0 },
      { index: 1, size: c1.byteLength, sha256: h1 },
    ]);
    const dSwapped = await computeArtifactDigest([
      { index: 0, size: c1.byteLength, sha256: h1 },
      { index: 1, size: c0.byteLength, sha256: h0 },
    ]);

    expect(d1).toBe(d2);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).not.toBe(dSwapped);
  });
});
