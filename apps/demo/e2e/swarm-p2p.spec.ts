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
    await expect(page.locator("#fallback-mode")).toHaveText("http-fallback");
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

  test("BSA-001 & BSA-013: unreachable tracker recovers cleanly with zero pageerror, re-enabled buttons, HTTP fallback support, and zero favicon 404", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    await page.goto(`${demoUrl}/`);
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await expect(page.locator(".onboarding-hint")).toBeVisible();

    // Zero console errors (including zero /favicon.ico 404) on fresh load
    expect(errs.consoleErrors).toEqual([]);
    expect(errs.pageErrors).toEqual([]);

    // Point to an unreachable tracker port and attempt download without fallback
    await page.locator("#tracker-url").fill("ws://127.0.0.1:1");
    await page.locator("#btn-download").click();

    await expect(page.locator("#status-badge")).toHaveText("tracker-error", {
      timeout: 10_000,
    });
    await expect(page.locator("#rejection-alert")).toContainText("Tracker connection failed");
    await expect(page.locator("#event-log")).toContainText("Tracker connection failed");
    await expect(page.locator("#btn-download")).toBeEnabled();
    await expect(page.locator("#btn-seed")).toBeEnabled();
    expect(errs.pageErrors).toEqual([]);

    // Enable degraded HTTP fallback while tracker is STILL unreachable -> completes cleanly
    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();

    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(page.locator("#fallback-mode")).toHaveText("http-fallback");
    await expect(page.locator("#cache-stats")).toHaveText("chunks=8 bytes=524288");
    await expect(page.locator('.chunk-cell[data-chunk-index="0"]')).toContainText("ok (http)");
    await expect(page.locator("#btn-infer")).toBeEnabled();
    expect(errs.pageErrors).toEqual([]);

    await context.close();
  });

  test("BSA-002 & BSA-010: mobile 390x844 has zero horizontal overflow before and after download/inference and zero manifest clipping", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    const url = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=model:e2e-mobile&ns=e2e-mob`;
    await page.goto(url);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    const beforeMetrics = await page.evaluate(() => {
      const manifestEl = document.getElementById("manifest-view")!;
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        manifestScrollWidth: manifestEl.scrollWidth,
        manifestClientWidth: manifestEl.clientWidth,
      };
    });
    expect(beforeMetrics.docScrollWidth).toBeLessThanOrEqual(beforeMetrics.innerWidth);
    expect(beforeMetrics.manifestScrollWidth).toBeLessThanOrEqual(
      beforeMetrics.manifestClientWidth + 1,
    );

    // Download via HTTP fallback and trigger local inference output rendering
    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();
    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(page.locator("#inference-output")).toContainText("[local-q8] concept=");

    const afterMetrics = await page.evaluate(() => {
      const innerWidth = window.innerWidth;
      const overflowing: string[] = [];
      for (const el of Array.from(document.querySelectorAll(".panel, pre"))) {
        const rect = el.getBoundingClientRect();
        if (rect.right > innerWidth + 1) {
          overflowing.push(`${el.tagName}#${el.id || el.className}:${rect.right}`);
        }
      }
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        overflowing,
      };
    });
    expect(afterMetrics.docScrollWidth).toBeLessThanOrEqual(afterMetrics.innerWidth);
    expect(afterMetrics.overflowing).toEqual([]);
    expect(errs.pageErrors).toEqual([]);

    await context.close();
  });

  test("BSA-003: OPFS reload hydrates cache stats immediately, enables inference, and loads local-cache without 8s stall", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    const url = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=model:e2e-opfs-reload&ns=e2e-opfs-reload`;
    await page.goto(url);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    // Populate OPFS/IDB cache via HTTP fallback
    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();
    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(page.locator("#cache-stats")).toHaveText("chunks=8 bytes=524288");

    // Reload page with 0 seeders online
    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await expect(page.locator("#cache-stats")).toHaveText("chunks=8 bytes=524288");
    await expect(page.locator("#fallback-mode")).toHaveText("local-cache");
    await expect(page.locator("#btn-infer")).toBeEnabled();
    for (let i = 0; i < 8; i += 1) {
      await expect(page.locator(`.chunk-cell[data-chunk-index="${i}"]`)).toContainText(
        "ok (cache)",
      );
    }

    // Clicking Start Swarm Download must verify directly from local cache without 8s peer wait
    const startedAt = Date.now();
    await page.locator("#btn-download").click();
    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 3_000,
    });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    await expect(page.locator("#fallback-mode")).toHaveText("local-cache");
    await expect(page.locator('.chunk-cell[data-chunk-index="0"]')).toContainText("ok (cache)");

    expect(errs.consoleErrors).toEqual([]);
    expect(errs.pageErrors).toEqual([]);
    await context.close();
  });

  test("BSA-004: Stop/Disconnect, Clear Local Cache, Seeder local inference, and retry after failed-closed", async ({
    browser,
  }) => {
    const room = "model:e2e-lifecycle";
    const seederContext = await browser.newContext();
    const leecherContext = await browser.newContext();
    const seederPage = await seederContext.newPage();
    const leecherPage = await leecherContext.newPage();

    const seederErrs = attachErrorCollectors(seederPage);
    const leecherErrs = attachErrorCollectors(leecherPage);

    await seederPage.goto(
      `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-life-seed`,
    );
    await expect(seederPage.locator("#status-badge")).toHaveText("ready");

    // Active Seeder can run local inference directly
    await seederPage.locator("#btn-seed").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 10_000,
    });
    await expect(seederPage.locator("#btn-infer")).toBeEnabled();
    await expect(seederPage.locator("#btn-stop")).toBeEnabled();

    await seederPage.locator("#btn-infer").click();
    await expect(seederPage.locator("#inference-output")).toContainText("[local-q8] concept=");

    // Stop / Disconnect re-enables controls
    await seederPage.locator("#btn-stop").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("ready");
    await expect(seederPage.locator("#peer-id")).toHaveText("unconnected");
    await expect(seederPage.locator("#btn-seed")).toBeEnabled();
    await expect(seederPage.locator("#btn-download")).toBeEnabled();

    // Clear Local Cache wipes OPFS/IDB and resets UI
    await seederPage.locator("#btn-clear-cache").click();
    await expect(seederPage.locator("#cache-stats")).toHaveText("chunks=0 bytes=0");
    await expect(seederPage.locator("#btn-infer")).toBeDisabled();
    await expect(seederPage.locator(".chunk-cell.pending")).toHaveCount(8);

    // Leecher fails closed on corrupt seeder, then re-enables buttons and retries with HTTP fallback
    await seederPage.locator("#corrupt-toggle").check();
    await seederPage.locator("#btn-seed").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("seeding", {
      timeout: 10_000,
    });

    await leecherPage.goto(
      `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-life-leech`,
    );
    await expect(leecherPage.locator("#status-badge")).toHaveText("ready");
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("failed-closed", {
      timeout: 15_000,
    });
    await expect(leecherPage.locator("#btn-download")).toBeEnabled();
    await expect(leecherPage.locator("#btn-seed")).toBeEnabled();

    // Stop seeder and retry without reloading by checking HTTP fallback
    await seederPage.locator("#btn-stop").click();
    await expect(seederPage.locator("#status-badge")).toHaveText("ready");

    await leecherPage.locator("#fallback-toggle").check();
    await leecherPage.locator("#btn-download").click();
    await expect(leecherPage.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(leecherPage.locator("#fallback-mode")).toHaveText("http-fallback");

    expect(seederErrs.consoleErrors).toEqual([]);
    expect(seederErrs.pageErrors).toEqual([]);
    expect(leecherErrs.consoleErrors).toEqual([]);
    expect(leecherErrs.pageErrors).toEqual([]);

    await seederContext.close();
    await leecherContext.close();
  });

  test("BSA-006, BSA-007, BSA-009: inline checkbox layout, client-side validation, and event log auto-scroll", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    await page.goto(
      `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=model:e2e-val&ns=e2e-val`,
    );
    await expect(page.locator("#status-badge")).toHaveText("ready");

    // BSA-006: Checkboxes are compact inline controls (< 32px wide)
    const checkboxWidths = await page.evaluate(() => {
      const c1 = document.getElementById("corrupt-toggle")!.getBoundingClientRect().width;
      const c2 = document.getElementById("fallback-toggle")!.getBoundingClientRect().width;
      return { c1, c2 };
    });
    expect(checkboxWidths.c1).toBeGreaterThan(0);
    expect(checkboxWidths.c1).toBeLessThan(32);
    expect(checkboxWidths.c2).toBeGreaterThan(0);
    expect(checkboxWidths.c2).toBeLessThan(32);

    // BSA-009: Invalid tracker URL rejected client-side without locking UI or throwing pageerror
    await page.locator("#tracker-url").fill("not-a-valid-url");
    await page.locator("#btn-download").click();
    await expect(page.locator("#validation-error")).toContainText("Invalid Tracker WebSocket URL");
    await expect(page.locator("#btn-download")).toBeEnabled();

    // Empty room ID rejected client-side
    await page.locator("#tracker-url").fill(trackerUrl);
    await page.locator("#room-id").fill("");
    await page.locator("#btn-download").click();
    await expect(page.locator("#validation-error")).toContainText("Swarm Room ID is required");
    await expect(page.locator("#btn-download")).toBeEnabled();

    // Valid download via HTTP fallback -> populates many event log entries
    await page.locator("#room-id").fill("model:e2e-val");
    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();
    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });

    // Empty prompt rejected client-side
    await page.locator("#prompt-input").fill("   ");
    await page.locator("#btn-infer").click();
    await expect(page.locator("#validation-error")).toContainText(
      "Inference prompt cannot be empty",
    );

    // BSA-007: Event log unconditionally overflows and auto-scrolls to newest entries
    const scrollState = await page.evaluate(() => {
      const log = document.getElementById("event-log")!;
      return {
        scrollTop: log.scrollTop,
        scrollHeight: log.scrollHeight,
        clientHeight: log.clientHeight,
      };
    });
    expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight);
    expect(scrollState.scrollTop + scrollState.clientHeight).toBeGreaterThanOrEqual(
      scrollState.scrollHeight - 4,
    );

    expect(errs.consoleErrors).toEqual([]);
    expect(errs.pageErrors).toEqual([]);
    await context.close();
  });

  test("BSA-008 & BSA-011: deduplicated WebRTC open/disconnect logs and recovery banner downgrade after corrupt peer ban", async ({
    browser,
  }) => {
    const room = "model:e2e-dedup-recovery";
    const badSeederCtx = await browser.newContext();
    const leecherCtx = await browser.newContext();

    const badSeeder = await badSeederCtx.newPage();
    const leecher = await leecherCtx.newPage();

    const leecherErrs = attachErrorCollectors(leecher);

    await badSeeder.goto(
      `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-bad-seed`,
    );
    await leecher.goto(
      `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=${encodeURIComponent(room)}&ns=e2e-rec-leech`,
    );

    await expect(badSeeder.locator("#status-badge")).toHaveText("ready");
    await expect(leecher.locator("#status-badge")).toHaveText("ready");

    // Start corrupt seeder only; leecher enables HTTP fallback so chunk #0 is guaranteed
    // to hit the corrupt seeder, ban it once, and recover cleanly to 8/8 verified.
    await badSeeder.locator("#corrupt-toggle").check();
    await badSeeder.locator("#btn-seed").click();
    await expect(badSeeder.locator("#status-badge")).toHaveText("seeding", {
      timeout: 10_000,
    });

    await leecher.locator("#fallback-toggle").check();
    await leecher.locator("#btn-download").click();
    await expect(leecher.locator("#status-badge")).toHaveText("verified", {
      timeout: 20_000,
    });
    await expect(leecher.locator(".chunk-cell.verified")).toHaveCount(8);

    const logLines = await leecher.locator("#event-log li").allTextContents();

    // BSA-008: Each peer ID is logged exactly ONCE for "WebRTC DataChannel open" and "disconnected"
    const openCounts = new Map<string, number>();
    const disconnectCounts = new Map<string, number>();
    for (const line of logLines) {
      const openMatch = /WebRTC DataChannel open with (\S+)/.exec(line);
      if (openMatch) {
        const pid = openMatch[1]!;
        openCounts.set(pid, (openCounts.get(pid) ?? 0) + 1);
      }
      const discMatch = /Peer (\S+) disconnected:/.exec(line);
      if (discMatch) {
        const pid = discMatch[1]!;
        disconnectCounts.set(pid, (disconnectCounts.get(pid) ?? 0) + 1);
      }
    }
    expect(openCounts.size).toBe(1);
    for (const count of openCounts.values()) {
      expect(count).toBe(1);
    }
    expect(disconnectCounts.size).toBe(1);
    for (const count of disconnectCounts.values()) {
      expect(count).toBe(1);
    }

    // BSA-011: Corrupt chunk was rejected and alert downgraded to info recovery notice
    expect(logLines.some((l) => l.includes("REJECTED corrupt chunk #0"))).toBe(true);
    await expect(leecher.locator("#rejection-alert")).toHaveClass(/info/);
    await expect(leecher.locator("#rejection-alert")).toContainText("Recovered");

    expect(leecherErrs.consoleErrors).toEqual([]);
    expect(leecherErrs.pageErrors).toEqual([]);

    await badSeederCtx.close();
    await leecherCtx.close();
  });

  test("BSA-003 (default / URL): OPFS reload hydrates cache stats without ?ns= via sessionStorage", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    // Load default "/" WITHOUT ?ns=
    await page.goto(`${demoUrl}/`);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    await page.locator("#tracker-url").fill(trackerUrl);
    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();
    await expect(page.locator("#status-badge")).toHaveText("verified", {
      timeout: 15_000,
    });
    await expect(page.locator("#cache-stats")).toHaveText("chunks=8 bytes=524288");

    // Reload default "/" -> sessionStorage namespace preserves OPFS hydration
    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await expect(page.locator("#cache-stats")).toHaveText("chunks=8 bytes=524288");
    await expect(page.locator("#fallback-mode")).toHaveText("local-cache");
    await expect(page.locator("#btn-infer")).toBeEnabled();
    for (let i = 0; i < 8; i += 1) {
      await expect(page.locator(`.chunk-cell[data-chunk-index="${i}"]`)).toContainText(
        "ok (cache)",
      );
    }

    expect(errs.consoleErrors).toEqual([]);
    expect(errs.pageErrors).toEqual([]);
    await context.close();
  });

  test("BSA-004 (cancellation): Stop/Disconnect mid-waitForPeers and mid-HTTP download, and Clear Local Cache mid-download never repopulate", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errs = attachErrorCollectors(page);

    const url = `${demoUrl}/?tracker=${encodeURIComponent(trackerUrl)}&room=model:e2e-cancel-room&ns=e2e-cancel-1`;
    await page.goto(url);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    // 1. Stop / Disconnect mid-waitForPeers (0 peers, fallback off) -> stays ready, no delayed failed-closed
    await page.locator("#btn-download").click();
    await expect(page.locator("#event-log")).toContainText("joined room", {
      timeout: 5_000,
    });
    await page.locator("#btn-stop").click();
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await expect(page.locator("#btn-download")).toBeEnabled();
    await page.waitForTimeout(1_000);
    await expect(page.locator("#status-badge")).toHaveText("ready");

    // 2. Stop / Disconnect mid-active HTTP fallback download (delayed route) -> aborts cleanly
    await page.route("**/fallback/chunks/*", async (route) => {
      await new Promise((r) => setTimeout(r, 250));
      await route.continue();
    });

    await page.locator("#fallback-toggle").check();
    await page.locator("#btn-download").click();
    await expect(page.locator('.chunk-cell[data-chunk-index="0"]')).toContainText(
      "ok (http)",
      { timeout: 10_000 },
    );
    await page.locator("#btn-stop").click();
    await expect(page.locator("#status-badge")).toHaveText("ready");
    const statsAfterStop = await page.locator("#cache-stats").textContent();
    await page.waitForTimeout(800);
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await expect(page.locator("#cache-stats")).toHaveText(statsAfterStop ?? "");

    // 3. Clear Local Cache mid-active HTTP fallback download -> stays chunks=0 bytes=0 and never repopulates
    await page.locator("#btn-clear-cache").click();
    await expect(page.locator("#cache-stats")).toHaveText("chunks=0 bytes=0");

    await page.locator("#btn-download").click();
    await expect(page.locator('.chunk-cell[data-chunk-index="0"]')).toContainText(
      "ok (http)",
      { timeout: 10_000 },
    );
    await page.locator("#btn-clear-cache").click();
    await expect(page.locator("#cache-stats")).toHaveText("chunks=0 bytes=0", {
      timeout: 5_000,
    });
    await expect(page.locator("#status-badge")).toHaveText("ready");
    await page.waitForTimeout(800);
    await expect(page.locator("#cache-stats")).toHaveText("chunks=0 bytes=0");
    await expect(page.locator(".chunk-cell.pending")).toHaveCount(8);

    expect(errs.pageErrors).toEqual([]);
    await context.close();
  });
});
