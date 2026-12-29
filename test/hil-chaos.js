#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const BASE = (process.env.DRONE_CASTER_URL || "http://127.0.0.1:4600/drone-caster").replace(/\/+$/, "");
const PROXY = (process.env.DRONE_PROXY_URL || "http://pocket-drone-proxy.local").replace(/\/+$/, "");
const POCKET_CALL = (process.env.POCKET_CALL_URL || "http://127.0.0.1:4400/pocket-call").replace(/\/+$/, "");
const SOAK_SEC = parseInt(process.env.SOAK_SEC || "60", 10) || 60;

async function jfetch(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function verifyPilJpeg(buf) {
  const b64 = Buffer.from(buf).toString("base64");
  const out = execFileSync("python3", [
    "-c",
    "import sys,io,base64; from PIL import Image; im=Image.open(io.BytesIO(base64.b64decode(sys.stdin.read().strip()))); im.load(); print(f'{im.width}x{im.height}')",
  ], { input: b64 }).toString().trim();
  return out;
}

async function waitFor(fn, timeoutMs = 25000, stepMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

(async () => {
  console.log("[hil-chaos] 1. Checking Proxy v1.2.9 + connecting drone...");
  const ph = await jfetch(`${PROXY}/health`, { timeoutMs: 4000 });
  assert.equal(ph.status, 200);
  console.log(`  Proxy fw=${ph.json.fw} baud=${ph.json.uartBaud} linked=${ph.json.scoutLinked}`);

  const conn = await jfetch(`${BASE}/api/drone/connect-all`, { method: "POST", body: "{}" });
  assert.equal(conn.status, 200, `connect-all failed: ${conn.text}`);
  assert.equal(conn.json.ok, true);

  await new Promise((r) => setTimeout(r, 4000));
  const st0 = await jfetch(`${BASE}/api/status`);
  assert.equal(st0.status, 200);
  assert.equal(st0.json.scout.fw, "1.2.9");
  assert.ok(st0.json.scout.keepAwakeUdpTx > 0, "Expected keepAwakeUdpTx > 0");
  assert.ok(st0.json.video.hasFrame, "Expected initial live frame");
  console.log(`  Connected: baud=${st0.json.proxy.uartBaud} fps=${st0.json.video.fps} udpTx=${st0.json.scout.keepAwakeUdpTx} ctpTx=${st0.json.scout.keepAwakeCtpTx}`);

  console.log("[hil-chaos] 2. Chaos A: closing Jieli stream behind drone-caster's back -> auto-reopen...");
  const fBeforeClose = st0.json.video.frameCount;
  await jfetch(`${PROXY}/scout/cmd`, { method: "POST", body: JSON.stringify({ c: "jieli_stream_close" }) });
  const reopened = await waitFor(async () => {
    const s = await jfetch(`${BASE}/api/status`);
    return s.json && s.json.scout && s.json.scout.video && s.json.scout.video.open && s.json.video.frameCount > fBeforeClose + 2;
  }, 20000);
  assert.ok(reopened, "Chaos A failed: stream did not auto-reopen");
  console.log("  Chaos A PASS: stream auto-reopened and advanced frames.");

  console.log("[hil-chaos] 3. Chaos B: forcing Scout back to home Wi-Fi -> supervisor auto-rejoin + stream...");
  const recBeforeWifi = (await jfetch(`${BASE}/api/status`)).json.connection.recoveryCount;
  await jfetch(`${PROXY}/scout/cmd`, { method: "POST", body: JSON.stringify({ c: "wifi_home" }), timeoutMs: 20000 });
  const rejoined = await waitFor(async () => {
    const s = await jfetch(`${BASE}/api/status`);
    return s.json && s.json.connection && s.json.connection.phase === "streaming" &&
      s.json.scout && s.json.scout.wifiMode === "drone" &&
      s.json.connection.recoveryCount >= recBeforeWifi;
  }, 30000);
  assert.ok(rejoined, "Chaos B failed: Scout did not auto-rejoin drone AP and resume stream");
  console.log("  Chaos B PASS: auto-rejoined drone Wi-Fi & restored video stream.");

  console.log(`[hil-chaos] 4. Soak D (${SOAK_SEC}s continuous stability + Pocket Call drone snap)...`);
  const soakEnd = Date.now() + SOAK_SEC * 1000;
  let checks = 0;
  let maxUdpTx = 0;
  let lastFrames = 0;
  while (Date.now() < soakEnd) {
    const st = await jfetch(`${BASE}/api/status`, { timeoutMs: 5000 });
    assert.equal(st.status, 200);
    assert.ok(st.json && st.json.proxy && st.json.proxy.ok, "Proxy unhealthy during soak");
    assert.ok(st.json.scout && st.json.scout.ok && st.json.scout.wifiMode === "drone", `Scout left drone mode: ${JSON.stringify(st.json.scout)}`);
    maxUdpTx = Math.max(maxUdpTx, st.json.scout.keepAwakeUdpTx || 0);
    lastFrames = st.json.video.frameCount;

    const jpgRes = await fetch(`${BASE}/api/video/frame.jpg?upright=1`, { signal: AbortSignal.timeout(4000) });
    assert.equal(jpgRes.status, 200);
    const dims = verifyPilJpeg(await jpgRes.arrayBuffer());

    const pcSnap = await jfetch(`${POCKET_CALL}/api/vision/drone/snap`, { method: "POST", body: "{}" });
    assert.equal(pcSnap.status, 200, `Pocket Call drone/snap failed: ${pcSnap.text}`);
    assert.ok(pcSnap.json.ok && pcSnap.json.bytes > 5000);

    checks += 1;
    console.log(`  Soak #${checks}: baud=${st.json.proxy.uartBaud} fps=${st.json.video.fps} frames=${lastFrames} udpTx=${maxUdpTx} dims=${dims} g2=${st.json.evenG2.pushCount} pcBytes=${pcSnap.json.bytes}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log(`HIL CHAOS + ${SOAK_SEC}s SOAK PASSED (${checks} checks, maxUdpTx=${maxUdpTx}, frames=${lastFrames})`);
})().catch((err) => {
  console.error("[hil-chaos] FAILED:", err);
  process.exit(1);
});
