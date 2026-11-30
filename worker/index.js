/*
 * Home Energy — Cloudflare Worker.
 *
 * One deployment serves everything:
 *
 *   GET  /                      static assets (index.html, app.js, styles.css, mock/)
 *   GET  /config.js             front-end settings, generated from the environment
 *   GET  /api/state             the normalised snapshot (see README, "The data contract")
 *   POST /api/battery/mode      writes the inverter running mode
 *
 * Every setting and every credential comes from the Cloudflare environment:
 * settings from `[vars]` in wrangler.toml, credentials from
 * `wrangler secret put`. Nothing sensitive is committed to this repo, and
 * nothing sensitive reaches the browser.
 */
import { num, str, isDemo, sources, writesAllowed } from "./env.js";
import { configResponse } from "./config.js";
import { getPrice, getDayPrices, getDayUsage } from "./amber.js";
import { getTelemetry, setMode, modeOptions } from "./homeassistant.js";
import { getSigenTelemetry, getSigenDay, getSigenDevices, getSigenCar, getSigenMonth } from "./sigen.js";
import { buildToday, buildCar, localDate, timeZone, zonedToUtc } from "./today.js";
import { getSolarForecast, summariseForecast, getEstimatedActuals, calibrationFactor } from "./solcast.js";

/* ----------------------------------------------------------------- caching */

// Per-isolate memo for upstream calls. Cloudflare may run several isolates,
// so treat this as "at most one call per TTL per isolate" — with Amber's
// ~50 requests / 5 min budget and a 90 s TTL there is plenty of headroom.
const memo = new Map();

async function cached(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  memo.set(key, { at: Date.now(), value });
  return value;
}

/* --------------------------------------------------------------- upstreams */

