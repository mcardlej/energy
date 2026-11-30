/*
 * Amber Electric → the `price` block of the data contract.
 *
 * Credentials: AMBER_API_TOKEN (secret). AMBER_SITE_ID is optional: when it
 * is unset the Worker asks Amber for your sites and uses the active one.
 * Both are read from the Cloudflare environment and never leave the Worker.
 */
import { str, num } from "./env.js";

const API = "https://api.amber.com.au/v1";

/**
 * Cheapest run of consecutive forecast intervals on the general channel.
 * `slots` of 4 at 30-minute resolution is a two-hour window.
 */
export function cheapestWindow(intervals, slots = 4) {
  const f = intervals
    .filter((i) => i.type === "ForecastInterval" && i.channelType === "general")
    .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  if (f.length < slots) return null;

  let best = null;
  for (let i = 0; i + slots <= f.length; i++) {
    const win = f.slice(i, i + slots);
    const avg = win.reduce((s, x) => s + Number(x.perKwh || 0), 0) / slots;
    if (!best || avg < best.perKwh) {
      best = {
        start: win[0].startTime,
        end: win[slots - 1].endTime,
        perKwh: Number(avg.toFixed(1)),
      };
    }
  }
  return best;
}

let discoveredSite = null; // per isolate

async function findSite(token, fetchJson) {
  if (discoveredSite) return discoveredSite;
  const sites = await fetchJson(`${API}/sites`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!Array.isArray(sites) || !sites.length) throw new Error("no sites on this Amber account");
  const site = sites.find((s) => s.status === "active") || sites[0];
  discoveredSite = site.id;
  return discoveredSite;
}

/**
 * Buy and feed in prices for one day (YYYY-MM-DD), 30 minute intervals, for
 * working out what today's grid use cost and earned.
 */
export async function getDayPrices(env, fetchJson, date) {
  const token = str(env, "AMBER_API_TOKEN");
  if (!token) return null;
  const siteId = str(env, "AMBER_SITE_ID") || (await findSite(token, fetchJson));
  const list = await fetchJson(
    `${API}/sites/${encodeURIComponent(siteId)}/prices?startDate=${date}&endDate=${date}&resolution=30`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }
  );
  if (!Array.isArray(list)) throw new Error("unexpected day prices response");
  const feedSign = num(env, "AMBER_FEED_IN_SIGN", -1) >= 0 ? 1 : -1;
  const byStart = new Map();
  for (const i of list) {
    const start = Date.parse(i.startTime);
    if (!Number.isFinite(start)) continue;
    const row = byStart.get(start) || { start, end: Date.parse(i.endTime), buy: null, feedIn: null };
    if (i.channelType === "general") row.buy = Number(i.perKwh);
    if (i.channelType === "feedIn") row.feedIn = feedSign * Number(i.perKwh);
    byStart.set(start, row);
  }
  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

/**
 * Metered usage and cost for one day, straight from Amber (matches the
 * bill; includes GST; usually available the following day). Generation is
 * reported as negative kWh and negative cost.
 */
export async function getDayUsage(env, fetchJson, date) {
  const token = str(env, "AMBER_API_TOKEN");
  if (!token) return null;
  const siteId = str(env, "AMBER_SITE_ID") || (await findSite(token, fetchJson));
  const list = await fetchJson(
    `${API}/sites/${encodeURIComponent(siteId)}/usage?startDate=${date}&endDate=${date}&resolution=30`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }
  );
  if (!Array.isArray(list) || !list.length) return null;
  let importCost = 0, exportEarned = 0, importKwh = 0, exportKwh = 0, estimated = false;
  for (const i of list) {
    const kwh = Number(i.kwh) || 0, cost = Number(i.cost) || 0;
    if (i.quality && i.quality !== "billable") estimated = true;
    if (i.channelType === "feedIn") { exportKwh += Math.abs(kwh); exportEarned += -cost; }
    else { importKwh += kwh; importCost += cost; }
  }
  const r = (v) => Number(v.toFixed(1));
  return {
    date, importCost: r(importCost), exportEarned: r(exportEarned),
    net: r(exportEarned - importCost), importKwh: r(importKwh), exportKwh: r(exportKwh), estimated,
  };
}

export async function getPrice(env, fetchJson) {
  const token = str(env, "AMBER_API_TOKEN");
  if (!token) return null;
  const siteId = str(env, "AMBER_SITE_ID") || (await findSite(token, fetchJson));

  const next = num(env, "AMBER_FORECAST_INTERVALS", 24); // 12 hours at 30 minutes
  const url = `${API}/sites/${encodeURIComponent(siteId)}/prices/current?next=${next}&resolution=30`;

  const intervals = await fetchJson(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!Array.isArray(intervals)) throw new Error("unexpected response shape");

  const current = (ch) =>
    intervals.find((i) => i.type === "CurrentInterval" && i.channelType === ch);

  const general = current("general");
  const feed = current("feedIn");

  if (!general) throw new Error("no current general-channel interval");

  // Amber reports the feed-in channel from the customer-cost perspective, so
  // what you earn is normally the negation of perKwh. Flip with
  // AMBER_FEED_IN_SIGN=1 if your account reports it the other way — check
  // once against the Amber app.
  const feedSign = num(env, "AMBER_FEED_IN_SIGN", -1) >= 0 ? 1 : -1;

  // The next few hours, current interval first, for the forecast chart.
  const series = intervals
    .filter((i) => i.channelType === "general" && (i.type === "CurrentInterval" || i.type === "ForecastInterval"))
    .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime))
    .map((i) => ({
      start: i.startTime,
      end: i.endTime,
      perKwh: Number(Number(i.perKwh).toFixed(1)),
      descriptor: i.descriptor ?? null,
    }));

  return {
    descriptor: general.descriptor ?? null,
    buy: Number(general.perKwh),
    feedIn: feed ? Number((feedSign * Number(feed.perKwh)).toFixed(2)) : null,
    renewables: general.renewables ?? null,
    spike: Boolean(general.spikeStatus && general.spikeStatus !== "none"),
    forecast: cheapestWindow(intervals, num(env, "AMBER_FORECAST_SLOTS", 4)),
    series,
    // When we fetched it, not when the 30 minute interval began: the interval
    // start can be nearly half an hour old and would trip the stale banner.
    updatedAt: new Date().toISOString(),
    intervalStart: general.startTime || null,
    source: "amber",
  };
}
