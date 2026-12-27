import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex, type ArtifactManifestV1 } from "@browser-swarm-ai/protocol";
import {
  DEMO_CHUNK_COUNT,
  buildDeterministicMicroModelBytes,
  sliceMicroModelChunk,
} from "./micro-model.js";
import {
  REAL_MODEL_CHUNK_SIZE,
  REAL_MODEL_EXPECTED_SHA256,
  buildManifestFromModelBytes,
  sliceModelChunk,
} from "./real-model.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REAL_MODEL_PATH = resolve(
  __dirname,
  "../../../.cache/models/mobilenet_v3_small_dynamic_wi8_afp32.tflite",
);

export interface DemoHttpServer {
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
}

const MIME_BY_PATH = new Map<string, string>([
  ["/", "text/html; charset=utf-8"],
  ["/index.html", "text/html; charset=utf-8"],
  ["/app.js", "application/javascript; charset=utf-8"],
  ["/app.js.map", "application/json; charset=utf-8"],
  ["/styles.css", "text/css; charset=utf-8"],
]);

const CSP_HEADER =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:";

const SAFE_WASM_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(wasm|js)$/;

const FAVICON_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1f6feb"/><circle cx="10" cy="16" r="3" fill="#ffffff"/><circle cx="22" cy="10" r="3" fill="#ffffff"/><circle cx="22" cy="22" r="3" fill="#ffffff"/><path d="M12.5 14.8L19.5 11.2M12.5 17.2L19.5 20.8" stroke="#ffffff" stroke-width="2"/></svg>`,
  "utf8",
);

interface LoadedRealModel {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly manifest: ArtifactManifestV1;
  readonly manifestJson: Buffer;
}

/**
 * Self-contained HTTP server serving the bundled zero-CDN browser demo,
 * self-hosted LiteRT.js WASM assets, optional verified real `.tflite` model
 * endpoints, and degraded single-peer HTTP fallback chunk endpoints.
 */
