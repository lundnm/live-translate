// Live Translate for Meta Ray-Ban Display (brief r2).
// Japanese or Mandarin in (the glasses' dictation, through the system
// composer), English captions out (Opus MT in a Web Worker, on the glasses),
// with an optional hosted polish of each finished sentence.
//
// Platform patterns (docs/PLATFORM.md): native controls + browser spatial
// navigation (no focus manager), one history entry for Diagnostics, storage
// keys prefixed with the slug, every optional API feature-detected.

const APP = 'live-translate';

// ------------------------------------------------------------------ Polish
// THE one setting for the hosted polish (AC-7, D3). Leave empty until the
// owner has a proxy that holds the key (e.g. a Cloudflare Worker calling a
// fast Claude model). Contract: POST JSON { text, original, source } and
// answer JSON { text }. Empty means Polish reads "not set up" on the
// glasses. In the twin (localhost) an in-page stub stands in for it.
const POLISH_ENDPOINT = '';
const POLISH_TIMEOUT_MS = 5000;
const IN_TWIN = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const POLISH_MODE = POLISH_ENDPOINT ? 'live' : IN_TWIN ? 'stub' : 'none';

const LANGS = {
  ja: { code: 'JA', name: 'Japanese' },
  zh: { code: 'ZH', name: 'Mandarin' },
};
const KANA = /[぀-ゟ゠-ヿㇰ-ㇿｦ-ﾝ]/;
const HAN = /[㐀-䶿一-鿿豈-﫿]/;
const LATIN = /[A-Za-z]/;
const MAX_CAPTIONS = 3;
const DECODE_MS = 520;
const GLYPHS = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#$%&*+=<>/\\[]{}|~^';

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ storage
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`${APP}:${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`${APP}:${key}`, JSON.stringify(value)); return true; } catch { return false; }
  },
};

// ------------------------------------------------------------------ viewport
// Lesson from calculator v5 (BUG-1): the glasses' WebView may report a tiny or
// late height. Measure every source; if the height looks collapsed, assume
// the square display and use the width.
function fitViewport() {
  const de = document.documentElement, vv = window.visualViewport;
  const w = Math.max(window.innerWidth || 0, de.clientWidth || 0, (vv && vv.width) || 0);
  let h = Math.max(window.innerHeight || 0, de.clientHeight || 0, (vv && vv.height) || 0);
  if (!w) return;
  if (h < w * 0.6) h = w;
  de.style.setProperty('--lt-h', `${Math.round(h)}px`);
  de.style.setProperty('--lt-u', `${(Math.min(w, h) / 100).toFixed(2)}px`);
  fitNewest();
}

// ------------------------------------------------------------------ state
const state = {
  lang: store.get('lang', 'ja') === 'zh' ? 'zh' : 'ja',
  polish: store.get('polish', false) === true && POLISH_MODE !== 'none',
  model: { lang: null, status: 'loading', pct: 0, cached: false, wanted: null, error: '' },
  captions: [],         // { id, src, lang, en, state, li, t0, ms, polished }
  pending: [],          // captions waiting for a ready model
  timings: [],          // commit → English, ms (live captions only)
  diag: { dict: [], test: { ja: null, zh: null, running: false }, mic: null },
  ring: 'wait',
};
let nextId = 1;

// ------------------------------------------------------------------ elements
const el = {
  route: $('routeSrc'), status: $('status'), stage: $('stage'),
  boot: $('boot'), bootArc: $('bootArc'), bootPct: $('bootPct'), bootMsg: $('bootMsg'), bootSub: $('bootSub'), retry: $('retry'),
  idle: $('idle'), captions: $('captions'), rail: document.querySelector('.rail'),
  listenWrap: $('listenWrap'), listen: $('listen'),
  lang: $('lang'), langWord: $('langWord'), langName: $('langName'),
  polish: $('polish'), polishState: $('polishState'), check: $('check'),
  summary: $('summary'), dictate: $('dictate'), dictResults: $('dictResults'),
  runTest: $('runTest'), testResults: $('testResults'), liveTiming: $('liveTiming'),
  micInfo: $('micInfo'), testMic: $('testMic'), deviceInfo: $('deviceInfo'),
  vDict: $('vDict'), vTest: $('vTest'), vLive: $('vLive'), vMic: $('vMic'), vDevice: $('vDevice'),
};

// ------------------------------------------------------------------ worker
let worker = null;
function startWorker() {
  try {
    worker = new Worker(new URL('./translator-worker.js?v=2', import.meta.url), { type: 'module' });
  } catch (err) {
    modelError(String(err?.message || err));
    return;
  }
  worker.addEventListener('message', onWorker);
  worker.addEventListener('error', (e) => { e.preventDefault?.(); modelError(e.message || 'Translator failed to start'); });
}

function loadModel(lang) {
  state.model.wanted = lang;
  if (state.model.lang === lang && state.model.status === 'ready') return;
  state.model.status = 'loading';
  state.model.pct = 0;
  state.model.lang = lang;
  state.model.error = '';
  checkCached(lang).then((c) => { if (state.model.lang === lang && state.model.status === 'loading') { state.model.cached = c; renderModel(); } });
  worker?.postMessage({ type: 'load', lang });
  renderModel();
}

const tests = new Map(); // id → resolve, for the Diagnostics translator test

function onWorker(e) {
  const m = e.data || {};
  if (m.type === 'progress') {
    state.model.lang = m.lang;
    state.model.status = 'loading';
    state.model.pct = m.pct;
    state.model.cached = m.cached;
    renderModel();
  } else if (m.type === 'ready') {
    state.model.lang = m.lang;
    state.model.status = 'ready';
    state.model.pct = 100;
    state.model.loadMs = m.ms;
    renderModel();
    flushPending();
    refreshDevice();
  } else if (m.type === 'error') {
    modelError(m.message);
  } else if (m.type === 'result' || m.type === 'failed') {
    if (tests.has(m.id)) { tests.get(m.id)(m); tests.delete(m.id); return; }
    const cap = state.captions.find((c) => c.id === m.id);
    if (!cap) return;
    if (m.type === 'result' && m.text) landCaption(cap, m.text);
    else if (state.model.status === 'error') { cap.state = 'queued'; state.pending.push(cap); renderCaption(cap); }
    else failCaption(cap);
    settleRing();
  }
}

function modelError(message) {
  state.model.status = 'error';
  state.model.error = message;
  // Anything that was already sent goes back in the queue for Retry.
  for (const c of state.captions) if (c.state === 'translating') { c.state = 'queued'; if (!state.pending.includes(c)) state.pending.push(c); renderCaption(c); }
  renderModel();
  settleRing();
}

async function checkCached(lang) {
  try {
    if (!('caches' in window)) return false;
    const cache = await caches.open('live-translate-models');
    const keys = await cache.keys();
    const id = lang === 'ja' ? 'opus-mt-ja-en' : 'opus-mt-zh-en';
    return keys.some((r) => r.url.includes(id) && r.url.includes('decoder_model_merged'));
  } catch { return false; }
}

// ------------------------------------------------------------------ model UI
function renderModel() {
  const m = state.model;
  const name = LANGS[m.lang || state.lang].name;
  const hasCaps = state.captions.length > 0;
  el.boot.dataset.state = m.status === 'error' ? 'error' : m.status === 'loading' ? 'load' : 'ready';
  if (m.status === 'error') {
    el.boot.hidden = false;
    el.bootPct.textContent = '!';
    el.bootMsg.textContent = `Couldn't load the ${name} translator`;
    el.bootSub.textContent = navigator.onLine === false ? 'No connection. Retry when online' : 'Check the connection, then Retry';
    el.bootArc.style.strokeDashoffset = '0';
    el.retry.hidden = false;
    setStatus(`${LANGS[m.lang || state.lang].code} model failed`, 'bad', 0);
  } else if (m.status === 'loading') {
    el.retry.hidden = true;
    el.boot.hidden = hasCaps;
    el.bootPct.textContent = `${m.pct}%`;
    el.bootMsg.textContent = `${m.cached ? 'Starting' : 'Loading'} ${name} translator · ${m.pct}%`;
    el.bootSub.textContent = m.cached ? 'From this device, works offline' : 'About 110 MB, first time only';
    el.bootArc.style.strokeDashoffset = String(264 - (264 * m.pct) / 100);
    setStatus(`${LANGS[m.lang || state.lang].code} loading ${m.pct}%`, '', 0);
  } else {
    el.retry.hidden = true;
    el.boot.hidden = true;
    setStatus('on-glass · ready', 'good', 0);
  }
  el.idle.hidden = !(m.status === 'ready' && !hasCaps);
  if (el.retry.hidden && document.activeElement === el.retry) el.listen.focus();
}

