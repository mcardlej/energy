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

/** Cache lifetime: 8 refreshes a day, shared by all sites. */
export function solcastTtlMs(env) {
  const sites = Math.max(1, solcastSites(env).length);
  return Math.ceil((24 * sites) / 8) * 3600 * 1000;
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

/** Remaining today and tomorrow (kWh) in `tz`, plus the series. */
export function summariseForecast(fc, tz, localDate) {
  if (!fc || !fc.series.length) return null;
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
  };
}
