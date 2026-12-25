import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { createTrackerServer, type TrackerServer } from "@browser-swarm-ai/tracker";
import { createDemoHttpServer, type DemoHttpServer } from "../src/server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "../dist");

function attachErrorCollectors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  return { consoleErrors, pageErrors };
}

test.describe("Real 2-Tab Browser WebRTC P2P Swarm Demo", () => {
  let tracker: TrackerServer;
  let demoServer: DemoHttpServer;
  let trackerUrl: string;
  let demoUrl: string;

  test.beforeAll(async () => {
    tracker = createTrackerServer({ host: "127.0.0.1", port: 0 });
    const tAddr = await tracker.start();
    trackerUrl = tAddr.url;

    demoServer = createDemoHttpServer({ distDir, host: "127.0.0.1", port: 0 });
    const dAddr = await demoServer.start();
    demoUrl = dAddr.url;
  });

  test.afterAll(async () => {
    await demoServer.stop();
    await tracker.stop();
  });

  test("transfers 8x64 KiB chunks over real WebRTC DataChannel, verifies SHA-256, caches, and runs local inference", async ({
    browser,
  }) => {
    const room = "model:e2e-p2p-room";
    const seederContext = await browser.newContext();
    const leecherContext = await browser.newContext();
    const seederPage = await seederContext.newPage();
    const leecherPage = await leecherContext.newPage();

    const seederErrs = attachErrorCollectors(seederPage);
    const leecherErrs = attachErrorCollectors(leecherPage);

    const seederUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-seeder`;
    const leecherUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-leecher`;

    await seederPage.goto(seederUrl);
    await leecherPage.goto(leecherUrl);

    await expect(seederPage.locator("#status-badge")).toHaveText("ready");
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready");

    // Verify bucketed capabilities & roles are rendered without raw GPU leaks
    const capsText = await leecherPage.locator("#capabilities-view").textContent();
    expect(capsText).toContain("memoryTier");
    expect(capsText).toContain("storageTier");
    expect(capsText).not.toContain("gpuAdapterDescription");

    // Verify OPFS or IndexedDB cache backend is selected in Chromium
    const storageBackend = await leecherPage.locator("#storage-backend").textContent();
    expect(["opfs", "indexeddb"]).toContain(storageBackend);

    // Tab A starts seeding all 8 x 64 KiB chunks
    await seederPage.locator("#btn-seed").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 10_000,
    });
    await expect(seederPage.locator(".chunk-cell.seeded")).toHaveCount(8);

    // Tab B joins, establishes real WebRTC DataChannel, downloads & verifies all 8 chunks
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(leecherPage.locator(".chunk-cell.verified")).toHaveCount(8);

    // Confirm all 8 chunks came via P2P (not HTTP fallback) and persisted in OPFS/IndexedDB cache
    for (let i = 0; i < 8; i += 1) {
      await expect(leecherPage.locator(`.chunk-cell[data-chunk-index="${i}"]`)).toContainText(
        "ok (p2p)",
      );
    }
    await expect(leecherPage.locator("#cache-stats")).toContainText("chunks=8 bytes=524288");

    // Confirm deterministic local inference ran on Tab B over the assembled verified weights
    const inferenceText = await leecherPage.locator("#inference-output").textContent();
    expect(inferenceText).toContain("[local-q8] concept=");
    expect(inferenceText).toContain("weights=");

    // Zero console errors and zero uncaught page errors on both tabs
    expect(seederErrs.consoleErrors).toEqual([]);
    expect(seederErrs.pageErrors).toEqual([]);
    expect(leecherErrs.consoleErrors).toEqual([]);
    expect(leecherErrs.pageErrors).toEqual([]);

    await seederContext.close();
    await leecherContext.close();
  });

  test("rejects tampered chunk over real WebRTC fail-closed without caching", async ({
    browser,
  }) => {
    const room = "model:e2e-corrupt-room";
    const seederContext = await browser.newContext();
    const leecherContext = await browser.newContext();
    const seederPage = await seederContext.newPage();
    const leecherPage = await leecherContext.newPage();

    const seederErrs = attachErrorCollectors(seederPage);
    const leecherErrs = attachErrorCollectors(leecherPage);

    const seederUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-corrupt-seeder`;
    const leecherUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-corrupt-leecher`;

    await seederPage.goto(seederUrl);
    await leecherPage.goto(leecherUrl);

    await expect(seederPage.locator("#status-badge")).toHaveText("ready");
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready");

    // Arm corrupt-chunk injection on Seeder Tab A
    await seederPage.locator("#corrupt-toggle").check();
    await seederPage.locator("#btn-seed").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 10_000,
    });

    // Leecher Tab B downloads without fallback -> must reject chunk #0 fail-closed
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("failed-closed", {
      timeout: 15_000,
    });
    await expect(leecherPage.locator("#rejection-alert")).toContainText(
      "REJECTED corrupt chunk #0",
    );
    await expect(leecherPage.locator('.chunk-cell[data-chunk-index="0"]')).toHaveClass(
      /rejected/,
    );
    // Assert tampered chunk was NEVER persisted to local cache
    await expect(leecherPage.locator("#cache-stats")).toHaveText("chunks=0 bytes=0");

    expect(seederErrs.consoleErrors).toEqual([]);
    expect(seederErrs.pageErrors).toEqual([]);
    expect(leecherErrs.consoleErrors).toEqual([]);
    expect(leecherErrs.pageErrors).toEqual([]);

    await seederContext.close();
    await leecherContext.close();
  });

  test("falls back cleanly to verified HTTP fallback when no swarm peers are online", async ({
    browser,
  }) => {
    const room = "model:e2e-fallback-room";
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    const url = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-fallback-only`;
    await page.goto(url);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();

    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(page.locator("#fallback-mode")).toHaveText("local-only");
    await expect(page.locator("#cache-stats")).toContainText("chunks=8 bytes=524288");
    await expect(page.locator(".chunk-cell.verified")).toHaveCount(8);
    await expect(page.locator("#inference-output")).toContainText("[local-q8] concept=");

    expect(errs.consoleErrors).toEqual([]);
    expect(errs.pageErrors).toEqual([]);

    await context.close();
  });

  test("Phase 2 Mode A/D/E: weak client discovers full worker via directory, runs verified remote inference over WebRTC, and fails over gracefully when worker closes", async ({
    browser,
  }) => {
    const room = "model:e2e-phase2-mode-a";
    const workerContext = await browser.newContext();
    const clientContext = await browser.newContext();
    const workerPage = await workerContext.newPage();
    const clientPage = await clientContext.newPage();

    const workerErrs = attachErrorCollectors(workerPage);
    const clientErrs = attachErrorCollectors(clientPage);

    const workerUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-p2-worker`;
    const clientUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-p2-client`;

    await workerPage.goto(workerUrl);
    await clientPage.goto(clientUrl);

    await expect(workerPage.locator("#status-badge")).toHaveText("ready");
    await expect(clientPage.locator("#status-badge")).toHaveText("ready");

    // Tab A starts as Mode D+E Full Worker + Seeder
    await workerPage.locator("#btn-start-worker").click();
    await expect(workerPage.locator("#status-badge")).toHaveText("worker-ready", {
      timeout: 10_000,
    });
    await expect(workerPage.locator(".chunk-cell.seeded")).toHaveCount(8);

    // Tab B (weak client-only) queries Mode A directory and discovers Tab A
    await clientPage.locator("#btn-query-directory").click();
    await expect(clientPage.locator("#directory-view")).toContainText(
      "model:micro-q8-swarm-demo",
      { timeout: 10_000 },
    );
    await expect(clientPage.locator("#directory-view")).toContainText("full-worker");
    await expect(clientPage.locator("#directory-view")).not.toContainText("gpuVendor");

    // Tab B executes remote inference served by Tab A over WebRTC DataChannel
    await clientPage.locator("#btn-remote-infer").click();
    await expect(clientPage.locator("#status-badge")).toHaveText("remote-verified", {
      timeout: 15_000,
    });
    await expect(clientPage.locator("#remote-inference-output")).toContainText(
      "[mode-a-remote] verified=true",
    );
    await expect(clientPage.locator("#remote-inference-output")).toContainText("concept=");

    // Close Tab A (worker leaves) -> Tab B fails over gracefully to local fallback
    await workerContext.close();

    await clientPage.locator("#btn-remote-infer").click();
    await expect(clientPage.locator("#status-badge")).toHaveText("fallback-verified", {
      timeout: 15_000,
    });
    await expect(clientPage.locator("#remote-inference-output")).toContainText(
      "[local-fallback]",
    );

    expect(workerErrs.consoleErrors).toEqual([]);
    expect(workerErrs.pageErrors).toEqual([]);
    expect(clientErrs.consoleErrors).toEqual([]);
    expect(clientErrs.pageErrors).toEqual([]);

    await clientContext.close();
  });

  test("Phase 2 security & visibility: tampered remote inference response fails closed (no silent fallback) and hidden tab demotes/re-publishes", async ({
    browser,
  }) => {
    const room = "model:e2e-phase2-security";
    const workerContext = await browser.newContext();
    const clientContext = await browser.newContext();
    const workerPage = await workerContext.newPage();
    const clientPage = await clientContext.newPage();

    const workerErrs = attachErrorCollectors(workerPage);
    const clientErrs = attachErrorCollectors(clientPage);

    const workerUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-p2-sec-worker`;
    const clientUrl = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-p2-sec-client`;

    await workerPage.goto(workerUrl);
    await clientPage.goto(clientUrl);

    await expect(workerPage.locator("#status-badge")).toHaveText("ready");
    await expect(clientPage.locator("#status-badge")).toHaveText("ready");

    // Arm corrupt remote inference response on Tab A and start worker
    await workerPage.locator("#corrupt-infer-toggle").check();
    await workerPage.locator("#btn-start-worker").click();
    await expect(workerPage.locator("#status-badge")).toHaveText("worker-ready", {
      timeout: 10_000,
    });

    // Tab B queries directory and executes remote inference -> MUST fail closed on tampered digest
    await clientPage.locator("#btn-query-directory").click();
    await expect(clientPage.locator("#directory-view")).toContainText("full-worker", {
      timeout: 10_000,
    });
    await clientPage.locator("#btn-remote-infer").click();
    await expect(clientPage.locator("#status-badge")).toHaveText("remote-rejected", {
      timeout: 15_000,
    });
    await expect(clientPage.locator("#rejection-alert")).toContainText(
      "integrity check failed",
    );
    await expect(clientPage.locator("#remote-inference-output")).not.toContainText(
      "[local-fallback]",
    );

    // Tab A transitions to hidden -> demotes full-worker & withdraws directory entry
    await workerPage.locator("#btn-toggle-hidden").click();
    await expect(workerPage.locator("#status-badge")).toHaveText("worker-demoted", {
      timeout: 5_000,
    });
    await expect(workerPage.locator("#roles-view")).not.toContainText("full-worker");

    await clientPage.locator("#btn-query-directory").click();
    await expect(clientPage.locator("#directory-view")).toHaveText("[]", {
      timeout: 5_000,
    });

    // Tab A becomes visible again -> restores full-worker & re-publishes directory entry
    await workerPage.locator("#btn-toggle-hidden").click();
    await expect(workerPage.locator("#status-badge")).toHaveText("worker-ready", {
      timeout: 5_000,
    });
    await expect(workerPage.locator("#roles-view")).toContainText("full-worker");

    await clientPage.locator("#btn-query-directory").click();
    await expect(clientPage.locator("#directory-view")).toContainText("full-worker", {
      timeout: 5_000,
    });

    expect(workerErrs.consoleErrors).toEqual([]);
    expect(workerErrs.pageErrors).toEqual([]);
    expect(clientErrs.consoleErrors).toEqual([]);
    expect(clientErrs.pageErrors).toEqual([]);

    await workerContext.close();
    await clientContext.close();
  });
});