let statusTimer = 0;
let statusBase = { text: '', tone: '' };
function setStatus(text, tone = '', ms = 0) {
  if (!ms) {
    statusBase = { text, tone };
    if (statusTimer) return; // a flash message is showing; base resumes after it
  }
  el.status.textContent = text;
  el.status.dataset.tone = tone;
  if (ms) {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = 0;
      el.status.textContent = statusBase.text;
      el.status.dataset.tone = statusBase.tone;
    }, ms);
  }
}

// ------------------------------------------------------------------ language chip
function renderLang() {
  const L = LANGS[state.lang];
  el.langWord.textContent = L.code;
  el.langName.textContent = L.name;
  el.route.textContent = L.code;
  el.lang.setAttribute('aria-label', `Source language: ${L.name}`);
}

function setLang(lang, { auto = false } = {}) {
  if (state.lang === lang) return;
  state.lang = lang;
  store.set('lang', lang);
  renderLang();
  if (!reducedMotion()) { el.lang.classList.remove('flip'); void el.lang.offsetWidth; el.lang.classList.add('flip'); }
  if (auto) setStatus('◆ Japanese detected', 'flash', 2400);
  loadModel(lang);
}

// ------------------------------------------------------------------ polish UI
function renderPolish() {
  el.polish.dataset.setup = POLISH_MODE;
  el.polish.dataset.on = String(state.polish);
  el.polishState.textContent = POLISH_MODE === 'none' ? 'not set up' : state.polish ? 'ON' : 'OFF';
  el.polish.setAttribute('aria-label', POLISH_MODE === 'none' ? 'Polish: not set up' : `Polish: ${state.polish ? 'on' : 'off'}`);
}

