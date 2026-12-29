"use strict";

(function () {
  const { apiJson } = window.PocketUI;
  const els = {
    bridgePill: document.getElementById("bridgePill"),
    keepAwakePill: document.getElementById("keepAwakePill"),
    scoutPill: document.getElementById("scoutPill"),
    videoPill: document.getElementById("videoPill"),
    armPill: document.getElementById("armPill"),
    fpvImg: document.getElementById("fpvImg"),
    fpvPlaceholder: document.getElementById("fpvPlaceholder"),
    g2StatusLine: document.getElementById("g2StatusLine"),
    camStatusLine: document.getElementById("camStatusLine"),
    sensorBat: document.getElementById("sensorBat"),
    sensorRssi: document.getElementById("sensorRssi"),
    sensorSd: document.getElementById("sensorSd"),
    sensorVideo: document.getElementById("sensorVideo"),
    sensorFlight: document.getElementById("sensorFlight"),
    sensorG2: document.getElementById("sensorG2"),
    sensorFw: document.getElementById("sensorFw"),
    sensorG2Key: document.getElementById("sensorG2Key"),
    resSelect: document.getElementById("resSelect"),
    camBottomBtn: document.getElementById("camBottomBtn"),
    ssidSelect: document.getElementById("ssidSelect"),
    protocolSelect: document.getElementById("protocolSelect"),
    droneIpInput: document.getElementById("droneIpInput"),
    diagOut: document.getElementById("diagOut"),
    leftPad: document.getElementById("leftPad"),
    leftKnob: document.getElementById("leftKnob"),
    leftReadout: document.getElementById("leftReadout"),
    rightPad: document.getElementById("rightPad"),
    rightKnob: document.getElementById("rightKnob"),
    rightReadout: document.getElementById("rightReadout"),
  };

  const sticks = { roll: 128, pitch: 128, throttle: 128, yaw: 128 };
  const keysDown = new Set();
  let lastControlPostMs = 0;
  let armed = false;
  let fpvPollTimer = null;
  let fpvActive = false;
  let fpvFetchBusy = false;
  let lastDiagSig = "";
  let lastConnPhase = "";
  let statusBusy = false;

  function renderKnobs() {
    const ldx = ((sticks.yaw - 128) / 128) * 62;
    const ldy = -((sticks.throttle - 128) / 128) * 62;
    const rdx = ((sticks.roll - 128) / 128) * 62;
    const rdy = -((sticks.pitch - 128) / 128) * 62;
    els.leftKnob.style.transform = `translate(${ldx.toFixed(1)}px, ${ldy.toFixed(1)}px)`;
    els.rightKnob.style.transform = `translate(${rdx.toFixed(1)}px, ${rdy.toFixed(1)}px)`;
    els.leftReadout.textContent = `THR: ${sticks.throttle} · YAW: ${sticks.yaw}`;
    els.rightReadout.textContent = `PIT: ${sticks.pitch} · ROL: ${sticks.roll}`;
  }

  function loadNextFpvFrame() {
    if (!fpvActive || fpvFetchBusy) return;
    fpvFetchBusy = true;
    const probe = new Image();
    probe.onload = () => {
      fpvFetchBusy = false;
      if (!fpvActive) return;
      els.fpvImg.src = probe.src;
      els.fpvImg.classList.add("active");
      els.fpvPlaceholder.classList.add("hidden");
      if (fpvPollTimer !== null) {
        fpvPollTimer = setTimeout(loadNextFpvFrame, 15);
      }
    };
    probe.onerror = () => {
      fpvFetchBusy = false;
      if (fpvActive && fpvPollTimer !== null) {
        fpvPollTimer = setTimeout(loadNextFpvFrame, 250);
      }
    };
    probe.src = "./api/video/frame.jpg?t=" + Date.now();
  }

  function getSelectedRes() {
    const raw = (els.resSelect && els.resSelect.value) || "320x240";
    const parts = raw.split("x");
    return { w: Number(parts[0]) || 320, h: Number(parts[1]) || 240 };
  }

  function startChainedFallback() {
    if (fpvPollTimer) return;
    fpvPollTimer = setTimeout(loadNextFpvFrame, 15);
  }

  function startFramePolling() {
    if (fpvActive && (fpvPollTimer || els.fpvImg.dataset.mjpeg === "1")) return;
    els.fpvImg.dataset.mjpeg = "1";
    els.fpvImg.onerror = () => {
      if (!fpvActive) return;
      els.fpvImg.dataset.mjpeg = "0";
      startChainedFallback();
    };
    els.fpvImg.onload = () => {
      if (!fpvActive) return;
      els.fpvImg.classList.add("active");
      els.fpvPlaceholder.classList.add("hidden");
    };
    els.fpvImg.src = "./api/video/stream.mjpg?t=" + Date.now();
  }

  function stopFramePolling() {
    if (fpvPollTimer) {
      clearTimeout(fpvPollTimer);
      fpvPollTimer = null;
    }
    els.fpvImg.dataset.mjpeg = "0";
    els.fpvImg.onerror = null;
    els.fpvImg.onload = null;
    fpvFetchBusy = false;
  }

  function showFpvStream(active, forceReload = false) {
    fpvActive = Boolean(active);
    if (active) {
      if (forceReload) {
        stopFramePolling();
        startFramePolling();
      } else {
        startFramePolling();
      }
    } else {
      stopFramePolling();
      els.fpvImg.removeAttribute("src");
      els.fpvImg.classList.remove("active");
      els.fpvPlaceholder.classList.remove("hidden");
    }
  }

  async function postControl(force = false) {
    const now = performance.now();
    if (!force && now - lastControlPostMs < 48) return;
    lastControlPostMs = now;
    try {
      await apiJson("./api/drone/control", {
        method: "POST",
        body: {
          ...sticks,
          protocolId: els.protocolSelect.value,
          droneIp: els.droneIpInput.value.trim(),
        },
      });
    } catch {}
  }

  async function triggerAction(action) {
    try {
      const out = await apiJson("./api/drone/action", {
        method: "POST",
        body: {
          action,
          protocolId: els.protocolSelect.value,
          droneIp: els.droneIpInput.value.trim(),
        },
      });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      await refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Action error: " + err.message;
    }
  }

  async function refreshStatus() {
    if (statusBusy) return;
    statusBusy = true;
    try {
      const st = await apiJson("./api/status");
      const linked = Boolean(st.proxy && st.proxy.scoutLinked);
      const baudMbps = st.proxy && st.proxy.uartBaud ? (st.proxy.uartBaud / 1e6).toFixed(1) : "0.5";
      const conn = st.connection || {};
      const phaseTag = conn.phase && conn.phase !== "idle" ? ` · ${conn.phase}` : "";
      const recTag = conn.recoveryCount ? ` (rec #${conn.recoveryCount})` : "";
      els.bridgePill.textContent = linked
        ? `Bridge Cyan (${baudMbps} Mbps${phaseTag}${recTag})`
        : (conn.phase === "proxy_offline" ? "Bridge Offline (Retrying)" : "Bridge Waiting");
      const s = st.scout || {};
      els.scoutPill.textContent = s.ssid ? `${s.wifiMode || "wifi"}: ${s.ssid}` : (s.stale ? "Scout Busy" : "Scout Offline");
      const udpTx = typeof s.keepAwakeUdpTx === "number" ? ` · UDP:${s.keepAwakeUdpTx}` : "";
      els.keepAwakePill.textContent = s.keepAwake ? `KeepAwake: ON${udpTx}` : "KeepAwake: Auto";
      const wasArmed = armed;
      armed = Boolean(st.flight && st.flight.armed);
      if (wasArmed && !armed && keysDown.size === 0) {
        sticks.roll = 128;
        sticks.pitch = 128;
        sticks.throttle = 128;
        sticks.yaw = 128;
        renderKnobs();
      }
      els.armPill.textContent = armed ? `ARMED (${st.flight.protocolId})` : "DISARMED";
      const v = st.video || {};
      const sv = s.video || {};
      els.videoPill.textContent = v.streaming
        ? `${v.fps || 0} FPS (#${v.frameCount || 0}, ${sv.pkts || 0} pkts)`
        : "Video Idle";
      if (v.streaming) {
        const shouldReloadMjpeg =
          (lastConnPhase === "recovering" || lastConnPhase === "degraded" || lastConnPhase === "proxy_offline" || lastConnPhase === "searching_drone") &&
          conn.phase === "streaming";
        showFpvStream(true, shouldReloadMjpeg || (v.hasFrame && els.fpvImg.dataset.mjpeg === "1" && els.fpvImg.naturalWidth === 0));
        const frameStale = typeof v.lastFrameAgeMs === "number" && v.lastFrameAgeMs > 5500;
        if (!v.hasFrame || frameStale) {
          const phaseMessages = {
            proxy_offline: "Bridge Proxy offline — retrying connection…",
            searching_drone: "Searching for drone Wi-Fi (power on drone to reconnect)…",
            recovering: "Recovering drone link & video stream…",
            degraded: "Video link degraded — waiting for valid frames…",
          };
          const phaseMsg = phaseMessages[conn.phase];
          els.fpvPlaceholder.textContent = phaseMsg
            || (v.lastError ? "Waiting for FPV frame (" + v.lastError + ")" : "Waiting for FPV frame…");
          els.fpvPlaceholder.classList.remove("hidden");
        }
      } else {
        showFpvStream(false);
        els.fpvPlaceholder.textContent = 'Click "Connect & Stream All" or "Start Video" to open the Jieli FPV stream';
      }
      lastConnPhase = conn.phase || "";
      const camId = (st.flight && st.flight.camera) || 0;
      els.camStatusLine.textContent = `Camera: ${camId === 1 ? "Bottom (1)" : "Front (0)"} · Scout frames: ${sv.frames || 0} · Port: ${sv.port || 0}`;

      const sens = st.sensors || {};
      els.sensorBat.textContent = sens.batteryLevel !== null && sens.batteryLevel !== undefined
        ? `Level ${sens.batteryLevel}/4` : "--";
      els.sensorRssi.textContent = sens.rssi !== null && sens.rssi !== undefined
        ? `${sens.rssi} dBm` : (typeof s.rssi === "number" ? `${s.rssi} dBm` : "--");
      els.sensorSd.textContent = sens.sdOnline === true ? "Online" : (sens.sdOnline === false ? "No Card" : "--");
      els.sensorVideo.textContent = sens.videoParam || (v.streaming ? `${v.fps || 0} FPS` : "--");
      els.sensorFlight.textContent = `TX:${s.txCount || 0} · CTP:${s.ctpConnected ? "OK" : "--"}`;
      const g2 = st.evenG2 || {};
      els.sensorG2.textContent = g2.glassesConnected ? "Connected" : "Waiting BLE";
      els.sensorFw.textContent = sens.fwVersion || (st.devDesc && st.devDesc.firmware_version) || "--";
      els.sensorG2Key.textContent = g2.activeImageKey || "--";
      const is1Ch = st.devDesc && String(st.devDesc.firmware_version || "").includes("1CH");
      if (els.camBottomBtn) {
        els.camBottomBtn.disabled = Boolean(is1Ch);
        els.camBottomBtn.textContent = is1Ch ? "Bottom Cam (N/A · 1CH)" : "Bottom Cam (1)";
      }
      els.g2StatusLine.textContent = g2.streaming
        ? `Even G2: STREAMING (${g2.glassesConnected ? "Glasses Online" : "Waiting BLE"}) · ${g2.pushCount} frames pushed${g2.lastError ? " (" + g2.lastError + ")" : ""}`
        : `Even G2: Idle (${g2.glassesConnected ? "Glasses Online" : "Waiting BLE"}) · ${g2.pushCount || 0} frames pushed`;
      if (st.devDesc || sens.lastPolledAt) {
        const nextDiag = JSON.stringify({ sensors: sens, drone: st.devDesc, scoutVideo: sv }, null, 2);
        if (nextDiag !== lastDiagSig) {
          lastDiagSig = nextDiag;
          els.diagOut.textContent = nextDiag;
        }
      }
    } catch (err) {
      els.bridgePill.textContent = "Offline: " + err.message;
    } finally {
      statusBusy = false;
    }
  }

  function bindStickPad(padEl, onMove, onRelease) {
    let activeId = null;
    function updateFromClient(cx, cy) {
      const rect = padEl.getBoundingClientRect();
      const nx = Math.max(-1, Math.min(1, ((cx - rect.left) / rect.width) * 2 - 1));
      const ny = Math.max(-1, Math.min(1, -(((cy - rect.top) / rect.height) * 2 - 1)));
      onMove(Math.round(128 + nx * 127), Math.round(128 + ny * 127));
      renderKnobs();
      postControl(false);
    }
    padEl.addEventListener("pointerdown", (e) => {
      activeId = e.pointerId;
      padEl.setPointerCapture(activeId);
      updateFromClient(e.clientX, e.clientY);
    });
    padEl.addEventListener("pointermove", (e) => {
      if (activeId !== e.pointerId) return;
      updateFromClient(e.clientX, e.clientY);
    });
    function release(e) {
      if (activeId !== e.pointerId) return;
      activeId = null;
      onRelease();
      renderKnobs();
      postControl(true);
    }
    padEl.addEventListener("pointerup", release);
    padEl.addEventListener("pointercancel", release);
  }

  bindStickPad(
    els.leftPad,
    (x, y) => { sticks.yaw = x; sticks.throttle = y; },
    () => { sticks.yaw = 128; sticks.throttle = 128; }
  );
  bindStickPad(
    els.rightPad,
    (x, y) => { sticks.roll = x; sticks.pitch = y; },
    () => { sticks.roll = 128; sticks.pitch = 128; }
  );

  function syncKeyboardSticks() {
    let thr = 128, yaw = 128, pit = 128, rol = 128;
    if (keysDown.has("KeyW")) thr = 210;
    if (keysDown.has("KeyS")) thr = 46;
    if (keysDown.has("KeyA")) yaw = 46;
    if (keysDown.has("KeyD")) yaw = 210;
    if (keysDown.has("ArrowUp")) pit = 210;
    if (keysDown.has("ArrowDown")) pit = 46;
    if (keysDown.has("ArrowLeft")) rol = 46;
    if (keysDown.has("ArrowRight")) rol = 210;
    sticks.throttle = thr;
    sticks.yaw = yaw;
    sticks.pitch = pit;
    sticks.roll = rol;
    renderKnobs();
    if (armed) postControl(false);
  }

  window.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT")) return;
    if (e.code === "Space") {
      e.preventDefault();
      triggerAction("estop");
      return;
    }
    if (["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code)) {
      e.preventDefault();
      if (!keysDown.has(e.code)) {
        keysDown.add(e.code);
        syncKeyboardSticks();
      }
    }
  });

  window.addEventListener("keyup", (e) => {
    if (keysDown.delete(e.code)) syncKeyboardSticks();
  });

  // Gamepad / Stadia controller polling
  let lastBtnMask = 0;
  setInterval(() => {
    if (!navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    const gp = pads && Array.from(pads).find((p) => p && p.connected);
    if (!gp) return;
    const dead = (v) => (Math.abs(v) < 0.12 ? 0 : v);
    const lx = dead(gp.axes[0] || 0);
    const ly = dead(-(gp.axes[1] || 0));
    const rx = dead(gp.axes[2] || 0);
    const ry = dead(-(gp.axes[3] || 0));
    if (lx || ly || rx || ry) {
      sticks.yaw = Math.round(128 + lx * 127);
      sticks.throttle = Math.round(128 + ly * 127);
      sticks.roll = Math.round(128 + rx * 127);
      sticks.pitch = Math.round(128 + ry * 127);
      renderKnobs();
      if (armed) postControl(false);
    }
    let mask = 0;
    gp.buttons.forEach((b, idx) => { if (b && b.pressed) mask |= 1 << idx; });
    const newlyPressed = mask & ~lastBtnMask;
    lastBtnMask = mask;
    if (newlyPressed & 1) triggerAction("takeoff");
    if (newlyPressed & 2) triggerAction("land");
    if (newlyPressed & 4) triggerAction("calibrate");
    if (newlyPressed & 8) triggerAction("estop");
  }, 60);

  document.getElementById("connectAllBtn").addEventListener("click", async () => {
    try {
      const { w, h } = getSelectedRes();
      const out = await apiJson("./api/drone/connect-all", {
        method: "POST",
        body: { ssid: els.ssidSelect.value, camera: 0, w, h },
      });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      showFpvStream(true, true);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Connect-All error: " + err.message;
    }
  });
  document.getElementById("videoStartBtn").addEventListener("click", async () => {
    try {
      const { w, h } = getSelectedRes();
      const out = await apiJson("./api/video/start", {
        method: "POST",
        body: { ip: els.droneIpInput.value.trim(), camera: 0, w, h },
      });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      showFpvStream(true, true);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Video Start error: " + err.message;
    }
  });
  if (els.resSelect) {
    els.resSelect.addEventListener("change", async () => {
      if (!fpvActive) return;
      const { w, h } = getSelectedRes();
      await apiJson("./api/video/start", { method: "POST", body: { ip: els.droneIpInput.value.trim(), camera: 0, w, h } }).catch(() => {});
      showFpvStream(true, true);
      refreshStatus();
    });
  }
  document.getElementById("videoStopBtn").addEventListener("click", async () => {
    try {
      await apiJson("./api/video/stop", { method: "POST", body: {} });
    } catch (err) {
      els.diagOut.textContent = "Video Stop error: " + err.message;
    } finally {
      showFpvStream(false);
      refreshStatus();
    }
  });
  const rotAngles = [180, 0, 90, 270];
  let rotIdx = 0;
  const rotateBtnEl = document.getElementById("rotateBtn");
  rotateBtnEl.addEventListener("click", () => {
    els.fpvImg.classList.remove("rot-" + rotAngles[rotIdx]);
    rotIdx = (rotIdx + 1) % rotAngles.length;
    const deg = rotAngles[rotIdx];
    els.fpvImg.classList.add("rot-" + deg);
    rotateBtnEl.textContent = "Rotate: " + deg + "\u00B0";
  });
  document.getElementById("camFrontBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/video/camera", { method: "POST", body: { camera: 0 } });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      showFpvStream(true, true);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Camera Switch error: " + err.message;
    }
  });
  document.getElementById("camBottomBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/video/camera", { method: "POST", body: { camera: 1 } });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      showFpvStream(true, true);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Camera Switch error: " + err.message;
    }
  });
  document.getElementById("photoBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/video/photo", { method: "POST", body: {} });
      els.camStatusLine.textContent = out.hasFrame
        ? `Photo captured: ${out.bytes} bytes @ ${new Date(out.capturedAt).toLocaleTimeString()}`
        : "Photo triggered (waiting for frame)";
      els.diagOut.textContent = JSON.stringify(out, null, 2);
    } catch (err) {
      els.diagOut.textContent = "Photo error: " + err.message;
    }
  });
  document.getElementById("photoG2Btn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/video/photo", { method: "POST", body: { sendToG2: true } });
      els.camStatusLine.textContent = out.sentToG2
        ? `Photo sent to Even G2 (${out.bytes} B @ ${new Date(out.capturedAt).toLocaleTimeString()})`
        : "Photo captured (G2 push skipped/failed)";
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Photo to G2 error: " + err.message;
    }
  });
  document.getElementById("refreshSensorsBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/drone/sensors", { method: "POST", body: {} });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Sensors error: " + err.message;
    }
  });
  document.getElementById("g2StartBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/even-g2/start", { method: "POST", body: {} });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      showFpvStream(true, true);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Even G2 Start error: " + err.message;
    }
  });
  document.getElementById("g2StopBtn").addEventListener("click", async () => {
    try {
      await apiJson("./api/even-g2/stop", { method: "POST", body: {} });
    } catch (err) {
      els.diagOut.textContent = "Even G2 Stop error: " + err.message;
    } finally {
      refreshStatus();
    }
  });
  document.getElementById("scanBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/wifi/scan", { method: "POST", body: {} });
      if (Array.isArray(out.aps) && out.aps.length) {
        els.ssidSelect.innerHTML = "";
        out.aps.forEach((ap) => {
          if (!ap.ssid) return;
          const opt = document.createElement("option");
          opt.value = ap.ssid;
          opt.textContent = `${ap.ssid} (${ap.rssi} dBm${ap.open ? ", open" : ""})`;
          els.ssidSelect.appendChild(opt);
        });
      }
      els.diagOut.textContent = JSON.stringify(out, null, 2);
    } catch (err) {
      els.diagOut.textContent = "Scan error: " + err.message;
    }
  });
  document.getElementById("joinBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/wifi/join", { method: "POST", body: { ssid: els.ssidSelect.value } });
      if (out.gw) els.droneIpInput.value = out.gw;
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Join error: " + err.message;
    }
  });
  document.getElementById("probeBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/drone/probe", { method: "POST", body: { ip: els.droneIpInput.value.trim() } });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
    } catch (err) {
      els.diagOut.textContent = "Probe error: " + err.message;
    }
  });
  document.getElementById("homeBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/wifi/home", { method: "POST", body: {} });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
    } catch (err) {
      els.diagOut.textContent = "Return Home error: " + err.message;
    } finally {
      showFpvStream(false);
      refreshStatus();
    }
  });
  document.getElementById("armBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/drone/arm", {
        method: "POST",
        body: { protocolId: els.protocolSelect.value, droneIp: els.droneIpInput.value.trim() },
      });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
      refreshStatus();
    } catch (err) {
      els.diagOut.textContent = "Arm error: " + err.message;
    }
  });
  document.getElementById("disarmBtn").addEventListener("click", async () => {
    try {
      const out = await apiJson("./api/drone/disarm", { method: "POST", body: {} });
      els.diagOut.textContent = JSON.stringify(out, null, 2);
    } catch (err) {
      els.diagOut.textContent = "Disarm error: " + err.message;
    } finally {
      refreshStatus();
    }
  });
  document.getElementById("calBtn").addEventListener("click", () => triggerAction("calibrate"));
  document.getElementById("rotorBumpBtn").addEventListener("click", () => triggerAction("rotor_bump"));
  document.getElementById("takeoffBtn").addEventListener("click", () => triggerAction("takeoff"));
  document.getElementById("landBtn").addEventListener("click", () => triggerAction("land"));
  document.getElementById("flipBtn").addEventListener("click", () => triggerAction("flip"));
  document.getElementById("estopBtn").addEventListener("click", () => triggerAction("estop"));
  document.getElementById("estopTopBtn").addEventListener("click", () => triggerAction("estop"));

  renderKnobs();
  refreshStatus();
  setInterval(refreshStatus, 2500);
})();
