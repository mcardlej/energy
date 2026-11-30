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
    staleAfterSeconds: { site: 300, battery: 300, price: 900, vehicle: 5400 },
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
    $("amberCard").style.setProperty("--tint", tintFor(key));
    text($("priceDescriptor"), p.present ? DESCRIPTORS[key] : "Not connected");
    text($("priceBuy"), fmt(p.buy));
    text($("priceFeedIn"), fmt(p.feedIn));
    text($("priceBuyUnit"), CFG.priceUnit);
    text($("priceFeedInUnit"), CFG.priceUnit);
    text($("priceRenewables"), p.renewables === null ? "—" : Math.round(p.renewables).toString());
    text($("priceForecast"), p.forecast && p.forecast.start && p.forecast.perKwh !== null
      ? hourShort.format(p.forecast.start) + " · " + fmt(p.forecast.perKwh) + "c"
      : "—");
    renderChart(p);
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

    var W = 340, H = 132, top = 14, bottom = 20;
    var vals = s.map(function (x) { return x.perKwh; });
    var max = Math.max.apply(null, vals.concat([0]));
    var min = Math.min.apply(null, vals.concat([0]));
    var span = max - min || 1;
    var y = function (v) { return top + (max - v) / span * (H - top - bottom); };
    var bw = W / s.length;

    var svg = el("svg", { viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none" });

    if (p.forecast && p.forecast.start) {
      var i0 = s.findIndex(function (x) { return x.start === p.forecast.start; });
      var i1 = s.findIndex(function (x) { return x.end === p.forecast.end; });
      if (i0 >= 0) {
        if (i1 < i0) i1 = Math.min(s.length - 1, i0 + 3);
        svg.appendChild(el("rect", { class: "best", x: i0 * bw, y: 0, width: (i1 - i0 + 1) * bw, height: H - bottom, rx: 6 }));
      }
    }
    svg.appendChild(el("line", { class: "zero", x1: 0, x2: W, y1: y(0), y2: y(0) }));

    s.forEach(function (x, i) {
      var y0 = y(Math.max(0, x.perKwh)), y1 = y(Math.min(0, x.perKwh));
      var bar = el("rect", {
        class: "bar", x: i * bw + 1.5, width: Math.max(1, bw - 3),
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

  /**
   * Sigen app style flow. Each line runs from source to sink as drawn in the
   * SVG; --dir reverses the moving dashes when power goes the other way.
   */
  function renderFlow(s, b) {
    var solar = s.solar || 0, grid = s.grid || 0, batt = s.battery || 0, car = s.car || 0;
    var importing = grid > EPS, exporting = grid < -EPS;

    text($("flowSolar"), fmtAbs(s.solar) + " kW");
    text($("flowSolarSub"), solar > EPS ? "Generating" : "Idle");
    $("nodeSolar").dataset.active = solar > EPS ? "true" : "false";

    text($("flowHome"), fmtAbs(s.load) + " kW");

    text($("flowBattSoc"), b.soc === null ? "—" : Math.round(b.soc) + "%");
    text($("flowBattery"), fmtAbs(s.battery) + " kW");
    text($("flowBattSub"), batt > EPS ? "Charging" : batt < -EPS ? "Discharging" : "Idle");
    $("nodeBatt").dataset.active = Math.abs(batt) > EPS ? "true" : "false";
    $("battIconFill").setAttribute("width", (21 * clamp(b.soc || 0, 0, 100) / 100).toFixed(1));

    var gridColour = exporting ? "var(--grid-out)" : "var(--grid-in)";
    text($("flowGrid"), fmtAbs(s.grid) + " kW");
    $("flowGrid").setAttribute("fill", Math.abs(grid) > EPS ? gridColour : "var(--ink-faint)");
    text($("flowGridSub"), importing ? "Importing" : exporting ? "Exporting" : "Balanced");
    $("gridRing").setAttribute("stroke", gridColour);
    $("gridBolt").setAttribute("fill", gridColour);
    $("wireGrid").setAttribute("stroke", gridColour);
    $("nodeGrid").dataset.active = Math.abs(grid) > EPS ? "true" : "false";

    // The car only appears while it is drawing power.
    var carOn = car > EPS;
    $("nodeCar").style.display = carOn ? "" : "none";
    $("wireCar").style.display = carOn ? "" : "none";
    text($("flowCar"), fmtAbs(s.car) + " kW");

    setWire("wireSolar", solar > EPS, false, solar);
    setWire("wireBatt", Math.abs(batt) > EPS, batt < 0, Math.abs(batt));   // drawn home to battery
    setWire("wireGrid", Math.abs(grid) > EPS, exporting, Math.abs(grid));  // drawn grid to home
    setWire("wireCar", carOn, false, car);

    text($("flowDesc"),
      "Solar " + fmtAbs(s.solar) + " kilowatts. Home using " + fmtAbs(s.load) + " kilowatts. Battery " +
      (b.soc === null ? "" : Math.round(b.soc) + " percent, ") +
      (batt > EPS ? "charging at " + fmtAbs(batt) : batt < -EPS ? "discharging at " + fmtAbs(batt) : "idle") +
      " kilowatts. Grid " + (importing ? "importing " : exporting ? "exporting " : "balanced at ") + fmtAbs(grid) + " kilowatts." +
      (carOn ? " Car charging at " + fmtAbs(car) + " kilowatts." : ""));
  }

  function setWire(id, active, reversed, kw) {
    var w = $(id);
    w.dataset.active = active ? "true" : "false";
    w.style.setProperty("--dir", reversed ? "reverse" : "normal");
    w.style.setProperty("--w", (2.5 + Math.min(kw, 8) * 0.45).toFixed(1) + "px");
    w.style.setProperty("--speed", clamp(1.8 / Math.max(kw, 0.2), 0.35, 1.8).toFixed(2) + "s");
  }

  /** "Earning 7c/hr" or "Costing $1.24/hr" from live grid power and price. */
  function renderRate(st) {
    var el = $("liveRate"), g = st.site.grid, p = st.price;
    if (g === null || p.buy === null) { el.hidden = true; return; }
    el.hidden = false;
    var money = function (c) {
      c = Math.abs(c);
      return c >= 100 ? "$" + (c / 100).toFixed(2) : Math.round(c) + "c";
    };
    var cents, what;
    if (g > EPS) { cents = -g * p.buy; what = "importing " + fmtAbs(g) + " kW at " + fmt(p.buy) + "c"; }
    else if (g < -EPS && p.feedIn !== null) { cents = -g * p.feedIn; what = "exporting " + fmtAbs(g) + " kW at " + fmt(p.feedIn) + "c"; }
    else { el.dataset.kind = "none"; text($("liveRateText"), "Grid balanced · nothing to pay"); return; }
    el.dataset.kind = cents >= 0 ? "earn" : "cost";
    text($("liveRateText"), (cents >= 0 ? "Earning " : "Costing ") + money(cents) + "/hr · " + what);
  }

  function renderBattery(b) {
    var soc = b.soc === null ? null : clamp(b.soc, 0, 100);
    text($("battSoc"), soc === null ? "—" : Math.round(soc).toString());
    text($("battCap"), b.energy !== null && b.capacity !== null
      ? fmtAbs(b.energy) + " / " + fmtAbs(b.capacity, b.capacity % 1 ? 1 : 0) + " kWh" : "");
    var C = 2 * Math.PI * 50;
    $("ringFill").setAttribute("stroke-dashoffset", (C * (1 - (soc || 0) / 100)).toFixed(2));

    var p = b.power, st = $("battStatus");
    st.classList.remove("charging", "discharging");
    if (p === null) text(st, "Unknown");
    else if (p > EPS) { text(st, "Charging"); st.classList.add("charging"); }
    else if (p < -EPS) { text(st, "Discharging"); st.classList.add("discharging"); }
    else text(st, "Idle");
    text($("battPower"), signedFmt(p) + " kW");

    if (p !== null && p < -EPS) {
      text($("battEtaLabel"), "Empty in");
      text($("battEta"), duration(b.secondsToEmpty));
    } else {
      text($("battEtaLabel"), "Full in");
      text($("battEta"), soc === 100 ? "Full" : p !== null && p > EPS ? duration(b.secondsToFull) : "—");
    }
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
    var any = [t.solar, t.exported, t.imported, t.consumed].some(function (x) { return x !== null; });
    $("todayCard").hidden = !any;
    [["todaySolar", t.solar], ["todayExported", t.exported], ["todayImported", t.imported], ["todayConsumed", t.consumed]]
      .forEach(function (x) { $(x[0]).closest(".today > div").hidden = x[1] === null; });
    text($("todaySolar"), fmtAbs(t.solar));
    text($("todayExported"), fmtAbs(t.exported));
    text($("todayImported"), fmtAbs(t.imported));
    text($("todayConsumed"), fmtAbs(t.consumed));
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
    if (hasSite) { mark($("flowFresh"), current.site.updatedAt, "site"); mark($("battFresh"), current.battery.updatedAt, "battery"); }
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
      { label: "Car", via: c ? c.vehicle : null, has: current.vehicle.present, ts: current.vehicle.updatedAt, kind: "vehicle", err: failed(["polestar"]) },
    ];

    var host = $("sources");
    host.textContent = "";
    rows.forEach(function (r) {
      var state, detail;
      if (CFG.demo) { state = "sample"; detail = "Sample data"; }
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
  }

  function render(state) {
    current = state;
    renderPrice(state.price);
    renderFlow(state.site, state.battery);
    renderRate(state);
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
