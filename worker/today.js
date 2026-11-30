/*
 * Today's totals and earnings.
 *
 * Sigen's System Historical Data (level Day) gives power through the day
 * (export and import in kW at short intervals). Amber's prices for the same
 * day give buy and feed in rates per 30 minutes. Multiplying one by the other
 * gives what the grid cost and earned today, the same idea as Amber's Live
 * page. Daily supply charges and Amber's membership fee are not included.
 */
import { str } from "./env.js";

/** Offset of `tz` from UTC at instant `ts`, in ms. */
function tzOffset(ts, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(ts).map((x) => [x.type, x.value])
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ts;
}

/** "2024-04-02 13:05" or "20240402 13:05", local to `tz`, to a UTC timestamp. */
export function zonedToUtc(s, tz) {
  const m = String(s).match(/^(\d{4})-?(\d{2})-?(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let utc = guess - tzOffset(guess, tz);
  const again = guess - tzOffset(utc, tz);
  if (again !== utc) utc = again; // daylight saving edge
  return utc;
}

/** Today's date (YYYY-MM-DD) in `tz`. */
export function localDate(tz, ts = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(ts);
}

export function timeZone(env) {
  return str(env, "TIME_ZONE", "Australia/Melbourne");
}

/**
 * Combine the day's power history with the day's prices.
 * `history` is { totals, items: [{ t, solar, load, battery, toGrid, fromGrid, soc }] }.
 * `prices` is [{ start, end, buy, feedIn }] or null.
 */
export function buildToday(history, prices, tz) {
  if (!history) return null;
  const { totals, items } = history;

  let earned = 0, spent = 0, priced = 0, gridKwh = 0, baseline = 0;
  // Fallback totals integrated from the points, for when Sigen's day totals
  // are missing.
  const sum = { solar: 0, exported: 0, imported: 0, consumed: 0, charged: 0, discharged: 0 };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const next = items[i + 1] || null;
    const prev = items[i - 1] || null;
    let dtH = next ? (next.t - it.t) / 3.6e6 : prev ? (it.t - prev.t) / 3.6e6 : 5 / 60;
    if (!(dtH > 0) || dtH > 1) dtH = 5 / 60;

    const exp = Math.max(0, it.toGrid || 0) * dtH;
    const imp = Math.max(0, it.fromGrid || 0) * dtH;
    gridKwh += exp + imp;
    sum.solar += Math.max(0, it.solar || 0) * dtH;
    sum.consumed += Math.max(0, it.load || 0) * dtH;
    sum.exported += exp;
    sum.imported += imp;
    sum.charged += Math.max(0, it.battery || 0) * dtH;
    sum.discharged += Math.max(0, -(it.battery || 0)) * dtH;
    // Amber intervals start one second past the boundary (12:00:01), so
    // compare on whole minutes.
    const p = prices && prices.find((x) => it.t >= x.start - (x.start % 60000) && it.t < x.end);
    if (!p) continue;
    priced += exp + imp;
    if (p.feedIn !== null) earned += exp * p.feedIn;
    if (p.buy !== null) {
      spent += imp * p.buy;
      // What the home's use would have cost with no solar or battery.
      baseline += Math.max(0, it.load || 0) * dtH * p.buy;
    }
  }

  // Down sample to 15 minute points for the day chart.
  const series = [];
  let bucket = null;
  for (const it of items) {
    const key = Math.floor(it.t / 9e5);
    if (!bucket || bucket.key !== key) {
      if (bucket) series.push(close(bucket));
      bucket = { key, n: 0, solar: 0, load: 0, grid: 0, battery: 0, soc: null };
    }
    bucket.n++;
    bucket.solar += it.solar || 0;
    bucket.load += it.load || 0;
    bucket.grid += (it.fromGrid || 0) - (it.toGrid || 0);
    bucket.battery += it.battery || 0;
    if (it.soc !== null && it.soc !== undefined) bucket.soc = it.soc;
  }
  if (bucket) series.push(close(bucket));

  const date = localDate(tz);
  const has = items.length > 0;
  const pick = (k) => (totals[k] !== null && totals[k] !== undefined ? totals[k] : has ? Number(sum[k].toFixed(1)) : null);
  const consumed = pick("consumed");
  const imported = pick("imported");

  return {
    solar: pick("solar"),
    exported: pick("exported"),
    imported,
    consumed,
    charged: pick("charged"),
    discharged: pick("discharged"),
    selfPowered: consumed > 0 && imported !== null
      ? Math.round(Math.max(0, Math.min(1, 1 - imported / consumed)) * 100)
      : null,
    // Cents. Null when Amber is not connected.
    earned: prices ? Number(earned.toFixed(1)) : null,
    spent: prices ? Number(spent.toFixed(1)) : null,
    net: prices ? Number((earned - spent).toFixed(1)) : null,
    baseline: prices ? Number(baseline.toFixed(1)) : null,
    // Saved = what the home would have cost from the grid, minus what the
    // grid actually cost after export earnings.
    saved: prices ? Number((baseline - (spent - earned)).toFixed(1)) : null,
    pricedShare: gridKwh > 0 ? Number((priced / gridKwh).toFixed(2)) : null,
    dayStart: new Date(zonedToUtc(`${date} 00:00`, tz)).toISOString(),
    series,
    updatedAt: new Date().toISOString(),
    source: "sigen cloud",
  };
}

function close(b) {
  const r = (v) => Number((v / b.n).toFixed(2));
  return { t: new Date(b.key * 9e5).toISOString(), solar: r(b.solar), load: r(b.load), grid: r(b.grid), battery: r(b.battery), soc: b.soc };
}

/** Car charging today: energy, and cost at Amber's buy price when known. */
export function buildCar(car, prices) {
  if (!car) return null;
  let cost = null;
  if (prices && car.points.length > 1) {
    cost = 0;
    for (let i = 0; i < car.points.length; i++) {
      const pt = car.points[i], next = car.points[i + 1], prev = car.points[i - 1];
      let dtH = next ? (next.t - pt.t) / 3.6e6 : prev ? (pt.t - prev.t) / 3.6e6 : 0;
      if (!(dtH > 0) || dtH > 1) dtH = 5 / 60;
      const p = prices.find((x) => pt.t >= x.start - (x.start % 60000) && pt.t < x.end);
      if (p && p.buy !== null) cost += pt.kw * dtH * p.buy;
    }
    cost = Number(cost.toFixed(1));
  }
  return { kwh: car.kwh, cost };
}
