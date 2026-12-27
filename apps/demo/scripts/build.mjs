import { cp, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const demoRoot = resolve(__dirname, "..");
const distDir = resolve(demoRoot, "dist");
const require = createRequire(import.meta.url);
const liteRtPkgDir = dirname(require.resolve("@litertjs/core/package.json"));
const liteRtWasmSrc = resolve(liteRtPkgDir, "wasm");
const liteRtWasmDest = resolve(distDir, "wasm");

await mkdir(distDir, { recursive: true });

await build({
  entryPoints: [resolve(demoRoot, "src/app.ts")],
  outfile: resolve(distDir, "app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  sourcemap: true,
});

await cp(resolve(demoRoot, "public/index.html"), resolve(distDir, "index.html"));
await cp(resolve(demoRoot, "public/styles.css"), resolve(distDir, "styles.css"));
await cp(liteRtWasmSrc, liteRtWasmDest, { recursive: true, force: true });
