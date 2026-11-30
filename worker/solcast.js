/*
 * Solcast rooftop solar forecast.
 *
 * Settings: SOLCAST_API_KEY (secret) and SOLCAST_SITE_IDS (text: one or more
 * rooftop site resource IDs from the Solcast toolkit, comma separated; one
 * per roof direction). Each site costs one API call per refresh and the free
 * home user plan allows about 10 calls a day, so the forecast is refreshed
 * at most 8 times a day across all sites, cached in Cloudflare's cache so
 * every isolate shares it.
 */
import { str } from "./env.js";

const API = "https://api.solcast.com.au";

export function solcastSites(env) {
  return (str(env, "SOLCAST_SITE_IDS", "") || "").split(/[\s,]+/).filter(Boolean);
}

/**
 * Cache lifetime. The free plan allows about 10 calls a day; one call per
 * site per day is kept for estimated actuals (calibration) and one spare, so
 * forecasts get floor((9 - sites) / sites) refreshes a day: every 3 hours
 * for one site, 8 hours for two.
 */
export function solcastTtlMs(env) {
  const sites = Math.max(1, solcastSites(env).length);
  const refreshes = Math.max(1, Math.floor((9 - sites) / sites));
  return Math.ceil(24 / refreshes) * 3600 * 1000;
}

async function sharedCache(key, ttlMs, fn) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const req = new Request(`https://solcast.cache/${encodeURIComponent(key)}`);
  if (cache) {
    const hit = await cache.match(req);
    if (hit) return hit.json();
  }
  const value = await fn();
  if (cache) {
    await cache.put(req, new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${Math.floor(ttlMs / 1000)}` },
    }));
  }
  return value;
}

/** Sum the forecasts of all sites into one 30 minute series. */
export async function getSolarForecast(env, fetchJson) {
  const key = str(env, "SOLCAST_API_KEY");
  const sites = solcastSites(env);
  if (!key || !sites.length) return null;

  return sharedCache(`forecast:${sites.join(",")}`, solcastTtlMs(env), async () => {
    const bySlot = new Map();
    for (const id of sites) {
      const res = await fetchJson(
        `${API}/rooftop_sites/${encodeURIComponent(id)}/forecasts?format=json&hours=48`,
        { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } }
      );
      for (const f of (res && res.forecasts) || []) {
        const end = Date.parse(f.period_end);
        if (!Number.isFinite(end)) continue;
        const mins = Number((String(f.period || "PT30M").match(/(\d+)M/) || [])[1]) || 30;
        const row = bySlot.get(end) || { end, start: end - mins * 60000, kw: 0, p10: 0, p90: 0 };
        row.kw += Number(f.pv_estimate) || 0;
        row.p10 += Number(f.pv_estimate10) || 0;
        row.p90 += Number(f.pv_estimate90) || 0;
        bySlot.set(end, row);
      }
    }
    const series = [...bySlot.values()].sort((a, b) => a.start - b.start).map((r) => ({
      start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString(),
      kw: Number(r.kw.toFixed(2)), p10: Number(r.p10.toFixed(2)), p90: Number(r.p90.toFixed(2)),
    }));
    return { series, fetchedAt: new Date().toISOString() };
  });
}

/**
 * Solcast's estimate of what the system produced over the past week, summed
 * per local day (kWh). One call per site, cached for a day.
 */
export async function getEstimatedActuals(env, fetchJson, tz, localDate) {
  const key = str(env, "SOLCAST_API_KEY");
  const sites = solcastSites(env);
  if (!key || !sites.length) return null;
  return sharedCache(`actuals:${sites.join(",")}:${localDate(tz)}`, 24 * 3600 * 1000, async () => {
    const days = {};
    for (const id of sites) {
      const res = await fetchJson(
        `${API}/rooftop_sites/${encodeURIComponent(id)}/estimated_actuals?format=json&hours=168`,
        { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } }
      );
      for (const a of (res && res.estimated_actuals) || []) {
        const end = Date.parse(a.period_end);
        if (!Number.isFinite(end)) continue;
        const mins = Number((String(a.period || "PT30M").match(/(\d+)M/) || [])[1]) || 30;
        const day = localDate(tz, end - mins * 60000);
        days[day] = (days[day] || 0) + (Number(a.pv_estimate) || 0) * mins / 60;
      }
    }
    return days;
  });
}

/**
 * Calibration: real output (Sigen, kWh per day) over Solcast's estimate for
 * the same complete days. Days under 2 kWh estimated are ignored; the
 * factor is clamped to 0.5 to 1.5 and needs at least 2 days.
 */
export function calibrationFactor(estimated, actual, today) {
  if (!estimated || !actual) return null;
  let est = 0, act = 0, n = 0;
  for (const [day, e] of Object.entries(estimated)) {
    if (day >= today || !(e >= 2) || !(actual[day] > 0)) continue;
    est += e; act += actual[day]; n++;
  }
  if (n < 2 || est <= 0) return null;
  return { factor: Number(Math.min(1.5, Math.max(0.5, act / est)).toFixed(3)), days: n };
}

/** Remaining today and tomorrow (kWh) in `tz`, plus the series. */
export function summariseForecast(fc, tz, localDate, calib) {
  if (!fc || !fc.series.length) return null;
  const k = calib ? calib.factor : 1;
  fc = { ...fc, series: fc.series.map((s) => ({ ...s, kw: Number((s.kw * k).toFixed(2)), p10: s.p10 * k, p90: s.p90 * k })) };
  const now = Date.now();
  const today = localDate(tz, now), tomorrow = localDate(tz, now + 864e5);
  let rest = 0, tom = 0, tom10 = 0, tom90 = 0;
  for (const s of fc.series) {
    const start = Date.parse(s.start), end = Date.parse(s.end);
    const h = (end - start) / 3.6e6;
    const day = localDate(tz, start);
    if (day === today && end > now) rest += s.kw * h * Math.min(1, (end - Math.max(start, now)) / (end - start));
    if (day === tomorrow) { tom += s.kw * h; tom10 += s.p10 * h; tom90 += s.p90 * h; }
  }
  const r = (v) => Number(v.toFixed(1));
  return {
    restOfToday: r(rest), tomorrow: r(tom), tomorrowLow: r(tom10), tomorrowHigh: r(tom90),
    series: fc.series.filter((s) => Date.parse(s.end) > now),
    updatedAt: fc.fetchedAt, source: "solcast",
    calibration: calib || null,
  };
}