// ------------------------------------------------------------------ Listen + signal ring
function setRing(mode) {
  state.ring = mode;
  el.listenWrap.dataset.ring = mode;
  el.listen.placeholder = mode === 'listen' ? 'Listening' : mode === 'work' ? 'Translating' : 'Listen';
}
function settleRing() {
  const busy = state.captions.some((c) => c.state === 'translating' || c.state === 'decoding' || (c.state === 'queued' && state.model.status === 'loading'));
  if (state.ring === 'listen') return;
  setRing(busy ? 'work' : 'wait');
}

let listenTimer = 0;
function onListenActivate() {
  // The composer opens on select. The signal ring shows it's listening.
  setRing('listen');
  clearTimeout(listenTimer);
  listenTimer = setTimeout(() => { if (state.ring === 'listen') { setRing('wait'); settleRing(); } }, 90000);
}
el.listen.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') onListenActivate();
  else if (e.key.startsWith('Arrow') && state.ring === 'listen') { setRing('wait'); settleRing(); }
});
el.listen.addEventListener('click', onListenActivate);
el.listen.addEventListener('focus', () => {
  // Focus came back from the composer. If nothing was committed shortly
  // after, it was cancelled: leave the screen as it was (AC-9).
  if (state.ring !== 'listen') return;
  setTimeout(() => { if (state.ring === 'listen') { setRing('wait'); settleRing(); } }, 450);
});
el.listen.addEventListener('change', () => {
  const text = el.listen.value;
  el.listen.value = '';
  state.ring = 'committed';
  commit(text);
  if (document.activeElement !== el.listen) el.listen.focus({ preventScroll: true });
});
el.listen.addEventListener('input', () => {
  // The composer commits through input then change. Some hosts only send
  // input; catch that too without double-handling.
  if (!el.listen.value) return;
  clearTimeout(el.listen._t);
  el.listen._t = setTimeout(() => { if (el.listen.value) el.listen.dispatchEvent(new Event('change')); }, 400);
});

// ------------------------------------------------------------------ commit → captions
function splitSentences(text) {
  const parts = text.replace(/\s+/g, ' ').match(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/g) || [];
  return parts.map((s) => s.trim()).filter((s) => s && !/^[。！？!?、，,.\s]+$/.test(s));
}

function commit(raw) {
  const text = (raw || '').trim();
  if (!text) { setRing('wait'); settleRing(); return; } // empty: nothing changes
  const t0 = performance.now();
  // Kana always means Japanese (AC-3). Han-only text follows the chip.
  let lang = state.lang;
  if (KANA.test(text)) {
    if (lang !== 'ja') setLang('ja', { auto: true });
    lang = 'ja';
  }
  for (const s of splitSentences(text)) addCaption(s, lang, t0);
  settleRing();
}