export function createDemoHttpServer(options: {
  readonly distDir: string;
  readonly host?: string;
  readonly port?: number;
  readonly realModelPath?: string;
}): DemoHttpServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const wasmDir = resolve(options.distDir, "wasm");
  const realModelPath = options.realModelPath ?? DEFAULT_REAL_MODEL_PATH;
  const microModelBytes = buildDeterministicMicroModelBytes();

  let server: Server | null = null;
  let cachedRealModel: LoadedRealModel | null = null;
  let inFlightRealModel: Promise<LoadedRealModel | null> | null = null;

  function loadRealModelOnce(): Promise<LoadedRealModel | null> {
    if (cachedRealModel) {
      return Promise.resolve(cachedRealModel);
    }
    if (inFlightRealModel) {
      return inFlightRealModel;
    }
    inFlightRealModel = (async () => {
      try {
        const buf = await readFile(realModelPath);
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const digest = await sha256Hex(bytes);
        if (digest !== REAL_MODEL_EXPECTED_SHA256) {
          throw new Error(
            `real model SHA-256 mismatch: expected ${REAL_MODEL_EXPECTED_SHA256}, got ${digest}`,
          );
        }
        const manifest = await buildManifestFromModelBytes(bytes);
        const manifestJson = Buffer.from(JSON.stringify(manifest), "utf8");
        cachedRealModel = { bytes, sha256: digest, manifest, manifestJson };
        return cachedRealModel;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return null;
        }
        throw err;
      } finally {
        inFlightRealModel = null;
      }
    })();
    return inFlightRealModel;
  }

  return {
    async start() {
      if (server) {
        throw new Error("demo HTTP server is already running");
      }
      return new Promise((resolvePromise, rejectPromise) => {
        const srv = createServer((req, res) => {
          void (async () => {
            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
              res.writeHead(405, { Allow: "GET, HEAD" });
              res.end("method not allowed");
              return;
            }

            const urlObj = new URL(req.url ?? "/", `http://${host}`);
            const pathname = urlObj.pathname;

            if (pathname === "/favicon.ico" || pathname === "/favicon.svg") {
              res.writeHead(200, {
                "Content-Type": "image/svg+xml; charset=utf-8",
                "Content-Length": String(FAVICON_SVG.byteLength),
                "Cache-Control": "public, max-age=86400",
                "X-Content-Type-Options": "nosniff",
              });
              res.end(method === "HEAD" ? undefined : FAVICON_SVG);
              return;
            }

            // Self-hosted LiteRT.js WASM and loader assets (zero external CDN)
            if (pathname.startsWith("/wasm/")) {
              const filename = pathname.slice("/wasm/".length);
              if (!SAFE_WASM_FILENAME_RE.test(filename)) {
                res.writeHead(404);
                res.end("not found");
                return;
              }
              const targetPath = resolve(wasmDir, filename);
              if (!targetPath.startsWith(wasmDir + sep)) {
                res.writeHead(403);
                res.end("forbidden");
                return;
              }
              try {
                const contents = await readFile(targetPath);
                const contentType = filename.endsWith(".wasm")
                  ? "application/wasm"
                  : "application/javascript; charset=utf-8";
                res.writeHead(200, {
                  "Content-Type": contentType,
                  "Content-Length": String(contents.byteLength),
                  "Cache-Control": "public, max-age=3600",
                  "X-Content-Type-Options": "nosniff",
                  "Content-Security-Policy": CSP_HEADER,
                });
                res.end(method === "HEAD" ? undefined : contents);
              } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
                  res.writeHead(404);
                  res.end("wasm asset not found");
                  return;
                }
                throw err;
              }
              return;
            }

            // Real MobileNet-v3-small manifest (no weights)
            if (pathname === "/models/mobilenet-v3-small/manifest.json") {
              const loaded = await loadRealModelOnce();
              if (!loaded) {
                res.writeHead(404);
                res.end("real model not cached; run npm run fetch:model");
                return;
              }
              res.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(loaded.manifestJson.byteLength),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              });
              res.end(method === "HEAD" ? undefined : loaded.manifestJson);
              return;
            }

            // Real MobileNet-v3-small raw weights (for Seeder tabs)
            if (pathname === "/models/mobilenet-v3-small/model.tflite") {
              const loaded = await loadRealModelOnce();
              if (!loaded) {
                res.writeHead(404);
                res.end("real model not cached; run npm run fetch:model");
                return;
              }
              res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(loaded.bytes.byteLength),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              });
              res.end(method === "HEAD" ? undefined : loaded.bytes);
              return;
            }

            // Degraded HTTP fallback chunks for real MobileNet-v3-small
            const realFallbackMatch = /^\/fallback\/real\/chunks\/(\d+)$/.exec(
              pathname,
            );
            if (realFallbackMatch) {
              const loaded = await loadRealModelOnce();
              if (!loaded) {
                res.writeHead(404);
                res.end("real model not cached");
                return;
              }
              const idx = Number.parseInt(realFallbackMatch[1]!, 10);
              if (idx >= 0 && idx < loaded.manifest.chunks.length) {
                const chunk = sliceModelChunk(
                  loaded.bytes,
                  idx,
                  REAL_MODEL_CHUNK_SIZE,
                );
                res.writeHead(200, {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": String(chunk.byteLength),
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                });
                res.end(method === "HEAD" ? undefined : chunk);
                return;
              }
              res.writeHead(404);
              res.end("chunk not found");
              return;
            }

            // Degraded HTTP fallback chunks for micro-model
            const fallbackMatch = /^\/fallback\/chunks\/(\d+)$/.exec(pathname);
            if (fallbackMatch) {
              const idx = Number.parseInt(fallbackMatch[1]!, 10);
              if (idx >= 0 && idx < DEMO_CHUNK_COUNT) {
                const chunk = sliceMicroModelChunk(microModelBytes, idx);
                res.writeHead(200, {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": String(chunk.byteLength),
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                });
                res.end(method === "HEAD" ? undefined : chunk);
                return;
              }
              res.writeHead(404);
              res.end("chunk not found");
              return;
            }

            const mime = MIME_BY_PATH.get(pathname);
            if (!mime) {
              res.writeHead(404);
              res.end("not found");
              return;
            }

            const fileRel = pathname === "/" ? "index.html" : pathname.slice(1);
            const filePath = resolve(options.distDir, fileRel);
            const contents = await readFile(filePath);
            res.writeHead(200, {
              "Content-Type": mime,
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": CSP_HEADER,
            });
            res.end(method === "HEAD" ? undefined : contents);
          })().catch(() => {
            if (!res.headersSent) {
              res.writeHead(500);
              res.end("internal server error");
            } else if (!res.writableEnded) {
              res.end();
            }
          });
        });

        srv.once("error", (err) => rejectPromise(err));
        srv.listen(port, host, () => {
          server = srv;
          const addr = srv.address() as AddressInfo;
          resolvePromise({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
          });
        });
      });
    },

    async stop() {
      if (!server) return;
      const srv = server;
      server = null;
      await new Promise<void>((resolvePromise, rejectPromise) => {
        srv.close((err) => (err ? rejectPromise(err) : resolvePromise()));
      });
    },
  };
}
