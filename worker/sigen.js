/*
 * Sigenergy cloud (official Northbound OpenAPI) -> the `site` and `battery`
 * blocks, read only.
 *
 * This is the "direct from the source" path: no Home Assistant, no tunnel.
 * Apply for an app on the Sigenergy developer portal (it is reviewed by
 * Sigenergy and can take a few days), then set:
 *
 *   SIGEN_APP_KEY, SIGEN_APP_SECRET   (Secrets), or for a "Device Account"
 *   developer, SIGEN_USERNAME and SIGEN_PASSWORD (your Sigen login)
 *   SIGEN_SYSTEM_ID                   (optional; first system is used if unset)
 *   SIGEN_REGION                      (optional; default "aus")
 *
 * IMPORTANT: leave "Use in VPP dispatch" set to No on the developer portal.
 * Turning it on locks your inverter into VPP mode.
 *
 * The OpenAPI is rate limited per endpoint (roughly one call per endpoint per
 * five minutes), so energy flow is cached for SIGEN_CACHE_MS (default 5 min).
 * For second by second telemetry use the Home Assistant path instead; when
 * both are configured, Home Assistant wins.
 *
 * Endpoints follow Sigenergy's developer documentation (Authentication,
 * Realtime Data, System Energy Flow). Failures are reported in the
 * snapshot's `errors[]` rather than blanking the page.
 */
import { str, num, sigenKey, sigenSecret } from "./env.js";

const REGION_HOSTS = {
  aus: "https://openapi-aus.sigencloud.com",
  apac: "https://openapi-apac.sigencloud.com",
  eu: "https://openapi-eu.sigencloud.com",
  us: "https://openapi-us.sigencloud.com",
  cn: "https://openapi-cn.sigencloud.com",
};

// Per isolate; a fresh isolate simply logs in again.
let token = null; // { value, expiresAt }
let systemsCache = null; // { at, list }

function region(env) {
  return str(env, "SIGEN_REGION", "aus").toLowerCase();
}

function baseUrl(env) {
  return str(env, "SIGEN_BASE_URL", REGION_HOSTS[region(env)] || REGION_HOSTS.aus).replace(/\/+$/, "");
}

function baseHeaders(env) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "sigen-region": str(env, "SIGEN_REGION_HEADER", region(env)),
  };
}

/** The API wraps payloads as { code, msg, data } where data is often a JSON string. */
function unwrap(res, what) {
  if (!res || typeof res !== "object") throw new Error(`${what}: empty response`);
  if (res.code !== undefined && Number(res.code) !== 0) {
    throw new Error(`${what}: code ${res.code}${res.msg ? ` (${res.msg})` : ""}`);
  }
  let data = res.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { /* plain string payload */ }
  }
  return data;
}

function b64(s) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

// After a failed login, wait before trying again. Sigen locks an account
// after five wrong passwords in an hour, and the page refreshes every 30 s.
let loginBlockedUntil = 0;
let lastLoginError = null;

async function accessToken(env, fetchJson) {
  if (token && Date.now() < token.expiresAt) return token.value;
  if (Date.now() < loginBlockedUntil) throw lastLoginError;

  // Two documented logins (Authentication, in the Sigen developer docs):
  //  - "Based On Key": { key: base64(AppKey:AppSecret) } for applications
  //    that were issued an App Key and App Secret;
  //  - "Based On Sigen Account": { username, password } for Device Account
  //    developers, whose application shows "account&password".
  const byAccount = !str(env, "SIGEN_APP_KEY") && str(env, "SIGEN_USERNAME");
  const path = byAccount ? "/openapi/auth/login/password" : "/openapi/auth/login/key";
  const body = byAccount
    ? { username: sigenKey(env), password: sigenSecret(env) }
    : { key: b64(`${sigenKey(env)}:${sigenSecret(env)}`) };

  let data;
  try {
    const res = await fetchJson(`${baseUrl(env)}${path}`, {
      method: "POST",
      headers: baseHeaders(env),
      body: JSON.stringify(body),
    });
    data = unwrap(res, "login");
  } catch (e) {
    loginBlockedUntil = Date.now() + num(env, "SIGEN_LOGIN_RETRY_MS", 15 * 60_000);
    lastLoginError = new Error(`${e.message}; next login attempt in 15 min`);
    throw lastLoginError;
  }
  if (!data || !data.accessToken) throw new Error("login: no accessToken in response");
  const life = Number(data.expiresIn) || 3600;
  // Renew five minutes early.
  token = { value: data.accessToken, expiresAt: Date.now() + Math.max(60, life - 300) * 1000 };
  return token.value;
}

