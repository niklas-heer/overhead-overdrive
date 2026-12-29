import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const COURSES = ["atrium", "chemistry", "courtyard"];
const RACE_FRAMES = 180;

function parseArgs(argv) {
  const args = { out: null, compare: null, url: process.env.GAME_URL || null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (a === "--compare" && argv[i + 1]) args.compare = argv[++i];
    else if (a === "--url" && argv[i + 1]) args.url = argv[++i];
  }
  return args;
}

function resolveChromiumExecutable() {
  const pinned = chromium.executablePath();
  if (pinned && existsSync(pinned)) return pinned;

  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cacheRoot)) {
    const dirs = readdirSync(cacheRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const dir of dirs) {
      for (const rel of [
        path.join("chrome-linux64", "chrome"),
        path.join("chrome-linux", "chrome"),
      ]) {
        const candidate = path.join(cacheRoot, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function startPreviewServer() {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    "npx",
    ["vite", "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    },
  );
  const deadline = Date.now() + 20000;
  let lastErr = "";
  proc.stderr.on("data", (d) => {
    lastErr += String(d);
  });
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`vite preview exited early (${proc.exitCode}): ${lastErr}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return { url, stop: () => stopProcess(proc) };
    } catch {
      /* waiting for server */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  await stopProcess(proc);
  throw new Error(`Timed out waiting for vite preview on ${url}`);
}

function stopProcess(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

async function collectGCAndHeap(cdp, page) {
  await cdp.send("HeapProfiler.collectGarbage");
  await page.waitForTimeout(120);
  await cdp.send("HeapProfiler.collectGarbage");
  await page.waitForTimeout(80);
  const [metrics, info] = await Promise.all([
    cdp.send("Performance.getMetrics"),
    page.evaluate(() => ({
      geometries: window.__OVERDRIVE__.geometries,
      textures: window.__OVERDRIVE__.textures,
      programs: window.__OVERDRIVE__.programs,
    })),
  ]);
  const heapUsed =
    metrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
  return {
    geometries: info.geometries,
    textures: info.textures,
    programs: info.programs,
    heapMB: round(heapUsed / (1024 * 1024), 2),
  };
}

async function waitNextFrames(page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let left = n;
        const step = () => {
          if (--left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    count,
  );
}

async function waitForPropsIdle(page, pendingModels, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pendingModels.size === 0) break;
    await page.waitForTimeout(50);
  }
  await waitNextFrames(page, 4);
}

async function measureCourse(page, courseId, pendingModels) {
  const currentTrack = await page.evaluate(() => window.__OVERDRIVE__.track);
  let courseSwitchMs = 0;
  if (currentTrack !== courseId) {
    const t0 = performance.now();
    await page.locator(`[data-track="${courseId}"]`).click();
    await page.waitForFunction(
      (id) => window.__OVERDRIVE__.track === id,
      courseId,
      { timeout: 15000 },
    );
    await waitNextFrames(page, 1);
    courseSwitchMs = performance.now() - t0;
  } else {
    // Measure an explicit switch away and back? No — for atrium, measure cold-to-atrium later or switch during warm cycle.
    // To measure atrium switch cleanly, we will also record atrium switch time when returning from courtyard.
    courseSwitchMs = 0;
  }

  // Wait briefly for async GLB props to finish attaching so we benchmark the real upgraded scene.
  await page.waitForTimeout(250);
  await waitForPropsIdle(page, pendingModels);

  // Start race
  await page.locator("#start").click();
  await page.waitForFunction(() => window.__OVERDRIVE__.mode === "race", null, {
    timeout: 30000,
  });

  // Hold active throttle, and schedule drift + boost phases during the 180-frame capture
  await page.keyboard.down("KeyW");
  const samplePromise = page.evaluate((totalFrames) => {
    return new Promise((resolve) => {
      const frameTimes = [];
      let renderCallsSum = 0;
      let maxRenderCalls = 0;
      let trianglesSum = 0;
      let maxTriangles = 0;
      let last = performance.now();
      let count = 0;
      let geometries = 0;
      let textures = 0;
      let programs = 0;

      const tick = (now) => {
        const dt = now - last;
        last = now;
        if (count > 0) {
          frameTimes.push(dt);
          const od = window.__OVERDRIVE__;
          renderCallsSum += od.renderCalls;
          if (od.renderCalls > maxRenderCalls) maxRenderCalls = od.renderCalls;
          trianglesSum += od.triangles;
          if (od.triangles > maxTriangles) maxTriangles = od.triangles;
          geometries = od.geometries;
          textures = od.textures;
          programs = od.programs;
        }
        count++;
        if (frameTimes.length >= totalFrames) {
          resolve({
            frameTimes,
            avgRenderCalls: renderCallsSum / frameTimes.length,
            maxRenderCalls,
            avgTriangles: trianglesSum / frameTimes.length,
            maxTriangles,
            geometries,
            textures,
            programs,
          });
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }, RACE_FRAMES);

  // Active driving pattern: throttle + drift right + boost + drift left while frames are collected
  const driveChoreo = (async () => {
    await page.waitForTimeout(350);
    await page.keyboard.down("KeyD");
    await page.keyboard.down("Space");
    await page.waitForTimeout(500);
    await page.keyboard.up("Space");
    await page.keyboard.up("KeyD");
    await page.keyboard.down("ShiftLeft");
    await page.waitForTimeout(600);
    await page.keyboard.up("ShiftLeft");
    await page.keyboard.down("KeyA");
    await page.keyboard.down("Space");
    await page.waitForTimeout(450);
    await page.keyboard.up("Space");
    await page.keyboard.up("KeyA");
  })();

  const [samples] = await Promise.all([samplePromise, driveChoreo]);
  await page.keyboard.up("KeyW");
  await page.keyboard.up("KeyA");
  await page.keyboard.up("KeyD");
  await page.keyboard.up("Space");
  await page.keyboard.up("ShiftLeft");

  // Measure same-track restart wall time
  await page.keyboard.press("Escape");
  await page.locator("#restart").waitFor({ state: "visible" });
  const r0 = performance.now();
  await page.locator("#restart").click();
  await page.waitForFunction(
    () => window.__OVERDRIVE__.mode === "countdown",
    null,
    { timeout: 10000 },
  );
  await waitNextFrames(page, 1);
  const restartMs = performance.now() - r0;

  // Return to menu
  await page.keyboard.press("Escape");
  await page.locator("#quit").waitFor({ state: "visible" });
  await page.locator("#quit").click();
  await page.waitForFunction(() => window.__OVERDRIVE__.mode === "menu", null, {
    timeout: 10000,
  });

  const sorted = [...samples.frameTimes].sort((a, b) => a - b);
  const avgFrameMs =
    samples.frameTimes.reduce((s, v) => s + v, 0) / samples.frameTimes.length;
  const over167 =
    (samples.frameTimes.filter((v) => v > 16.7).length /
      samples.frameTimes.length) *
    100;

  return {
    courseSwitchMs: round(courseSwitchMs, 1),
    restartMs: round(restartMs, 1),
    renderCalls: round(samples.avgRenderCalls, 1),
    maxRenderCalls: samples.maxRenderCalls,
    triangles: Math.round(samples.avgTriangles),
    maxTriangles: samples.maxTriangles,
    geometries: samples.geometries,
    textures: samples.textures,
    programs: samples.programs,
    avgFrameMs: round(avgFrameMs, 2),
    p50FrameMs: round(percentile(sorted, 50), 2),
    p95FrameMs: round(percentile(sorted, 95), 2),
    p99FrameMs: round(percentile(sorted, 99), 2),
    maxFrameMs: round(sorted[sorted.length - 1] ?? 0, 2),
    pctFramesOver16_7ms: round(over167, 1),
  };
}

function fmtDelta(before, after, unit = "", lowerIsBetter = true) {
  if (typeof before !== "number" || typeof after !== "number") return "";
  const diff = after - before;
  const sign = diff > 0 ? "+" : "";
  const pct =
    before !== 0 ? ` (${sign}${round((diff / Math.abs(before)) * 100, 1)}%)` : "";
  const marker =
    diff === 0 ? " " : (lowerIsBetter ? diff < 0 : diff > 0) ? "✓" : "!";
  return `${marker} ${sign}${round(diff, 2)}${unit}${pct}`;
}

function printReport(result, baseline) {
  console.log("\n=== OVERHEAD OVERDRIVE PERFORMANCE BENCHMARK ===");
  console.log(`Timestamp: ${result.timestamp}`);
  console.log(`URL: ${result.url}`);
  console.log(
    `\n[Cold Startup] domContentLoaded=${result.startup.domContentLoadedMs}ms  load=${result.startup.loadMs}ms  ready=${result.startup.overdriveReadyMs}ms`,
  );
  console.log(
    `[Transfer Cold] total=${round(result.startup.transferBytes.total / 1024, 1)} KB (JS=${round(result.startup.transferBytes.js / 1024, 1)} KB, CSS=${round(result.startup.transferBytes.css / 1024, 1)} KB, Models=${round(result.startup.transferBytes.models / 1024, 1)} KB, Other=${round(result.startup.transferBytes.other / 1024, 1)} KB)`,
  );
  console.log(
    `[Decoded Cold]  total=${round(result.startup.decodedBytes.total / 1024, 1)} KB (JS=${round(result.startup.decodedBytes.js / 1024, 1)} KB, CSS=${round(result.startup.decodedBytes.css / 1024, 1)} KB, Models=${round(result.startup.decodedBytes.models / 1024, 1)} KB)`,
  );
  console.log("\n[Per-Course 180-Frame Race]");
  for (const id of COURSES) {
    const c = result.courses[id];
    console.log(
      `  ${id.padEnd(10)} calls=${String(c.renderCalls).padStart(5)} (max ${String(c.maxRenderCalls).padStart(3)})  tris=${String(c.triangles).padStart(6)} (max ${String(c.maxTriangles).padStart(6)})  geo=${String(c.geometries).padStart(3)} tex=${String(c.textures).padStart(2)} prog=${c.programs}  avg=${c.avgFrameMs}ms p50=${c.p50FrameMs}ms p95=${c.p95FrameMs}ms p99=${c.p99FrameMs}ms max=${c.maxFrameMs}ms >16.7ms=${c.pctFramesOver16_7ms}%  switch=${c.courseSwitchMs}ms restart=${c.restartMs}ms`,
    );
  }
  const leak = result.leakTest;
  console.log(
    `\n[9-Lifecycle Leak Test] deltaGeometries=${leak.deltaGeometries}  deltaTextures=${leak.deltaTextures}  deltaHeapMB=${leak.deltaHeapMB} MB (before: geo=${leak.before.geometries}, tex=${leak.before.textures}, heap=${leak.before.heapMB}MB -> after: geo=${leak.after.geometries}, tex=${leak.after.textures}, heap=${leak.after.heapMB}MB)`,
  );

  if (baseline) {
    console.log("\n=== BEFORE vs AFTER COMPARISON ===");
    console.log(
      `  Startup ready:      ${baseline.startup.overdriveReadyMs}ms -> ${result.startup.overdriveReadyMs}ms  ${fmtDelta(baseline.startup.overdriveReadyMs, result.startup.overdriveReadyMs, "ms")}`,
    );
    console.log(
      `  Cold JS decoded:    ${round(baseline.startup.decodedBytes.js / 1024, 1)}KB -> ${round(result.startup.decodedBytes.js / 1024, 1)}KB  ${fmtDelta(round(baseline.startup.decodedBytes.js / 1024, 1), round(result.startup.decodedBytes.js / 1024, 1), "KB")}`,
    );
    console.log(
      `  Cold Total xfer:    ${round(baseline.startup.transferBytes.total / 1024, 1)}KB -> ${round(result.startup.transferBytes.total / 1024, 1)}KB  ${fmtDelta(round(baseline.startup.transferBytes.total / 1024, 1), round(result.startup.transferBytes.total / 1024, 1), "KB")}`,
    );
    for (const id of COURSES) {
      const b = baseline.courses[id];
      const a = result.courses[id];
      console.log(`  [${id}]`);
      console.log(
        `    renderCalls:      ${b.renderCalls} -> ${a.renderCalls} (max ${b.maxRenderCalls} -> ${a.maxRenderCalls}) ${fmtDelta(b.renderCalls, a.renderCalls)}`,
      );
      console.log(
        `    triangles:        ${b.triangles} -> ${a.triangles} (max ${b.maxTriangles} -> ${a.maxTriangles}) ${fmtDelta(b.triangles, a.triangles)}`,
      );
      console.log(
        `    avgFrameMs:       ${b.avgFrameMs}ms -> ${a.avgFrameMs}ms ${fmtDelta(b.avgFrameMs, a.avgFrameMs, "ms")}`,
      );
      console.log(
        `    p95FrameMs:       ${b.p95FrameMs}ms -> ${a.p95FrameMs}ms ${fmtDelta(b.p95FrameMs, a.p95FrameMs, "ms")}`,
      );
      console.log(
        `    p99FrameMs:       ${b.p99FrameMs}ms -> ${a.p99FrameMs}ms ${fmtDelta(b.p99FrameMs, a.p99FrameMs, "ms")}`,
      );
      console.log(
        `    >16.7ms:          ${b.pctFramesOver16_7ms}% -> ${a.pctFramesOver16_7ms}% ${fmtDelta(b.pctFramesOver16_7ms, a.pctFramesOver16_7ms, "%")}`,
      );
      console.log(
        `    switch / restart: ${b.courseSwitchMs}ms / ${b.restartMs}ms -> ${a.courseSwitchMs}ms / ${a.restartMs}ms`,
      );
    }
    console.log(
      `  Leak deltas:        geo ${baseline.leakTest.deltaGeometries} -> ${result.leakTest.deltaGeometries}, tex ${baseline.leakTest.deltaTextures} -> ${result.leakTest.deltaTextures}, heap ${baseline.leakTest.deltaHeapMB}MB -> ${result.leakTest.deltaHeapMB}MB`,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const executablePath = resolveChromiumExecutable();
  const server = args.url ? null : await startPreviewServer();
  const targetUrl = args.url || server.url;
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: [
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.enable");

    const reqMeta = new Map();
    const pendingModels = new Set();
    let captureStartupNetwork = true;
    const startupTransfer = { js: 0, css: 0, models: 0, other: 0, total: 0 };
    const startupDecoded = { js: 0, css: 0, models: 0, other: 0, total: 0 };

    const classify = (url, mime = "") => {
      if (/\.glb(\?|$)|\.gltf(\?|$)/i.test(url) || mime.includes("gltf"))
        return "models";
      if (/\.m?js(\?|$)/i.test(url) || mime.includes("javascript")) return "js";
      if (/\.css(\?|$)/i.test(url) || mime.includes("css")) return "css";
      return "other";
    };

    cdp.on("Network.requestWillBeSent", (e) => {
      const cat = classify(e.request.url);
      reqMeta.set(e.requestId, { url: e.request.url, cat });
      if (cat === "models") pendingModels.add(e.requestId);
    });
    cdp.on("Network.responseReceived", (e) => {
      const meta = reqMeta.get(e.requestId);
      if (meta) {
        meta.cat = classify(e.response.url, e.response.mimeType);
        meta.headersLen = Number(e.response.headers["content-length"] || 0);
      }
    });
    cdp.on("Network.loadingFinished", (e) => {
      pendingModels.delete(e.requestId);
      const meta = reqMeta.get(e.requestId);
      if (!meta || !captureStartupNetwork) return;
      const xfer = e.encodedDataLength || meta.headersLen || 0;
      startupTransfer[meta.cat] += xfer;
      startupTransfer.total += xfer;
    });
    cdp.on("Network.loadingFailed", (e) => {
      pendingModels.delete(e.requestId);
    });
    page.on("response", async (res) => {
      if (!captureStartupNetwork) return;
      try {
        const body = await res.body();
        const cat = classify(res.url(), res.headers()["content-type"] || "");
        startupDecoded[cat] += body.byteLength;
        startupDecoded.total += body.byteLength;
      } catch {
        /* ignore aborted/cached */
      }
    });

    // Cold startup
    const navStart = performance.now();
    await page.goto(targetUrl, { waitUntil: "load" });
    await page.waitForFunction(() => Boolean(window.__OVERDRIVE__), null, {
      timeout: 30000,
    });
    await waitNextFrames(page, 2);
    const overdriveReadyMs = performance.now() - navStart;
    await page.waitForTimeout(250);
    await waitForPropsIdle(page, pendingModels);
    captureStartupNetwork = false;

    const navTiming = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : 0,
        loadMs: nav ? nav.loadEventEnd : 0,
      };
    });

    // Per-course benchmark
    const courses = {};
    for (const id of COURSES) {
      courses[id] = await measureCourse(page, id, pendingModels);
    }

    // Also measure atrium courseSwitchMs by switching back from courtyard -> atrium
    const tAtrium0 = performance.now();
    await page.locator('[data-track="atrium"]').click();
    await page.waitForFunction(
      () => window.__OVERDRIVE__.track === "atrium",
      null,
      { timeout: 15000 },
    );
    await waitNextFrames(page, 1);
    courses.atrium.courseSwitchMs = round(performance.now() - tAtrium0, 1);
    await waitForPropsIdle(page, pendingModels);

    // 9-lifecycle leak stress test (3x atrium -> chemistry -> courtyard with race start + quit)
    const leakBefore = await collectGCAndHeap(cdp, page);
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const id of COURSES) {
        const cur = await page.evaluate(() => window.__OVERDRIVE__.track);
        if (cur !== id) {
          await page.locator(`[data-track="${id}"]`).click();
          await page.waitForFunction(
            (target) => window.__OVERDRIVE__.track === target,
            id,
            { timeout: 15000 },
          );
          await waitForPropsIdle(page, pendingModels);
        }
        await page.locator("#start").click();
        await page.waitForFunction(
          () => window.__OVERDRIVE__.mode === "countdown",
          null,
          { timeout: 15000 },
        );
        await waitNextFrames(page, 6);
        await page.keyboard.press("Escape");
        await page.locator("#quit").waitFor({ state: "visible" });
        await page.locator("#quit").click();
        await page.waitForFunction(
          () => window.__OVERDRIVE__.mode === "menu",
          null,
          { timeout: 10000 },
        );
      }
    }
    // Return to atrium so we compare apples-to-apples against leakBefore (on atrium)
    await page.locator('[data-track="atrium"]').click();
    await page.waitForFunction(
      () => window.__OVERDRIVE__.track === "atrium",
      null,
      { timeout: 15000 },
    );
    await waitForPropsIdle(page, pendingModels);
    const leakAfter = await collectGCAndHeap(cdp, page);

    const result = {
      timestamp: new Date().toISOString(),
      url: targetUrl,
      errors,
      startup: {
        domContentLoadedMs: round(navTiming.domContentLoadedMs, 1),
        loadMs: round(navTiming.loadMs, 1),
        overdriveReadyMs: round(overdriveReadyMs, 1),
        transferBytes: startupTransfer,
        decodedBytes: startupDecoded,
      },
      courses,
      leakTest: {
        cycles: 9,
        before: leakBefore,
        after: leakAfter,
        deltaGeometries: leakAfter.geometries - leakBefore.geometries,
        deltaTextures: leakAfter.textures - leakBefore.textures,
        deltaHeapMB: round(leakAfter.heapMB - leakBefore.heapMB, 2),
      },
    };

    let baseline = null;
    if (args.compare) {
      baseline = JSON.parse(await readFile(args.compare, "utf8"));
    }
    if (args.out) {
      await mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
      await writeFile(args.out, JSON.stringify(result, null, 2) + "\n", "utf8");
    }
    printReport(result, baseline);
    if (errors.length > 0) {
      console.error("Page errors detected:", errors);
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    if (server) await server.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
