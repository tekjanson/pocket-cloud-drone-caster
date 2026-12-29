"use strict";

const { spawn } = require("child_process");
const dgram = require("dgram");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const readline = require("readline");

const { loadShared } = require("./lib/shared-loader");
const { clampStick, encodeFrame, encodeCtpFlightControl, listProtocols, NEUTRAL_STICKS } = require("./lib/protocols");
const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");

const PUBLIC_DIR = path.join(__dirname, "public");
const ENCODER_SCRIPT = path.join(__dirname, "lib", "even-g2-encoder.py");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const TRANSPORT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

function isTransportError(err) {
  if (!err) return false;
  if (err.code && TRANSPORT_ERROR_CODES.has(String(err.code))) return true;
  const msg = String(err.message || err);
  return /Request timeout|Response aborted|Response closed early|socket hang up|Proxy queue|Response exceeded/i.test(msg);
}

function httpRequestRaw(baseUrl, reqPath, { method = "GET", body = null, timeoutMs = 6000, maxBytes = 5 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const base = String(baseUrl || "").replace(/\/+$/, "");
    const target = new URL(base + reqPath);
    const payload = body !== null && body !== undefined
      ? (typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body))
      : null;
    const headers = {};
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    let settled = false;
    let req = null;
    const hardTimer = setTimeout(() => {
      const err = new Error(`Request timeout (${reqPath})`);
      if (req) req.destroy(err);
      fail(err);
    }, Math.max(500, timeoutMs + 500));
    function finish(resObj) {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(resObj);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(err);
    }
    req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let ended = false;
        res.on("data", (c) => {
          totalBytes += c.length;
          if (totalBytes > maxBytes) {
            const err = new Error(`Response exceeded ${maxBytes} bytes (${reqPath})`);
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          ended = true;
          finish({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("aborted", () => fail(new Error(`Response aborted (${reqPath})`)));
        res.on("error", fail);
        res.on("close", () => {
          if (!ended) fail(new Error(`Response closed early (${reqPath})`));
        });
      }
    );
    req.on("timeout", () => {
      const err = new Error(`Request timeout (${reqPath})`);
      req.destroy(err);
      fail(err);
    });
    req.on("error", fail);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function httpRequestJson(baseUrl, reqPath, opts = {}) {
  const res = await httpRequestRaw(baseUrl, reqPath, opts);
  const text = res.body.toString("utf8");
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function parseCtpSensors(rawText, prevSensors = {}) {
  const next = { ...prevSensors };
  const s = String(rawText || "");
  const extractParam = (topic) => {
    const idx = s.indexOf(topic);
    if (idx < 0) return null;
    const brace = s.indexOf("{", idx);
    if (brace < 0) return null;
    let depth = 0;
    for (let i = brace; i < s.length; i += 1) {
      if (s[i] === "{") depth += 1;
      else if (s[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(s.slice(brace, i + 1));
            return parsed && parsed.param ? parsed.param : parsed;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  };
  const bat = extractParam("BAT_STATUS");
  if (bat && bat.level !== undefined) next.batteryLevel = Number(bat.level);
  const sd = extractParam("SD_STATUS");
  if (sd && sd.online !== undefined) next.sdOnline = Number(sd.online) === 1;
  const vp = extractParam("VIDEO_PARAM");
  if (vp && vp.w) next.videoParam = `${vp.w}x${vp.h}@${vp.fps || 25} (fmt=${vp.format || 0})`;
  const pv = extractParam("PULL_VIDEO_STATUS");
  if (pv && (pv.w || pv.status !== undefined)) {
    next.pullVideoStatus = `${pv.w || "?"}x${pv.h || "?"}@${pv.fps || 25} (status=${pv.status ?? "?"})`;
  }
  const mic = extractParam("VIDEO_MIC");
  if (mic && mic.mic !== undefined) next.mic = Number(mic.mic) === 1;
  const wind = extractParam("WIND_VELOCITY");
  if (wind && wind.wind_velocity !== undefined) next.windVelocity = Number(wind.wind_velocity);
  const flip = extractParam("FLIGHT_FLIP");
  if (flip && flip.fsd !== undefined) next.flightFlip = Number(flip.fsd);
  const ap = extractParam("AP_SSID_INFO");
  if (ap && ap.ssid) next.ssid = String(ap.ssid);
  const gc = extractParam("GENERIC_CMD");
  if (gc && gc.status !== undefined) next.genericStatus = Number(gc.status);
  return next;
}

function createG2EncoderWorker({ cmdTimeoutMs = 4000 } = {}) {
  let proc = null;
  let rl = null;
  let pending = null;
  let chain = Promise.resolve();

  function settlePending(err, val) {
    if (!pending) return;
    const cur = pending;
    pending = null;
    if (cur.timer) clearTimeout(cur.timer);
    if (err) cur.reject(err);
    else cur.resolve(val);
  }

  function cleanup(reason = "Even G2 encoder closed") {
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (proc) {
      try { proc.kill(); } catch {}
      proc = null;
    }
    settlePending(new Error(reason));
  }

  function ensureStarted() {
    if (proc && !proc.killed) return;
    proc = spawn("python3", [ENCODER_SCRIPT, "--loop"], { stdio: ["pipe", "pipe", "pipe"] });
    if (proc.stderr) proc.stderr.resume();
    if (proc.stdin) proc.stdin.on("error", () => cleanup());
    rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      if (!pending) return;
      const cur = pending;
      const trimmed = line.trim();
      if (trimmed.startsWith("ERR:")) {
        settlePending(new Error(trimmed.slice(4)));
      } else {
        const buf = Buffer.from(trimmed, "base64");
        settlePending(null, cur.asBuffer ? buf : Array.from(buf));
      }
    });
    proc.on("exit", () => cleanup());
    proc.on("error", () => cleanup());
  }

  function runCmd(line, asBuffer = false) {
    const task = chain.then(
      () =>
        new Promise((resolve, reject) => {
          try {
            ensureStarted();
          } catch (err) {
            return reject(err);
          }
          const timer = setTimeout(() => {
            cleanup("Even G2 encoder timeout");
          }, Math.max(200, cmdTimeoutMs));
          if (typeof timer.unref === "function") timer.unref();
          pending = { resolve, reject, asBuffer, timer };
          try {
            proc.stdin.write(line + "\n");
          } catch (err) {
            cleanup(err && err.message ? err.message : "Even G2 encoder write failed");
          }
        })
    );
    chain = task.catch(() => {});
    return task;
  }

  function encode(jpegBuf) {
    return runCmd(Buffer.from(jpegBuf).toString("base64"), false);
  }

  function orientJpeg(jpegBuf) {
    return runCmd("JPEG:" + Buffer.from(jpegBuf).toString("base64"), true);
  }

  return { encode, orientJpeg, stop: () => cleanup() };
}

function createDroneCasterApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "4600", 10) || 4600;
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/drone-caster"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  let proxyUrl = String(opts.proxyUrl || process.env.DRONE_PROXY_URL || "http://pocket-drone-proxy.local").replace(/\/+$/, "");
  const evenCasterUrl = String(opts.evenCasterUrl || process.env.EVEN_CASTER_URL || "http://127.0.0.1:4100/even-caster").replace(/\/+$/, "");

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "drone-caster",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["drone-caster", "drone-control", "even-g2-fpv"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const VALID_PROTOCOLS = new Set(listProtocols().map((p) => p.id));
  const VALID_ACTIONS = new Set([
    "neutral", "takeoff", "land", "estop", "flip", "headless", "rotor_bump", "calibrate", "custom_hex",
  ]);

  function isValidJpeg(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 128) return false;
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
    const tailStart = Math.max(2, buf.length - 32);
    for (let i = buf.length - 2; i >= tailStart; i -= 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xd9) return true;
    }
    return false;
  }

  let stopped = false;
  let streamEpoch = 0;

  const proxyQueues = { high: [], normal: [], low: [] };
  const maxNormalQueue = Number(opts.maxNormalQueue || 24);
  const maxHighQueue = Number(opts.maxHighQueue || 16);
  const maxQueueWaitMs = Number(opts.maxQueueWaitMs || 15000);
  let proxyQueueActive = false;

  function makeQueueError(msg) {
    const err = new Error(msg);
    err.statusCode = 503;
    return err;
  }

  function flushLowQueue(reason = "flushed") {
    while (proxyQueues.low.length) {
      const item = proxyQueues.low.shift();
      if (item.waitTimer) clearTimeout(item.waitTimer);
      item.reject(makeQueueError(`Proxy queue flushed (${reason})`));
    }
  }

  function drainProxyQueues() {
    if (proxyQueueActive) return;
    const next =
      proxyQueues.high.shift() ||
      proxyQueues.normal.shift() ||
      proxyQueues.low.shift();
    if (!next) return;
    if (next.waitTimer) {
      clearTimeout(next.waitTimer);
      next.waitTimer = null;
    }
    proxyQueueActive = true;
    Promise.resolve()
      .then(next.fn)
      .then(next.resolve, next.reject)
      .finally(() => {
        proxyQueueActive = false;
        drainProxyQueues();
      });
  }

  function enqueueProxy(fn, priority = "normal") {
    if (stopped) {
      return Promise.reject(makeQueueError("Drone Caster shutting down"));
    }
    const bucket = proxyQueues[priority] ? priority : "normal";
    if (bucket === "normal" && proxyQueues.normal.length >= maxNormalQueue) {
      return Promise.reject(makeQueueError("Proxy queue saturated"));
    }
    if (bucket === "high" && proxyQueues.high.length >= maxHighQueue) {
      return Promise.reject(makeQueueError("Proxy queue saturated"));
    }
    return new Promise((resolve, reject) => {
      if (bucket === "low" && proxyQueues.low.length >= 1) {
        const dropped = proxyQueues.low.shift();
        if (dropped.waitTimer) clearTimeout(dropped.waitTimer);
        dropped.reject(new Error("Superseded by newer low-priority pull"));
      }
      const entry = { fn, resolve, reject, waitTimer: null };
      entry.waitTimer = setTimeout(() => {
        const arr = proxyQueues[bucket];
        const idx = arr.indexOf(entry);
        if (idx >= 0) {
          arr.splice(idx, 1);
          reject(makeQueueError("Proxy queue wait timeout"));
        }
      }, maxQueueWaitMs);
      if (typeof entry.waitTimer.unref === "function") entry.waitTimer.unref();
      proxyQueues[bucket].push(entry);
      drainProxyQueues();
    });
  }

  const rawProxyJson = opts.proxyJson || ((p, o) => httpRequestJson(proxyUrl, p, o));
  const rawProxyRaw = opts.proxyRaw || ((p, o) => httpRequestRaw(proxyUrl, p, o));
  const proxyJson = (p, o, prio = "normal") => enqueueProxy(() => rawProxyJson(p, o), prio);
  const proxyRaw = (p, o, prio = "normal") => enqueueProxy(() => rawProxyRaw(p, o), prio);
  const evenCasterJson = opts.evenCasterJson || ((p, o) => httpRequestJson(evenCasterUrl, p, o));
  const g2Worker = createG2EncoderWorker({ cmdTimeoutMs: Number(opts.encoderTimeoutMs || 4000) });
  const encodeG2 = opts.encodeEvenG2Frame || ((buf) => g2Worker.encode(buf));
  const uprightCache = { frameSeq: -1, buf: null };

  async function getUprightJpeg(jpegBuf, seq = state.frameCount) {
    if (uprightCache.buf && uprightCache.frameSeq === seq) {
      return uprightCache.buf;
    }
    try {
      const out = await g2Worker.orientJpeg(jpegBuf);
      if (Buffer.isBuffer(out) && out.length > 100 && out[0] === 0xff && out[1] === 0xd8) {
        uprightCache.frameSeq = seq;
        uprightCache.buf = out;
        return out;
      }
    } catch {}
    return jpegBuf;
  }

  let udpSock = null;
  const sendUdpControl =
    opts.sendUdpFrame ||
    ((jsonLine) => {
      if (stopped) return;
      try {
        if (!udpSock) {
          udpSock = dgram.createSocket("udp4");
          udpSock.on("error", () => {});
        }
        const target = new URL(proxyUrl);
        const buf = Buffer.from(jsonLine + "\n", "utf8");
        udpSock.send(buf, 4210, target.hostname, () => {});
      } catch {}
    });

  const state = {
    proxyUrl,
    evenCasterUrl,
    protocolId: "hfun_20b",
    droneIp: "192.168.80.1",
    targetSsid: "HF_c2840bb9",
    udpPort: 3456,
    camera: 0,
    videoRes: { w: 320, h: 240 },
    armed: false,
    sticks: { ...NEUTRAL_STICKS },
    lastAction: "neutral",
    devDesc: null,
    sensors: {
      batteryLevel: null,
      sdOnline: null,
      videoParam: null,
      pullVideoStatus: null,
      mic: null,
      windVelocity: null,
      flightFlip: null,
      ssid: null,
      rssi: null,
      fwVersion: null,
      productType: null,
      lastPolledAt: 0,
    },
    videoStreaming: false,
    streamStartedAt: 0,
    lastJpegBuf: null,
    lastJpegAt: 0,
    frameCount: 0,
    fpsTimestamps: [],
    videoFps: 0,
    lastVideoError: "",
    g2Streaming: false,
    g2PushCount: 0,
    g2LastPushAt: 0,
    g2LastError: "",
    g2IntervalMs: Number(opts.g2IntervalMs || 550),
    g2LastSeqPushed: 0,
    evenG2Health: {
      deviceConnected: false,
      idleFaded: false,
      activeImageKey: "",
    },
    connection: {
      phase: "idle",
      desiredStreaming: false,
      desiredG2: false,
      consecutiveErrors: 0,
      recoveryCount: 0,
      lastRecoveryAt: 0,
      lastRecoveryReason: "",
      lastDisarmReason: "",
      lastError: "",
      backoffMs: 1500,
      nextRecoveryAt: 0,
    },
  };

  const mjpegClients = new Set();
  const mjpegDropCounts = new WeakMap();
  const maxMjpegClients = Number(opts.maxMjpegClients || 16);
  const scoutRefreshIntervalMs = Number(opts.scoutRefreshIntervalMs || 4000);
  const frameStaleMs = Number(opts.frameStaleMs || 5500);
  let videoTimer = null;
  let videoBusy = false;
  let inFlightPull = null;
  let recoveryInFlight = null;
  let supervisorTimer = null;
  let g2Timer = null;
  let g2Busy = false;
  let actionRevertTimer = null;

  const statusCache = {
    proxy: null,
    proxyAt: 0,
    scout: null,
    scoutAt: 0,
    proxyInFlight: null,
    scoutInFlight: null,
  };

  function setProxyCache(res) {
    statusCache.proxy = res;
    statusCache.proxyAt = Date.now();
  }

  function setScoutCache(res) {
    statusCache.scout = res;
    statusCache.scoutAt = Date.now();
  }

  function invalidateScoutCache() {
    statusCache.scout = null;
    statusCache.scoutAt = 0;
  }

  function disarmLocally(reason = "disarmed") {
    if (actionRevertTimer) {
      clearTimeout(actionRevertTimer);
      actionRevertTimer = null;
    }
    if (state.armed) {
      state.connection.lastDisarmReason = reason;
    }
    state.armed = false;
    state.sticks = { ...NEUTRAL_STICKS };
  }

  function getCachedProxyHealth(maxAgeMs = 2500) {
    const now = Date.now();
    if (statusCache.proxy && now - statusCache.proxyAt < maxAgeMs) {
      return Promise.resolve(statusCache.proxy);
    }
    if (statusCache.proxyInFlight) return statusCache.proxyInFlight;
    statusCache.proxyInFlight = rawProxyJson("/health", { method: "GET", timeoutMs: 1500 })
      .catch((e) => ({ status: 0, data: { ok: false, error: e.message } }))
      .then((res) => {
        setProxyCache(res);
        return res;
      })
      .finally(() => { statusCache.proxyInFlight = null; });
    return statusCache.proxyInFlight;
  }

  function getCachedScoutStatus(maxAgeMs = 2500) {
    const now = Date.now();
    if (statusCache.scout && now - statusCache.scoutAt < maxAgeMs) {
      return Promise.resolve(statusCache.scout);
    }
    if (!statusCache.scoutInFlight) {
      statusCache.scoutInFlight = proxyJson("/scout/status", { method: "GET", timeoutMs: 2200 }, "normal")
        .catch((e) => ({ status: 0, data: { ok: false, error: e.message } }))
        .then((res) => {
          if (res && res.data && res.data.ok) {
            setScoutCache(res);
          }
          return res;
        })
        .finally(() => { statusCache.scoutInFlight = null; });
    }
    const staleFallback = new Promise((resolve) => {
      const t = setTimeout(() => {
        const cachedData = statusCache.scout && statusCache.scout.data ? statusCache.scout.data : {};
        resolve({
          status: statusCache.scout ? statusCache.scout.status : 0,
          data: { ...cachedData, ok: false, stale: true, error: "Scout status busy" },
        });
      }, 2400);
      if (typeof t.unref === "function") t.unref();
    });
    return Promise.race([statusCache.scoutInFlight, staleFallback]);
  }

  function scoutCmd(payload, timeoutMs = 15000, priority = "normal") {
    return proxyJson(
      `/scout/cmd?timeout_ms=${timeoutMs}`,
      {
        method: "POST",
        body: payload,
        timeoutMs: timeoutMs + 2500,
      },
      priority
    );
  }

  async function ensureDroneWifi({ ssid = "", autoScan = true } = {}) {
    let stRes;
    try {
      stRes = await proxyJson("/scout/status", { method: "GET", timeoutMs: 3000 });
    } catch (e) {
      const err = new Error(`Drone Proxy unreachable: ${e && e.message ? e.message : String(e)}`);
      err.statusCode = 503;
      err.proxyOffline = true;
      throw err;
    }
    const s = stRes && stRes.data ? stRes.data : {};
    if (s.ok) setScoutCache(stRes);
    if (s.ok && s.wifiMode === "drone" && s.ip && s.ip !== "0.0.0.0") {
      state.droneIp = s.gw || state.droneIp || "192.168.80.1";
      if (s.ssid) state.targetSsid = s.ssid;
      if (typeof s.rssi === "number") state.sensors.rssi = s.rssi;
      return s;
    }

    const candidates = [];
    if (ssid) candidates.push(ssid);
    else if (state.targetSsid) candidates.push(state.targetSsid);

    if (autoScan) {
      const scanRes = await scoutCmd({ c: "wifi_scan" }, 15000).catch((e) => {
        if (isTransportError(e)) {
          const err = new Error(`Drone Proxy unreachable: ${e.message}`);
          err.statusCode = 503;
          err.proxyOffline = true;
          throw err;
        }
        return null;
      });
      const aps = scanRes && scanRes.data && Array.isArray(scanRes.data.aps) ? scanRes.data.aps : [];
      for (const ap of aps) {
        if (ap && ap.ssid && /^(HF_|WIFI_|JH-|KY-|DRONE|UAV|X69|V88|E58|E88)/i.test(ap.ssid)) {
          if (!candidates.includes(ap.ssid)) candidates.push(ap.ssid);
        }
      }
    }

    for (const cand of candidates) {
      const joinRes = await scoutCmd({ c: "wifi_join", ssid: cand, pass: "" }, 20000).catch((e) => {
        if (isTransportError(e)) {
          const err = new Error(`Drone Proxy unreachable: ${e.message}`);
          err.statusCode = 503;
          err.proxyOffline = true;
          throw err;
        }
        return null;
      });
      const j = joinRes && joinRes.data ? joinRes.data : {};
      if (j.ok && j.wifiMode === "drone" && j.ip && j.ip !== "0.0.0.0") {
        setScoutCache(joinRes);
        state.droneIp = j.gw || "192.168.80.1";
        state.targetSsid = j.ssid || cand;
        if (typeof j.rssi === "number") state.sensors.rssi = j.rssi;
        return j;
      }
    }

    const err = new Error("Drone Wi-Fi unreachable — power on drone (HF_*) and retry");
    err.statusCode = 503;
    throw err;
  }

  async function pollDroneSensors() {
    await ensureDroneWifi();
    if (!state.devDesc) {
      const descRes = await scoutCmd(
        { c: "http_get", ip: state.droneIp || "192.168.80.1", port: 8080, path: "/mnt/spiflash/res/dev_desc.txt" },
        5000
      ).catch(() => null);
      if (descRes && descRes.data && descRes.data.body) {
        const idx = descRes.data.body.indexOf("{");
        if (idx >= 0) {
          try { state.devDesc = JSON.parse(descRes.data.body.slice(idx)); } catch {}
        }
      }
    }
    const sensRes = await scoutCmd({ c: "jieli_sensors" }, 5000).catch(() => null);
    let rawCtp = sensRes && sensRes.data && sensRes.data.ctp ? sensRes.data.ctp : "";
    if (!sensRes || !sensRes.data || !sensRes.data.ok) {
      const fallback = await scoutCmd({ c: "jieli_ctp_cmd", topic: "BAT_STATUS", payload: "{\"op\":\"GET\"}", wait_ms: 450 }, 4000).catch(() => null);
      rawCtp = (fallback && fallback.data && fallback.data.reply) || "";
    }
    state.sensors = parseCtpSensors(rawCtp, state.sensors);
    if (sensRes && sensRes.data && typeof sensRes.data.rssi === "number") {
      state.sensors.rssi = sensRes.data.rssi;
    }
    if (state.devDesc) {
      if (state.devDesc.firmware_version) state.sensors.fwVersion = state.devDesc.firmware_version;
      if (state.devDesc.product_type) state.sensors.productType = state.devDesc.product_type;
    }
    if (!state.sensors.ssid && state.targetSsid) state.sensors.ssid = state.targetSsid;
    state.sensors.lastPolledAt = Date.now();
    return state.sensors;
  }

  function getLiveFps(now = Date.now()) {
    const cutoff = now - 5000;
    while (state.fpsTimestamps.length && state.fpsTimestamps[0] < cutoff) {
      state.fpsTimestamps.shift();
    }
    state.videoFps = Number((state.fpsTimestamps.length / 5).toFixed(1));
    return state.videoFps;
  }

  function updateFps(now) {
    state.fpsTimestamps.push(now);
    return getLiveFps(now);
  }

  function removeMjpegClient(res) {
    mjpegClients.delete(res);
    mjpegDropCounts.delete(res);
  }

  function broadcastMjpegFrame(jpegBuf) {
    if (!mjpegClients.size) return;
    const hdr = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuf.length}\r\n\r\n`,
      "ascii"
    );
    const tail = Buffer.from("\r\n", "ascii");
    for (const res of Array.from(mjpegClients)) {
      if (res.writableEnded || res.destroyed) {
        removeMjpegClient(res);
        continue;
      }
      if (res.writableNeedDrain || res.writableLength > 256 * 1024) {
        const drops = (mjpegDropCounts.get(res) || 0) + 1;
        mjpegDropCounts.set(res, drops);
        if (drops >= 20) {
          try { res.destroy(); } catch {}
          removeMjpegClient(res);
        }
        continue;
      }
      mjpegDropCounts.set(res, 0);
      try {
        res.write(hdr);
        res.write(jpegBuf);
        res.write(tail);
      } catch {
        removeMjpegClient(res);
      }
    }
  }

  function pullSingleFrame() {
    if (inFlightPull) return inFlightPull;
    const epoch = streamEpoch;
    inFlightPull = (async () => {
      try {
        const res = await proxyRaw("/scout/frame.jpg", { method: "GET", timeoutMs: 3200 }, "low");
        if (stopped || epoch !== streamEpoch) return null;
        if (res.status === 200 && isValidJpeg(res.body)) {
          const now = Date.now();
          state.lastJpegBuf = res.body;
          state.lastJpegAt = now;
          state.frameCount += 1;
          state.lastVideoError = "";
          state.connection.consecutiveErrors = 0;
          state.connection.backoffMs = 1500;
          state.connection.nextRecoveryAt = 0;
          if (state.videoStreaming) state.connection.phase = "streaming";
          updateFps(now);
          broadcastMjpegFrame(res.body);
          return res.body;
        }
        state.connection.consecutiveErrors += 1;
        if (state.videoStreaming && state.connection.consecutiveErrors >= 2 && state.connection.phase !== "recovering") {
          state.connection.phase = "degraded";
        }
        const msg = res.status === 200
          ? `Corrupt/truncated JPEG (${res.body ? res.body.length : 0} B)`
          : res.body.toString("utf8").slice(0, 180);
        state.lastVideoError = msg || `HTTP ${res.status}`;
        return null;
      } catch (err) {
        if (stopped || epoch !== streamEpoch) return null;
        state.connection.consecutiveErrors += 1;
        if (state.videoStreaming && state.connection.consecutiveErrors >= 2 && state.connection.phase !== "recovering") {
          state.connection.phase = "degraded";
        }
        state.lastVideoError = err && err.message ? err.message : String(err);
        return null;
      } finally {
        inFlightPull = null;
      }
    })();
    return inFlightPull;
  }

  async function recoverConnection(reason = "stream_stalled") {
    if (recoveryInFlight) return recoveryInFlight;
    if (stopped || !state.connection.desiredStreaming) return false;
    const epoch = streamEpoch;
    recoveryInFlight = (async () => {
      state.connection.lastRecoveryAt = Date.now();
      state.connection.lastRecoveryReason = reason;
      state.connection.recoveryCount += 1;
      try {
        const ph = await rawProxyJson("/health", { method: "GET", timeoutMs: 1500 }).catch((e) => ({
          status: 0,
          data: { ok: false, error: e && e.message ? e.message : String(e) },
        }));
        setProxyCache(ph);
        if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
        if (!ph || !ph.data || !ph.data.ok) {
          disarmLocally("proxy_offline");
          state.connection.phase = "proxy_offline";
          state.connection.lastError = (ph && ph.data && ph.data.error) || "Proxy offline";
          state.connection.backoffMs = Math.min(12000, Math.round(state.connection.backoffMs * 1.5));
          state.connection.nextRecoveryAt = Date.now() + state.connection.backoffMs;
          return false;
        }
        disarmLocally(reason);
        state.connection.phase = "recovering";
        await ensureDroneWifi({ ssid: state.targetSsid, autoScan: true });
        if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
        await scoutCmd({ c: "drone_keepawake", enabled: true }, 4000, "normal").catch(() => null);
        if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
        const cam = state.camera ? 1 : 0;
        const vidRes = await scoutCmd(
          {
            c: "jieli_stream_open",
            ip: state.droneIp || "192.168.80.1",
            port: 3333,
            camera: cam,
            w: cam ? 240 : state.videoRes.w || 320,
            h: cam ? 320 : state.videoRes.h || 240,
            fps: 25,
            format: 0,
          },
          8000,
          "normal"
        );
        if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
        if (vidRes && vidRes.data && vidRes.data.ok) {
          state.videoStreaming = true;
          state.streamStartedAt = Date.now();
          if (statusCache.scout && statusCache.scout.data) {
            setScoutCache({
              ...statusCache.scout,
              data: {
                ...statusCache.scout.data,
                ok: true,
                wifiMode: "drone",
                ssid: state.targetSsid || statusCache.scout.data.ssid,
                video: { ...(statusCache.scout.data.video || {}), open: true },
              },
            });
          } else {
            invalidateScoutCache();
          }
          ensureVideoLoop();
          await pullSingleFrame().catch(() => null);
          if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
          if (state.connection.desiredG2) {
            await evenCasterJson("/api/hud/screen", {
              method: "POST",
              body: { screenOff: false },
              timeoutMs: 2500,
            }).catch(() => {});
            if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
            startG2Loop();
          }
          state.connection.consecutiveErrors = 0;
          state.connection.backoffMs = 1500;
          state.connection.nextRecoveryAt = 0;
          state.connection.lastError = "";
          state.connection.phase = "streaming";
          return true;
        }
      } catch (err) {
        if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
        const msg = err && err.message ? err.message : String(err);
        state.lastVideoError = msg;
        state.connection.lastError = msg;
        if (err && (err.proxyOffline || isTransportError(err))) {
          disarmLocally("proxy_offline");
          state.connection.phase = "proxy_offline";
        } else if (/Drone Wi-Fi unreachable/i.test(msg)) {
          disarmLocally("drone_wifi_lost");
          state.connection.phase = "searching_drone";
        } else {
          state.connection.phase = "degraded";
        }
      }
      if (stopped || epoch !== streamEpoch || !state.connection.desiredStreaming) return false;
      state.connection.backoffMs = Math.min(12000, Math.round(state.connection.backoffMs * 1.5));
      state.connection.nextRecoveryAt = Date.now() + state.connection.backoffMs;
      return false;
    })().finally(() => {
      recoveryInFlight = null;
    });
    return recoveryInFlight;
  }

  async function runSupervisorTick() {
    if (stopped || recoveryInFlight) return;
    const now = Date.now();
    const supProxyTtl = Math.min(2500, Number(opts.supervisorIntervalMs || 2000));
    const supScoutTtl = Math.min(2500, scoutRefreshIntervalMs);

    if (!state.connection.desiredStreaming) {
      if (state.armed) {
        const pRes = await getCachedProxyHealth(supProxyTtl).catch(() => ({ data: { ok: false } }));
        if (!pRes || !pRes.data || !pRes.data.ok) {
          disarmLocally("proxy_offline");
          return;
        }
        if (!statusCache.scout || now - statusCache.scoutAt >= scoutRefreshIntervalMs) {
          await getCachedScoutStatus(supScoutTtl).catch(() => null);
        }
        const sData = statusCache.scout && statusCache.scout.data && statusCache.scoutAt > 0 && now - statusCache.scoutAt < 10000
          ? statusCache.scout.data
          : null;
        if (sData && sData.ok && sData.wifiMode !== "drone") {
          disarmLocally("drone_wifi_lost");
        }
      }
      return;
    }

    if (now < state.connection.nextRecoveryAt) return;

    const pRes = await getCachedProxyHealth(supProxyTtl).catch(() => ({ data: { ok: false } }));
    if (!pRes || !pRes.data || !pRes.data.ok) {
      disarmLocally("proxy_offline");
      state.connection.phase = "proxy_offline";
      recoverConnection("proxy_offline").catch(() => {});
      return;
    }

    if (!statusCache.scout || now - statusCache.scoutAt >= scoutRefreshIntervalMs) {
      await getCachedScoutStatus(supScoutTtl).catch(() => null);
    }

    const sData = statusCache.scout && statusCache.scout.data && statusCache.scoutAt > 0 && now - statusCache.scoutAt < 10000
      ? statusCache.scout.data
      : null;
    const frameAge = state.lastJpegAt ? now - state.lastJpegAt : Infinity;
    const scoutWrongWifi = Boolean(sData && sData.ok && sData.wifiMode !== "drone");
    const scoutStreamClosed = Boolean(sData && sData.ok && sData.wifiMode === "drone" && sData.video && sData.video.open === false);
    const frameStale =
      state.connection.consecutiveErrors >= 3 ||
      (state.lastJpegAt > 0 && frameAge > frameStaleMs) ||
      (state.lastJpegAt === 0 && state.streamStartedAt > 0 && now - state.streamStartedAt > frameStaleMs);

    if (scoutWrongWifi || scoutStreamClosed || frameStale) {
      if (scoutWrongWifi) disarmLocally("drone_wifi_lost");
      const reason = scoutWrongWifi
        ? "scout_left_drone_wifi"
        : scoutStreamClosed
          ? "scout_video_closed"
          : "video_frames_stalled";
      recoverConnection(reason).catch(() => {});
    }
  }

  function scheduleVideoTick(delayMs) {
    if (videoTimer) clearTimeout(videoTimer);
    videoTimer = setTimeout(async () => {
      videoTimer = null;
      if (!state.videoStreaming && !mjpegClients.size && !state.g2Streaming) {
        return;
      }
      if (videoBusy) {
        scheduleVideoTick(250);
        return;
      }
      videoBusy = true;
      let ok = false;
      try {
        const buf = await pullSingleFrame();
        ok = Boolean(buf);
      } catch (err) {
        state.lastVideoError = err && err.message ? err.message : String(err);
      } finally {
        videoBusy = false;
      }
      if (state.videoStreaming || mjpegClients.size || state.g2Streaming) {
        scheduleVideoTick(ok ? 2 : 1500);
      }
    }, delayMs);
  }

  function ensureVideoLoop() {
    if (videoTimer) return;
    scheduleVideoTick(2);
  }

  async function pushFrameToEvenG2() {
    if (!state.lastJpegBuf || state.frameCount === state.g2LastSeqPushed) return;
    if (state.evenG2Health.idleFaded || state.g2PushCount === 0 || (Date.now() - state.g2LastPushAt > 15000)) {
      await evenCasterJson("/api/hud/screen", {
        method: "POST",
        body: { screenOff: false },
        timeoutMs: 2500,
      }).catch(() => {});
    }
    const seq = state.frameCount;
    const liveFps = getLiveFps();
    const armedTag = state.armed ? "ARMED" : "DISARMED";
    const batTag = state.sensors.batteryLevel !== null ? `BAT:${state.sensors.batteryLevel}/4` : "BAT:?";
    const rssiTag = state.sensors.rssi !== null ? `RSSI:${state.sensors.rssi}` : "RSSI:?";
    const frameBody = {
      sourceId: "drone-fpv",
      kind: "drone",
      title: "DRONE FPV",
      subtitle: `${armedTag} · CAM${state.camera} · ${liveFps} FPS`,
      rotate: "auto",
      width: 200,
      height: 100,
      imageKey: `drone-fpv-${seq}`,
      lines: [
        `${batTag} ${rssiTag} CAM:${state.camera}`,
        `STATE: ${armedTag} ${liveFps}FPS (#${seq})`,
        `THR:${state.sticks.throttle} YAW:${state.sticks.yaw}`,
        `PIT:${state.sticks.pitch} ROL:${state.sticks.roll}`,
      ],
      footer: "Even G2 FPV · Pocket Cloud",
      channel: "drone",
      pinned: true,
    };
    if (opts.encodeEvenG2Frame) {
      frameBody.pngData = await encodeG2(state.lastJpegBuf);
    } else {
      frameBody.imageBase64 = state.lastJpegBuf.toString("base64");
    }
    const out = await evenCasterJson("/api/video/frame", {
      method: "POST",
      body: frameBody,
      timeoutMs: 3000,
    });
    if (out.status >= 200 && out.status < 300 && out.data && out.data.ok !== false) {
      state.g2LastSeqPushed = seq;
      state.g2PushCount += 1;
      state.g2LastPushAt = Date.now();
      state.g2LastError = "";
      state.evenG2Health.idleFaded = false;
      state.evenG2Health.activeImageKey = `drone-fpv-${seq}`;
    } else {
      state.g2LastError = `even-caster HTTP ${out.status}`;
    }
  }

  function startG2Loop() {
    state.g2Streaming = true;
    ensureVideoLoop();
    if (g2Timer) return;
    g2Timer = setInterval(async () => {
      if (!state.g2Streaming) {
        clearInterval(g2Timer);
        g2Timer = null;
        return;
      }
      if (g2Busy) return;
      g2Busy = true;
      try {
        await pushFrameToEvenG2();
      } catch (err) {
        state.g2LastError = err && err.message ? err.message : String(err);
      } finally {
        g2Busy = false;
      }
    }, state.g2IntervalMs);
  }

  function stopG2Loop() {
    state.g2Streaming = false;
    if (g2Timer) {
      clearInterval(g2Timer);
      g2Timer = null;
    }
  }

  async function armStream(protoId, droneIp, udpPortOverride) {
    await ensureDroneWifi();
    const enc = encodeFrame(protoId || state.protocolId, NEUTRAL_STICKS, "neutral");
    state.protocolId = enc.protocol;
    state.droneIp = droneIp || state.droneIp || "192.168.80.1";
    state.udpPort = Number(udpPortOverride) || enc.port;
    state.sticks = { ...NEUTRAL_STICKS };
    state.lastAction = "neutral";

    const r = await scoutCmd(
      {
        c: "drone_stream_start",
        ip: state.droneIp,
        port: state.udpPort,
        hz: 20,
        hex: enc.hex,
        neutral_hex: enc.neutralHex,
        estop_hex: enc.estopHex,
        init_hex: enc.initHex,
        heartbeat_hex: enc.heartbeatHex,
        heartbeat_port: enc.heartbeatPort,
        watchdog_ms: 1500,
      },
      6000
    );
    state.armed = Boolean(r.data && r.data.ok);
    return r;
  }

  async function sendControlFrame(sticks, action = "neutral") {
    const enc = encodeFrame(state.protocolId, sticks, action);
    state.sticks = {
      roll: clampStick(sticks.roll),
      pitch: clampStick(sticks.pitch),
      throttle: clampStick(sticks.throttle),
      yaw: clampStick(sticks.yaw),
    };
    state.lastAction = action;
    sendUdpControl(JSON.stringify({ c: "drone_frame", hex: enc.hex }));
    return enc;
  }

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            app: "drone-caster",
            version: PKG_VERSION,
            nodeId,
            proxyUrl,
            evenCasterUrl,
            mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
          },
          { req }
        );
      }

      if (p === "/api/status" && req.method === "GET") {
        const [proxyRes, scoutRes, g2HealthRes, g2StateRes] = await Promise.all([
          getCachedProxyHealth(),
          getCachedScoutStatus(),
          evenCasterJson("/api/health", { method: "GET", timeoutMs: 2000 }).catch(() => ({
            status: 0,
            data: { ok: false },
          })),
          evenCasterJson("/api/state", { method: "GET", timeoutMs: 2000 }).catch(() => ({
            status: 0,
            data: null,
          })),
        ]);
        const s = scoutRes.data || {};
        const pData = proxyRes.data || {};
        if (state.armed) {
          if (!pData.ok) disarmLocally("proxy_offline");
          else if (s.ok && s.wifiMode !== "drone") disarmLocally("drone_wifi_lost");
        }
        const liveFps = getLiveFps();
        if (typeof s.rssi === "number" && s.wifiMode === "drone") state.sensors.rssi = s.rssi;
        if (s.video && s.video.ctpNotify) {
          state.sensors = parseCtpSensors(s.video.ctpNotify, state.sensors);
        }
        const g2h = g2HealthRes.data || {};
        const g2s = g2StateRes.data && g2StateRes.data.activeScene ? g2StateRes.data.activeScene : null;
        state.evenG2Health = {
          deviceConnected: Boolean(g2h.deviceConnected),
          idleFaded: Boolean(g2h.idleFaded),
          activeImageKey: (g2s && g2s.imageKey) || state.evenG2Health.activeImageKey || "",
        };
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            proxy: proxyRes.data,
            scout: scoutRes.data,
            protocols: listProtocols(),
            flight: {
              armed: state.armed,
              protocolId: state.protocolId,
              droneIp: state.droneIp,
              udpPort: state.udpPort,
              camera: state.camera,
              targetSsid: state.targetSsid,
              sticks: state.sticks,
              lastAction: state.lastAction,
            },
            video: {
              streaming: state.videoStreaming,
              camera: state.camera,
              frameCount: state.frameCount,
              fps: liveFps,
              hasFrame: Boolean(state.lastJpegBuf),
              lastFrameAgeMs: state.lastJpegAt ? Date.now() - state.lastJpegAt : null,
              lastError: state.lastVideoError,
            },
            sensors: state.sensors,
            evenG2: {
              streaming: state.g2Streaming,
              glassesConnected: state.evenG2Health.deviceConnected,
              idleFaded: state.evenG2Health.idleFaded,
              activeImageKey: state.evenG2Health.activeImageKey,
              pushCount: state.g2PushCount,
              lastPushAgeMs: state.g2LastPushAt ? Date.now() - state.g2LastPushAt : null,
              lastError: state.g2LastError,
            },
            connection: state.connection,
            devDesc: state.devDesc,
          },
          { req }
        );
      }

      if (p === "/api/wifi/scan" && req.method === "POST") {
        const r = await scoutCmd({ c: "wifi_scan" }, 15000);
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/wifi/join" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const ssid = String((body && body.ssid) || "").trim();
        if (!ssid) {
          return appKit.sendJson(res, 400, { ok: false, error: "Missing ssid" }, { req });
        }
        const r = await scoutCmd(
          { c: "wifi_join", ssid, pass: String((body && body.pass) || "") },
          20000
        );
        invalidateScoutCache();
        if (r.data && r.data.ok) setScoutCache(r);
        if (r.data && r.data.gw) state.droneIp = r.data.gw;
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/wifi/home" && req.method === "POST") {
        streamEpoch += 1;
        state.connection.desiredStreaming = false;
        state.connection.desiredG2 = false;
        state.connection.phase = "idle";
        state.videoStreaming = false;
        state.streamStartedAt = 0;
        if (videoTimer) { clearTimeout(videoTimer); videoTimer = null; }
        flushLowQueue("wifi_home");
        stopG2Loop();
        disarmLocally("wifi_home");
        invalidateScoutCache();
        const r = await scoutCmd({ c: "wifi_home" }, 20000, "high");
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/drone/probe" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const targetIp = String((body && body.ip) || state.droneIp || "192.168.80.1");
        const [netRes, descRes] = await Promise.all([
          scoutCmd({ c: "net_probe", ip: targetIp }, 10000),
          scoutCmd({ c: "http_get", ip: targetIp, port: 8080, path: "/mnt/spiflash/res/dev_desc.txt" }, 6000),
        ]);
        if (descRes.data && descRes.data.body) {
          const idx = descRes.data.body.indexOf("{");
          if (idx >= 0) {
            try { state.devDesc = JSON.parse(descRes.data.body.slice(idx)); } catch {}
          }
        }
        return appKit.sendJson(res, 200, { ok: true, net: netRes.data, devDesc: state.devDesc || descRes.data }, { req });
      }

      if (p === "/api/drone/arm" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        if (body && body.protocolId && !VALID_PROTOCOLS.has(String(body.protocolId))) {
          return appKit.sendJson(res, 400, { ok: false, error: `Unknown protocolId: ${body.protocolId}` }, { req });
        }
        const r = await armStream(body.protocolId, body.droneIp, body.udpPort);
        return appKit.sendJson(res, r.status || 200, { ...r.data, armed: state.armed }, { req });
      }

      if (p === "/api/drone/disarm" && req.method === "POST") {
        disarmLocally("manual_disarm");
        flushLowQueue("disarm");
        try {
          const r = await scoutCmd({ c: "drone_stream_stop" }, 4000, "high");
          return appKit.sendJson(res, r.status || 200, { ...r.data, armed: false }, { req });
        } catch (err) {
          return appKit.sendJson(
            res,
            503,
            { ok: false, armed: false, error: err && err.message ? err.message : String(err) },
            { req }
          );
        }
      }

      if (p === "/api/drone/control" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        if (body && body.protocolId) {
          const protoStr = String(body.protocolId);
          if (!VALID_PROTOCOLS.has(protoStr)) {
            return appKit.sendJson(res, 400, { ok: false, error: `Unknown protocolId: ${protoStr}` }, { req });
          }
          if (protoStr !== state.protocolId) state.protocolId = protoStr;
        }
        if (!state.armed && body.autoArm) {
          await armStream(state.protocolId, body.droneIp, body.udpPort);
        }
        const enc = await sendControlFrame(body || {}, (body && body.action) || "neutral");
        return appKit.sendJson(res, 200, { ok: true, armed: state.armed, ...enc, sticks: state.sticks }, { req });
      }

      if (p === "/api/drone/action" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        const action = String((body && body.action) || "").trim().toLowerCase();
        if (!action || !VALID_ACTIONS.has(action)) {
          return appKit.sendJson(res, 400, { ok: false, error: `Unknown or invalid action: ${action || "(empty)"}` }, { req });
        }
        if (action === "estop") {
          disarmLocally("estop");
          state.lastAction = "estop";
          flushLowQueue("estop");
          const enc = encodeFrame(state.protocolId, NEUTRAL_STICKS, "estop");
          sendUdpControl(JSON.stringify({ c: "drone_frame", hex: enc.estopHex }));
          try {
            const r = await proxyJson(
              "/scout/estop",
              {
                method: "POST",
                body: { estop_hex: enc.estopHex, repeat: 10 },
                timeoutMs: 3000,
              },
              "high"
            );
            return appKit.sendJson(res, r.status || 200, { ...r.data, armed: false, action: "estop" }, { req });
          } catch (err) {
            return appKit.sendJson(
              res,
              503,
              {
                ok: false,
                armed: false,
                action: "estop",
                error: err && err.message ? err.message : String(err),
              },
              { req }
            );
          }
        }

        if (action === "custom_hex") {
          const hex = String((body && body.hex) || "").trim().replace(/[\s:-]/g, "");
          if (!/^[0-9a-fA-F]{2,256}$/.test(hex) || hex.length % 2 !== 0) {
            return appKit.sendJson(res, 400, { ok: false, error: "Invalid even-length hex payload" }, { req });
          }
          const portNum = body && body.port !== undefined ? Number(body.port) : state.udpPort;
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            return appKit.sendJson(res, 400, { ok: false, error: "Invalid UDP port (must be integer 1..65535)" }, { req });
          }
          const r = await scoutCmd({ c: "udp_send", ip: state.droneIp, port: portNum, hex }, 4000, "high");
          return appKit.sendJson(res, r.status || 200, r.data, { req });
        }

        if (!state.armed) {
          await armStream(body.protocolId || state.protocolId, body.droneIp, body.udpPort);
        }
        const enc = await sendControlFrame(body.sticks || NEUTRAL_STICKS, action);
        if (state.protocolId === "hfun_20b" && ["takeoff", "land", "calibrate", "rotor_bump"].includes(action)) {
          const ctp = encodeCtpFlightControl(body.sticks || NEUTRAL_STICKS, action);
          await scoutCmd({ c: "jieli_ctp_cmd", topic: ctp.topic, payload: ctp.body, wait_ms: 250 }, 3500).catch(() => {});
        }
        const defaultMs = action === "rotor_bump" ? 300 : 700;
        const rawDur = body && body.durationMs !== undefined ? Number(body.durationMs) : NaN;
        const durMs = Number.isFinite(rawDur) ? Math.max(50, Math.min(5000, Math.round(rawDur))) : defaultMs;
        if (actionRevertTimer) clearTimeout(actionRevertTimer);
        actionRevertTimer = setTimeout(() => {
          actionRevertTimer = null;
          if (state.armed) sendControlFrame(NEUTRAL_STICKS, "neutral").catch(() => {});
        }, durMs);
        return appKit.sendJson(res, 200, { ok: true, armed: state.armed, action, ...enc }, { req });
      }

      if (p === "/api/drone/sensors" && req.method === "POST") {
        const sensors = await pollDroneSensors();
        return appKit.sendJson(res, 200, { ok: true, sensors, devDesc: state.devDesc }, { req });
      }

      if (p === "/api/drone/ctp" && req.method === "POST") {
        const body = await appKit.readJsonBody(req);
        await ensureDroneWifi();
        const topic = String(body.topic || "").trim();
        if (!topic) return appKit.sendJson(res, 400, { ok: false, error: "Missing topic" }, { req });
        const payloadStr = typeof body.payload === "string"
          ? body.payload
          : JSON.stringify(body.payload || { op: "GET" });
        const r = await scoutCmd(
          { c: "jieli_ctp_cmd", topic, payload: payloadStr, wait_ms: Number(body.waitMs || 500) },
          5000
        );
        if (r.data && r.data.reply) {
          state.sensors = parseCtpSensors(r.data.reply, state.sensors);
        }
        return appKit.sendJson(res, r.status || 200, { ...r.data, sensors: state.sensors }, { req });
      }

      if (p === "/api/drone/keepawake" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const enabled = body.enabled !== false;
        const r = await scoutCmd({ c: "drone_keepawake", enabled }, 4000);
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/drone/connect-all" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const wifi = await ensureDroneWifi({ ssid: body.ssid, autoScan: true });
        const sensors = await pollDroneSensors().catch(() => state.sensors);
        const cam = body.camera !== undefined ? (Number(body.camera) ? 1 : 0) : 0;
        const reqW = Number(body.w || state.videoRes.w || 320);
        const reqH = Number(body.h || state.videoRes.h || 240);
        if (!cam && reqW > 0 && reqH > 0) state.videoRes = { w: reqW, h: reqH };
        const vidRes = await scoutCmd(
          {
            c: "jieli_stream_open",
            ip: state.droneIp || "192.168.80.1",
            port: 3333,
            camera: cam,
            w: cam ? 240 : reqW,
            h: cam ? 320 : reqH,
            fps: Number(body.fps || 25),
            format: 0,
          },
          10000
        );
        if (!vidRes || !vidRes.data || !vidRes.data.ok) {
          return appKit.sendJson(
            res,
            503,
            {
              ok: false,
              error: (vidRes && vidRes.data && vidRes.data.error) || "Failed to open drone video stream",
              wifi,
              sensors,
              video: vidRes ? vidRes.data : null,
            },
            { req }
          );
        }
        state.camera = cam;
        state.videoStreaming = true;
        state.streamStartedAt = Date.now();
        state.connection.desiredStreaming = true;
        state.connection.desiredG2 = true;
        state.connection.phase = "connecting";
        invalidateScoutCache();
        ensureVideoLoop();
        await pullSingleFrame().catch(() => {});
        await evenCasterJson("/api/hud/screen", { method: "POST", body: { screenOff: false }, timeoutMs: 3000 }).catch(() => {});
        startG2Loop();
        await pushFrameToEvenG2().catch((err) => { state.g2LastError = err.message; });
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            wifi,
            sensors,
            video: vidRes.data,
            frameCount: state.frameCount,
            g2Streaming: state.g2Streaming,
            g2PushCount: state.g2PushCount,
            connection: state.connection,
          },
          { req }
        );
      }

      if (p === "/api/video/start" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        await ensureDroneWifi({ ssid: body.ssid });
        const cam = Number(body.camera !== undefined ? body.camera : state.camera) ? 1 : 0;
        const reqW = Number(body.w || state.videoRes.w || 320);
        const reqH = Number(body.h || state.videoRes.h || 240);
        if (!cam && reqW > 0 && reqH > 0) state.videoRes = { w: reqW, h: reqH };
        const r = await scoutCmd(
          {
            c: "jieli_stream_open",
            ip: String(body.ip || state.droneIp || "192.168.80.1"),
            port: Number(body.port || 3333),
            camera: cam,
            w: cam ? Number(body.w || 240) : reqW,
            h: cam ? Number(body.h || 320) : reqH,
            fps: Number(body.fps || 25),
            format: Number(body.format || 0),
          },
          10000
        );
        if (r.data && r.data.ok) {
          state.camera = cam;
          state.videoStreaming = true;
          state.streamStartedAt = Date.now();
          state.connection.desiredStreaming = true;
          state.connection.phase = "connecting";
          invalidateScoutCache();
          ensureVideoLoop();
          await pullSingleFrame().catch(() => {});
        }
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/video/camera" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const rawCam = body && body.camera !== undefined ? Number(body.camera) : NaN;
        if (rawCam !== 0 && rawCam !== 1) {
          return appKit.sendJson(res, 400, { ok: false, error: "camera must be 0 (front) or 1 (bottom)" }, { req });
        }
        const cam = rawCam;
        const is1Ch = state.devDesc && String(state.devDesc.firmware_version || "").includes("1CH");
        if (cam === 1 && is1Ch) {
          return appKit.sendJson(
            res,
            400,
            { ok: false, error: "Single-camera (1CH) drone — only Front Camera (0) is installed", camera: state.camera },
            { req }
          );
        }
        await ensureDroneWifi();
        const r = await scoutCmd(
          {
            c: "jieli_camera_switch",
            ip: state.droneIp || "192.168.80.1",
            port: 3333,
            camera: cam,
            w: cam ? 240 : state.videoRes.w,
            h: cam ? 320 : state.videoRes.h,
            fps: 25,
            format: 0,
          },
          10000
        );
        if (r.data && r.data.ok) {
          state.lastJpegBuf = null;
          state.lastJpegAt = 0;
          state.camera = cam;
          state.videoStreaming = true;
          state.streamStartedAt = Date.now();
          ensureVideoLoop();
          await pullSingleFrame().catch(() => {});
        }
        return appKit.sendJson(res, r.status || 200, { ...r.data, camera: cam }, { req });
      }

      if (p === "/api/video/photo" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        await ensureDroneWifi();
        const ctpRes = await scoutCmd(
          { c: "jieli_ctp_cmd", topic: "PHOTO_CTRL", payload: "{\"op\":\"PUT\",\"param\":{\"status\":\"1\"}}", wait_ms: 400 },
          4000
        ).catch(() => ({ data: { ok: false } }));
        const buf = (await pullSingleFrame().catch(() => null)) || state.lastJpegBuf;
        let sentToG2 = false;
        if (body && body.sendToG2 && buf) {
          await evenCasterJson("/api/hud/screen", {
            method: "POST",
            body: { screenOff: false },
            timeoutMs: 2500,
          }).catch(() => {});
          const photoKey = `drone-photo-${Date.now()}`;
          const batTag = state.sensors.batteryLevel !== null ? `BAT:${state.sensors.batteryLevel}/4` : "BAT:?";
          const rssiTag = state.sensors.rssi !== null ? `RSSI:${state.sensors.rssi}` : "RSSI:?";
          const photoPayload = {
            sourceId: "drone-photo",
            kind: "drone",
            title: "DRONE PHOTO",
            subtitle: `CAM${state.camera} · ${(buf.length / 1024).toFixed(1)} KB`,
            rotate: "auto",
            width: 200,
            height: 100,
            imageKey: photoKey,
            lines: [
              `${batTag} ${rssiTag}`,
              `RES: ${state.videoRes.w}x${state.videoRes.h}`,
              `BYTES: ${buf.length}`,
              `CAPTURED @ ${new Date().toLocaleTimeString()}`,
            ],
            footer: "Drone Photo · Even G2",
            channel: "drone",
            pinned: true,
          };
          if (opts.encodeEvenG2Frame) {
            photoPayload.pngData = await encodeG2(buf);
          } else {
            photoPayload.imageBase64 = buf.toString("base64");
          }
          const g2Out = await evenCasterJson("/api/video/frame", {
            method: "POST",
            body: photoPayload,
            timeoutMs: 3000,
          });
          sentToG2 = Boolean(g2Out.status >= 200 && g2Out.status < 300 && g2Out.data && g2Out.data.ok !== false);
          if (sentToG2) {
            state.evenG2Health.idleFaded = false;
            state.evenG2Health.activeImageKey = photoKey;
          }
        }
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            ctp: ctpRes.data,
            hasFrame: Boolean(buf),
            bytes: buf ? buf.length : 0,
            sentToG2,
            capturedAt: Date.now(),
          },
          { req }
        );
      }

      if (p === "/api/video/stop" && req.method === "POST") {
        streamEpoch += 1;
        state.connection.desiredStreaming = false;
        state.connection.desiredG2 = false;
        state.connection.phase = "idle";
        state.videoStreaming = false;
        state.streamStartedAt = 0;
        if (videoTimer) { clearTimeout(videoTimer); videoTimer = null; }
        flushLowQueue("video_stop");
        stopG2Loop();
        invalidateScoutCache();
        const r = await scoutCmd({ c: "jieli_stream_close" }, 5000);
        return appKit.sendJson(res, r.status || 200, r.data, { req });
      }

      if (p === "/api/video/frame.jpg" && req.method === "GET") {
        const rawMaxAge = urlObj.searchParams.get("maxAgeMs");
        const parsedMaxAge = rawMaxAge !== null ? Number(rawMaxAge) : NaN;
        const hasMaxAge = Number.isFinite(parsedMaxAge) && parsedMaxAge > 0;
        let buf = state.lastJpegBuf;
        const isStale = hasMaxAge && (!state.lastJpegAt || Date.now() - state.lastJpegAt > parsedMaxAge);
        if ((!videoTimer && (!buf || Date.now() - state.lastJpegAt > 1000)) || (isStale && !inFlightPull)) {
          buf = (await pullSingleFrame().catch(() => null)) || state.lastJpegBuf;
        }
        if (!buf) {
          return appKit.sendJson(res, 503, { ok: false, error: state.lastVideoError || "No frame available" }, { req });
        }
        const frameAgeMs = state.lastJpegAt ? Date.now() - state.lastJpegAt : null;
        if (hasMaxAge && (frameAgeMs === null || frameAgeMs > parsedMaxAge)) {
          return appKit.sendJson(
            res,
            503,
            { ok: false, error: "Frame stale", frameAgeMs, maxAgeMs: parsedMaxAge },
            { req }
          );
        }
        const wantUpright =
          urlObj.searchParams.get("upright") === "1" || urlObj.searchParams.get("rotate") === "1";
        const outBuf = wantUpright ? await getUprightJpeg(buf, state.frameCount) : buf;
        const liveFps = getLiveFps();
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": outBuf.length,
          "Cache-Control": "no-store",
          "X-Drone-Frame-Seq": String(state.frameCount),
          "X-Drone-Fps": String(liveFps),
          "X-Drone-Frame-Age-Ms": frameAgeMs !== null ? String(frameAgeMs) : "",
          "X-Drone-Connection-Phase": String(state.connection.phase || "idle"),
        });
        return res.end(outBuf);
      }

      if (p === "/api/video/stream.mjpg" && req.method === "GET") {
        if (mjpegClients.size >= maxMjpegClients) {
          return appKit.sendJson(res, 503, { ok: false, error: "Too many MJPEG clients" }, { req });
        }
        res.writeHead(200, {
          "Content-Type": "multipart/x-mixed-replace; boundary=frame",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        mjpegClients.add(res);
        mjpegDropCounts.set(res, 0);
        ensureVideoLoop();
        if (state.lastJpegBuf) broadcastMjpegFrame(state.lastJpegBuf);
        const onDrop = () => removeMjpegClient(res);
        req.on("close", onDrop);
        res.on("close", onDrop);
        res.on("error", onDrop);
        return;
      }

      if (p === "/api/even-g2/start" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        await ensureDroneWifi({ ssid: body.ssid });
        if (!state.videoStreaming) {
          const cam = state.camera ? 1 : 0;
          const vidRes = await scoutCmd(
            {
              c: "jieli_stream_open",
              ip: state.droneIp || "192.168.80.1",
              port: 3333,
              camera: cam,
              w: cam ? 240 : state.videoRes.w || 320,
              h: cam ? 320 : state.videoRes.h || 240,
              fps: 25,
              format: 0,
            },
            10000
          ).catch((e) => ({ data: { ok: false, error: e && e.message ? e.message : String(e) } }));
          if (!vidRes || !vidRes.data || !vidRes.data.ok) {
            return appKit.sendJson(
              res,
              503,
              {
                ok: false,
                error: (vidRes && vidRes.data && vidRes.data.error) || "Failed to open drone video stream",
              },
              { req }
            );
          }
          state.videoStreaming = true;
          state.streamStartedAt = Date.now();
          invalidateScoutCache();
        }
        await evenCasterJson("/api/hud/screen", {
          method: "POST",
          body: { screenOff: false },
          timeoutMs: 3000,
        }).catch(() => {});
        ensureVideoLoop();
        await pullSingleFrame().catch(() => {});
        state.connection.desiredStreaming = true;
        state.connection.desiredG2 = true;
        startG2Loop();
        if (state.lastJpegBuf) {
          await pushFrameToEvenG2().catch((err) => { state.g2LastError = err.message; });
        }
        return appKit.sendJson(
          res,
          200,
          { ok: true, streaming: true, g2PushCount: state.g2PushCount, activeImageKey: state.evenG2Health.activeImageKey },
          { req }
        );
      }

      if (p === "/api/even-g2/stop" && req.method === "POST") {
        state.connection.desiredG2 = false;
        stopG2Loop();
        await evenCasterJson("/api/video/stop", {
          method: "POST",
          body: { sourceId: "drone-fpv" },
          timeoutMs: 2500,
        }).catch(() => {});
        return appKit.sendJson(res, 200, { ok: true, streaming: false }, { req });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode
        ? err.statusCode
        : (err instanceof SyntaxError || /json/i.test(String(err && err.message))
          ? 400
          : (isTransportError(err) ? 503 : 500));
      return appKit.sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) }, { req });
    }
  });

  async function start() {
    stopped = false;
    if (bus && typeof bus.start === "function") bus.start();
    if (!supervisorTimer) {
      supervisorTimer = setInterval(() => {
        runSupervisorTick().catch(() => {});
      }, Number(opts.supervisorIntervalMs || 2000));
      if (typeof supervisorTimer.unref === "function") supervisorTimer.unref();
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    stopped = true;
    streamEpoch += 1;
    state.connection.desiredStreaming = false;
    state.connection.desiredG2 = false;
    state.videoStreaming = false;
    flushLowQueue("shutdown");
    stopG2Loop();
    if (supervisorTimer) { clearInterval(supervisorTimer); supervisorTimer = null; }
    if (videoTimer) { clearTimeout(videoTimer); videoTimer = null; }
    if (actionRevertTimer) { clearTimeout(actionRevertTimer); actionRevertTimer = null; }
    for (const c of Array.from(mjpegClients)) {
      try { c.end(); } catch {}
      removeMjpegClient(c);
    }
    if (udpSock) {
      try { udpSock.close(); } catch {}
      udpSock = null;
    }
    if (g2Worker) g2Worker.stop();
    if (bus && !opts.bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop, state };
}

if (require.main === module) {
  const app = createDroneCasterApp();
  app.start().then((info) => {
    console.log(`[drone-caster] listening on :${info.port} (basePath=${info.basePath || "/"})`);
  });
}

module.exports = { createDroneCasterApp };
