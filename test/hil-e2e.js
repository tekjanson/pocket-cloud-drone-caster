#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const DRONE_CASTER = process.env.DRONE_CASTER_URL || "http://127.0.0.1:4600/drone-caster";
const EVEN_CASTER = process.env.EVEN_CASTER_URL || "http://127.0.0.1:4100/even-caster";
const OUT_DIR = process.env.HIL_OUT_DIR || "/tmp/drone-caster-hil";

function httpReq(url, method = "GET", body = null, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString("utf8")); } catch {}
          resolve({ status: res.statusCode, body: buf, json });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout: ${url}`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log("[hil-e2e] 1. Checking Drone Caster & Even Caster health...");
  const [dcStatus, ecHealth] = await Promise.all([
    httpReq(`${DRONE_CASTER}/api/status`),
    httpReq(`${EVEN_CASTER}/api/health`),
  ]);
  assert.equal(dcStatus.status, 200);
  assert.match(String(dcStatus.json.proxy.fw || ""), /^1\.2\./);
  assert.equal(dcStatus.json.proxy.scoutLinked, true);
  assert.match(String(dcStatus.json.scout.fw || ""), /^1\.2\./);
  assert.equal(ecHealth.status, 200);
  console.log(`  Proxy=${dcStatus.json.proxy.fw}, Scout=${dcStatus.json.scout.fw}, G2 connected=${ecHealth.json.deviceConnected}`);

  console.log("[hil-e2e] 2. Connecting to drone AP + polling sensors + opening FPV + waking G2...");
  const conn = await httpReq(`${DRONE_CASTER}/api/drone/connect-all`, "POST", { ssid: "HF_c2840bb9" }, 30000);
  assert.equal(conn.status, 200, JSON.stringify(conn.json));
  assert.equal(conn.json.ok, true);
  assert.ok(conn.json.sensors && conn.json.sensors.fwVersion, "Missing dev_desc firmware version");
  assert.notEqual(conn.json.sensors.batteryLevel, null, "Missing BAT_STATUS");
  console.log("  Sensors:", JSON.stringify(conn.json.sensors));

  console.log("[hil-e2e] 3. Fetching live Front Camera (0) JPEG frame...");
  await new Promise((r) => setTimeout(r, 600));
  const f0 = await httpReq(`${DRONE_CASTER}/api/video/frame.jpg`);
  assert.equal(f0.status, 200, f0.body.toString("utf8"));
  assert.ok(f0.body.length > 2000, `Unexpected tiny JPEG: ${f0.body.length}`);
  assert.equal(f0.body[0], 0xff);
  assert.equal(f0.body[1], 0xd8);
  const cam0Path = path.join(OUT_DIR, "live-hil-cam0.jpg");
  fs.writeFileSync(cam0Path, f0.body);
  console.log(`  Saved Front Cam JPEG (${f0.body.length} bytes) -> ${cam0Path}`);

  const fwVer = String((conn.json.sensors && conn.json.sensors.fwVersion) || "");
  if (fwVer.includes("1CH")) {
    console.log("[hil-e2e] 4. Single-camera (1CH) drone — testing Photo capture...");
    const photo = await httpReq(`${DRONE_CASTER}/api/video/photo`, "POST", {});
    assert.equal(photo.status, 200);
    assert.equal(photo.json.hasFrame, true);
    assert.ok(photo.json.bytes > 2000, `Expected JPEG photo > 2000 bytes, got ${photo.json.bytes}`);
    console.log(`  Captured live photo (${photo.json.bytes} bytes)`);
  } else {
    console.log("[hil-e2e] 4. Switching to Bottom Camera (1) & back to Front (0)...");
    const c1 = await httpReq(`${DRONE_CASTER}/api/video/camera`, "POST", { camera: 1 });
    assert.equal(c1.status, 200);
    await new Promise((r) => setTimeout(r, 700));
    const f1 = await httpReq(`${DRONE_CASTER}/api/video/frame.jpg`);
    if (f1.status === 200 && f1.body.length > 1000) {
      const cam1Path = path.join(OUT_DIR, "live-hil-cam1.jpg");
      fs.writeFileSync(cam1Path, f1.body);
      console.log(`  Saved Bottom Cam JPEG (${f1.body.length} bytes) -> ${cam1Path}`);
    } else {
      console.log(`  Bottom Cam switch returned status=${f1.status} (${f1.json && f1.json.error})`);
    }
    await httpReq(`${DRONE_CASTER}/api/video/camera`, "POST", { camera: 0 });
  }

  console.log("[hil-e2e] 5. Testing Flight Link (arm -> calibrate -> 0.3s safe rotor_bump -> estop -> disarm)...");
  const arm = await httpReq(`${DRONE_CASTER}/api/drone/arm`, "POST", { protocolId: "hfun_20b" });
  assert.equal(arm.status, 200);
  assert.equal(arm.json.armed, true);
  await httpReq(`${DRONE_CASTER}/api/drone/action`, "POST", { action: "calibrate", durationMs: 300 });
  await new Promise((r) => setTimeout(r, 400));
  const bump = await httpReq(`${DRONE_CASTER}/api/drone/action`, "POST", { action: "rotor_bump", durationMs: 300 });
  assert.equal(bump.status, 200);
  await new Promise((r) => setTimeout(r, 450));
  const midStatus = await httpReq(`${DRONE_CASTER}/api/status`);
  assert.ok(midStatus.json.scout.txCount > 0, "Expected Scout txCount > 0");
  await httpReq(`${DRONE_CASTER}/api/drone/action`, "POST", { action: "estop" });
  console.log(`  Flight link OK (txCount=${midStatus.json.scout.txCount}, ctpAck=${midStatus.json.scout.ctpFlightAck})`);

  console.log("[hil-e2e] 6. Verifying live advancing frames on Even G2 HUD...");
  await httpReq(`${DRONE_CASTER}/api/even-g2/start`, "POST", {});
  await new Promise((r) => setTimeout(r, 500));
  const g2a = await httpReq(`${EVEN_CASTER}/api/state`);
  assert.equal(g2a.status, 200);
  assert.equal(g2a.json.activeScene.type, "visual");
  const keyA = g2a.json.activeScene.imageKey;
  await new Promise((r) => setTimeout(r, 1500));
  const g2b = await httpReq(`${EVEN_CASTER}/api/state`);
  const keyB = g2b.json.activeScene.imageKey;
  assert.ok(keyA && keyB && keyA.startsWith("drone-fpv-"), `Bad keys: ${keyA} / ${keyB}`);
  assert.notEqual(keyA, keyB, `Even G2 imageKey did not advance: ${keyA}`);
  console.log(`  Even G2 HUD advancing live: ${keyA} -> ${keyB}`);

  console.log("[hil-e2e] ALL LIVE HARDWARE-IN-THE-LOOP CHECKS PASSED.");
}

run().catch((err) => {
  console.error("[hil-e2e] FAILED:", err && err.stack ? err.stack : err);
  process.exit(1);
});
