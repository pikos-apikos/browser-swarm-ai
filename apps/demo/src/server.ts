import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import {
  DEMO_CHUNK_COUNT,
  buildDeterministicMicroModelBytes,
  sliceMicroModelChunk,
} from "./micro-model.js";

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

const CSP_HEADER = "default-src 'self'; connect-src 'self' ws: wss:";

const FAVICON_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1f6feb"/><circle cx="10" cy="16" r="3" fill="#ffffff"/><circle cx="22" cy="10" r="3" fill="#ffffff"/><circle cx="22" cy="22" r="3" fill="#ffffff"/><path d="M12.5 14.8L19.5 11.2M12.5 17.2L19.5 20.8" stroke="#ffffff" stroke-width="2"/></svg>`,
  "utf8",
);

/**
 * Self-contained HTTP server serving the bundled zero-CDN browser demo and
 * the degraded single-peer HTTP fallback chunk endpoints.
 */
export function createDemoHttpServer(options: {
  readonly distDir: string;
  readonly host?: string;
  readonly port?: number;
}): DemoHttpServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const modelBytes = buildDeterministicMicroModelBytes();
  let server: Server | null = null;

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

            const fallbackMatch = /^\/fallback\/chunks\/(\d+)$/.exec(pathname);
            if (fallbackMatch) {
              const idx = Number.parseInt(fallbackMatch[1]!, 10);
              if (idx >= 0 && idx < DEMO_CHUNK_COUNT) {
                const chunk = sliceMicroModelChunk(modelBytes, idx);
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
            res.writeHead(500);
            res.end("internal server error");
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
