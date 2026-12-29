"use strict";

const ACTION_FLAGS = {
  neutral: 0x00,
  takeoff: 0x01,
  land: 0x02,
  estop: 0x04,
  flip: 0x08,
  headless: 0x10,
  rotor_bump: 0x00,
  calibrate: 0x80,
};

function clampStick(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 128;
  return Math.max(0, Math.min(255, n));
}

function xorSlice(buf, start, end) {
  let x = 0;
  for (let i = start; i < end; i += 1) x ^= buf[i];
  return x & 0xff;
}

function toHex(buf) {
  return Buffer.from(buf).toString("hex");
}

function encode8Byte(sticks, flagByte) {
  const b = Buffer.alloc(8, 0);
  b[0] = 0x66;
  b[1] = clampStick(sticks.roll);
  b[2] = clampStick(sticks.pitch);
  b[3] = clampStick(sticks.throttle);
  b[4] = clampStick(sticks.yaw);
  b[5] = flagByte & 0xff;
  b[6] = xorSlice(b, 1, 6);
  b[7] = 0x99;
  return toHex(b);
}

const PROTOCOLS = {
  hfun_20b: {
    id: "hfun_20b",
    label: "HFun / Jieli 20-byte (UDP 3456)",
    defaultPort: 3456,
    byteLen: 20,
    initHex: "00",
    heartbeatPort: 3456,
    heartbeatHex: "0000000000000000",
    encode(sticks, action = "neutral") {
      const flag = ACTION_FLAGS[action] ?? 0x00;
      const b = Buffer.alloc(20, 0);
      b[0] = 0x66;
      b[1] = 0x14;
      b[2] = clampStick(sticks.roll);
      b[3] = clampStick(sticks.pitch);
      b[4] = clampStick(sticks.throttle);
      b[5] = clampStick(sticks.yaw);
      b[6] = flag;
      b[18] = xorSlice(b, 2, 18);
      b[19] = 0x99;
      return toHex(b);
    },
  },
  wifi_uav_8b: {
    id: "wifi_uav_8b",
    label: "WIFI_UAV 8-byte (UDP 8800)",
    defaultPort: 8800,
    byteLen: 8,
    encode(sticks, action = "neutral") {
      return encode8Byte(sticks, ACTION_FLAGS[action] ?? 0x00);
    },
  },
  lewei_50000: {
    id: "lewei_50000",
    label: "Lewei / E58 8-byte (UDP 50000)",
    defaultPort: 50000,
    byteLen: 8,
    encode(sticks, action = "neutral") {
      return encode8Byte(sticks, ACTION_FLAGS[action] ?? 0x00);
    },
  },
  cooingdv_7099: {
    id: "cooingdv_7099",
    label: "CooingDV 11-byte (UDP 7099)",
    defaultPort: 7099,
    byteLen: 11,
    encode(sticks, action = "neutral") {
      const flag = ACTION_FLAGS[action] ?? 0x00;
      const b = Buffer.alloc(11, 0);
      b[0] = 0x66;
      b[1] = clampStick(sticks.roll);
      b[2] = clampStick(sticks.pitch);
      b[3] = clampStick(sticks.throttle);
      b[4] = clampStick(sticks.yaw);
      b[5] = flag;
      b[9] = xorSlice(b, 1, 9);
      b[10] = 0x99;
      return toHex(b);
    },
  },
};

const NEUTRAL_STICKS = Object.freeze({ roll: 128, pitch: 128, throttle: 128, yaw: 128 });

function encodeFrame(protocolId = "hfun_20b", sticks = NEUTRAL_STICKS, action = "neutral") {
  const proto = PROTOCOLS[protocolId] || PROTOCOLS.hfun_20b;
  const rawThrottle = sticks && sticks.throttle !== undefined ? clampStick(sticks.throttle) : 128;
  const throttle = action === "rotor_bump" && rawThrottle === 128 ? 148 : rawThrottle;
  const normalized = {
    roll: clampStick(sticks && sticks.roll !== undefined ? sticks.roll : 128),
    pitch: clampStick(sticks && sticks.pitch !== undefined ? sticks.pitch : 128),
    throttle,
    yaw: clampStick(sticks && sticks.yaw !== undefined ? sticks.yaw : 128),
  };
  return {
    protocol: proto.id,
    port: proto.defaultPort,
    hex: proto.encode(normalized, action),
    neutralHex: proto.encode(NEUTRAL_STICKS, "neutral"),
    estopHex: proto.encode(NEUTRAL_STICKS, "estop"),
    initHex: proto.initHex || "",
    heartbeatPort: proto.heartbeatPort || proto.defaultPort,
    heartbeatHex: proto.heartbeatHex || "",
  };
}

function encodeCtpFlightControl(sticks = NEUTRAL_STICKS, action = "neutral") {
  const frame = encodeFrame("hfun_20b", sticks, action);
  return {
    topic: "FLIGHT_CONTROL",
    hex: frame.hex,
    body: JSON.stringify({
      op: "PUT",
      param: {
        DRONE_DATA: frame.hex,
      },
    }),
  };
}

function listProtocols() {
  return Object.values(PROTOCOLS).map((p) => ({
    id: p.id,
    label: p.label,
    defaultPort: p.defaultPort,
    byteLen: p.byteLen,
    initHex: p.initHex || "",
    heartbeatHex: p.heartbeatHex || "",
  }));
}

module.exports = {
  ACTION_FLAGS,
  NEUTRAL_STICKS,
  PROTOCOLS,
  clampStick,
  encodeFrame,
  encodeCtpFlightControl,
  listProtocols,
};