async function authed(env, fetchJson, path) {
  const t = await accessToken(env, fetchJson);
  try {
    return await fetchJson(`${baseUrl(env)}${path}`, {
      headers: { ...baseHeaders(env), Authorization: `Bearer ${t}` },
    });
  } catch (e) {
    if (/HTTP 401/.test(e.message)) token = null; // log in again next time
    throw e;
  }
}

async function systems(env, fetchJson) {
  if (systemsCache && Date.now() - systemsCache.at < 12 * 3600 * 1000) return systemsCache.list;
  const list = unwrap(await authed(env, fetchJson, "/openapi/system"), "system list");
  if (!Array.isArray(list) || !list.length) throw new Error("system list: no systems on this app");
  systemsCache = { at: Date.now(), list };
  return list;
}

const n = (v) => {
  const x = typeof v === "string" ? parseFloat(v) : v;
  return typeof x === "number" && Number.isFinite(x) ? x : null;
};

export async function getSigenTelemetry(env, fetchJson) {
  const list = await systems(env, fetchJson);
  const wanted = str(env, "SIGEN_SYSTEM_ID");
  const sys = (wanted && list.find((s) => String(s.systemId) === wanted)) || list[0];
  const id = wanted || sys.systemId;

  const flow = unwrap(
    await authed(env, fetchJson, `/openapi/systems/${encodeURIComponent(id)}/energyFlow`),
    "energy flow"
  ) || {};

  // Contract: grid positive = importing, battery positive = charging.
  // Sigen's energyFlow reports gridPower positive when *selling* to the grid
  // and batteryPower positive when charging, so grid is flipped by default.
  // Override with SIGEN_GRID_SIGN / SIGEN_BATTERY_SIGN (1 or -1).
  const gridSign = num(env, "SIGEN_GRID_SIGN", -1) < 0 ? -1 : 1;
  const battSign = num(env, "SIGEN_BATTERY_SIGN", 1) < 0 ? -1 : 1;
  const signed = (v, s) => (v === null ? null : Number((v * s).toFixed(3)));

  const now = new Date().toISOString();
  const soc = n(flow.batterySoc);
  const capacity = n(env.BATTERY_CAPACITY_KWH) ?? n(sys && sys.batteryCapacity);
  const batteryPower = signed(n(flow.batteryPower), battSign);

  return {
    site: {
      solar: n(flow.pvPower),
      load: n(flow.loadPower),
      battery: batteryPower,
      grid: signed(n(flow.gridPower), gridSign),
      car: n(flow.evPower) ?? n(flow.chargerPower),
      updatedAt: now,
      source: "sigen cloud",
    },
    battery: {
      soc,
      energy: soc !== null && capacity !== null ? Number(((soc / 100) * capacity).toFixed(1)) : null,
      capacity,
      power: batteryPower,
      mode: null,
      // Mode writes over the cloud API need VPP onboarding, which locks the
      // inverter's own modes. Not offered here.
      modes: [],
      updatedAt: now,
      source: "sigen cloud",
    },
  };
}

/**
 * Today's power history (System Historical Data, level Day): daily totals and
 * the in day points used for earnings and the day chart.
 */