function addCaption(src, lang, t0) {
  const translatable = HAN.test(src) || KANA.test(src);
  const cap = { id: nextId++, src, lang, en: null, state: 'queued', t0, ms: 0, polished: false, li: null };
  state.captions.push(cap);
  const li = document.createElement('li');
  li.className = 'cap';
  li.innerHTML = '<p class="txt"></p><span class="ctag" hidden></span>';
  cap.li = li;
  el.captions.append(li);
  if (!translatable) {
    // Already readable (Latin letters, digits): show as heard, no model.
    landCaption(cap, src, { asHeard: true });
  } else if (state.model.status === 'ready') {
    sendCaption(cap);
  } else {
    state.pending.push(cap);
  }
  renderCaption(cap);
  restack();
  renderModel();
}

function sendCaption(cap) {
  cap.state = 'translating';
  worker?.postMessage({ type: 'translate', id: cap.id, lang: cap.lang, text: cap.src });
  renderCaption(cap);
}

function flushPending() {
  if (state.model.status !== 'ready') return;
  const list = state.pending.splice(0);
  for (const c of list) sendCaption(c);
  settleRing();
}

function renderCaption(cap) {
  const li = cap.li;
  if (!li) return;
  li.classList.toggle('translating', cap.state === 'translating');
  li.classList.toggle('queued', cap.state === 'queued');
  const txt = li.querySelector('.txt');
  if (cap.state === 'queued' || cap.state === 'translating') {
    if (!txt.firstChild || !txt.querySelector('.wait')) txt.innerHTML = '<span class="wait">· · ·</span>';
    setTag(cap, cap.state === 'queued' ? 'queued' : null);
  }
}

function setTag(cap, kind) {
  const tag = cap.li?.querySelector('.ctag');
  if (!tag) return;
  const words = { queued: '◷ queued', sending: '↗ sending', polished: '✓ polished', heard: '≡ as heard', failed: '✕ not translated' };
  tag.hidden = !kind;
  tag.dataset.kind = kind || '';
  tag.textContent = kind ? words[kind] : '';
}

function landCaption(cap, english, { asHeard = false } = {}) {
  cap.en = english;
  cap.state = 'decoding';
  if (!asHeard) {
    cap.ms = Math.round(performance.now() - cap.t0);
    state.timings.push(cap.ms);
    renderLive();
  }
  renderCaption(cap);
  cap.li.classList.remove('translating', 'queued');
  setTag(cap, asHeard ? 'heard' : null);
  pulseRail();
  decode(cap.li.querySelector('.txt'), english).then(() => {
    cap.state = 'shown';
    settleRing();
    fitNewest();
    if (!asHeard && state.polish && POLISH_MODE !== 'none') polishCaption(cap);
  });
  fitNewest();
}

function failCaption(cap) {
  cap.state = 'shown';
  cap.li.classList.remove('translating', 'queued');
  cap.li.querySelector('.txt').textContent = 'Couldn’t translate that one';
  setTag(cap, 'failed');
}

// Keep at most three captions; older ones recede (smaller, dimmer, higher).
function restack() {
  const live = state.captions.filter((c) => !c.leaving);
  while (live.length > MAX_CAPTIONS) {
    const old = live.shift();
    old.leaving = true;
    const li = old.li;
    li.classList.add('leaving');
    state.captions = state.captions.filter((c) => c !== old);
    const p = state.pending.indexOf(old); if (p >= 0) state.pending.splice(p, 1);
    setTimeout(() => li.remove(), reducedMotion() ? 0 : 460);
  }
  live.forEach((c, i) => { c.li.dataset.age = String(live.length - 1 - i); });
  fitNewest();
}

// The newest caption must fit whole (a 40-word sentence, AC-5). Step its
// size down toward the 26 px floor only when it would overflow the stage.
function fitNewest() {
  const newest = state.captions.filter((c) => !c.leaving).at(-1);
  const box = el.captions;
  if (!newest || !box.clientHeight) return;
  const li = newest.li;
  li.style.removeProperty('--cap-fit');
  const avail = box.clientHeight;
  const base = parseFloat(getComputedStyle(li).fontSize) || 30;
  let size = base;
  while (li.offsetHeight > avail && size > 26) {
    size = Math.max(26, size - 2);
    li.style.setProperty('--cap-fit', `${size}px`);
  }
}

function pulseRail() {
  if (reducedMotion()) return;
  el.rail.classList.remove('pulse'); void el.rail.offsetWidth; el.rail.classList.add('pulse');
}