/** fetch + JSON + timeout, with the upstream status surfaced in the error. */
function makeFetchJson(timeoutMs) {
  return async function fetchJson(url, options = {}) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 160)}` : ""}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
}

/**
 * Assemble the snapshot. One dead upstream must never blank the page, so each
 * source is settled independently and failures become `errors[]` entries.
 */
async function buildSnapshot(env) {
  const fetchJson = makeFetchJson(num(env, "UPSTREAM_TIMEOUT_MS", 8000));
  const available = sources(env);
  const errors = [];

  const settle = async (source, fn) => {
    try {
      return await fn();
    } catch (e) {
      console.warn(`ENERGY: ${source}: ${e.message}`);
      errors.push({ source, message: e.message });
      return null;
    }
  };

  // Telemetry: Home Assistant (local, seconds fresh) if configured, otherwise
  // the Sigenergy cloud API direct (read only, minutes fresh).
  const telemetrySource = available.ha
    ? settle("sigen", () =>
        cached("ha:telemetry", num(env, "HA_CACHE_MS", 10_000), () =>
          getTelemetry(env, fetchJson)
        )
      )
    : available.sigen
      ? settle("sigen cloud", () =>
          cached("sigen:telemetry", num(env, "SIGEN_CACHE_MS", 300_000), () =>
            getSigenTelemetry(env, fetchJson)
          )
        )
      : null;

  const [price, telemetry] = await Promise.all([
    available.amber
      ? settle("amber", () =>
          cached("amber:price", num(env, "AMBER_CACHE_MS", 90_000), () =>
            getPrice(env, fetchJson)
          )
        )
      : null,
    telemetrySource,
  ]);

  // Today's totals and earnings: Sigen day history x Amber day prices. Both
  // change slowly, so they are cached for 10 minutes, and a failure here only
  // leaves the Today card short; it never blocks the live view.
  let today = telemetry ? telemetry.today || null : null;
  const extras = { health: null, yesterday: null };
  if (!available.ha && available.sigen) {
    const tz = timeZone(env);
    const date = localDate(tz);
    const [history, dayPrices] = await Promise.all([
      settle("sigen cloud", () =>
        cached(`sigen:day:${date}`, num(env, "SIGEN_DAY_CACHE_MS", 600_000), () =>
          getSigenDay(env, fetchJson, date, tz, zonedToUtc))),
      available.amber
        ? settle("amber", () =>
            cached(`amber:day:${date}`, num(env, "AMBER_DAY_CACHE_MS", 600_000), () =>
              getDayPrices(env, fetchJson, date)))
        : null,
    ]);
    if (history) today = buildToday(history, dayPrices, tz);

    // Extras. Quiet on failure: they never raise the warning banner.
    const quiet = async (name, fn) => {
      try { return await fn(); } catch (e) { console.warn(`ENERGY: ${name}: ${e.message}`); return null; }
    };
    const yesterdayDate = localDate(tz, Date.now() - 864e5);
    const [car, devices, usage] = await Promise.all([
      quiet("sigen car", () => cached(`sigen:car:${date}`, num(env, "SIGEN_CAR_CACHE_MS", 600_000), () =>
        getSigenCar(env, fetchJson, date, tz, zonedToUtc))),
      quiet("sigen devices", () => cached("sigen:devices", num(env, "SIGEN_DEVICES_CACHE_MS", 1_800_000), () =>
        getSigenDevices(env, fetchJson))),
      available.amber
        ? quiet("amber usage", () => cached(`amber:usage:${yesterdayDate}`, num(env, "AMBER_USAGE_CACHE_MS", 3_600_000), () =>
            getDayUsage(env, fetchJson, yesterdayDate)))
        : null,
    ]);
    if (today) today.car = buildCar(car, dayPrices);

    // Fixed charges (cents per day): network supply charge, metering charge,
    // and Amber's membership fee spread over the month. All optional.
    const fixed = num(env, "SUPPLY_CHARGE_CENTS_PER_DAY", 0) +
      num(env, "METERING_CHARGE_CENTS_PER_DAY", 0) +
      (num(env, "AMBER_FEE_DOLLARS_PER_MONTH", 0) * 100 * 12) / 365;
    if (fixed > 0) {
      if (today) today.fixed = Number(fixed.toFixed(1));
      if (usage) { usage.fixed = Number(fixed.toFixed(1)); usage.netAfterFixed = Number((usage.net - fixed).toFixed(1)); }
    }
    extras.health = devices;
    extras.yesterday = usage;
  }

  // Solar forecast (Solcast), independent of the other sources.
  let solar = null;
  if (available.solcast) {
    const tz = timeZone(env);
    const fc = await settle("solcast", () => getSolarForecast(env, fetchJson));
    // Self correcting: compare Solcast's estimate of past days with what
    // Sigen actually recorded. Quiet on failure; the raw forecast is used.
    let calib = null;
    if (available.sigen && str(env, "SOLCAST_CALIBRATE", "on") !== "off") {
      try {
        const today = localDate(tz);
        const yesterday = localDate(tz, Date.now() - 864e5);
        const [est, act] = await Promise.all([
          getEstimatedActuals(env, fetchJson, tz, localDate),
          cached(`sigen:month:${yesterday}`, 6 * 3600 * 1000, () => getSigenMonth(env, fetchJson, yesterday)),
        ]);
        calib = calibrationFactor(est, act, today);
      } catch (e) {
        console.warn(`ENERGY: solar calibration: ${e.message}`);
      }
    }
    solar = summariseForecast(fc, tz, localDate, calib);
  }

  const readOnly = !writesAllowed(env);
  const battery = telemetry && telemetry.battery
    ? withEta(env, { ...telemetry.battery, readOnly })
    : null;

  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    price,
    site: telemetry ? telemetry.site : null,
    battery,
    vehicle: telemetry ? telemetry.vehicle || null : null,
    today,
    yesterday: extras.yesterday,
    solar,
    health: extras.health,
    errors,
  };
}

/**
 * Time to full / empty at the current power, unless the source reported one.
 * Empty means down to BATTERY_RESERVE_PERCENT (default 0), the backup reserve.
 */
function withEta(env, b) {
  const { soc, capacity, power } = b;
  if (soc === null || capacity === null || power === null || !capacity) return b;
  const reserve = num(env, "BATTERY_RESERVE_PERCENT", 0);
  const out = { ...b };
  if (power > 0.05 && out.secondsToFull == null) {
    out.secondsToFull = Math.round(((capacity * (100 - soc)) / 100 / power) * 3600);
  } else if (power < -0.05 && out.secondsToEmpty == null) {
    const usable = (capacity * Math.max(0, soc - reserve)) / 100;
    out.secondsToEmpty = Math.round((usable / -power) * 3600);
  }
  return out;
}

/* ---------------------------------------------------------------- handlers */

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

async function handleState(env, ctx, request) {
  // With no upstream secrets set, serve the bundled sample so a fresh deploy
  // shows something rather than an error.
  if (isDemo(env)) {
    const mock = await env.ASSETS.fetch(new URL("/mock/state.json", request.url));
    return new Response(mock.body, {
      status: mock.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const ttl = Math.max(0, num(env, "SNAPSHOT_CACHE_MS", 15_000));
  const key = "snapshot";
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return jsonResponse(hit.value);

  try {
    const snapshot = await buildSnapshot(env);
    memo.set(key, { at: Date.now(), value: snapshot });
    return jsonResponse(snapshot);
  } catch (e) {
    // Serve stale rather than nothing — the page flags the age itself.
    if (hit) return jsonResponse(hit.value);
    console.error(`ENERGY: snapshot failed: ${e.message}`);
    return jsonResponse({ error: "upstream unavailable" }, 502);
  }
}

async function handleModeWrite(env, request) {
  if (!writesAllowed(env)) {
    return jsonResponse({ error: "read only" }, 403);
  }

  // Only accept writes from this dashboard's own page. A browser always sends
  // Origin on a cross site POST, so this stops another site from flipping
  // your inverter through your Access session.
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if ((origin && origin !== new URL(request.url).origin) || (site && site !== "same-origin")) {
    return jsonResponse({ error: "cross origin write refused" }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid JSON" }, 400);
  }

  const mode = body && body.mode;
  // Fixed allowlist: writing an unexpected value to an inverter is not a
  // harmless mistake.
  if (!Object.prototype.hasOwnProperty.call(modeOptions(env), mode)) {
    return jsonResponse({ error: "unknown mode" }, 400);
  }

  const fetchJson = makeFetchJson(num(env, "UPSTREAM_TIMEOUT_MS", 8000));
  try {
    const applied = await setMode(env, fetchJson, mode);
    memo.delete("snapshot");
    memo.delete("ha:telemetry");
    console.log(JSON.stringify({ event: "mode_write", requested: mode, applied }));
    return jsonResponse({ mode: applied });
  } catch (e) {
    console.error(`ENERGY: mode write failed: ${e.message}`);
    return jsonResponse({ error: e.message }, 502);
  }
}

/* ------------------------------------------------------------------ router */

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const statePath = str(env, "STATE_PATH", "/api/state");
    const modePath = str(env, "MODE_PATH", "/api/battery/mode");

    let response;

    if (url.pathname === "/config.js") {
      response = configResponse(env);
    } else if (url.pathname === statePath) {
      response = request.method === "GET"
        ? await handleState(env, ctx, request)
        : jsonResponse({ error: "method not allowed" }, 405);
    } else if (url.pathname === modePath) {
      response = request.method === "POST"
        ? await handleModeWrite(env, request)
        : jsonResponse({ error: "method not allowed" }, 405);
    } else {
      response = await env.ASSETS.fetch(request);
    }

    response = new Response(response.body, response);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) response.headers.set(k, v);
    return response;
  },
};
