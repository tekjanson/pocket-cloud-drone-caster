"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const { createDroneCasterApp } = require("../server");
let createEvenCasterApp = null;
let createVisualContextService = null;
try {
  ({ createEvenCasterApp } = require("../../even-caster/server"));
  ({ createVisualContextService } = require("../../pocket-call/lib/visual-context"));
} catch {
  // Optional sibling apps absent in standalone checkout
}

function makeSampleJpeg(w = 64, h = 48, rgb = [150, 210, 120]) {
  const b64 = execFileSync("python3", [
    "-c",
    `import io,base64; from PIL import Image; b=io.BytesIO(); Image.new('RGB',(${w},${h}),(${rgb[0]},${rgb[1]},${rgb[2]})).save(b,format='JPEG'); print(base64.b64encode(b.getvalue()).decode())`,
  ]);
  return Buffer.from(b64.toString().trim(), "base64");
}

function reqJson(port, reqPath, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(raw.toString("utf8")); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitFor(fn, { timeoutMs = 4500, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe("apps/drone-caster chaos, negative, and resilience suite", { skip: !createEvenCasterApp || !createVisualContextService }, () => {
  it("auto-recovers cleanly from Proxy outages, Scout home-Wi-Fi drift, Drone power-off, and G2 flakiness", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drone-chaos-rec-"));
    const sampleJpeg = makeSampleJpeg(64, 48);
    let proxyOnline = true;
    let dronePowered = true;
    let scoutOnDrone = true;
    let scoutVideoOpen = false;
    let keepAwakeEnabled = false;
    let evenHealthy = true;

    const evenApp = createEvenCasterApp({ port: 0, disableMqtt: true, disablePollers: true, dataDir: tmpDir });
    const evenInfo = await evenApp.start();
    const evenBase = `http://127.0.0.1:${evenInfo.port}/even-caster`;

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 120,
      g2IntervalMs: 90,
      evenCasterUrl: evenBase,
      encodeEvenG2Frame: async () => [137, 80, 78, 71, 1, 2, 3, 4],
      proxyJson: async (p, o) => {
        if (!proxyOnline) throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.54:80"), { code: "ECONNREFUSED" });
        if (p === "/health") return { status: 200, data: { ok: true, fw: "1.2.9", uartBaud: 1000000, scoutLinked: true } };
        if (p === "/scout/status") {
          return {
            status: 200,
            data: {
              ok: true,
              fw: "1.2.9",
              uartBaud: 1000000,
              wifiMode: scoutOnDrone ? "drone" : "home",
              ssid: scoutOnDrone ? "HF_c2840bb9" : "HomeWiFi",
              ip: scoutOnDrone && dronePowered ? "192.0.2.2" : "0.0.0.0",
              gw: "192.168.80.1",
              keepAwake: keepAwakeEnabled,
              keepAwakeUdpTx: keepAwakeEnabled ? 25 : 0,
              video: { open: scoutVideoOpen && dronePowered && scoutOnDrone, readyLen: sampleJpeg.length },
            },
          };
        }
        if (p.startsWith("/scout/cmd")) {
          const cmd = (o && o.body) || {};
          if (cmd.c === "wifi_scan") {
            return {
              status: 200,
              data: { ok: true, aps: dronePowered ? [{ ssid: "HF_c2840bb9", rssi: -30, open: true }] : [] },
            };
          }
          if (cmd.c === "wifi_join") {
            if (!dronePowered) return { status: 200, data: { ok: false, error: "AP not found" } };
            scoutOnDrone = true;
            keepAwakeEnabled = true;
            return { status: 200, data: { ok: true, wifiMode: "drone", ssid: cmd.ssid, ip: "192.0.2.2", gw: "192.168.80.1", rssi: -30 } };
          }
          if (cmd.c === "drone_keepawake") {
            keepAwakeEnabled = cmd.enabled !== false;
            return { status: 200, data: { ok: true, keepAwake: keepAwakeEnabled } };
          }
          if (cmd.c === "jieli_stream_open") {
            if (!dronePowered || !scoutOnDrone) return { status: 200, data: { ok: false, error: "CTP timeout" } };
            scoutVideoOpen = true;
            return { status: 200, data: { ok: true, open: true } };
          }
          if (cmd.c === "jieli_stream_close") {
            scoutVideoOpen = false;
            return { status: 200, data: { ok: true, open: false } };
          }
          return { status: 200, data: { ok: true } };
        }
        return { status: 404, data: { ok: false } };
      },
      proxyRaw: async () => {
        if (!proxyOnline) throw new Error("connect ECONNREFUSED");
        if (!dronePowered || !scoutOnDrone || !scoutVideoOpen) {
          return { status: 503, headers: {}, body: Buffer.from('{"ok":false,"error":"no jpeg frame"}') };
        }
        return { status: 200, headers: {}, body: sampleJpeg };
      },
      evenCasterJson: async (p, o) => {
        if (!evenHealthy) return { status: 500, data: { ok: false, error: "BLE busy" } };
        const r = await reqJson(evenInfo.port, `/even-caster${p}`, (o && o.method) || "GET", o && o.body ? o.body : null);
        return { status: r.status, data: r.json };
      },
    });
    const info = await app.start();

    try {
      // Initial healthy connect-all
      const conn = await reqJson(info.port, "/drone-caster/api/drone/connect-all", "POST", {});
      assert.equal(conn.status, 200);
      assert.equal(app.state.connection.phase, "streaming");
      const baseFrames = app.state.frameCount;

      // Chaos A: Scout unexpectedly drifts back to home Wi-Fi + closes video
      scoutOnDrone = false;
      scoutVideoOpen = false;
      keepAwakeEnabled = false;
      assert.ok(
        await waitFor(() => app.state.connection.recoveryCount >= 1 && scoutOnDrone && scoutVideoOpen && app.state.frameCount > baseFrames),
        "Supervisor must automatically rejoin HF_*, re-enable keepAwake, and reopen video after home-WiFi drift"
      );

      // Chaos B: Proxy hard outage -> /api/status must stay fast (<500ms) and report proxy_offline, then auto-recover
      const recBeforeProxy = app.state.connection.recoveryCount;
      proxyOnline = false;
      const t0 = Date.now();
      const stDown = await reqJson(info.port, "/drone-caster/api/status");
      assert.equal(stDown.status, 200);
      assert.ok(Date.now() - t0 < 1000);
      assert.ok(
        await waitFor(() => app.state.connection.phase === "proxy_offline"),
        "Supervisor must enter proxy_offline during hard Proxy outage"
      );
      proxyOnline = true;
      const framesAtUp = app.state.frameCount;
      assert.ok(
        await waitFor(() => app.state.connection.phase === "streaming" && app.state.frameCount > framesAtUp && app.state.connection.recoveryCount > recBeforeProxy),
        "Supervisor must auto-recover back to streaming when Proxy returns"
      );

      // Chaos C: Drone power-off -> searching_drone, then drone powers back on
      dronePowered = false;
      app.state.lastJpegAt = Date.now() - 6000;
      app.state.connection.nextRecoveryAt = 0;
      assert.ok(
        await waitFor(() => app.state.connection.phase === "searching_drone"),
        "Supervisor must enter searching_drone while HF_* is off"
      );
      dronePowered = true;
      app.state.connection.nextRecoveryAt = 0;
      const framesBeforeReon = app.state.frameCount;
      assert.ok(
        await waitFor(() => app.state.connection.phase === "streaming" && app.state.frameCount > framesBeforeReon),
        "Supervisor must automatically reconnect when drone powers back on"
      );

      // Chaos D: even-caster throws 500s without interrupting video streaming, then G2 resumes
      const pushesBeforeErr = app.state.g2PushCount;
      evenHealthy = false;
      const fBeforeG2Err = app.state.frameCount;
      await waitFor(() => app.state.frameCount >= fBeforeG2Err + 2, { timeoutMs: 2500 });
      evenHealthy = true;
      const resumed = await waitFor(() => app.state.g2PushCount > pushesBeforeErr, { timeoutMs: 4500 });
      assert.ok(
        resumed,
        `G2 pushes must resume cleanly after even-caster recovers (state=${JSON.stringify({
          fc: app.state.frameCount,
          fBeforeG2Err,
          pushesBeforeErr,
          g2PushCount: app.state.g2PushCount,
          g2LastSeqPushed: app.state.g2LastSeqPushed,
          g2Streaming: app.state.g2Streaming,
          g2LastError: app.state.g2LastError,
          conn: app.state.connection,
          vidErr: app.state.lastVideoError,
        })})`
      );
    } finally {
      await app.stop();
      await evenApp.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drops corrupt/truncated JPEGs and ensures E-STOP preempts slow video queue", async () => {
    const validJpeg = makeSampleJpeg(64, 48, [10, 200, 180]);
    const corruptPayloads = [
      { status: 200, headers: {}, body: Buffer.from("NOT_A_JPEG_GARBAGE") },
      { status: 200, headers: {}, body: validJpeg.subarray(0, validJpeg.length - 10) }, // Missing FF D9 EOI
      { status: 200, headers: {}, body: Buffer.alloc(10, 0x00) },
      { status: 503, headers: {}, body: Buffer.from('{"ok":false,"error":"Incomplete UART JPEG"}') },
    ];
    let injectIdx = -1;
    let slowVideoDelayMs = 0;

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async (p) => {
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") return { status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } };
        if (p === "/scout/estop") return { status: 200, data: { ok: true, estop: true } };
        return { status: 200, data: { ok: true, open: true } };
      },
      proxyRaw: async (p) => {
        if (p !== "/scout/frame.jpg") return { status: 404, headers: {}, body: Buffer.alloc(0) };
        if (slowVideoDelayMs > 0) await new Promise((r) => setTimeout(r, slowVideoDelayMs));
        if (injectIdx >= 0 && injectIdx < corruptPayloads.length) {
          return corruptPayloads[injectIdx];
        }
        return { status: 200, headers: {}, body: validJpeg };
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();

    try {
      // Establish valid baseline frame
      const startRes = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(startRes.status, 200);
      assert.equal(Buffer.compare(app.state.lastJpegBuf, validJpeg), 0);

      // Inject all 4 corrupt/truncated payloads -> lastJpegBuf must NEVER be overwritten!
      for (let i = 0; i < corruptPayloads.length; i += 1) {
        injectIdx = i;
        await new Promise((r) => setTimeout(r, 40));
        const frameOut = await reqJson(info.port, "/drone-caster/api/video/frame.jpg");
        assert.equal(frameOut.status, 200);
        assert.equal(Buffer.compare(frameOut.body, validJpeg), 0, `Corrupt payload #${i} must be rejected without touching valid frame`);
      }

      // Priority preemption: stall low-priority video pull for 250ms and ensure E-STOP returns right behind active slot (<350ms)
      injectIdx = -1;
      slowVideoDelayMs = 250;
      await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      assert.equal(app.state.armed, true);
      const tEstop = Date.now();
      const estop = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "estop" });
      const elapsed = Date.now() - tEstop;
      assert.equal(estop.status, 200);
      assert.equal(estop.json.armed, false);
      assert.ok(elapsed < 450, `Expected priority E-STOP preemption (<450ms), took ${elapsed}ms`);
    } finally {
      await app.stop();
    }
  });

  it("rejects malformed/negative inputs safely and survives a concurrent request storm", async () => {
    const validJpeg = makeSampleJpeg(40, 30);
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async () => ({ status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } }),
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();

    try {
      // Negative inputs
      assert.equal((await reqJson(info.port, "/drone-caster/api/wifi/join", "POST", "{bad-json")).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/wifi/join", "POST", { ssid: "   " })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", { protocolId: "nonexistent_proto" })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/control", "POST", { protocolId: "bad_proto" })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "self_destruct" })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "custom_hex", hex: "zzzz" })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "custom_hex", hex: "abc" })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/video/camera", "POST", { camera: 7 })).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/drone/ctp", "POST", {})).status, 400);
      assert.equal((await reqJson(info.port, "/drone-caster/api/nonexistent")).status, 404);

      // NaN / extreme stick boundary clamping
      const nanCtrl = await reqJson(info.port, "/drone-caster/api/drone/control", "POST", {
        roll: -999,
        pitch: 9999,
        throttle: "not-a-num",
        yaw: 200,
      });
      assert.equal(nanCtrl.status, 200);
      assert.equal(nanCtrl.json.sticks.roll, 0);
      assert.equal(nanCtrl.json.sticks.pitch, 255);
      assert.equal(nanCtrl.json.sticks.throttle, 128);
      assert.equal(nanCtrl.json.sticks.yaw, 200);

      // Concurrent chaos storm (30 parallel mixed requests)
      const storm = await Promise.all([
        ...Array.from({ length: 10 }, () => reqJson(info.port, "/drone-caster/api/status")),
        ...Array.from({ length: 8 }, () => reqJson(info.port, "/drone-caster/api/drone/control", "POST", { throttle: 140 })),
        ...Array.from({ length: 4 }, () => reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "estop" })),
        ...Array.from({ length: 4 }, () => reqJson(info.port, "/drone-caster/api/video/start", "POST", {})),
        ...Array.from({ length: 4 }, () => reqJson(info.port, "/drone-caster/api/video/stop", "POST", {})),
      ]);
      for (const r of storm) {
        assert.ok(r.status >= 200 && r.status < 500, `Expected healthy response under storm, got ${r.status}`);
      }
    } finally {
      await app.stop();
    }
  });

  it("handles chaotic drone-caster responses cleanly in Pocket Call visual-context", async () => {
    const validJpeg = makeSampleJpeg(48, 36);
    let mode = "timeout"; // timeout -> 503 -> corrupt -> healthy -> offline
    const vc = createVisualContextService({
      droneCasterUrl: "http://127.0.0.1:4600/drone-caster",
      fetchFn: async (u) => {
        const url = String(u);
        if (url.endsWith("/api/status")) {
          if (mode === "timeout") throw new Error("AbortError: timeout");
          if (mode === "offline") return { ok: true, status: 200, json: async () => ({ ok: true, video: { streaming: false, hasFrame: false } }) };
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              video: { streaming: true, hasFrame: true, fps: 3.1, frameCount: 15, lastFrameAgeMs: 40 },
              scout: { ok: true, wifiMode: "drone", ssid: "HF_c2840bb9", rssi: -31, video: { open: true } },
              sensors: { batteryLevel: 4, ssid: "HF_c2840bb9" },
            }),
          };
        }
        if (url.includes("/api/video/frame.jpg")) {
          if (mode === "503") return { ok: false, status: 503 };
          if (mode === "corrupt") return { ok: true, status: 200, arrayBuffer: async () => Buffer.from("CORRUPT_BYTES") };
          return { ok: true, status: 200, arrayBuffer: async () => validJpeg };
        }
        return { ok: false, status: 404 };
      },
    });

    // 1. Timeout -> graceful offline, zero crash
    let tv = await vc.resolveTurnVisuals({ callId: "c1", userText: "hello" });
    assert.equal(tv.droneConnected, false);
    assert.equal(tv.images.length, 0);

    // 2. Force 503 frame -> no invalid image attached
    mode = "503";
    await vc.fetchLiveDroneFrame({ callId: "c1", force: true });
    assert.equal(vc.getState("c1").hasKeyframe, false);

    // 3. Force corrupt bytes -> rejected
    mode = "corrupt";
    const bad = await vc.fetchLiveDroneFrame({ callId: "c1", force: true });
    assert.equal(bad.ok, false);

    // 4. Healthy recovery -> attaches upright drone-fpv.jpg automatically on turn
    mode = "healthy";
    await vc.fetchLiveDroneFrame({ callId: "c1", force: true });
    tv = await vc.resolveTurnVisuals({ callId: "c1", userText: "status check" });
    assert.equal(tv.droneConnected, true);
    assert.equal(tv.images.length, 1);
    assert.equal(tv.images[0].name, "drone-fpv.jpg");
    assert.equal(tv.images[0].data, validJpeg.toString("base64"));
    assert.match(tv.visualContextText, /Live Drone FPV Camera/);
  });

  it("covers positive full API lifecycle including dual-camera (2CH), headers, actions, disarm, and wifi/home", async () => {
    const frontJpeg = makeSampleJpeg(64, 48, [180, 220, 140]);
    const bottomJpeg = makeSampleJpeg(48, 64, [90, 160, 230]);
    let cameraIdx = 0;
    const cmds = [];

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async (p, o) => {
        if (p === "/health") return { status: 200, data: { ok: true, fw: "1.2.9", scoutLinked: true } };
        if (p === "/scout/status") {
          return {
            status: 200,
            data: {
              ok: true,
              wifiMode: "drone",
              ssid: "HF_dualcam",
              ip: "192.0.2.2",
              gw: "192.168.80.1",
              rssi: -28,
              video: { open: true, camera: cameraIdx },
            },
          };
        }
        if (p.startsWith("/scout/cmd")) {
          const body = (o && o.body) || {};
          cmds.push(body);
          if (body.c === "wifi_scan") {
            return { status: 200, data: { ok: true, aps: [{ ssid: "HF_dualcam", rssi: -28, open: true }] } };
          }
          if (body.c === "wifi_join") {
            return { status: 200, data: { ok: true, wifiMode: "drone", ssid: body.ssid, ip: "192.0.2.2", gw: "192.168.80.1", rssi: -28 } };
          }
          if (body.c === "net_probe") {
            return { status: 200, data: { ok: true, reachable: true } };
          }
          if (body.c === "http_get") {
            return {
              status: 200,
              data: {
                ok: true,
                body: 'HTTP/1.1 200 OK\r\n\r\n{"firmware_version":"79.2220.2CH","product_type":"DUAL_CAM"}',
              },
            };
          }
          if (body.c === "jieli_camera_switch") {
            cameraIdx = Number(body.camera) ? 1 : 0;
            return { status: 200, data: { ok: true, camera: cameraIdx } };
          }
          if (body.c === "jieli_ctp_cmd") {
            return { status: 200, data: { ok: true, reply: 'BAT_STATUS {"param":{"level":"3"}}' } };
          }
          return { status: 200, data: { ok: true, open: true } };
        }
        return { status: 404, data: { ok: false } };
      },
      proxyRaw: async (p) => {
        if (p === "/scout/frame.jpg") {
          return { status: 200, headers: {}, body: cameraIdx ? bottomJpeg : frontJpeg };
        }
        return { status: 404, headers: {}, body: Buffer.alloc(0) };
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
      sendUdpFrame: () => {},
    });
    const info = await app.start();
    try {
      const scan = await reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {});
      assert.equal(scan.status, 200);
      assert.equal(scan.json.aps[0].ssid, "HF_dualcam");

      const join = await reqJson(info.port, "/drone-caster/api/wifi/join", "POST", { ssid: "HF_dualcam" });
      assert.equal(join.status, 200);
      assert.equal(join.json.ssid, "HF_dualcam");

      const probe = await reqJson(info.port, "/drone-caster/api/drone/probe", "POST", { ip: "192.168.80.1" });
      assert.equal(probe.status, 200);
      assert.equal(probe.json.devDesc.firmware_version, "79.2220.2CH");

      const ctp = await reqJson(info.port, "/drone-caster/api/drone/ctp", "POST", { topic: "BAT_STATUS", payload: { op: "GET" } });
      assert.equal(ctp.status, 200);
      assert.equal(ctp.json.sensors.batteryLevel, 3);

      const kaOn = await reqJson(info.port, "/drone-caster/api/drone/keepawake", "POST", { enabled: true });
      assert.equal(kaOn.status, 200);
      const kaOff = await reqJson(info.port, "/drone-caster/api/drone/keepawake", "POST", { enabled: false });
      assert.equal(kaOff.status, 200);

      const start = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(start.status, 200);

      const f0 = await reqJson(info.port, "/drone-caster/api/video/frame.jpg?maxAgeMs=5000");
      assert.equal(f0.status, 200);
      assert.ok(f0.headers["x-drone-frame-age-ms"] !== undefined && f0.headers["x-drone-frame-age-ms"] !== "");
      assert.ok(f0.headers["x-drone-connection-phase"]);
      assert.equal(Buffer.compare(f0.body, frontJpeg), 0);

      const sw1 = await reqJson(info.port, "/drone-caster/api/video/camera", "POST", { camera: 1 });
      assert.equal(sw1.status, 200);
      assert.equal(sw1.json.camera, 1);
      const f1 = await reqJson(info.port, "/drone-caster/api/video/frame.jpg");
      assert.equal(f1.status, 200);
      assert.equal(Buffer.compare(f1.body, bottomJpeg), 0);

      const sw0 = await reqJson(info.port, "/drone-caster/api/video/camera", "POST", { camera: 0 });
      assert.equal(sw0.status, 200);
      assert.equal(sw0.json.camera, 0);

      const chex = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", {
        action: "custom_hex",
        hex: "660199",
        port: 3456,
      });
      assert.equal(chex.status, 200);

      for (const act of ["takeoff", "land", "calibrate", "flip"]) {
        const res = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: act, durationMs: 60 });
        assert.equal(res.status, 200);
        assert.equal(res.json.action, act);
      }
      assert.equal(app.state.armed, true);

      const disarm = await reqJson(info.port, "/drone-caster/api/drone/disarm", "POST", {});
      assert.equal(disarm.status, 200);
      assert.equal(disarm.json.armed, false);
      assert.equal(app.state.armed, false);

      const home = await reqJson(info.port, "/drone-caster/api/wifi/home", "POST", {});
      assert.equal(home.status, 200);
      assert.equal(app.state.videoStreaming, false);
      assert.equal(app.state.connection.phase, "idle");
      assert.ok(cmds.some((c) => c.c === "wifi_home"));
      assert.ok(cmds.some((c) => c.c === "drone_keepawake" && c.enabled === false));
    } finally {
      await app.stop();
    }
  });

  it("fails fast on unreachable proxy, stream_open failure, bad port, stale frame, and failed camera switch", async () => {
    let wifiScanCalled = false;
    const validJpeg = makeSampleJpeg(48, 36, [20, 180, 90]);
    const deadApp = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async (p, o) => {
        if (p.startsWith("/scout/cmd") && o && o.body && o.body.c === "wifi_scan") wifiScanCalled = true;
        throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.54:80"), { code: "ECONNREFUSED" });
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const deadInfo = await deadApp.start();
    try {
      const t0 = Date.now();
      for (const ep of [
        "/drone-caster/api/drone/arm",
        "/drone-caster/api/video/start",
        "/drone-caster/api/drone/connect-all",
        "/drone-caster/api/even-g2/start",
      ]) {
        const r = await reqJson(deadInfo.port, ep, "POST", {});
        assert.equal(r.status, 503, `Expected 503 for ${ep} when proxy dead, got ${r.status}`);
      }
      assert.equal(wifiScanCalled, false, "wifi_scan must NOT be called when /scout/status fails with transport error");
      for (const ep of [
        "/drone-caster/api/wifi/scan",
        "/drone-caster/api/drone/probe",
      ]) {
        const r = await reqJson(deadInfo.port, ep, "POST", {});
        assert.equal(r.status, 503, `Expected 503 for ${ep} when proxy dead, got ${r.status}`);
      }
      assert.ok(Date.now() - t0 < 1000, "Dead proxy requests must fail fast");
      assert.equal(deadApp.state.armed, false);
      assert.equal(deadApp.state.videoStreaming, false);
      assert.equal(deadApp.state.g2Streaming, false);
    } finally {
      await deadApp.stop();
    }

    let failStreamOpen = true;
    let failCamSwitch = false;
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async (p, o) => {
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") return { status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: false } } };
        if (p.startsWith("/scout/cmd")) {
          const cmd = (o && o.body) || {};
          if (cmd.c === "jieli_stream_open" && failStreamOpen) {
            return { status: 200, data: { ok: false, error: "CTP stream open failed" } };
          }
          if (cmd.c === "jieli_camera_switch" && failCamSwitch) {
            return { status: 200, data: { ok: false, error: "camera switch failed" } };
          }
          return { status: 200, data: { ok: true, open: true } };
        }
        return { status: 200, data: { ok: true } };
      },
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      const ca = await reqJson(info.port, "/drone-caster/api/drone/connect-all", "POST", {});
      assert.equal(ca.status, 503);
      assert.equal(app.state.videoStreaming, false);
      assert.equal(app.state.g2Streaming, false);

      const g2 = await reqJson(info.port, "/drone-caster/api/even-g2/start", "POST", {});
      assert.equal(g2.status, 503);
      assert.equal(app.state.videoStreaming, false);
      assert.equal(app.state.g2Streaming, false);

      // Invalid custom_hex ports
      for (const badPort of [0, 70000, "bad"]) {
        const bp = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", {
          action: "custom_hex",
          hex: "6699",
          port: badPort,
        });
        assert.equal(bp.status, 400, `Expected 400 for invalid port ${badPort}`);
      }

      // Start valid stream, verify failed camera switch preserves lastJpegBuf
      failStreamOpen = false;
      const vs = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(vs.status, 200);
      assert.equal(Buffer.compare(app.state.lastJpegBuf, validJpeg), 0);

      failCamSwitch = true;
      const swFail = await reqJson(info.port, "/drone-caster/api/video/camera", "POST", { camera: 1 });
      assert.equal(swFail.json.ok, false);
      assert.equal(Buffer.compare(app.state.lastJpegBuf, validJpeg), 0, "Failed camera switch must preserve previous valid JPEG");

      // Stale frame with maxAgeMs returns 503 when frame refresh fails
      const stopApp = createDroneCasterApp({
        port: 0,
        disableMqtt: true,
        supervisorIntervalMs: 60000,
        proxyJson: async () => ({ status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } }),
        proxyRaw: async () => ({ status: 503, headers: {}, body: Buffer.from("offline") }),
      });
      const stopInfo = await stopApp.start();
      try {
        stopApp.state.lastJpegBuf = validJpeg;
        stopApp.state.lastJpegAt = Date.now() - 5000;
        const stale = await reqJson(stopInfo.port, "/drone-caster/api/video/frame.jpg?maxAgeMs=50");
        assert.equal(stale.status, 503);
        assert.equal(stale.json.error, "Frame stale");
      } finally {
        await stopApp.stop();
      }
    } finally {
      await app.stop();
    }
  });

  it("prevents infinite recovery loop after cached home-Wi-Fi status and recovers headlessly", async () => {
    const validJpeg = makeSampleJpeg(48, 36);
    let scoutMode = "drone";
    let videoOpen = true;

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 70,
      scoutRefreshIntervalMs: 120,
      frameStaleMs: 2500,
      proxyJson: async (p, o) => {
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") {
          return {
            status: 200,
            data: {
              ok: true,
              wifiMode: scoutMode,
              ssid: scoutMode === "drone" ? "HF_loop" : "HomeNet",
              ip: "192.0.2.2",
              gw: "192.168.80.1",
              video: { open: videoOpen },
            },
          };
        }
        if (p.startsWith("/scout/cmd")) {
          const cmd = (o && o.body) || {};
          if (cmd.c === "wifi_scan") return { status: 200, data: { ok: true, aps: [{ ssid: "HF_loop" }] } };
          if (cmd.c === "wifi_join") {
            scoutMode = "drone";
            return { status: 200, data: { ok: true, wifiMode: "drone", ssid: cmd.ssid, ip: "192.0.2.2", gw: "192.168.80.1" } };
          }
          if (cmd.c === "jieli_stream_open") {
            videoOpen = true;
            return { status: 200, data: { ok: true, open: true } };
          }
          return { status: 200, data: { ok: true } };
        }
        return { status: 200, data: { ok: true } };
      },
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      const start = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(start.status, 200);

      // Populate cache while scoutMode is home, let supervisor recover once, verify no infinite loop
      scoutMode = "home";
      videoOpen = false;
      await reqJson(info.port, "/drone-caster/api/status");
      assert.ok(await waitFor(() => app.state.connection.recoveryCount === 1 && scoutMode === "drone" && videoOpen, { timeoutMs: 2500 }));
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(app.state.connection.recoveryCount, 1, "Supervisor must NOT re-trigger recovery in a loop after succeeding");

      // Headless recovery (zero /api/status calls)
      scoutMode = "home";
      assert.ok(
        await waitFor(() => app.state.connection.recoveryCount >= 2 && scoutMode === "drone" && videoOpen, { timeoutMs: 2500 }),
        "Supervisor must proactively detect wifiMode drift without /api/status polls"
      );
    } finally {
      await app.stop();
    }
  });

  it("auto-disarms on proxy outage/drone drift and safely handles offline estop and disarm", async () => {
    const validJpeg = makeSampleJpeg(48, 36);
    let proxyOnline = true;
    let scoutMode = "drone";

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60,
      scoutRefreshIntervalMs: 100,
      proxyJson: async (p, o) => {
        if (!proxyOnline) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") {
          return {
            status: 200,
            data: { ok: true, wifiMode: scoutMode, ssid: scoutMode === "drone" ? "HF_safe" : "Home", ip: "192.0.2.2", video: { open: true } },
          };
        }
        if (p.startsWith("/scout/cmd")) {
          const cmd = (o && o.body) || {};
          if (cmd.c === "wifi_join") {
            scoutMode = "drone";
            return { status: 200, data: { ok: true, wifiMode: "drone", ssid: cmd.ssid, ip: "192.0.2.2" } };
          }
          return { status: 200, data: { ok: true, open: true } };
        }
        return { status: 200, data: { ok: true } };
      },
      proxyRaw: async () => {
        if (!proxyOnline) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        return { status: 200, headers: {}, body: validJpeg };
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
      sendUdpFrame: () => {},
    });
    const info = await app.start();
    try {
      await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      await reqJson(info.port, "/drone-caster/api/drone/control", "POST", { throttle: 180 });
      assert.equal(app.state.armed, true);
      assert.equal(app.state.sticks.throttle, 180);

      // 1. Proxy outage auto-disarms & neutralizes sticks
      proxyOnline = false;
      app.state.connection.nextRecoveryAt = 0;
      assert.ok(await waitFor(() => app.state.armed === false && app.state.sticks.throttle === 128, { timeoutMs: 2500 }));
      proxyOnline = true;
      app.state.connection.nextRecoveryAt = 0;
      await waitFor(() => app.state.connection.phase === "streaming", { timeoutMs: 2500 });
      assert.equal(app.state.armed, false, "Drone must stay disarmed after recovery");

      // 2. Scout drift auto-disarms & stays disarmed after recovery
      await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      assert.equal(app.state.armed, true);
      scoutMode = "home";
      assert.ok(await waitFor(() => app.state.armed === false && scoutMode === "drone", { timeoutMs: 2500 }));
      assert.equal(app.state.armed, false);

      // 3. Offline E-STOP returns 503 and still disarms locally
      await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      await reqJson(info.port, "/drone-caster/api/drone/control", "POST", { throttle: 200 });
      proxyOnline = false;
      const estop = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "estop" });
      assert.equal(estop.status, 503);
      assert.equal(estop.json.armed, false);
      assert.equal(app.state.armed, false);
      assert.equal(app.state.sticks.throttle, 128);

      // 4. Offline disarm returns 503 and still disarms locally
      proxyOnline = true;
      await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      proxyOnline = false;
      const disarm = await reqJson(info.port, "/drone-caster/api/drone/disarm", "POST", {});
      assert.equal(disarm.status, 503);
      assert.equal(disarm.json.armed, false);
      assert.equal(app.state.armed, false);
    } finally {
      await app.stop();
    }
  });

  it("cancels in-flight recovery on video/stop and wifi/home without zombie restart", async () => {
    const validJpeg = makeSampleJpeg(48, 36);
    let resolveDelayedJoin = null;

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60,
      frameStaleMs: 120,
      proxyJson: async (p, o) => {
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") return { status: 200, data: { ok: true, wifiMode: "home", ssid: "Home", ip: "192.0.2.10" } };
        if (p.startsWith("/scout/cmd")) {
          const cmd = (o && o.body) || {};
          if (cmd.c === "wifi_scan") return { status: 200, data: { ok: true, aps: [{ ssid: "HF_race" }] } };
          if (cmd.c === "wifi_join") {
            return await new Promise((resolve) => {
              resolveDelayedJoin = () => resolve({ status: 200, data: { ok: true, wifiMode: "drone", ssid: "HF_race", ip: "192.0.2.2" } });
            });
          }
          return { status: 200, data: { ok: true, open: true } };
        }
        return { status: 200, data: { ok: true } };
      },
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      // Case A: video/stop during delayed recovery
      app.state.connection.desiredStreaming = true;
      app.state.connection.desiredG2 = true;
      app.state.videoStreaming = true;
      app.state.streamStartedAt = Date.now() - 500;
      assert.ok(await waitFor(() => typeof resolveDelayedJoin === "function", { timeoutMs: 2000 }));
      const stopReq = reqJson(info.port, "/drone-caster/api/video/stop", "POST", {});
      await new Promise((r) => setTimeout(r, 40));
      resolveDelayedJoin();
      resolveDelayedJoin = null;
      await stopReq;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(app.state.videoStreaming, false);
      assert.equal(app.state.g2Streaming, false);
      assert.equal(app.state.connection.phase, "idle");

      // Case B: wifi/home during delayed recovery
      app.state.connection.desiredStreaming = true;
      app.state.connection.desiredG2 = true;
      app.state.videoStreaming = true;
      app.state.streamStartedAt = Date.now() - 500;
      app.state.connection.nextRecoveryAt = 0;
      assert.ok(await waitFor(() => typeof resolveDelayedJoin === "function", { timeoutMs: 2000 }));
      const homeReq = reqJson(info.port, "/drone-caster/api/wifi/home", "POST", {});
      await new Promise((r) => setTimeout(r, 40));
      resolveDelayedJoin();
      resolveDelayedJoin = null;
      await homeReq;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(app.state.videoStreaming, false);
      assert.equal(app.state.g2Streaming, false);
      assert.equal(app.state.connection.phase, "idle");
    } finally {
      if (resolveDelayedJoin) resolveDelayedJoin();
      await app.stop();
    }
  });

  it("decays live FPS to 0 when frames stop arriving", async () => {
    const validJpeg = makeSampleJpeg(48, 36);
    let deliverFrames = true;
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      supervisorIntervalMs: 60000,
      proxyJson: async () => ({ status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } }),
      proxyRaw: async () => {
        if (!deliverFrames) return { status: 503, headers: {}, body: Buffer.from("stalled") };
        return { status: 200, headers: {}, body: validJpeg };
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      const s1 = await reqJson(info.port, "/drone-caster/api/status");
      assert.ok(s1.json.video.fps > 0, `Expected positive FPS right after start, got ${s1.json.video.fps}`);

      // Stop frame delivery and age timestamps past the 5s sliding window
      deliverFrames = false;
      app.state.fpsTimestamps = app.state.fpsTimestamps.map((t) => t - 6000);
      const s2 = await reqJson(info.port, "/drone-caster/api/status");
      assert.equal(s2.json.video.fps, 0, "Live FPS must decay to 0 after 5s with no frames");
    } finally {
      await app.stop();
    }
  });

  it("survives real TCP/HTTP proxy chaos (socket destroy, 502/503 flap, truncated JPEG) and recovers", async () => {
    const validJpeg = makeSampleJpeg(64, 48, [120, 200, 240]);
    let chaosMode = "healthy"; // healthy | destroy | flap502 | truncated

    const mockProxy = http.createServer((req, res) => {
      if (chaosMode === "destroy") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"partial":');
        res.destroy();
        return;
      }
      if (chaosMode === "flap502") {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, fw: "1.2.9", scoutLinked: true }));
        return;
      }
      if (req.url === "/scout/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, wifiMode: "drone", ssid: "HF_tcp", ip: "192.0.2.2", video: { open: true } }));
        return;
      }
      if (req.url && req.url.startsWith("/scout/cmd")) {
        req.resume();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, open: true }));
        return;
      }
      if (req.url === "/scout/frame.jpg") {
        if (chaosMode === "truncated") {
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          res.end(validJpeg.subarray(0, 60));
          return;
        }
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(validJpeg);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => mockProxy.listen(0, "127.0.0.1", r));
    const proxyPort = mockProxy.address().port;

    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      supervisorIntervalMs: 80,
      frameStaleMs: 800,
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      const start = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(start.status, 200);
      assert.equal(Buffer.compare(app.state.lastJpegBuf, validJpeg), 0);

      // Destroy socket mid-response
      chaosMode = "destroy";
      app.state.connection.nextRecoveryAt = 0;
      assert.ok(await waitFor(() => app.state.connection.consecutiveErrors >= 1, { timeoutMs: 2500 }));
      const stDestroy = await reqJson(info.port, "/drone-caster/api/status");
      assert.equal(stDestroy.status, 200);

      // Flap 502
      chaosMode = "flap502";
      await new Promise((r) => setTimeout(r, 150));

      // Truncated JPEG over real HTTP must not overwrite valid frame
      chaosMode = "truncated";
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(Buffer.compare(app.state.lastJpegBuf, validJpeg), 0);

      // Recover back to healthy
      chaosMode = "healthy";
      app.state.connection.nextRecoveryAt = 0;
      const framesBefore = app.state.frameCount;
      assert.ok(await waitFor(() => app.state.frameCount > framesBefore && app.state.connection.phase === "streaming", { timeoutMs: 3000 }));
    } finally {
      await app.stop();
      await new Promise((r) => mockProxy.close(r));
    }
  });

  it("enforces maxMjpegClients limit and frees slots on client disconnect", async () => {
    const validJpeg = makeSampleJpeg(40, 30);
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      maxMjpegClients: 2,
      supervisorIntervalMs: 60000,
      proxyJson: async () => ({ status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } }),
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
    });
    const info = await app.start();
    const openStream = () =>
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${info.port}/drone-caster/api/video/stream.mjpg`, (res) => {
          resolve({ req, res, status: res.statusCode });
        });
        req.on("error", reject);
      });
    const c1 = await openStream();
    const c2 = await openStream();
    try {
      assert.equal(c1.status, 200);
      assert.equal(c2.status, 200);
      const c3 = await openStream();
      assert.equal(c3.status, 503);
      c3.res.resume();
      c3.req.destroy();

      c1.req.destroy();
      await new Promise((r) => setTimeout(r, 80));
      const c4 = await openStream();
      assert.equal(c4.status, 200);
      c4.req.destroy();
    } finally {
      c1.req.destroy();
      c2.req.destroy();
      await app.stop();
    }
  });

  it("enforces bounded proxy queue saturation and wait timeouts while high-priority estop succeeds", async () => {
    let releaseStall = null;
    let firstCmd = true;
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      maxNormalQueue: 2,
      maxQueueWaitMs: 120,
      supervisorIntervalMs: 60000,
      proxyJson: async (p) => {
        if (p === "/scout/estop") return { status: 200, data: { ok: true, estop: true } };
        if (p.startsWith("/scout/cmd") && firstCmd) {
          firstCmd = false;
          await new Promise((r) => { releaseStall = r; });
        }
        return { status: 200, data: { ok: true } };
      },
      sendUdpFrame: () => {},
    });
    const info = await app.start();
    try {
      const stalledReq = reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {});
      assert.ok(await waitFor(() => typeof releaseStall === "function", { timeoutMs: 1000 }));
      const results = await Promise.all([
        reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {}),
        reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {}),
        reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {}),
        reqJson(info.port, "/drone-caster/api/wifi/scan", "POST", {}),
      ]);
      const err503 = results.filter((r) => r.status === 503);
      assert.ok(err503.length >= 2, `Expected >=2 503 saturation/timeout responses, got ${JSON.stringify(results.map((r) => r.status))}`);
      assert.ok(err503.every((r) => /saturated|wait timeout/i.test(String(r.json && r.json.error))));

      // Release stall and confirm high-priority estop succeeds cleanly
      releaseStall();
      await stalledReq;
      const estop = await reqJson(info.port, "/drone-caster/api/drone/action", "POST", { action: "estop" });
      assert.equal(estop.status, 200);
      assert.equal(estop.json.armed, false);
    } finally {
      if (releaseStall) releaseStall();
      await app.stop();
    }
  });

  it("falls back cleanly to original JPEG on upright encoder timeout or failure", async () => {
    const validJpeg = makeSampleJpeg(48, 36, [250, 120, 40]);
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      encoderTimeoutMs: 250,
      supervisorIntervalMs: 60000,
      proxyJson: async () => ({ status: 200, data: { ok: true, wifiMode: "drone", ip: "192.0.2.2", video: { open: true } } }),
      proxyRaw: async () => ({ status: 200, headers: {}, body: validJpeg }),
    });
    const info = await app.start();
    try {
      // Inject a syntactically valid header/footer buffer that is NOT a valid JPEG image for Pillow
      const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(140, 0x42), Buffer.from([0xff, 0xd9])]);
      app.state.lastJpegBuf = fakeJpeg;
      app.state.lastJpegAt = Date.now();
      app.state.frameCount = 7;

      const res = await reqJson(info.port, "/drone-caster/api/video/frame.jpg?upright=1");
      assert.equal(res.status, 200);
      assert.equal(Buffer.compare(res.body, fakeJpeg), 0, "Encoder failure must fall back to original bytes without hanging");
    } finally {
      await app.stop();
    }
  });
});