// ------------------------------------------------------------------ decode-in
// Each character flickers through Latin glyphs, then locks, left to right.
// Layout is stable: the not-yet-revealed text is laid out but invisible.
function decode(txt, text, { ms = DECODE_MS } = {}) {
  return new Promise((resolve) => {
    if (reducedMotion() || document.hidden) {
      txt.textContent = text;
      if (!document.hidden) txt.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 250 });
      resolve();
      return;
    }
    const chars = [...text];
    const n = chars.length;
    const win = Math.min(7, n);
    txt.textContent = '';
    const lock = document.createElement('span');
    const scr = document.createElement('span'); scr.className = 'scr';
    const rest = document.createElement('span'); rest.className = 'rest';
    txt.append(lock, scr, rest);
    const start = performance.now();
    let lastGlyph = 0;
    const rand = () => GLYPHS[(Math.random() * GLYPHS.length) | 0];
    const frame = (now) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = 1 - Math.pow(1 - t, 2);
      const front = Math.floor(eased * (n + win));
      const locked = Math.min(n, Math.max(0, front - win));
      const scrEnd = Math.min(n, front);
      lock.textContent = chars.slice(0, locked).join('');
      if (now - lastGlyph > 34 || t === 1) {
        lastGlyph = now;
        scr.textContent = chars.slice(locked, scrEnd).map((c) => (c === ' ' ? ' ' : rand())).join('');
      }
      rest.textContent = chars.slice(scrEnd).join('');
      if (t < 1) requestAnimationFrame(frame);
      else { txt.textContent = text; resolve(); }
    };
    requestAnimationFrame(frame);
  });
}

// ------------------------------------------------------------------ polish
const polishStub = { mode: 'ok', latency: 700 }; // twin only; tests can set mode 'fail' | 'slow'

function tidy(s) {
  let t = s.replace(/\s+/g, ' ').trim();
  t = t.replace(/\b(\w+)( \1\b)+/gi, '$1');
  const pairs = [[/\bI am\b/g, "I'm"], [/\bdo not\b/g, "don't"], [/\bDo not\b/g, "Don't"], [/\bcan not\b|\bcannot\b/g, "can't"],
    [/\bit is\b/g, "it's"], [/\bIt is\b/g, "It's"], [/\bthat is\b/g, "that's"], [/\bwill not\b/g, "won't"], [/\bis not\b/g, "isn't"],
    [/\bare not\b/g, "aren't"], [/\byou are\b/g, "you're"], [/\bYou are\b/g, "You're"], [/\bthere is\b/g, "there's"], [/\bThere is\b/g, "There's"]];
  for (const [a, b] of pairs) t = t.replace(a, b);
  t = t.replace(/\s+([,.!?])/g, '$1');
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!?…"]$/.test(t)) t += '.';
  return t;
}

async function callPolish(cap, signal) {
  if (POLISH_MODE === 'stub') {
    const wait = polishStub.mode === 'slow' ? POLISH_TIMEOUT_MS + 2000 : polishStub.latency;
    await new Promise((res, rej) => {
      const t = setTimeout(res, wait);
      signal.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Timed out', 'AbortError')); });
    });
    if (polishStub.mode === 'fail') throw new Error('stub failure');
    return tidy(cap.en);
  }
  const res = await fetch(POLISH_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: cap.en, original: cap.src, source: cap.lang }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data || typeof data.text !== 'string' || !data.text.trim()) throw new Error('empty');
  return data.text.trim();
}

async function polishCaption(cap) {
  if (navigator.onLine === false) return; // no network: the instant caption stays
  setTag(cap, 'sending');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), POLISH_TIMEOUT_MS);
  try {
    const text = await callPolish(cap, ctl.signal);
    clearTimeout(timer);
    if (!cap.li.isConnected) return;
    const li = cap.li;
    li.classList.remove('sweep');
    if (!reducedMotion()) { void li.offsetWidth; li.classList.add('sweep'); }
    await decode(li.querySelector('.txt'), text, { ms: 480 });
    cap.en = text;
    cap.polished = true;
    setTag(cap, 'polished');
    setTimeout(() => li.classList.remove('sweep'), 300);
    fitNewest();
  } catch {
    clearTimeout(timer);
    if (cap.li.isConnected) setTag(cap, null); // instant caption stays, tag goes
  }
}

// ------------------------------------------------------------------ screens and history
const screens = [...document.querySelectorAll('[data-screen]')];
const HOME = { screen: 'home' };

