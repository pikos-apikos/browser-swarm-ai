import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

export const REAL_MODEL_FILENAME = "mobilenet_v3_small_dynamic_wi8_afp32.tflite";
export const REAL_MODEL_REVISION = "13a1cd86b0da6b18a6ef028dac39e6bd8140ae3f";
export const REAL_MODEL_URL = `https://huggingface.co/litert-community/MobileNet-v3-small/resolve/${REAL_MODEL_REVISION}/${REAL_MODEL_FILENAME}`;
export const REAL_MODEL_EXPECTED_SHA256 =
  "a93f73c57e09b1f0224ee9965ae92af6c7da16373b2b02f9db232721f5b0ced6";
export const REAL_MODEL_CACHE_PATH = resolve(
  repoRoot,
  ".cache",
  "models",
  REAL_MODEL_FILENAME,
);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function ensureRealModelCached(
  targetPath = REAL_MODEL_CACHE_PATH,
) {
  try {
    const info = await stat(targetPath);
    if (info.isFile() && info.size > 0) {
      const existing = await readFile(targetPath);
      const actual = sha256Hex(existing);
      if (actual === REAL_MODEL_EXPECTED_SHA256) {
        console.log(
          `[fetch-real-model] Verified cached ${REAL_MODEL_FILENAME} (${existing.byteLength} bytes, sha256=${actual.slice(0, 16)}...)`,
        );
        return {
          path: targetPath,
          size: existing.byteLength,
          sha256: actual,
          downloaded: false,
        };
      }
      console.warn(
        `[fetch-real-model] Cached file digest mismatch (${actual}); re-downloading.`,
      );
    }
  } catch {
    // Cache miss -> download below
  }

  console.log(`[fetch-real-model] Downloading ${REAL_MODEL_FILENAME}...`);
  const resp = await fetch(REAL_MODEL_URL, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(
      `Failed to download ${REAL_MODEL_URL}: HTTP ${resp.status} ${resp.statusText}`,
    );
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== REAL_MODEL_EXPECTED_SHA256) {
    throw new Error(
      `SHA-256 verification failed for ${REAL_MODEL_FILENAME}: expected ${REAL_MODEL_EXPECTED_SHA256}, got ${actual}`,
    );
  }

  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  await writeFile(tmpPath, bytes);
  await rename(tmpPath, targetPath);

  console.log(
    `[fetch-real-model] Downloaded and verified ${REAL_MODEL_FILENAME} (${bytes.byteLength} bytes, sha256=${actual})`,
  );
  return {
    path: targetPath,
    size: bytes.byteLength,
    sha256: actual,
    downloaded: true,
  };
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureRealModelCached().catch((err) => {
    console.error(
      `[fetch-real-model] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
