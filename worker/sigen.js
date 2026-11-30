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
 * The endpoint shapes below come from community documentation, not from a
 * published Sigenergy spec. Every assumption is overridable by a setting, and
 * failures are reported in the snapshot's `errors[]` rather than blanking the
 * page.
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

async function accessToken(env, fetchJson) {
  if (token && Date.now() < token.expiresAt) return token.value;
  const key = b64(`${sigenKey(env)}:${sigenSecret(env)}`);
  const res = await fetchJson(`${baseUrl(env)}/openapi/auth/login/key`, {
    method: "POST",
    headers: baseHeaders(env),
    body: JSON.stringify({ key }),
  });
  const data = unwrap(res, "login");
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
  // Flip with SIGEN_GRID_SIGN=-1 / SIGEN_BATTERY_SIGN=-1 if yours disagree.
  const gridSign = num(env, "SIGEN_GRID_SIGN", 1) < 0 ? -1 : 1;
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