export async function getSigenDay(env, fetchJson, date, tz, zonedToUtc) {
  const list = await systems(env, fetchJson);
  const wanted = str(env, "SIGEN_SYSTEM_ID");
  const id = wanted || list[0].systemId;
  const d = unwrap(
    await authed(env, fetchJson,
      `/openapi/systems/${encodeURIComponent(id)}/history?level=Day&date=${encodeURIComponent(date)}`),
    "day history"
  ) || {};
  const items = (Array.isArray(d.itemList) ? d.itemList : [])
    .map((x) => ({
      t: zonedToUtc(x.dataTime, tz),
      solar: n(x.pvTotalPower),
      load: n(x.loadPower),
      toGrid: n(x.toGridPower),
      fromGrid: n(x.fromGridPower),
      battery: n(x.esChargeDischargePower),
      soc: n(x.batSoc),
    }))
    .filter((x) => x.t !== null && x.t <= Date.now())
    .sort((a, b) => a.t - b.t);
  return {
    totals: {
      solar: n(d.powerGeneration),
      exported: n(d.powerToGrid),
      imported: n(d.powerFromGrid),
      consumed: n(d.powerUse),
      charged: n(d.esCharging),
      discharged: n(d.esDischarging),
    },
    items,
  };
}

function systemId(env, list) {
  return str(env, "SIGEN_SYSTEM_ID") || list[0].systemId;
}

/** Device List: type and status of each device, for a health line. */
export async function getSigenDevices(env, fetchJson) {
  const id = systemId(env, await systems(env, fetchJson));
  const list = unwrap(await authed(env, fetchJson, `/openapi/system/${encodeURIComponent(id)}/devices`), "devices");
  if (!Array.isArray(list)) return null;
  const pick = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; return null; };
  const out = list.map((raw) => {
    // Some accounts return each device as a JSON string rather than an object.
    let d = raw;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch { d = {}; } }
    if (!d || typeof d !== "object") d = {};
    const serial = pick(d, ["serialNumber", "sn", "snCode", "deviceSn"]);
    return {
      type: pick(d, ["deviceType", "type", "devType", "deviceTypeName"]),
      status: pick(d, ["status", "deviceStatus", "devStatus", "state", "runningStatus"]),
      serial: serial ? String(serial).slice(-4) : null,
    };
  });
  if (out.length && out.every((x) => x.type === null && x.status === null)) {
    console.warn(`ENERGY: sigen devices: unrecognised shape: ${JSON.stringify(list[0]).slice(0, 200)}`);
  }
  return out;
}

/**
 * Car charging today from System Historical Data V1 (its Sankey and series
 * include EV nodes). Returns null when the system reports no EV data.
 */
export async function getSigenCar(env, fetchJson, date, tz, zonedToUtc) {
  const id = systemId(env, await systems(env, fetchJson));
  const d = unwrap(
    await authed(env, fetchJson, `/openapi/systems/${encodeURIComponent(id)}/v1/history?date=${encodeURIComponent(date)}&level=Day`),
    "car history"
  ) || {};
  const nodes = (d.sankeyData && d.sankeyData.nodes) || [];
  const evNodes = nodes.filter((x) => /^TO_EV/i.test(String(x.id)));
  if (!evNodes.length) return null;
  const kwh = evNodes.reduce((a, x) => a + (n(x.value) || 0), 0);
  const series = ((d.chartData && d.chartData.dataSeries) || []).filter((x) => /^TO_EV/i.test(String(x.id)));
  const points = [];
  for (const sr of series) {
    for (const p of sr.points || []) {
      const t = zonedToUtc(p.time, tz);
      if (t !== null) points.push({ t, kw: Math.abs(n(p.value) || 0) });
    }
  }
  points.sort((a, b) => a.t - b.t);
  return { kwh: Number(kwh.toFixed(1)), points };
}

/** Daily solar (kWh) for the month containing `date`, keyed YYYY-MM-DD. */
export async function getSigenMonth(env, fetchJson, date) {
  const id = systemId(env, await systems(env, fetchJson));
  const d = unwrap(
    await authed(env, fetchJson, `/openapi/systems/${encodeURIComponent(id)}/history?level=Month&date=${encodeURIComponent(date)}`),
    "month history"
  ) || {};
  const out = {};
  for (const x of Array.isArray(d.itemList) ? d.itemList : []) {
    const m = String(x.dataTime || "").match(/^(\d{4})-?(\d{2})-?(\d{2})/);
    const v = n(x.powerGeneration);
    if (m && v !== null) out[`${m[1]}-${m[2]}-${m[3]}`] = v;
  }
  return out;
}
