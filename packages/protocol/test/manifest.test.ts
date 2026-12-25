import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_SIZE_BYTES,
  ManifestValidationError,
  parseManifest,
  safeParseManifest,
} from "../src/index.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);

function makeValidManifest() {
  return {
    manifestVersion: "1" as const,
    modelId: "model:qwen-small-q4",
    version: "1.0.0",
    chunkSize: MAX_CHUNK_SIZE_BYTES,
    totalSize: MAX_CHUNK_SIZE_BYTES + 1024,
    chunks: [
      { index: 0, size: MAX_CHUNK_SIZE_BYTES, sha256: HASH_A },
      { index: 1, size: 1024, sha256: HASH_B },
    ],
  };
}

describe("parseManifest / safeParseManifest", () => {
  it("parses a valid Manifest v1 object and computes/verifies totalSize", () => {
    const manifest = parseManifest(makeValidManifest());
    expect(manifest.manifestVersion).toBe("1");
    expect(manifest.modelId).toBe("model:qwen-small-q4");
    expect(manifest.chunkSize).toBe(65_536);
    expect(manifest.totalSize).toBe(66_560);
    expect(manifest.chunks).toHaveLength(2);
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.chunks)).toBe(true);
  });

  it("parses a valid JSON string manifest with omitted optional fields", () => {
    const rawJson = JSON.stringify({
      modelId: "model:tiny-demo",
      version: "0.1.0",
      chunkSize: 4096,
      chunks: [{ index: 0, size: 2048, sha256: HASH_A }],
    });

    const result = safeParseManifest(rawJson);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.manifestVersion).toBe("1");
      expect(result.value.totalSize).toBe(2048);
      expect(result.value.adapters).toBeUndefined();
    }
  });

  it("validates optional LoRA adapter descriptors with verify-rust hooks", () => {
    const manifest = parseManifest({
      ...makeValidManifest(),
      adapters: [
        {
          adapterId: "lora:personalization-v1",
          baseModelId: "model:qwen-small-q4",
          sha256: HASH_C,
          rank: 16,
          shapeHash: HASH_D,
          evalReceiptHash: HASH_A,
        },
      ],
    });

    expect(manifest.adapters).toHaveLength(1);
    expect(manifest.adapters?.[0]).toEqual({
      adapterId: "lora:personalization-v1",
      baseModelId: "model:qwen-small-q4",
      sha256: HASH_C,
      rank: 16,
      shapeHash: HASH_D,
      evalReceiptHash: HASH_A,
    });

    // Optional shapeHash and evalReceiptHash may be omitted cleanly
    const omittedHooks = parseManifest({
      ...makeValidManifest(),
      adapters: [
        {
          adapterId: "lora:minimal-v1",
          baseModelId: "model:qwen-small-q4",
          sha256: HASH_C,
          rank: 8,
        },
      ],
    });
    expect(omittedHooks.adapters?.[0]).toEqual({
      adapterId: "lora:minimal-v1",
      baseModelId: "model:qwen-small-q4",
      sha256: HASH_C,
      rank: 8,
    });
    expect(omittedHooks.adapters?.[0]?.shapeHash).toBeUndefined();
    expect(omittedHooks.adapters?.[0]?.evalReceiptHash).toBeUndefined();
  });

  it("rejects explicit null or invalid manifestVersion fail-closed", () => {
    for (const badVersion of [null, undefined, 1, "2", ""]) {
      const res = safeParseManifest({
        ...makeValidManifest(),
        manifestVersion: badVersion,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("UNSUPPORTED_VERSION");
      }
    }

    const jsonNullVersion = JSON.stringify({
      ...makeValidManifest(),
      manifestVersion: null,
    });
    const jsonRes = safeParseManifest(jsonNullVersion);
    expect(jsonRes.ok).toBe(false);
    if (!jsonRes.ok) {
      expect(jsonRes.error.code).toBe("UNSUPPORTED_VERSION");
    }
  });

  it("rejects adapters with mismatched baseModelId, duplicate IDs, or invalid rank/hashes", () => {
    expect(() =>
      parseManifest({
        ...makeValidManifest(),
        adapters: [
          {
            adapterId: "lora:a",
            baseModelId: "model:other-model",
            sha256: HASH_C,
            rank: 8,
          },
        ],
      }),
    ).toThrowError(ManifestValidationError);

    expect(() =>
      parseManifest({
        ...makeValidManifest(),
        adapters: [
          {
            adapterId: "lora:dup",
            baseModelId: "model:qwen-small-q4",
            sha256: HASH_C,
            rank: 8,
          },
          {
            adapterId: "lora:dup",
            baseModelId: "model:qwen-small-q4",
            sha256: HASH_D,
            rank: 8,
          },
        ],
      }),
    ).toThrowError(ManifestValidationError);

    expect(() =>
      parseManifest({
        ...makeValidManifest(),
        adapters: [
          {
            adapterId: "lora:bad-rank",
            baseModelId: "model:qwen-small-q4",
            sha256: HASH_C,
            rank: 0,
          },
        ],
      }),
    ).toThrowError(ManifestValidationError);

    expect(() =>
      parseManifest({
        ...makeValidManifest(),
        adapters: [
          {
            adapterId: "lora:bad-receipt",
            baseModelId: "model:qwen-small-q4",
            sha256: HASH_C,
            rank: 8,
            evalReceiptHash: "not-a-sha256",
          },
        ],
      }),
    ).toThrowError(ManifestValidationError);
  });

  it("rejects chunkSize exceeding 64 KiB, zero, negative, or non-integer", () => {
    for (const badChunkSize of [MAX_CHUNK_SIZE_BYTES + 1, 0, -1, 1024.5, NaN]) {
      const res = safeParseManifest({
        ...makeValidManifest(),
        chunkSize: badChunkSize,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_CHUNK_SIZE");
      }
    }
  });

  it("rejects chunk sizes that are <= 0, non-integer, or exceed manifest chunkSize", () => {
    for (const badSize of [0, -16, 12.3, 4097]) {
      const res = safeParseManifest({
        modelId: "model:test",
        version: "1.0.0",
        chunkSize: 4096,
        chunks: [{ index: 0, size: badSize, sha256: HASH_A }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_CHUNK_SIZE");
      }
    }
  });

  it("rejects totalSize mismatch", () => {
    const res = safeParseManifest({
      ...makeValidManifest(),
      totalSize: 999,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("TOTAL_SIZE_MISMATCH");
    }
  });

  it("rejects path traversal and unsafe characters in modelId, version, and adapterId", () => {
    const maliciousIds = [
      "../etc/passwd",
      "/etc/passwd",
      "model/../escape",
      "model\\windows",
      "model\0null",
      "..",
      "",
      " leading-space",
    ];

    for (const badId of maliciousIds) {
      const r1 = safeParseManifest({ ...makeValidManifest(), modelId: badId });
      expect(r1.ok).toBe(false);

      const r2 = safeParseManifest({ ...makeValidManifest(), version: badId });
      expect(r2.ok).toBe(false);

      const r3 = safeParseManifest({
        ...makeValidManifest(),
        adapters: [
          {
            adapterId: badId,
            baseModelId: "model:qwen-small-q4",
            sha256: HASH_C,
            rank: 8,
          },
        ],
      });
      expect(r3.ok).toBe(false);
    }
  });

  it("rejects invalid SHA-256 hex digests (uppercase, short, non-hex)", () => {
    for (const badHash of [
      "A".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      "g".repeat(64),
      `sha256:${HASH_A}`,
    ]) {
      const res = safeParseManifest({
        modelId: "model:test",
        version: "1.0.0",
        chunkSize: 1024,
        chunks: [{ index: 0, size: 1024, sha256: badHash }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_CHUNK_HASH");
      }
    }
  });

  it("rejects duplicate, negative, or non-contiguous chunk indices", () => {
    const badChunkLists = [
      [
        { index: 0, size: 1024, sha256: HASH_A },
        { index: 0, size: 1024, sha256: HASH_B },
      ],
      [
        { index: 1, size: 1024, sha256: HASH_A },
        { index: 2, size: 1024, sha256: HASH_B },
      ],
      [
        { index: 0, size: 1024, sha256: HASH_A },
        { index: 2, size: 1024, sha256: HASH_B },
      ],
      [{ index: -1, size: 1024, sha256: HASH_A }],
    ];

    for (const chunks of badChunkLists) {
      const res = safeParseManifest({
        modelId: "model:test",
        version: "1.0.0",
        chunkSize: 1024,
        chunks,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_CHUNK_INDEX");
      }
    }
  });

  it("rejects prototype-polluting keys in JSON strings and nested objects", () => {
    const jsonWithProto = `{"modelId":"model:test","version":"1.0.0","chunkSize":1024,"__proto__":{"polluted":true},"chunks":[{"index":0,"size":1024,"sha256":"${HASH_A}"}]}`;
    const r1 = safeParseManifest(jsonWithProto);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error.code).toBe("PROTOTYPE_POLLUTION");
    }

    const jsonWithConstructor = `{"modelId":"model:test","version":"1.0.0","chunkSize":1024,"chunks":[{"index":0,"size":1024,"sha256":"${HASH_A}","constructor":{}}]}`;
    const r2 = safeParseManifest(jsonWithConstructor);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.code).toBe("PROTOTYPE_POLLUTION");
    }

    const jsonWithPrototype = `{"modelId":"model:test","version":"1.0.0","chunkSize":1024,"prototype":{},"chunks":[{"index":0,"size":1024,"sha256":"${HASH_A}"}]}`;
    const r3 = safeParseManifest(jsonWithPrototype);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.error.code).toBe("PROTOTYPE_POLLUTION");
    }
  });

  it("rejects non-plain objects and unknown fields (including tokenomics fields)", () => {
    class CustomManifest {
      public modelId = "model:test";
      public version = "1.0.0";
      public chunkSize = 1024;
      public chunks = [{ index: 0, size: 1024, sha256: HASH_A }];
    }

    for (const nonPlain of [
      null,
      undefined,
      [],
      new Date(),
      new Map(),
      new CustomManifest(),
    ]) {
      const res = safeParseManifest(nonPlain);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_STRUCTURE");
      }
    }

    const withTokenField = safeParseManifest({
      ...makeValidManifest(),
      tokenReward: 100,
    });
    expect(withTokenField.ok).toBe(false);
    if (!withTokenField.ok) {
      expect(withTokenField.error.code).toBe("UNKNOWN_FIELD");
    }
  });
});
