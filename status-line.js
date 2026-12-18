// Status line (studio principle 7): local time + outside temperature in °F.
// Shared by every app; each app keeps its own copy (each deploys to its own
// repo). Classic script, no dependencies, no frame loop.
//
//   <script src="status-line.js?v=1" data-key="<slug>" defer></script>
//
// - Clock: 12-hour, no seconds ("8:41 PM"), from a timer aligned to the minute.
// - Temperature: Open-Meteo current temperature_2m in °F, from
//   navigator.geolocation (the glasses get it from the paired phone),
//   coordinates rounded to 2 decimals. Cached under `<slug>:status-weather`
//   as {f, at} and shown instantly on launch. Refresh about every 15 min, only
//   while the page is visible. Fetch failed or offline -> last value, muted.
//   Older than 3 h, denied, unavailable or never fetched -> time alone.
//   Never error text. A denied location is not asked again this session.
// - Not focusable, pointer-events none; each app reserves room for it in CSS.
//
// Test hooks (the twin has no real location):
//   ?statusDemo=72 | 72,muted | none        (URL)
//   localStorage["<slug>:status-demo"] = "72" | "72,muted" | "none"  (seedable)
//   ?statusClock=20:41 or "<slug>:status-clock" = "20:41"  fixed clock
//   window.statusLine.set(72, {muted}) / .clear() / .state()   (eval)
// Demo mode never asks for location, never fetches and never writes the cache.
(function () {
  'use strict';
  var script = document.currentScript;
  var KEY = (script && script.dataset.key) || 'app';
  var CACHE_KEY = KEY + ':status-weather';
  var REFRESH_MS = 15 * 60 * 1000;
  var MUTE_AFTER_MS = 20 * 60 * 1000;
  var MAX_AGE_MS = 3 * 60 * 60 * 1000;
  var GEO_TIMEOUT_MS = 15000;
  var FETCH_TIMEOUT_MS = 10000;

  function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function param(name) { try { return new URLSearchParams(location.search).get(name); } catch (e) { return null; } }

  var demoRaw = param('statusDemo') || read(KEY + ':status-demo');
  var clockRaw = param('statusClock') || read(KEY + ':status-clock');
  var demo = null; // { f: number|null, muted: bool }
  function parseDemo(raw) {
    if (raw == null || raw === '') return null;
    var parts = String(raw).split(',');
    var n = parseFloat(parts[0]);
    return { f: isFinite(n) ? Math.round(n) : null, muted: parts[1] === 'muted' };
  }
  demo = parseDemo(demoRaw);

  var el = document.createElement('div');
  el.className = 'sl';
  el.id = 'status-line';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<span class="sl-time"></span><span class="sl-sep"></span><span class="sl-temp"></span>';
  var timeEl = el.children[0], tempEl = el.children[2];

  var cache = null;           // { f, at }
  var failed = false;         // the last refresh failed (offline, timeout, bad reply)
  var denied = false;         // location denied: never asked again this session
  var busy = false;
  var clockTimer = 0, weatherTimer = 0;

  try { var c = JSON.parse(read(CACHE_KEY) || 'null'); if (c && isFinite(c.f) && isFinite(c.at)) cache = c; } catch (e) { cache = null; }

  function now() { return Date.now(); }
  function clockDate() {
    if (clockRaw && /^\d{1,2}:\d{2}$/.test(clockRaw)) {
      var p = clockRaw.split(':'), d = new Date();
      d.setHours(+p[0], +p[1], 0, 0);
      return d;
    }
    return new Date();
  }
  function fmtTime(d) {
    var h = d.getHours(), m = d.getMinutes();
    var ap = h < 12 ? 'AM' : 'PM';
    h = h % 12 || 12;
    return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ap;
  }

  function tempState() {
    if (demo) return demo.f == null ? { f: null } : { f: demo.f, muted: demo.muted };
    if (!cache) return { f: null };
    var age = now() - cache.at;
    if (age > MAX_AGE_MS || age < -MAX_AGE_MS) return { f: null };
    return { f: Math.round(cache.f), muted: failed || age > MUTE_AFTER_MS };
  }

  function render() {
    var t = fmtTime(clockDate());
    if (timeEl.textContent !== t) timeEl.textContent = t;
    var s = tempState();
    var txt = s.f == null ? '' : s.f + '°';
    if (tempEl.textContent !== txt) tempEl.textContent = txt;
    el.dataset.temp = s.f == null ? 'none' : (s.muted ? 'muted' : 'fresh');
  }

  function scheduleClock() {
    clearTimeout(clockTimer);
    var d = new Date();
    var ms = 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50;
    clockTimer = setTimeout(function () { render(); scheduleClock(); }, ms);
  }

  function scheduleWeather(ms) {
    clearTimeout(weatherTimer);
    weatherTimer = setTimeout(refresh, Math.max(1000, ms));
  }

  function done(ok) {
    busy = false;
    failed = !ok;
    render();
    if (document.visibilityState === 'visible' && !denied) scheduleWeather(REFRESH_MS);
  }

  function getPosition() {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var guard = setTimeout(function () { if (!settled) { settled = true; reject({ code: 3 }); } }, GEO_TIMEOUT_MS + 2000);
      try {
        navigator.geolocation.getCurrentPosition(
          function (pos) { if (!settled) { settled = true; clearTimeout(guard); resolve(pos); } },
          function (err) { if (!settled) { settled = true; clearTimeout(guard); reject(err || { code: 2 }); } },
          { enableHighAccuracy: false, timeout: GEO_TIMEOUT_MS, maximumAge: REFRESH_MS }
        );
      } catch (e) { settled = true; clearTimeout(guard); reject({ code: 2 }); }
    });
  }

  function fetchTemp(lat, lon) {
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(2) + '&longitude=' + lon.toFixed(2) +
      '&current=temperature_2m&temperature_unit=fahrenheit';
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, FETCH_TIMEOUT_MS);
    return fetch(url, { signal: ctl ? ctl.signal : undefined, cache: 'no-store', credentials: 'omit' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (j) {
        clearTimeout(t);
        var f = j && j.current && j.current.temperature_2m;
        if (typeof f !== 'number' || !isFinite(f)) throw new Error('shape');
        return f;
      }, function (e) { clearTimeout(t); throw e; });
  }

  function refresh() {
    clearTimeout(weatherTimer);
    if (demo || denied || busy || document.visibilityState !== 'visible') return;
    if (!('geolocation' in navigator) || typeof fetch !== 'function') { done(false); return; }
    if (navigator.onLine === false) { done(false); return; }
    busy = true;
    getPosition().then(function (pos) {
      return fetchTemp(pos.coords.latitude, pos.coords.longitude).then(function (f) {
        cache = { f: Math.round(f * 10) / 10, at: now() };
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) { /* full or blocked: keep it in memory */ }
        done(true);
      });
    }).catch(function (err) {
      if (err && err.code === 1) { denied = true; busy = false; failed = true; render(); return; }
      done(false);
    });
  }

  function start() {
    render();
    scheduleClock();
    if (demo || denied) return;
    var age = cache ? now() - cache.at : Infinity;
    if (age >= REFRESH_MS) refresh(); else scheduleWeather(REFRESH_MS - age);
  }
  function stop() { clearTimeout(clockTimer); clearTimeout(weatherTimer); }

  function mount() {
    var host = document.querySelector('[data-sl-host]') || document.body;
    host.appendChild(el);
    // Skip the prompt entirely when the browser already knows it's denied.
    try {
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: 'geolocation' }).then(function (p) { if (p && p.state === 'denied') denied = true; }, function () {});
      }
    } catch (e) { /* optional */ }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') start(); else stop();
    });
    if (document.visibilityState === 'visible') start(); else render();
  }

  window.statusLine = {
    set: function (f, opts) { demo = { f: f == null ? null : Math.round(f), muted: !!(opts && opts.muted) }; render(); },
    clear: function () { demo = { f: null, muted: false }; render(); },
    live: function () { demo = null; render(); },
    state: function () { return { time: timeEl.textContent, temp: tempEl.textContent, state: el.dataset.temp, key: CACHE_KEY, demo: !!demo }; },
  };

  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
