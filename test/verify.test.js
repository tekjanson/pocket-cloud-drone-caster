"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const { encodeFrame, encodeCtpFlightControl, listProtocols, clampStick } = require("../lib/protocols");
const { createDroneCasterApp } = require("../server");
let createEvenCasterApp = null;
try {
  ({ createEvenCasterApp } = require("../../even-caster/server"));
} catch {
  // Optional sibling app absent in standalone checkout
}

function makeSampleJpeg(w = 32, h = 24, rgb = [180, 220, 140]) {
  const b64 = execFileSync("python3", [
    "-c",
    `import io,base64; from PIL import Image; b=io.BytesIO(); Image.new('RGB',(${w},${h}),(${rgb[0]},${rgb[1]},${rgb[2]})).save(b,format='JPEG'); print(base64.b64encode(b.getvalue()).decode())`,
  ]);
  return Buffer.from(b64.toString().trim(), "base64");
}

function reqJson(port, reqPath, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString("utf8")); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("apps/drone-caster verification suite", () => {
  it("encodes all flight protocols, init/heartbeat/rotor_bump, and CTP FLIGHT_CONTROL", () => {
    const protos = listProtocols();
    assert.ok(protos.length >= 4);
    assert.equal(clampStick(-5), 0);
    assert.equal(clampStick(999), 255);

    const f20 = encodeFrame("hfun_20b", { roll: 128, pitch: 200, throttle: 160, yaw: 128 }, "takeoff");
    assert.equal(f20.port, 3456);
    assert.equal(f20.hex.length, 40);
    assert.equal(f20.hex.slice(0, 4), "6614");
    assert.equal(f20.hex.slice(-2), "99");
    assert.equal(f20.initHex, "00");
    assert.equal(f20.heartbeatHex, "0000000000000000");
    const b20 = Buffer.from(f20.hex, "hex");
    let xor20 = 0;
    for (let i = 2; i < 18; i += 1) xor20 ^= b20[i];
    assert.equal(b20[18], xor20);
    assert.equal(b20[6], 0x01);

    const bump = encodeFrame("hfun_20b", undefined, "rotor_bump");
    assert.equal(Buffer.from(bump.hex, "hex")[4], 148);

    const ctp = encodeCtpFlightControl({ roll: 128, pitch: 128, throttle: 128, yaw: 128 }, "neutral");
    assert.equal(ctp.topic, "FLIGHT_CONTROL");
    const parsed = JSON.parse(ctp.body);
    assert.equal(parsed.op, "PUT");
    assert.equal(parsed.param.DRONE_DATA.slice(0, 4), "6614");

    const f8 = encodeFrame("wifi_uav_8b", { roll: 128, pitch: 128, throttle: 128, yaw: 128 }, "estop");
    assert.equal(f8.port, 8800);
    assert.equal(f8.hex, "6680808080040499");
  });

  it("converts landscape and portrait JPEGs to 200x100 grayscale PNG via even-g2-encoder.py", () => {
    const script = path.join(__dirname, "..", "lib", "even-g2-encoder.py");
    for (const [w, h] of [[32, 24], [240, 320]]) {
      const jpeg = makeSampleJpeg(w, h);
      const png = execFileSync("python3", [script], { input: jpeg });
      assert.equal(png.slice(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), 200);
      assert.equal(png.readUInt32BE(20), 100);
      assert.ok(png.length < 2500, `Expected compact G2 PNG (<2500 B), got ${png.length}`);

      // Verify upright JPEG mode rotates portrait frames upright to landscape
      const upright = execFileSync("python3", [script, "--jpeg-upright"], { input: jpeg });
      assert.equal(upright[0], 0xff);
      assert.equal(upright[1], 0xd8);
      const dims = execFileSync("python3", [
        "-c",
        "import sys,io; from PIL import Image; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); print(f'{im.width}x{im.height}')",
      ], { input: upright }).toString().trim();
      if (h > w) assert.equal(dims, `${h}x${w}`);
      else assert.equal(dims, `${w}x${h}`);
    }
  });

  it("refuses arm, video start, and Even G2 start when drone AP is unreachable", async () => {
    const app = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      proxyJson: async (p) => {
        if (p === "/health") return { status: 200, data: { ok: true, scoutLinked: true } };
        if (p === "/scout/status") return { status: 200, data: { ok: true, wifiMode: "home", ssid: "HomeNet", ip: "192.0.2.53" } };
        if (p.startsWith("/scout/cmd")) return { status: 200, data: { ok: false, error: "AP not found", aps: [] } };
        return { status: 404, data: { ok: false } };
      },
      evenCasterJson: async () => ({ status: 200, data: { ok: true } }),
    });
    const info = await app.start();
    try {
      const arm = await reqJson(info.port, "/drone-caster/api/drone/arm", "POST", {});
      assert.equal(arm.status, 503);
      assert.equal(app.state.armed, false);

      const vid = await reqJson(info.port, "/drone-caster/api/video/start", "POST", {});
      assert.equal(vid.status, 503);
      assert.equal(app.state.videoStreaming, false);

      const g2 = await reqJson(info.port, "/drone-caster/api/even-g2/start", "POST", {});
      assert.equal(g2.status, 503);
      assert.equal(app.state.g2Streaming, false);
    } finally {
      await app.stop();
    }
  });

  it("runs full in-process E2E with real even-caster and real G2 encoder", { skip: !createEvenCasterApp }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drone-caster-e2e-"));
    const frontJpeg = makeSampleJpeg(64, 48, [180, 220, 140]);
    const bottomJpeg = makeSampleJpeg(48, 64, [90, 160, 230]);
    let cameraIdx = 0;
    let frameReqCount = 0;
    const scoutCalls = [];
    const udpFrames = [];

    const evenApp = createEvenCasterApp({
      port: 0,
      disableMqtt: true,
      disablePollers: true,
      dataDir: tmpDir,
    });
    const evenInfo = await evenApp.start();
    const evenBase = `http://127.0.0.1:${evenInfo.port}/even-caster`;

    const droneApp = createDroneCasterApp({
      port: 0,
      disableMqtt: true,
      evenCasterUrl: evenBase,
      g2IntervalMs: 80,
      proxyJson: async (p, o) => {
        if (p === "/health") return { status: 200, data: { ok: true, fw: "1.2.2", scoutLinked: true } };
        if (p === "/scout/status") {
          return {
            status: 200,
            data: {
              ok: true,
              fw: "1.2.2",
              wifiMode: "drone",
              ssid: "HF_c2840bb9",
              ip: "192.0.2.2",
              gw: "192.168.80.1",
              rssi: -21,
              keepAwake: true,
              ctpConnected: true,
              txCount: udpFrames.length + 5,
              video: { open: true, camera: cameraIdx, pkts: 40, frames: 5, port: 2224 },
            },
          };
        }
        if (p === "/scout/estop") return { status: 200, data: { ok: true, estop: true } };
        if (p.startsWith("/scout/cmd")) {
          const cmd = o.body || {};
          scoutCalls.push(cmd);
          if (cmd.c === "http_get") {
            return {
              status: 200,
              data: {
                ok: true,
                body: 'HTTP/1.1 200 OK\r\n\r\n{"firmware_version":"79.2220.10.2.3S11.HFFLOW.1CH","product_type":"AC79X_wifi_car_camera","Switch_Camera":"1"}',
              },
            };
          }
          if (cmd.c === "jieli_sensors") {
            return {
              status: 200,
              data: {
                ok: true,
                rssi: -21,
                ctp: 'CTP: BAT_STATUS {"op":"NOTIFY","param":{"level":"4"}} CTP: SD_STATUS {"op":"NOTIFY","param":{"online":"0"}} CTP: VIDEO_PARAM {"op":"NOTIFY","param":{"w":"640","h":"480","fps":"25","format":"0"}}',
              },
            };
          }
          if (cmd.c === "jieli_camera_switch") {
            cameraIdx = Number(cmd.camera) ? 1 : 0;
          }
          return { status: 200, data: { ok: true, open: true, pkts: 12, frames: 2, port: 2224 } };
        }
        return { status: 404, data: { ok: false } };
      },
      proxyRaw: async (p) => {
        if (p === "/scout/frame.jpg") {
          frameReqCount += 1;
          return { status: 200, headers: {}, body: cameraIdx ? bottomJpeg : frontJpeg };
        }
        return { status: 404, headers: {}, body: Buffer.alloc(0) };
      },
      sendUdpFrame: (line) => udpFrames.push(JSON.parse(line)),
    });
    const droneInfo = await droneApp.start();

    try {
      const conn = await reqJson(droneInfo.port, "/drone-caster/api/drone/connect-all", "POST", {});
      assert.equal(conn.status, 200);
      assert.equal(conn.json.ok, true);
      assert.equal(conn.json.sensors.batteryLevel, 4);
      assert.equal(conn.json.sensors.fwVersion, "79.2220.10.2.3S11.HFFLOW.1CH");

      const frameRes = await reqJson(droneInfo.port, "/drone-caster/api/video/frame.jpg?upright=1");
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.body[0], 0xff);
      assert.equal(frameRes.body[1], 0xd8);
      assert.ok(Number(frameRes.headers["x-drone-frame-seq"]) >= 1);

      const mjpegChunk = await new Promise((resolve, reject) => {
        const mreq = http.get(`http://127.0.0.1:${droneInfo.port}/drone-caster/api/video/stream.mjpg`, (mres) => {
          assert.equal(mres.statusCode, 200);
          assert.match(String(mres.headers["content-type"] || ""), /multipart\/x-mixed-replace/);
          mres.once("data", (chunk) => {
            mreq.destroy();
            resolve(chunk);
          });
        });
        mreq.on("error", reject);
      });
      assert.ok(mjpegChunk.toString("latin1").includes("--frame"));

      const firstEven = await reqJson(evenInfo.port, "/even-caster/api/state");
      assert.equal(firstEven.status, 200);
      assert.equal(firstEven.json.activeScene.type, "visual");
      assert.equal(firstEven.json.activeScene.imageWidth, 200);
      assert.equal(firstEven.json.activeScene.imageHeight, 100);
      assert.deepEqual(firstEven.json.activeScene.imageData.slice(0, 4), [137, 80, 78, 71]);
      const firstKey = firstEven.json.activeScene.imageKey;
      assert.ok(firstKey.startsWith("drone-fpv-"));

      await new Promise((r) => setTimeout(r, 420));
      const nextEven = await reqJson(evenInfo.port, "/even-caster/api/state");
      assert.notEqual(nextEven.json.activeScene.imageKey, firstKey);
      assert.ok(frameReqCount >= 2);

      const cam1 = await reqJson(droneInfo.port, "/drone-caster/api/video/camera", "POST", { camera: 1 });
      assert.equal(cam1.status, 400);
      assert.match(cam1.json.error, /1CH/);

      await reqJson(droneInfo.port, "/drone-caster/api/even-g2/stop", "POST", {});
      const photo = await reqJson(droneInfo.port, "/drone-caster/api/video/photo", "POST", { sendToG2: true });
      assert.equal(photo.status, 200);
      assert.equal(photo.json.hasFrame, true);
      assert.equal(photo.json.sentToG2, true);
      assert.ok(photo.json.bytes > 200);
      const photoEven = await reqJson(evenInfo.port, "/even-caster/api/state");
      assert.equal(photoEven.json.activeScene.title, "DRONE PHOTO");
      assert.ok(String(photoEven.json.activeScene.imageKey || "").startsWith("drone-photo-"));

      const arm = await reqJson(droneInfo.port, "/drone-caster/api/drone/arm", "POST", { protocolId: "hfun_20b" });
      assert.equal(arm.json.armed, true);
      const startCmd = scoutCalls.find((c) => c.c === "drone_stream_start");
      assert.equal(startCmd.init_hex, "00");
      assert.equal(startCmd.heartbeat_hex, "0000000000000000");

      const bump = await reqJson(droneInfo.port, "/drone-caster/api/drone/action", "POST", {
        action: "rotor_bump",
        durationMs: 120,
      });
      assert.equal(bump.status, 200);
      assert.equal(bump.json.action, "rotor_bump");
      assert.ok(scoutCalls.some((c) => c.c === "jieli_ctp_cmd" && c.topic === "FLIGHT_CONTROL"));

      const estop = await reqJson(droneInfo.port, "/drone-caster/api/drone/action", "POST", { action: "estop" });
      assert.equal(estop.json.armed, false);

      await reqJson(droneInfo.port, "/drone-caster/api/even-g2/stop", "POST", {});
    } finally {
      await droneApp.stop();
      await evenApp.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