function show(st) {
  const name = st?.screen === 'diag' ? 'diag' : 'home';
  for (const s of screens) s.hidden = s.dataset.screen !== name;
  if (name === 'diag') {
    refreshDiag();
    el.dictate.focus({ preventScroll: true });
  } else {
    const back = st?.focus && document.getElementById(st.focus);
    (back || el.listen).focus({ preventScroll: true });
    fitNewest();
  }
}

function openDiag() {
  history.replaceState({ ...HOME, focus: 'check' }, '');
  history.pushState({ screen: 'diag' }, '');
  show({ screen: 'diag' });
}
window.addEventListener('popstate', (e) => show(e.state ?? HOME));

// ------------------------------------------------------------------ controls
el.lang.addEventListener('click', () => setLang(state.lang === 'ja' ? 'zh' : 'ja'));
el.polish.addEventListener('click', () => {
  if (POLISH_MODE === 'none') { setStatus("Polish isn't set up yet", 'flash', 2600); return; }
  state.polish = !state.polish;
  store.set('polish', state.polish);
  renderPolish();
  setStatus(state.polish ? 'Polish on · sentences leave the glasses' : 'Polish off · all on-glass', state.polish ? 'flash' : 'good', 2600);
});
el.check.addEventListener('click', openDiag);
el.retry.addEventListener('click', () => {
  const lang = state.model.lang || state.lang;
  state.model.lang = null;
  if (!worker) startWorker();
  loadModel(lang);
  el.listen.focus();
});

// ------------------------------------------------------------------ Diagnostics
function scriptOf(text) {
  if (!text) return { name: 'Empty', v: 'fail' };
  const k = KANA.test(text), h = HAN.test(text), l = LATIN.test(text);
  if (k && h) return { name: 'Japanese: kana + kanji', v: 'pass', ja: true };
  if (k) return { name: 'Japanese: kana', v: 'pass', ja: true };
  if (h) return { name: 'Chinese characters', v: 'pass', zh: true };
  if (l) return { name: 'Latin letters only', v: 'fail' };
  return { name: 'No letters', v: 'fail' };
}
const codePoints = (s, n = 6) => [...s].slice(0, n).map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');

el.dictate.addEventListener('change', () => {
  const text = el.dictate.value.trim();
  el.dictate.value = '';
  if (!text) return;
  const s = scriptOf(text);
  state.diag.dict.push({ text, ...s });
  renderDict();
  renderSummary();
});

function renderDict() {
  el.dictResults.textContent = '';
  for (const d of state.diag.dict.slice(-4).reverse()) {
    const li = document.createElement('li');
    li.dataset.v = d.v;
    const len = [...d.text].length;
    li.innerHTML = `<b></b><span></span><span class="cp"></span>`;
    li.children[0].textContent = `${d.v === 'pass' ? '✓' : '✕'} ${d.name}`;
    li.children[1].textContent = `${len} char${len === 1 ? '' : 's'} · “${[...d.text].slice(0, 8).join('')}${len > 8 ? '…' : ''}”`;
    li.children[2].textContent = codePoints(d.text);
    el.dictResults.append(li);
  }
  const { ja, zh, fail } = dictVerdicts();
  const v = ja === 'PASS' || zh === 'PASS' ? 'pass' : fail ? 'fail' : 'none';
  setVerdict(el.vDict, v, v === 'pass' ? (ja === 'PASS' && zh === 'PASS' ? 'PASS' : 'PASS') : v === 'fail' ? 'FAIL' : 'NOT RUN');
}

function dictVerdicts() {
  const d = state.diag.dict;
  const fail = d.some((x) => x.v === 'fail');
  const ja = d.some((x) => x.ja) ? 'PASS' : fail ? 'FAIL' : 'NOT RUN';
  const zh = d.some((x) => x.zh) ? 'PASS' : fail ? 'FAIL' : 'NOT RUN';
  return { ja, zh, fail };
}

function setVerdict(node, v, word) {
  node.dataset.v = v;
  node.textContent = word;
}

const TEST_SENTENCES = {
  ja: 'すみません、駅までの道を教えてください。',
  zh: '请问，这附近有好吃的饭馆吗？',
};

function runTranslation(lang, text) {
  return new Promise((resolve) => {
    const id = `diag-${lang}-${nextId++}`;
    const t0 = performance.now();
    tests.set(id, (m) => resolve({ ...m, total: Math.round(performance.now() - t0) }));
    worker?.postMessage({ type: 'translate', id, lang, text });
  });
}

