import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import config from "../vercel.json" with { type: "json" };

const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const { port } = socket.address();
socket.close();
const base = "http://127.0.0.1:" + port;
const origin = "https://racing.example";
const state = await mkdtemp(join(tmpdir(), "club-test-"));
let dev;
async function start() {
  dev = spawn(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "dev",
      "--local",
      "--persist-to",
      state,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--var",
      "ONLINE_ORIGIN:" + origin,
      "--var",
      "ONLINE_SESSION_SECRET:local-test-key-never-use-in-production",
      "--show-interactive-dev-session=false",
    ],
    {
      detached: true,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      },
    },
  );
  let log = "";
  dev.stdout.on("data", (data) => (log += data));
  dev.stderr.on("data", (data) => (log += data));
  for (let i = 0; i < 150 && dev.exitCode === null; i++) {
    try {
      return await fetch(base);
    } catch {
      await delay(200);
    }
  }
  assert.fail(log);
}

async function stop() {
  if (!dev || dev.exitCode !== null || dev.signalCode) return;
  const closed = once(dev, "exit");
  process.kill(-dev.pid, "SIGTERM");
  await closed;
}

async function post(body, player = {}, status = 200, from = origin) {
  const res = await fetch(base + "/api/online", {
    method: "POST",
    headers: { origin: from, "content-type": "application/json", ...player },
    body: JSON.stringify(body),
  });
  assert.equal(res.headers.get("cache-control"), "no-store");
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data.error));
  if (data.csrf) {
    const cookie = res.headers.get("set-cookie");
    assert.match(
      cookie,
      /^__Host-overdrive=.*; HttpOnly; Secure; SameSite=Strict/,
    );
    return { cookie: cookie.split(";")[0], "x-csrf-token": data.csrf };
  }
  return data;
}

try {
  const page = await start();
  assert.equal(page.status, 200);
  for (const { key, value } of config.headers[0].headers)
    assert.equal(page.headers.get(key), value, key);
  for (const path of [
    "/.dev.vars",
    "/_headers",
    "/worker/index.ts",
    "/api/online/other",
  ])
    assert.equal((await fetch(base + path)).status, 404, path);
  await post({ action: "session" }, {}, 403, "https://other.example");
  await post({ action: "session", name: "x".repeat(262144) }, {}, 413);
  const host = await post({ action: "session", name: "Host" });
  const guest = await post({ action: "session", name: "Guest" });
  const create = { action: "create", track: "atrium", setup: 0 };
  await post(create, { cookie: host.cookie }, 403);
  const {
    room: { code },
  } = await post(create, host);
  await stop();
  await start();
  const { room } = await post({ action: "join", code }, guest);
  assert.deepEqual(
    room.players.map((p) => p.name),
    ["Host", "Guest"],
  );
  await post({ action: "start", code }, guest, 403);
  assert.equal(
    (await post({ action: "start", code }, host)).room.status,
    "countdown",
  );
  for (const who of [host, guest]) await post({ action: "leave", code }, who);
  await post({ action: "join", code }, guest, 404);
  console.log(
    "PASS: Worker assets, sessions, request limits, multiplayer and SQLite restart.",
  );
} finally {
  await stop();
  await rm(state, { recursive: true, force: true });
}
