/*
 * Home Energy dashboard: front end.
 *
 * Renders one normalised JSON document (see README, "The data contract").
 * It knows nothing about Amber, Sigenergy or Polestar; the Worker fetches
 * those, normalises them, and serves the result at `${apiBaseUrl}${statePath}`.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ config */

  var DEFAULTS = {
    apiBaseUrl: "",
    statePath: "/api/state",
    modePath: "/api/battery/mode",
    demo: false,
    demoPath: "mock/state.json",
    refreshSeconds: 30,
    requestTimeoutMs: 10000,
    staleAfterSeconds: { site: 300, battery: 300, price: 900, vehicle: 5400, forecast: 43200 },
    readOnly: false,
    locale: null,
    timeZone: null,
    priceUnit: "c/kWh",
  };

  var CFG = Object.assign({}, DEFAULTS, window.ENERGY_CONFIG || {});
  CFG.refreshSeconds = Math.max(5, Number(CFG.refreshSeconds) || 30);

  var STALE = (function (v) {
    if (typeof v === "number" && isFinite(v)) return { site: v, battery: v, price: v, vehicle: v };
    return Object.assign({}, DEFAULTS.staleAfterSeconds, v || {});
  })(CFG.staleAfterSeconds);

  var STATE_URL = CFG.demo ? CFG.demoPath : CFG.apiBaseUrl + CFG.statePath;
  var MODE_URL = CFG.apiBaseUrl + CFG.modePath;
  var EPS = 0.05;

  /* --------------------------------------------------------------- utilities */

  var $ = function (id) { return document.getElementById(id); };

  function num(v) {
    var n = typeof v === "string" ? parseFloat(v) : v;
    return typeof n === "number" && isFinite(n) ? n : null;
  }

  /** Signed with a true minus sign: Amber prices go negative and must say so. */
  function fmt(v, digits) {
    if (v === null || v === undefined) return "—";
    var s = v.toFixed(digits === undefined ? 1 : digits);
    return s.charAt(0) === "-" ? "−" + s.slice(1) : s;
  }
  function fmtAbs(v, digits) {
    if (v === null || v === undefined) return "—";
    return Math.abs(v).toFixed(digits === undefined ? 1 : digits);
  }
  function signedFmt(v, digits) {
    if (v === null || v === undefined) return "—";
    var s = v > EPS ? "+" : v < -EPS ? "−" : "";
    return s + Math.abs(v).toFixed(digits === undefined ? 1 : digits);
  }
  function text(el, value) { if (el && el.textContent !== value) el.textContent = value; }
  /** "1h 15m", "45m", "2d" */
  function short(secs) {
    if (secs === null || secs === undefined || secs < 0) return "—";
    var m = Math.round(secs / 60), h = Math.floor(m / 60);
    if (h >= 48) return Math.round(h / 24) + "d";
    return h ? h + "h " + (m % 60) + "m" : m + "m";
  }

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  var hourFmt = new Intl.DateTimeFormat(CFG.locale || undefined, {
    hour: "numeric", minute: "2-digit", timeZone: CFG.timeZone || undefined,
  });
  var hourShort = new Intl.DateTimeFormat(CFG.locale || undefined, {
    hour: "numeric", timeZone: CFG.timeZone || undefined,
  });

  function parseTime(v) {
    if (!v) return null;
    var t = Date.parse(v);
    return isNaN(t) ? null : t;
  }

  function relative(ts) {
    if (!ts) return "unknown";
    var secs = Math.round((Date.now() - ts) / 1000);
    if (secs < 45) return "just now";
    if (secs < 5400) return Math.round(secs / 60) + " min ago";
    if (secs < 86400) return Math.round(secs / 3600) + " hr ago";
    return Math.round(secs / 86400) + " d ago";
  }

  function duration(secs) {
    if (secs === null || secs === undefined || secs < 0) return "—";
    var h = Math.floor(secs / 3600);
    var m = Math.round((secs % 3600) / 60);
    if (m === 60) { h += 1; m = 0; }
    if (h === 0) return m + " min";
    if (h >= 48) return Math.round(h / 24) + " days";
    return m ? h + " hr " + m + " min" : h + " hr";
  }

  /* ------------------------------------------------------- toast and banner */

  var toastEl = $("toast");
  var toastTimer;
  function showToast(msg, level) {
    toastEl.textContent = msg;
    toastEl.dataset.level = level || "info";
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 3600);
  }
  function announce(msg) { text($("liveRegion"), msg); }

  var bannerEl = $("banner");
  function showBanner(title, detail, level) {
    text($("bannerTitle"), title);
    text($("bannerDetail"), detail || "");
    bannerEl.dataset.level = level || "warn";
    bannerEl.hidden = false;
  }
  function hideBanner() { bannerEl.hidden = true; }

  /* -------------------------------------------------------------- networking */

  function request(url, options) {
    var opts = options || {};
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, CFG.requestTimeoutMs);

    return fetch(url, {
      method: opts.method || "GET",
      headers: Object.assign({ Accept: "application/json" },
        opts.body ? { "Content-Type": "application/json" } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      // The Cloudflare Access cookie. Never ship bearer tokens in this file.
      credentials: "same-origin",
      cache: "no-store",
      signal: ctrl.signal,
    }).then(function (res) {
      // The service worker marks a response replayed from its cache.
      var offline = res.headers.get("X-Energy-Offline") === "1";
      if (!res.ok) {
        var err = new Error("HTTP " + res.status);
        err.status = res.status;
        throw err;
      }
      // Cloudflare Access answers an expired session with a login page.
      var type = res.headers.get("Content-Type") || "";
      if (type.indexOf("json") === -1) {
        var e = new Error("Not JSON");
        e.status = 401;
        throw e;
      }
      return res.json().then(function (body) {
        if (body && offline) body.__offline = true;
        return body;
      });
    }).catch(function (err) {
      if (err.name === "AbortError") {
        var t = new Error("Request timed out after " + CFG.requestTimeoutMs + " ms");
        t.kind = "timeout";
        throw t;
      }
      throw err;
    }).finally(function () { clearTimeout(timer); });
  }

  function describeError(err) {
    if (err.kind === "timeout") return "The backend did not respond in time.";
    if (err.status === 401 || err.status === 403) return "Not signed in. Close and reopen the app to sign in again.";
    if (err.status === 404) return "Endpoint not found at " + STATE_URL + ".";
    if (err.status === 429) return "Rate limited. Backing off.";
    if (err.status >= 500) return "Backend error (" + err.status + ").";
    if (err.status) return "Backend returned " + err.status + ".";
    if (!navigator.onLine) return "This device is offline.";
    return "Could not reach the backend.";
  }

  /* -------------------------------------------------------------- normalising */

  var DESCRIPTORS = {
    extremely_low: "Extremely low", very_low: "Very low", low: "Low",
    neutral: "Neutral", high: "High", spike: "Spike",
  };

  function descriptorKey(d) {
    if (!d) return "neutral";
    var k = String(d).replace(/([a-z])([A-Z])/g, "$1_$2").replace(/\s+/g, "_").toLowerCase();
    if (k === "extremelylow") k = "extremely_low";
    if (k === "verylow") k = "very_low";
    return DESCRIPTORS[k] ? k : "neutral";
  }

  function normalise(raw) {
    if (!raw || typeof raw !== "object") throw new Error("Malformed payload");
    var price = raw.price || {};
    var site = raw.site || {};
    var batt = raw.battery || {};
    var car = raw.vehicle || {};
    var today = raw.today || {};
    var fallback = parseTime(raw.updatedAt);

    return {
      updatedAt: fallback || Date.now(),
      yesterday: raw.yesterday && typeof raw.yesterday === "object" ? {
        date: raw.yesterday.date || null, net: num(raw.yesterday.net),
        fixed: num(raw.yesterday.fixed), netAfterFixed: num(raw.yesterday.netAfterFixed),
        importCost: num(raw.yesterday.importCost), exportEarned: num(raw.yesterday.exportEarned),
        estimated: !!raw.yesterday.estimated,
      } : null,
      health: Array.isArray(raw.health) ? raw.health : null,
      solar: raw.solar && Array.isArray(raw.solar.series) ? {
        restOfToday: num(raw.solar.restOfToday), tomorrow: num(raw.solar.tomorrow),
        tomorrowLow: num(raw.solar.tomorrowLow), tomorrowHigh: num(raw.solar.tomorrowHigh),
        updatedAt: parseTime(raw.solar.updatedAt),
        calibration: raw.solar.calibration ? { factor: num(raw.solar.calibration.factor), days: num(raw.solar.calibration.days) } : null,
        series: raw.solar.series.map(function (x) { return { start: parseTime(x.start), end: parseTime(x.end), kw: num(x.kw) }; })
          .filter(function (x) { return x.start && x.kw !== null; }),
      } : null,
      offline: !!raw.__offline,
      errors: Array.isArray(raw.errors) ? raw.errors : [],
      price: {
        present: !!raw.price,
        descriptor: descriptorKey(price.descriptor),
        buy: num(price.buy),
        feedIn: num(price.feedIn),
        renewables: num(price.renewables),
        spike: !!price.spike,
        forecast: price.forecast ? {
          start: parseTime(price.forecast.start),
          end: parseTime(price.forecast.end),
          perKwh: num(price.forecast.perKwh),
        } : null,
        series: Array.isArray(price.series) ? price.series.map(function (s) {
          return { start: parseTime(s.start), end: parseTime(s.end), perKwh: num(s.perKwh), descriptor: descriptorKey(s.descriptor) };
        }).filter(function (s) { return s.start && s.perKwh !== null; }) : [],
        updatedAt: parseTime(price.updatedAt) || fallback,
        source: price.source || null,
      },
      site: {
        solar: num(site.solar), load: num(site.load),
        battery: num(site.battery),   // + charging, − discharging
        grid: num(site.grid),         // + importing, − exporting
        car: num(site.car),
        updatedAt: parseTime(site.updatedAt) || fallback,
        source: site.source || null,
      },
      battery: {
        soc: num(batt.soc), energy: num(batt.energy), capacity: num(batt.capacity), power: num(batt.power),
        mode: batt.mode || null,
        modes: Array.isArray(batt.modes) ? batt.modes.filter(function (m) { return m && m.id; }) : [],
        secondsToFull: num(batt.secondsToFull),
        secondsToEmpty: num(batt.secondsToEmpty),
        readOnly: !!batt.readOnly,
        updatedAt: parseTime(batt.updatedAt) || fallback,
        source: batt.source || null,
      },
      vehicle: {
        name: car.name || "Vehicle",
        soc: num(car.soc), rangeKm: num(car.rangeKm),
        pluggedIn: !!car.pluggedIn, charging: !!car.charging, power: num(car.power),
        readOnly: car.readOnly !== false,
        updatedAt: parseTime(car.updatedAt) || fallback,
        source: car.source || null,
        present: !!raw.vehicle && num(car.soc) !== null,
      },
      today: {
        solar: num(today.solar), exported: num(today.exported),
        imported: num(today.imported), consumed: num(today.consumed),
        charged: num(today.charged), discharged: num(today.discharged),
        selfPowered: num(today.selfPowered),
        earned: num(today.earned), spent: num(today.spent), net: num(today.net),
        saved: num(today.saved), baseline: num(today.baseline), fixed: num(today.fixed),
        car: today.car ? { kwh: num(today.car.kwh), cost: num(today.car.cost) } : null,
        pricedShare: num(today.pricedShare),
        dayStart: parseTime(today.dayStart),
        updatedAt: parseTime(today.updatedAt),
        series: Array.isArray(today.series) ? today.series.map(function (x) {
          return { t: parseTime(x.t), solar: num(x.solar), load: num(x.load), grid: num(x.grid), soc: num(x.soc) };
        }).filter(function (x) { return x.t; }) : [],
      },
    };
  }

  /** Demo only: move sample timestamps onto today's clock. */
  function rebaseDemo(raw) {
    var base = parseTime(raw.updatedAt);
    if (!base) return raw;
    var offset = Date.now() - base - 60000;
    (function walk(o) {
      Object.keys(o).forEach(function (k) {
        var v = o[k];
        if (v && typeof v === "object") return walk(v);
        if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
          var t = parseTime(v);
          if (t) o[k] = new Date(t + offset).toISOString();
        }
      });
    })(raw);
    return raw;
  }

  /* --------------------------------------------------------------- rendering */

  var current = null;
  var pendingMode = null;

  function tintFor(key) { return "var(--amber-" + key + ")"; }

  function renderPrice(p) {
    var key = p.spike ? "spike" : p.descriptor;
    $("priceTag").style.setProperty("--tint", tintFor(key));
    text($("priceDescriptor"), p.present ? DESCRIPTORS[key] + " price" : "Prices not connected");
    text($("priceBuy"), fmt(p.buy));
    text($("priceFeedIn"), fmt(p.feedIn));
    text($("priceBuyUnit"), CFG.priceUnit);
    text($("priceFeedInUnit"), CFG.priceUnit);
    text($("priceRenewables"), p.renewables === null ? "—" : Math.round(p.renewables).toString());
    text($("priceForecast"), p.forecast && p.forecast.start && p.forecast.perKwh !== null
      ? hourShort.format(p.forecast.start) + " to " + hourShort.format(p.forecast.end || p.forecast.start) + " · " + fmt(p.forecast.perKwh, 0) + "c"
      : "—");
    renderChart(p);
    renderSolar(current && current.solar);
  }

  function renderSolar(sol) {
    var line = $("solarLine");
    line.hidden = !sol || sol.tomorrow === null;
    if (line.hidden) return;
    var parts = [];
    if (sol.restOfToday > 0.1) parts.push(fmtAbs(sol.restOfToday, 0) + " kWh more today");
    parts.push(fmtAbs(sol.tomorrow, 0) + " kWh tomorrow");
    text($("solarText"), parts.join(" · "));
    var c = sol.calibration;
    $("solarLine").title = c && c.factor
      ? "Adjusted to your system: it has made " + Math.round(c.factor * 100) + "% of Solcast's estimate over the last " + c.days + " days."
      : "Solcast forecast (not yet adjusted to your system).";
  }

  var SVGNS = "http://www.w3.org/2000/svg";
  function el(name, attrs) {
    var n = document.createElementNS(SVGNS, name);
    Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    return n;
  }

  /** Bar chart of the price series. Bars coloured by Amber's rating. */
  function renderChart(p) {
    var card = $("forecastCard");
    var s = p.series;
    card.hidden = s.length < 2;
    if (card.hidden) return;

    var box = $("forecastChart");
    var W = Math.max(200, box.clientWidth || 340), H = Math.max(100, box.clientHeight || 132), top = 14, bottom = 20;
    var vals = s.map(function (x) { return x.perKwh; });
    var max = Math.max.apply(null, vals.concat([0]));
    var min = Math.min.apply(null, vals.concat([0]));
    var span = max - min || 1;
    var y = function (v) { return top + (max - v) / span * (H - top - bottom); };
    var bw = W / s.length;

    var svg = el("svg", { viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none" });

    svg.appendChild(el("line", { class: "zero", x1: 0, x2: W, y1: y(0), y2: y(0) }));

    // Solar forecast as a soft curve behind the bars, on its own kW scale.
    var sol = current && current.solar;
    var t0 = s[0].start, t1 = s[s.length - 1].end || s[s.length - 1].start;
    if (sol && t1 > t0) {
      var pts = sol.series.filter(function (x) { return x.end > t0 && x.start < t1; });
      var peak = Math.max.apply(null, pts.map(function (x) { return x.kw; }).concat([0]));
      if (pts.length > 1 && peak > 0.05) {
        var sx = function (t) { return clamp((t - t0) / (t1 - t0), 0, 1) * W; };
        var sy = function (v) { return (H - bottom) - v / peak * (H - bottom - top); };
        var line = pts.map(function (x, i) { return (i ? "L" : "M") + sx((x.start + x.end) / 2).toFixed(1) + " " + sy(x.kw).toFixed(1); }).join(" ");
        var first = sx((pts[0].start + pts[0].end) / 2).toFixed(1), last = sx((pts[pts.length - 1].start + pts[pts.length - 1].end) / 2).toFixed(1);
        svg.appendChild(el("path", { class: "sun", d: line + " L" + last + " " + (H - bottom) + " L" + first + " " + (H - bottom) + " Z" }));
        svg.appendChild(el("path", { class: "sun-line", d: line }));
      }
    }

    s.forEach(function (x, i) {
      var y0 = y(Math.max(0, x.perKwh)), y1 = y(Math.min(0, x.perKwh));
      var bar = el("rect", {
        class: "fbar", x: i * bw + 1.5, width: Math.max(1, bw - 3),
        y: y0, height: Math.max(1.5, y1 - y0),
        fill: tintFor(x.descriptor), opacity: i === 0 ? 1 : 0.7,
      });
      var t = el("title", {});
      t.textContent = hourFmt.format(x.start) + ": " + fmt(x.perKwh) + " " + CFG.priceUnit;
      bar.appendChild(t);
      svg.appendChild(bar);
      if (i % 4 === 0) {
        var lbl = el("text", { class: "axis", x: i * bw + 2, y: H - 4 });
        lbl.textContent = i === 0 ? "Now" : hourShort.format(x.start);
        svg.appendChild(lbl);
      }
    });
    var maxLbl = el("text", { class: "axis", x: W, y: 10, "text-anchor": "end" });
    maxLbl.textContent = fmt(max, 0) + "c";
    svg.appendChild(maxLbl);

    var host = $("forecastChart");
    host.textContent = "";
    host.appendChild(svg);
    var last = s[s.length - 1];
    text($("forecastRange"), "to " + hourFmt.format(last.end || last.start));
    host.setAttribute("aria-label", "Price forecast: " + s.map(function (x) {
      return hourShort.format(x.start) + " " + fmt(x.perKwh) + " cents";
    }).join(", "));
  }

  /** One plain sentence about what the house is doing right now. */
  function summarise(st) {
    var s = st.site, b = st.battery, parts = [];
    if (s.solar === null && s.grid === null) {
      return st.price.present ? "Telemetry is not connected yet; prices are live." : "Waiting for data.";
    }
    var solar = s.solar || 0, grid = s.grid || 0, batt = s.battery || 0;
    if (solar > EPS && grid <= EPS) parts.push("Solar is covering the house");
    else if (solar > EPS) parts.push("Solar is making " + fmtAbs(solar) + " kW");
    else if (batt < -EPS) parts.push("Running on the battery");
    else if (grid > EPS) parts.push("Running on the grid");
    if (batt > EPS) parts.push("charging the battery");
    else if (batt < -EPS && solar > EPS) parts.push("topping up from the battery");
    if (grid < -EPS) parts.push("exporting " + fmtAbs(grid) + " kW");
    else if (grid > EPS && (solar > EPS || batt < -EPS)) parts.push("importing " + fmtAbs(grid) + " kW");
    var out = parts.join(", ").replace(/, ([^,]*)$/, " and $1");
    if (b.soc !== null) out += ". Battery " + Math.round(b.soc) + "%";
    if (st.price.spike) out += ". Price spike now";
    return out + ".";
  }

  /* ------------------------------------------------------- power flow */

  var COLOURS = {
    solar: "var(--solar)", battery: "var(--battery)", grid: "var(--grid-in)",
    home: "var(--ink-mute)", car: "var(--car)", export: "var(--grid-out)",
  };

  /**
   * Split live power into source to use flows. Solar serves the house first,
   * then the car, then the battery, then the grid; the battery serves the
   * house and car before exporting; the grid fills whatever is left.
   */
  function flows(s) {
    var batt = s.battery || 0, grid = s.grid || 0;
    var src = { solar: Math.max(0, s.solar || 0), battery: Math.max(0, -batt), grid: Math.max(0, grid) };
    var dst = { home: Math.max(0, s.load || 0), car: Math.max(0, s.car || 0), battery: Math.max(0, batt), "export": Math.max(0, -grid) };
    var rules = [["solar", ["home", "car", "battery", "export"]], ["battery", ["home", "car", "export"]], ["grid", ["home", "car", "battery"]]];
    var out = [];
    rules.forEach(function (r) {
      r[1].forEach(function (to) {
        var f = Math.min(src[r[0]], dst[to]);
        if (f > 0.02) { out.push({ from: r[0], to: to, kw: f }); src[r[0]] -= f; dst[to] -= f; }
      });
    });
    return out;
  }

  function renderFlow(s, b) {
    var host = $("sankey");
    var list = flows(s);
    var soc = b.soc === null ? "" : " " + Math.round(b.soc) + "%";
    var NAMES = {
      L: { solar: "Solar", battery: "Battery" + soc, grid: "Grid" },
      R: { home: "Home", car: "Car", battery: "Battery" + soc, "export": "Grid export" },
    };
    var W = 360, X1 = 104, X2 = 256, BAR = 8, TOP = 6, AVAIL = 190, GAP = 14;

    var svg = el("svg", { viewBox: "0 0 " + W + " " + (AVAIL + TOP * 2 + 10) });
    var total = list.reduce(function (a, f) { return a + f.kw; }, 0);
    if (total < 0.05) {
      var t = el("text", { class: "idle", x: W / 2, y: 100, "text-anchor": "middle" });
      t.textContent = "Nothing flowing right now";
      svg.appendChild(t);
      host.textContent = ""; host.appendChild(svg);
      text($("flowFoot"), "");
      return;
    }

    function column(side, order) {
      var nodes = order.map(function (k) {
        var sum = list.filter(function (f) { return (side === "L" ? f.from : f.to) === k; })
          .reduce(function (a, f) { return a + f.kw; }, 0);
        return { key: k, kw: sum };
      }).filter(function (n) { return n.kw > 0.02; });
      var scale = (AVAIL - GAP * (nodes.length - 1)) / total;
      var height = nodes.reduce(function (a, n) { return a + n.kw * scale; }, 0) + GAP * (nodes.length - 1);
      var y = TOP + (AVAIL - height) / 2;
      nodes.forEach(function (n) { n.y = y; n.h = Math.max(3, n.kw * scale); n.cursor = y; y += n.h + GAP; });
      return { nodes: nodes, scale: scale };
    }
    var L = column("L", ["solar", "battery", "grid"]);
    var R = column("R", ["home", "car", "battery", "export"]);
    var scale = Math.min(L.scale, R.scale);
    var find = function (col, k) { return col.nodes.find(function (n) { return n.key === k; }); };

    // Ribbons first so nodes and labels sit on top.
    var mid = (X1 + X2) / 2;
    list.forEach(function (f) {
      var a = find(L, f.from), z = find(R, f.to);
      var w = Math.max(2, f.kw * scale);
      var y0 = a.cursor, y1 = z.cursor;
      a.cursor += w; z.cursor += w;
      var col = f.from === "grid" ? COLOURS.grid : COLOURS[f.from];
      svg.appendChild(el("path", {
        class: "ribbon", fill: col,
        d: "M" + X1 + " " + y0 + " C" + mid + " " + y0 + " " + mid + " " + y1 + " " + X2 + " " + y1 +
           " L" + X2 + " " + (y1 + w) + " C" + mid + " " + (y1 + w) + " " + mid + " " + (y0 + w) + " " + X1 + " " + (y0 + w) + " Z",
      }));
      var c0 = y0 + w / 2, c1 = y1 + w / 2;
      var stream = el("path", {
        class: "stream", stroke: col, "stroke-width": Math.min(3, Math.max(1.5, w / 4)).toFixed(1),
        d: "M" + X1 + " " + c0 + " C" + mid + " " + c0 + " " + mid + " " + c1 + " " + X2 + " " + c1,
      });
      stream.style.setProperty("--speed", clamp(2.2 / Math.max(f.kw, 0.25), 0.4, 2.2).toFixed(2) + "s");
      svg.appendChild(stream);
      if (w >= 16) {
        var lbl = el("text", { class: "s-flow", x: mid, y: (c0 + c1) / 2 + 4, "text-anchor": "middle" });
        lbl.textContent = fmtAbs(f.kw) + " kW";
        svg.appendChild(lbl);
      }
    });

    // Nodes and labels. Labels keep at least 34px apart so small nodes stay readable.
    function draw(col, side) {
      var last = -Infinity;
      col.nodes.forEach(function (n) {
        var colour = side === "L" && n.key === "grid" ? COLOURS.grid : COLOURS[n.key];
        svg.appendChild(el("rect", { class: "node", x: side === "L" ? X1 - BAR : X2, y: n.y, width: BAR, height: n.h, fill: colour }));
        var cy = Math.max(n.y + n.h / 2, last + 34);
        last = cy;
        var x = side === "L" ? X1 - BAR - 8 : X2 + BAR + 8;
        var anchor = side === "L" ? "end" : "start";
        var name = el("text", { class: "s-name", x: x, y: cy - 4, "text-anchor": anchor });
        name.textContent = NAMES[side][n.key];
        var val = el("text", { class: "s-val", x: x, y: cy + 15, "text-anchor": anchor });
        val.textContent = fmtAbs(n.kw) + " kW";
        svg.appendChild(name); svg.appendChild(val);
      });
    }
    draw(L, "L"); draw(R, "R");

    host.textContent = "";
    host.appendChild(svg);
    host.setAttribute("aria-label", "Power flow: " + list.map(function (f) {
      return NAMES.L[f.from] + " to " + NAMES.R[f.to] + " " + fmtAbs(f.kw) + " kilowatts";
    }).join(", "));

    // Self powered right now: share of home and car not met by the grid.
    var use = list.filter(function (f) { return f.to === "home" || f.to === "car"; })
      .reduce(function (a, f) { return a + f.kw; }, 0);
    var fromGrid = list.filter(function (f) { return f.from === "grid" && f.to !== "battery"; })
      .reduce(function (a, f) { return a + f.kw; }, 0);
    text($("flowFoot"), use > 0.05 ? "Self powered right now: " + Math.round(clamp(1 - fromGrid / use, 0, 1) * 100) + "%" : "");
  }

  /** "Earning 9c/hr" or "Costing $1.24/hr" from live grid power and price. */
  function renderRate(st) {
    var box = $("liveRate"), g = st.site.grid, p = st.price;
    if (g === null || p.buy === null) { box.hidden = true; return; }
    box.hidden = false;
    var cents, what;
    if (g > EPS) { cents = -g * p.buy; what = "importing " + fmtAbs(g) + " kW"; }
    else if (g < -EPS && p.feedIn !== null) { cents = -g * p.feedIn; what = "exporting " + fmtAbs(g) + " kW"; }
    else { box.hidden = true; return; }
    box.dataset.kind = cents >= 0 ? "earn" : "cost";
    text($("liveRateText"), (cents >= 0 ? "Earning " : "Costing ") + money(cents) + "/hr · " + what);
  }

  /**
   * One heads up line, most important first: negative prices, then a
   * coming spike with how long the battery could carry the house.
   */
  var ICONS = {
    warn: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
    up: "M3 17l6-6 4 4 8-8M14 7h7v7",
    tick: "M20 6 9 17l-5-5",
    sun: "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  };

  /**
   * One short heads up: negative prices first, then a coming spike with how
   * long the battery could carry the house. The full sentence goes in the
   * tooltip and for screen readers.
   */
  function renderAlert(st) {
    var box = $("alert"), p = st.price, b = st.battery, a = null;
    if (p.buy !== null && p.buy < 0) {
      a = { level: "good", icon: "tick", text: "You're getting paid to use electricity!",
        full: "The price is negative: you are paid " + fmtAbs(p.buy) + "c for each kWh you use right now." };
    } else if (p.feedIn !== null && p.feedIn < 0) {
      // Not exporting while feed in is negative means the system is holding
      // solar back; still exporting means it is costing money.
      var exporting = (st.site.grid || 0) < -EPS;
      a = { level: exporting ? "bad" : "info", icon: exporting ? "warn" : "sun", text: exporting ? "Exporting at a cost" : "Solar being curtailed",
        full: "Feed in is negative: sending solar to the grid costs " + fmtAbs(p.feedIn) + "c per kWh right now. Using it at home is better." };
    } else if (p.series.length > 1 && p.buy !== null) {
      var threshold = Math.max(40, p.buy * 3);
      var spike = p.series.slice(1).find(function (x) { return x.descriptor === "spike" || x.perKwh >= threshold; });
      if (spike) {
        var cover = "";
        if (b.soc !== null && b.capacity) {
          var hrs = (b.capacity * b.soc / 100) / Math.max(0.3, st.site.load || 0);
          cover = hrs >= 24 ? "1 day+" : hrs >= 1.5 ? "~" + Math.round(hrs) + "h" : "~" + Math.max(10, Math.round(hrs * 6) * 10) + "m";
        }
        a = { level: "bad", icon: "up",
          text: "Spike warning! " + fmt(spike.perKwh, 0) + "c at " + hourShort.format(spike.start),
          full: "Price rises to " + fmt(spike.perKwh, 0) + "c at " + hourFmt.format(spike.start) + "." +
            (cover ? " At the current use your battery (" + Math.round(b.soc) + "%) covers " + cover.replace("~", "about ") + "." : "") };
      }
    }
    box.hidden = !a;
    if (!a) return;
    box.dataset.level = a.level;
    $("alertIcon").setAttribute("d", ICONS[a.icon]);
    text($("alertText"), a.text);
    box.title = a.full;
    box.setAttribute("aria-label", a.full);
  }

  function money(c) {
    c = Math.abs(c);
    return c >= 100 ? "$" + (c / 100).toFixed(2) : Math.round(c) + "c";
  }

  function renderBattery(b) {
    var soc = b.soc === null ? null : clamp(b.soc, 0, 100);
    text($("battSoc"), soc === null ? "—" : Math.round(soc).toString());
    $("battBar").style.width = (soc || 0) + "%";
    var p = b.power, l1 = "—", l2 = "";
    if (p !== null && p > EPS) { l1 = "Charging " + fmtAbs(p) + " kW"; if (soc < 100 && b.secondsToFull) l2 = "Full in " + short(b.secondsToFull); }
    else if (p !== null && p < -EPS) { l1 = "Using " + fmtAbs(p) + " kW"; if (b.secondsToEmpty) l2 = short(b.secondsToEmpty) + " left"; }
    else if (p !== null) l1 = soc === 100 ? "Full" : "Idle";
    var sub = $("battSub");
    sub.textContent = "";
    [l1, l2].filter(Boolean).forEach(function (t) { var e = document.createElement("span"); e.textContent = t; sub.appendChild(e); });
    renderModes(b);
  }

  function modeLabel(b, id) {
    var m = b.modes.find(function (x) { return x.id === id; });
    return m ? (m.label || m.id) : id ? String(id).replace(/_/g, " ") : "—";
  }

  function writable(b) { return !CFG.readOnly && !b.readOnly && b.modes.length > 0; }

  function renderModes(b) {
    var active = pendingMode || b.mode;
    text($("modeCurrent"), pendingMode ? "Switching to " + modeLabel(b, pendingMode) : modeLabel(b, active));
    text($("modeLabel"), b.modes.length === 0 ? "Operating mode · not reported"
      : writable(b) || CFG.demo ? "Operating mode" : "Operating mode · read only");
    // Only shown when a source reports modes (Home Assistant). With the Sigen
    // cloud source, or a battery run by a VPP such as Amber, there is nothing
    // to show or change here.
    $("modeOpen").hidden = b.modes.length === 0;
    $("modeOpen").disabled = b.modes.length === 0 || pendingMode !== null;
  }

  /* --------------------------------------------------------- mode sheet */

  var sheet = $("modeSheet");
  var chosen = null;

  function openSheet() {
    if (!current) return;
    var b = current.battery;
    var group = $("modeGroup");
    group.textContent = "";
    chosen = null;
    var canWrite = writable(b) && !CFG.demo;
    text($("sheetNote"), CFG.demo ? "Sample data: nothing will be sent."
      : canWrite ? "This changes how your inverter runs. You will be asked to confirm."
      : "Mode changes are switched off on the server (ALLOW_WRITES).");

    b.modes.forEach(function (m) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "opt";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", m.id === b.mode ? "true" : "false");
      var name = document.createElement("span");
      name.textContent = m.label || m.id;
      btn.appendChild(name);
      if (m.id === b.mode) {
        var cur = document.createElement("span");
        cur.className = "cur";
        cur.textContent = "Current";
        btn.appendChild(cur);
      }
      btn.addEventListener("click", function () {
        chosen = m.id;
        Array.prototype.forEach.call(group.children, function (c) { c.setAttribute("aria-checked", c === btn ? "true" : "false"); });
        var c = $("sheetConfirm");
        c.disabled = !canWrite && !CFG.demo || m.id === b.mode;
        text(c, m.id === b.mode ? "Already running" : "Confirm switch");
      });
      group.appendChild(btn);
    });
    var c = $("sheetConfirm");
    c.disabled = true;
    text(c, "Switch");
    if (sheet.showModal) sheet.showModal(); else sheet.setAttribute("open", "");
  }

  function closeSheet() { if (sheet.close) sheet.close(); else sheet.removeAttribute("open"); }

  function setMode(id) {
    if (pendingMode || !current) return;
    var label = modeLabel(current.battery, id);
    if (CFG.demo) { showToast("Sample data: mode changes are not sent"); return; }
    var previous = current.battery.mode;
    pendingMode = id;
    renderModes(current.battery);
    announce("Setting battery mode to " + label);

    request(MODE_URL, { method: "POST", body: { mode: id } })
      .then(function (res) {
        pendingMode = null;
        current.battery.mode = (res && res.mode) || id;
        renderModes(current.battery);
        var ok = current.battery.mode === id;
        showToast(ok ? "Mode set to " + label : "Inverter reports " + modeLabel(current.battery, current.battery.mode), ok ? "info" : "error");
        announce("Battery mode is now " + modeLabel(current.battery, current.battery.mode));
        setTimeout(function () { load(false); }, 3000);
      })
      .catch(function (err) {
        pendingMode = null;
        current.battery.mode = previous;
        renderModes(current.battery);
        var msg = err.status === 403 || err.status === 405 ? "Server is read only: mode not changed"
          : "Could not set mode. " + describeError(err);
        showToast(msg, "error");
        announce(msg);
        console.error("[energy] mode change failed", err);
      });
  }

  /* ---------------------------------------------------------- the rest */

  function renderVehicle(v) {
    $("vehicleCard").hidden = !v.present;
    if (!v.present) return;
    text($("carTitle"), v.name);
    text($("carSoc"), Math.round(v.soc) + "%");
    text($("carRange"), v.rangeKm === null ? "" : "about " + Math.round(v.rangeKm) + " km");
    $("carFill").style.width = clamp(v.soc, 0, 100) + "%";
    text($("carStatusText"), v.charging
      ? "Charging" + (v.power ? " · " + fmtAbs(v.power) + " kW" : "")
      : v.pluggedIn ? "Plugged in, not charging" : "Not plugged in");
    $("carStatus").dataset.charging = v.charging ? "true" : "false";
  }

  function renderToday(t) {
    var any = [t.solar, t.exported, t.imported, t.consumed, t.net].some(function (x) { return x !== null; });
    $("todayCard").hidden = !any;
    if (!any) return;

    var hasMoney = t.net !== null;
    $("todayMoney").hidden = !hasMoney && !current.yesterday;
    if (hasMoney) {
      var big = $("todayNet"), useSaved = t.saved !== null;
      var v = useSaved ? t.saved : t.net;
      text(big, (v < 0 ? "\u2212" : "") + money(v));
      big.className = "money-big " + (v >= 0 ? "pos" : "neg");
      text($("todayNetLabel"), useSaved ? (v >= 0 ? "Saved today" : "Cost today") : (v >= 0 ? "Earned from the grid today" : "Spent on the grid today"));
      text($("todayMoneySub"),
        "Earned " + money(t.earned || 0) + " · paid " + money(t.spent || 0) +
        (useSaved && t.baseline !== null ? " · " + money(t.baseline) + " without solar" : "") +
        (t.fixed ? " · plus " + money(t.fixed) + " fixed charges" : ""));
    }
    var y = current.yesterday, yEl = $("yesterday");
    yEl.hidden = !y || y.net === null;
    if (y && y.net !== null) {
      yEl.textContent = "";
      var withFixed = y.netAfterFixed !== null;
      var yv = withFixed ? y.netAfterFixed : y.net;
      yEl.appendChild(document.createTextNode(withFixed ? "Yesterday's bill " : "Yesterday (Amber bill) "));
      var strong = document.createElement("strong");
      strong.textContent = (yv >= 0 ? "+" : "\u2212") + money(yv);
      yEl.appendChild(strong);
      yEl.title = "Import " + money(y.importCost || 0) + ", export " + money(y.exportEarned || 0) +
        (withFixed ? ", fixed charges " + money(y.fixed) : ", excl. supply charge") + (y.estimated ? ", includes estimates" : "");
    }

    var set = function (id, v, d) {
      text($(id), v === null ? "—" : v.toFixed(d === undefined ? 1 : d));
      $(id).closest(".tile").hidden = v === null;
    };
    set("todaySolar", t.solar);
    set("todayConsumed", t.consumed);
    set("todayExported", t.exported);
    set("todayImported", t.imported);
    var car = t.car;
    $("carTile").hidden = !car || !(car.kwh > 0);
    if (car && car.kwh > 0) {
      text($("todayCar"), fmtAbs(car.kwh));
      text($("todayCarCost"), car.cost !== null ? "about " + money(car.cost) + " from the grid" : "");
    }
    if (t.updatedAt) text($("todayFresh"), relative(t.updatedAt));

    renderDayChart(t);
  }

  /** Solar (filled) and home use (line) through the day. */
  function renderDayChart(t) {
    var host = $("dayChart"), s = t.series;
    var show = s.length > 3 && t.dayStart;
    host.hidden = !show; $("dayLegend").hidden = !show;
    if (!show) return;
    // Draw at the real size so text is never stretched.
    var W = Math.max(200, host.clientWidth || 340), H = Math.max(90, host.clientHeight || 110), B = 16, DAY = 864e5;
    var max = Math.max(1, Math.max.apply(null, s.map(function (x) { return Math.max(x.solar || 0, x.load || 0); })));
    var X = function (ts) { return clamp((ts - t.dayStart) / DAY, 0, 1) * W; };
    var Y = function (v) { return (H - B) - (v || 0) / max * (H - B - 8); };
    var svg = el("svg", { viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none" });
    var line = function (key) { return s.map(function (x, i) { return (i ? "L" : "M") + X(x.t).toFixed(1) + " " + Y(x[key]).toFixed(1); }).join(" "); };
    svg.appendChild(el("path", { d: line("solar") + " L" + X(s[s.length - 1].t).toFixed(1) + " " + (H - B) + " L" + X(s[0].t).toFixed(1) + " " + (H - B) + " Z", fill: "var(--solar)", opacity: 0.25 }));
    svg.appendChild(el("path", { d: line("solar"), fill: "none", stroke: "var(--solar)", "stroke-width": 1.8, "vector-effect": "non-scaling-stroke" }));
    svg.appendChild(el("path", { d: line("load"), fill: "none", stroke: "var(--ink)", "stroke-width": 1.5, opacity: 0.8, "vector-effect": "non-scaling-stroke" }));
    var socPts = s.filter(function (x) { return x.soc !== null; });
    $("socLegend").hidden = socPts.length < 2;
    if (socPts.length > 1) {
      var S = function (v) { return (H - B) - v / 100 * (H - B - 8); };
      svg.appendChild(el("path", {
        d: socPts.map(function (x, i) { return (i ? "L" : "M") + X(x.t).toFixed(1) + " " + S(x.soc).toFixed(1); }).join(" "),
        fill: "none", stroke: "var(--battery)", "stroke-width": 1.5, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke",
      }));
    }
    svg.appendChild(el("line", { class: "zero", x1: 0, x2: W, y1: H - B, y2: H - B }));
    var nx = X(Date.now());
    svg.appendChild(el("line", { class: "now-line", x1: nx, x2: nx, y1: 0, y2: H - B }));
    [0, 6, 12, 18].forEach(function (h) {
      var l = el("text", { class: "axis", x: h / 24 * W + 1, y: H - 3 });
      l.textContent = h === 0 ? "12am" : h === 12 ? "12pm" : h < 12 ? h + "am" : (h - 12) + "pm";
      svg.appendChild(l);
    });
    var top = el("text", { class: "axis", x: W, y: 8, "text-anchor": "end" });
    top.textContent = max.toFixed(1) + " kW";
    svg.appendChild(top);
    host.textContent = ""; host.appendChild(svg);
  }

  function isStale(ts, kind) { return !!ts && Date.now() - ts > STALE[kind] * 1000; }
  function titleCase(s) { s = String(s); return s.charAt(0).toUpperCase() + s.slice(1); }

  /** Freshness labels; re-run every 15 s without a network call. */
  function renderFreshness() {
    if (!current) return;
    var mark = function (elm, ts, kind) {
      text(elm, relative(ts));
      elm.dataset.stale = isStale(ts, kind) ? "true" : "false";
    };
    var hasSite = current.site.solar !== null || current.site.grid !== null;
    if (hasSite) { mark($("flowFresh"), current.site.updatedAt, "site"); }
    if (current.vehicle.present) mark($("carFresh"), current.vehicle.updatedAt, "vehicle");

    var list = [
      current.price.present ? [titleCase(current.price.source || "Amber"), current.price.updatedAt, "price"] : null,
      hasSite ? [titleCase(current.battery.source || current.site.source || "Battery"), current.battery.updatedAt, "battery"] : null,
      current.vehicle.present ? [titleCase(current.vehicle.source || current.vehicle.name), current.vehicle.updatedAt, "vehicle"] : null,
    ].filter(Boolean);

    renderConnections(hasSite);

    var stale = list.filter(function (s) { return isStale(s[1], s[2]); });
    document.body.dataset.stale = stale.length ? "true" : "false";
    text($("topStatus"), current.offline ? "Offline · " + relative(current.updatedAt)
      : stale.length ? "Stale data" : CFG.demo ? "Sample data" : "Live · " + relative(current.updatedAt));

    if (bannerEl.dataset.hard) return;
    if (stale.length) {
      showBanner("Data is stale", stale.map(function (s) { return s[0] + " updated " + relative(s[1]); }).join(" · "), "warn");
    } else {
      hideBanner();
    }
  }

  /**
   * Footer: every data source, whether it is set up, and whether it is
   * actually delivering. "connected" comes from /config.js (which secrets
   * exist); "failing" from the snapshot's errors[].
   */
  function renderConnections(hasSite) {
    var c = CFG.connected || null;
    var failed = function (names) {
      return current.errors.find(function (e) { return names.indexOf(String(e.source).toLowerCase()) !== -1; });
    };
    var rows = [
      { label: "Prices", via: c ? c.prices : null, has: current.price.present, ts: current.price.updatedAt, kind: "price", err: failed(["amber"]) },
      { label: "Solar and battery", via: c ? c.telemetry : null, has: hasSite, ts: current.site.updatedAt, kind: "site", err: failed(["sigen", "sigen cloud"]) },
      { label: "Solar forecast", via: c ? c.forecast : null, has: !!current.solar, ts: current.solar ? current.solar.updatedAt : null, kind: "forecast", err: failed(["solcast"]) },
      { label: "Car", via: c ? c.vehicle : null, has: current.vehicle.present, ts: current.vehicle.updatedAt, kind: "vehicle", err: failed(["polestar"]) },
    ];
    var h = current.health;
    if (h && h.length) {
      // Only a reported fault or offline counts as a problem; a missing
      // status is shown as unknown, not as an error.
      var known = h.filter(function (d) { return d.status; });
      var bad = known.filter(function (d) { return /fault|offline|error|alarm/i.test(d.status); });
      var name = function (d) { return (d.type || "Device") + (d.serial ? " …" + d.serial : ""); };
      rows.push({ label: "System health", health: true,
        state: bad.length ? "error" : known.length ? "ok" : "off",
        detail: bad.length
          ? bad.map(function (d) { return name(d) + " " + String(d.status).toLowerCase(); }).join(", ")
          : known.length
            ? "All " + known.length + " devices normal"
            : h.length + " devices · status not reported" });
    }

    var host = $("sources");
    host.textContent = "";
    rows.forEach(function (r) {
      var state, detail;
      if (r.health) { state = r.state; detail = r.detail; }
      else if (CFG.demo) { state = "sample"; detail = "Sample data"; }
      else if (!r.via) { state = "off"; detail = "Not connected"; }
      else if (r.err) { state = "error"; detail = r.via + " · error: " + (r.err.message || "unavailable"); }
      else if (!r.has) { state = "error"; detail = r.via + " · no data yet"; }
      else if (isStale(r.ts, r.kind)) { state = "stale"; detail = r.via + " · stale, " + relative(r.ts); }
      else { state = "ok"; detail = r.via + " · " + relative(r.ts); }

      var row = document.createElement("div");
      row.className = "conn";
      row.dataset.state = state;
      var dot = document.createElement("span");
      dot.className = "conn-dot";
      var name = document.createElement("span");
      name.className = "conn-name";
      name.textContent = r.label;
      var info = document.createElement("span");
      info.className = "conn-info";
      info.textContent = detail;
      row.appendChild(dot); row.appendChild(name); row.appendChild(info);
      host.appendChild(row);
    });

    // One quiet summary line; the list opens by itself if something is wrong.
    var states = Array.prototype.map.call(host.children, function (r) {
      return { state: r.dataset.state, name: r.querySelector(".conn-name").textContent };
    });
    var bad = states.filter(function (x) { return x.state === "error"; });
    var stale = states.filter(function (x) { return x.state === "stale"; });
    var ok = states.filter(function (x) { return x.state === "ok"; }).length;
    var sum = CFG.demo ? "Sample data · nothing connected"
      : bad.length ? bad.map(function (x) { return x.name; }).join(", ") + (bad.length > 1 ? " need" : " needs") + " attention"
      : stale.length ? stale.map(function (x) { return x.name; }).join(", ") + " stale"
      : ok + " sources connected · updated " + relative(current.updatedAt);
    text($("sourcesSummary"), sum);
    $("sourcesDot").dataset.state = bad.length ? "error" : stale.length ? "stale" : "ok";
    var box = $("sourcesBox");
    if ((bad.length || stale.length) && !box.dataset.autoOpened) { box.open = true; box.dataset.autoOpened = "1"; }
    if (!bad.length && !stale.length) delete box.dataset.autoOpened;
  }

  function render(state) {
    current = state;
    renderPrice(state.price);
    renderFlow(state.site, state.battery);
    renderRate(state);
    renderAlert(state);
    renderBattery(state.battery);
    renderVehicle(state.vehicle);
    renderToday(state.today);
    text($("summary"), summarise(state));
    renderFreshness();
    document.body.dataset.phase = "ready";
    text($("footNote"), CFG.demo ? "Sample data · nothing connected" : "");
  }

  /* ---------------------------------------------------------------- polling */

  var failures = 0, timer = null, inFlight = false;

  function scheduleNext() {
    clearTimeout(timer);
    if (document.hidden) return;
    var delay = failures === 0 ? CFG.refreshSeconds * 1000
      : Math.min(CFG.refreshSeconds * 1000 * Math.pow(2, failures), 300000);
    timer = setTimeout(function () { load(false); }, delay);
  }

  function load(manual) {
    if (inFlight) return Promise.resolve();
    inFlight = true;
    var btn = $("refreshBtn");
    var icon = btn.querySelector("svg");
    icon.classList.add("spinning");
    btn.disabled = true;

    return request(STATE_URL)
      .then(function (raw) {
        var state = normalise(CFG.demo ? rebaseDemo(raw) : raw);
        delete bannerEl.dataset.hard;
        hideBanner();
        render(state);
        if (state.offline) {
          failures += 1;
          bannerEl.dataset.hard = "1";
          showBanner("Offline", "Showing the last reading from " + relative(state.updatedAt) + ".", "warn");
        } else {
          failures = 0;
          if (state.errors.length) {
            bannerEl.dataset.hard = "1";
            showBanner("Some sources are unavailable", state.errors.map(function (e) {
              return (e.source || "unknown") + ": " + (e.message || "error");
            }).join(" · "), "warn");
          }
          if (manual) showToast("Updated");
        }
      })
      .catch(function (err) {
        failures += 1;
        bannerEl.dataset.hard = "1";
        showBanner(current ? "Showing last known data" : "Cannot load data",
          describeError(err) + " Retrying automatically.", current ? "warn" : "error");
        document.body.dataset.phase = "error";
        text($("topStatus"), "Not connected");
        if (manual) showToast(describeError(err), "error");
        console.error("[energy] state fetch failed", err);
      })
      .finally(function () {
        inFlight = false;
        icon.classList.remove("spinning");
        btn.disabled = false;
        scheduleNext();
      });
  }

  /* ------------------------------------------------------- pull to refresh */

  // Home screen apps lose Safari's own pull to refresh, so provide one.
  function initPullToRefresh() {
    var ptr = $("ptr"), startY = null, pull = 0, THRESHOLD = 70;
    window.addEventListener("touchstart", function (e) {
      startY = window.scrollY <= 0 && !(sheet.open) ? e.touches[0].clientY : null;
      pull = 0;
    }, { passive: true });
    window.addEventListener("touchmove", function (e) {
      if (startY === null) return;
      pull = Math.max(0, Math.min(110, (e.touches[0].clientY - startY) * 0.55));
      ptr.style.setProperty("--pull", pull + "px");
      ptr.style.opacity = String(Math.min(1, pull / THRESHOLD));
      ptr.dataset.armed = pull >= THRESHOLD ? "true" : "false";
    }, { passive: true });
    window.addEventListener("touchend", function () {
      if (startY !== null && pull >= THRESHOLD) { failures = 0; load(true); }
      startY = null; pull = 0;
      ptr.style.opacity = "0";
      ptr.style.setProperty("--pull", "0px");
    }, { passive: true });
  }

  /* -------------------------------------------------------------- lifecycle */

  function init() {
    $("demoPill").hidden = !CFG.demo;
    $("refreshBtn").addEventListener("click", function () { failures = 0; load(true); });
    $("bannerRetry").addEventListener("click", function () { failures = 0; load(true); });
    $("modeOpen").addEventListener("click", openSheet);
    $("sheetCancel").addEventListener("click", closeSheet);
    $("sheetConfirm").addEventListener("click", function () {
      var id = chosen;
      closeSheet();
      if (id) setMode(id);
    });
    sheet.addEventListener("click", function (e) { if (e.target === sheet) closeSheet(); });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) load(false); else clearTimeout(timer);
    });
    // iOS restores home screen apps from memory without a visibility event.
    window.addEventListener("pageshow", function (e) { if (e.persisted) load(false); });
    window.addEventListener("online", function () { failures = 0; load(false); });
    window.addEventListener("offline", function () {
      bannerEl.dataset.hard = "1";
      showBanner("Offline", "This device has no network connection.", "warn");
    });

    // Charts are drawn at their real size, so redraw when it changes.
    var resizeTimer;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { if (current) render(current); }, 150);
    });
    initPullToRefresh();
    setInterval(renderFreshness, 15000);
    load(false);

    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      navigator.serviceWorker.register("sw.js").catch(function (e) { console.warn("[energy] no service worker", e); });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