el.runTest.addEventListener('click', async () => {
  if (state.diag.test.running || !worker) return;
  state.diag.test.running = true;
  setVerdict(el.vTest, 'run', 'RUNNING');
  el.runTest.textContent = 'Running…';
  // The other language first, so the chip's model is the one left loaded.
  const order = state.lang === 'ja' ? ['zh', 'ja'] : ['ja', 'zh'];
  state.diag.test.ja = state.diag.test.zh = null;
  renderTest();
  for (const lang of order) {
    state.diag.test[lang] = { pending: true };
    renderTest();
    // BUG-2: the first run includes model swap / JIT warm-up, so it's shown
    // apart as "cold". The verdict and summary use the median of 3 warm runs.
    const cold = await runTranslation(lang, TEST_SENTENCES[lang]);
    if (cold.type !== 'result') { state.diag.test[lang] = { error: cold.message }; renderTest(); continue; }
    const warm = [];
    for (let k = 0; k < 3; k++) {
      const r = await runTranslation(lang, TEST_SENTENCES[lang]);
      if (r.type === 'result') warm.push(r.ms);
    }
    state.diag.test[lang] = { text: cold.text, cold: cold.ms, ms: warm.length ? median(warm) : cold.ms };
    renderTest();
  }
  state.diag.test.running = false;
  el.runTest.textContent = 'Run test';
  renderTest();
  renderSummary();
});

function renderTest() {
  el.testResults.textContent = '';
  for (const lang of ['ja', 'zh']) {
    const r = state.diag.test[lang];
    if (!r) continue;
    const li = document.createElement('li');
    li.innerHTML = '<b></b><span></span>';
    if (r.pending) { li.children[0].textContent = `◌ ${LANGS[lang].name}…`; li.children[1].textContent = TEST_SENTENCES[lang].length + ' chars, loading model if needed'; }
    else if (r.error) { li.dataset.v = 'fail'; li.children[0].textContent = `✕ ${LANGS[lang].name}: failed`; li.children[1].textContent = r.error.slice(0, 80); }
    else { li.dataset.v = 'pass'; li.children[0].textContent = `✓ ${r.text}`; li.children[1].textContent = `${LANGS[lang].name} · ${fmtMs(r.ms)} warm · ${fmtMs(r.cold)} cold`; }
    el.testResults.append(li);
  }
  const done = ['ja', 'zh'].map((l) => state.diag.test[l]).filter((r) => r && !r.pending);
  if (!state.diag.test.running && done.length) {
    const ok = done.every((r) => !r.error);
    setVerdict(el.vTest, ok ? 'pass' : 'fail', ok ? 'PASS' : 'FAIL');
  } else if (!state.diag.test.running) setVerdict(el.vTest, 'none', 'NOT RUN');
}

function renderLive() {
  const t = state.timings;
  if (!t.length) { el.liveTiming.textContent = 'No captions yet this session.'; setVerdict(el.vLive, 'none', 'NOT RUN'); return; }
  const last = t.at(-1), med = median(t), avg = Math.round(t.reduce((a, b) => a + b, 0) / t.length);
  el.liveTiming.innerHTML = '';
  el.liveTiming.append('Median ', bold(fmtMs(med)), ' · last ', bold(fmtMs(last)), ` · avg ${fmtMs(avg)} · ${t.length} caption${t.length === 1 ? '' : 's'}`);
  setVerdict(el.vLive, med <= 2000 ? 'pass' : 'fail', med <= 2000 ? 'PASS' : 'FAIL');
  renderSummary();
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2); };
const bold = (s) => { const b = document.createElement('b'); b.textContent = s; return b; };
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

function renderSummary() {
  const { ja, zh } = dictVerdicts();
  const tr = state.diag.test;
  const done = ['ja', 'zh'].map((l) => tr[l]).filter((r) => r && !r.pending && !r.error);
  let trans = 'NOT RUN';
  if (done.length) trans = `${fmtMs(Math.max(...done.map((r) => r.ms)))} warm`;
  else if (['ja', 'zh'].some((l) => tr[l]?.error)) trans = 'FAIL';
  else if (state.timings.length) trans = `${fmtMs(median(state.timings))} live`;
  el.summary.textContent = `Dictation JA: ${ja} · ZH: ${zh} · Translate: ${trans}`;
}

// Mic: presence, and a one-shot probe on select. Nothing is recorded or sent.
let micStream = null;
function stopMic() { if (micStream) { for (const t of micStream.getTracks()) t.stop(); micStream = null; } }
function renderMicPresence() {
  const has = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  el.micInfo.textContent = '';
  el.micInfo.append('getUserMedia: ', bold(has ? 'present' : 'absent'));
  if (state.diag.mic) el.micInfo.append(' · test: ', bold(state.diag.mic));
}
el.testMic.addEventListener('click', async () => {
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
    state.diag.mic = 'no API'; setVerdict(el.vMic, 'fail', 'FAIL'); renderMicPresence(); return;
  }
  setVerdict(el.vMic, 'run', 'ASKING');
  try {
    const stream = await Promise.race([
      navigator.mediaDevices.getUserMedia({ audio: true }),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'Timeout' })), 15000)),
    ]);
    micStream = stream;
    const n = stream.getAudioTracks().length;
    stopMic(); // stop every track at once
    state.diag.mic = `granted · ${n} track${n === 1 ? '' : 's'}, stopped`;
    setVerdict(el.vMic, 'pass', 'PASS');
  } catch (err) {
    stopMic();
    state.diag.mic = err?.name || 'Error';
    setVerdict(el.vMic, 'fail', 'FAIL');
  }
  renderMicPresence();
});

const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
async function refreshDevice() {
  const facts = [];
  const wasm = typeof WebAssembly === 'object';
  let simd = false;
  try { simd = wasm && WebAssembly.validate(SIMD_PROBE); } catch { /* no */ }
  facts.push(['WebAssembly', wasm ? 'yes' : 'no'], ['SIMD', simd ? 'yes' : 'no']);
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) facts.push(['Storage', `${mb(est.usage)} used of ${mb(est.quota)}`]);
    else facts.push(['Storage', 'unknown']);
  } catch { facts.push(['Storage', 'unknown']); }
  const [ja, zh] = await Promise.all([checkCached('ja'), checkCached('zh')]);
  facts.push(['Cached', [ja && 'JA', zh && 'ZH'].filter(Boolean).join(' + ') || 'none']);
  facts.push(['Loaded', state.model.status === 'ready' ? `${LANGS[state.model.lang].code}${state.model.loadMs ? ` (${fmtMs(state.model.loadMs)})` : ''}` : state.model.status]);
  facts.push(['Memory', navigator.deviceMemory ? `${navigator.deviceMemory} GB` : 'not exposed']);
  facts.push(['Cores', navigator.hardwareConcurrency ? String(navigator.hardwareConcurrency) : 'not exposed']);
  facts.push(['Viewport', `${innerWidth}×${innerHeight} @${(devicePixelRatio || 1).toFixed(2)}x`]);
  el.deviceInfo.textContent = '';
  for (const [k, v] of facts) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    el.deviceInfo.append(dt, dd);
  }
  setVerdict(el.vDevice, wasm && simd ? 'pass' : wasm ? 'unknown' : 'fail', wasm && simd ? 'PASS' : wasm ? 'UNKNOWN' : 'FAIL');
}
const mb = (b) => (b == null ? '?' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

function refreshDiag() {
  renderDict(); renderTest(); renderLive(); renderMicPresence(); renderSummary(); refreshDevice();
}

// ------------------------------------------------------------------ lifecycle
document.addEventListener('visibilitychange', () => {
  document.documentElement.classList.toggle('paused', document.hidden);
  if (document.hidden) stopMic();
});
addEventListener('online', () => { if (state.model.status === 'error') el.retry.click(); });

// Test hooks for the Tester (read-only views plus the polish stub mode).
window.__lt = {
  get state() { return { lang: state.lang, polish: state.polish, polishMode: POLISH_MODE, model: { ...state.model }, ring: state.ring }; },
  captions: () => state.captions.map(({ id, src, lang, en, state: s, ms, polished, li }) => ({ id, src, lang, en, state: s, ms, polished, age: li?.dataset.age, tag: li?.querySelector('.ctag')?.textContent || '' })),
  timings: () => [...state.timings],
  polishStub,
};

// ------------------------------------------------------------------ start
fitViewport();
addEventListener('resize', fitViewport);
addEventListener('load', fitViewport);
try { visualViewport.addEventListener('resize', fitViewport); } catch { /* unavailable */ }
renderLang();
renderPolish();
setRing('wait');
history.replaceState(HOME, '');
show(HOME);
startWorker();
loadModel(state.lang);
try {
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js').catch(() => {});
} catch { /* unavailable */ }
