// Live Translate: the on-glasses translator (AC-2, AC-3).
// Runs Opus MT (ja→en or zh→en) through Transformers.js in a Web Worker, so
// the caption animation on the main thread never waits on inference.
//
// Protocol (main → worker):
//   { type: 'load', lang }                    make `lang` the loaded model
//   { type: 'translate', id, lang, text }     translate one sentence
//   { type: 'cached' }                        which models are in the cache
// Worker → main:
//   { type: 'progress', lang, pct, loaded, total, cached }
//   { type: 'ready', lang, ms, cached }
//   { type: 'error', lang, message }
//   { type: 'result', id, lang, text, ms }
//   { type: 'failed', id, message }
//   { type: 'cached', ja, zh }
//
// Only one model is held in memory at a time: switching disposes the other.
// Nothing but the model download leaves the device: translation is local.

import { pipeline, env } from './vendor/transformers.min.js?v=2';

const MODELS = { ja: 'Xenova/opus-mt-ja-en', zh: 'Xenova/opus-mt-zh-en' };
// Quantized (q8) ONNX: encoder 50.7 MB + merged decoder 58.0 MB per language.
const EXPECTED_BYTES = 110e6;
// Cache Storage name. Every app on the deploy origin shares one origin, so
// it is app-prefixed. The ONNX runtime's wasm is cached here too.
env.cacheKey = 'live-translate-models';
env.useBrowserCache = true;
env.allowLocalModels = false;
try {
  env.backends.onnx.wasm.numThreads = 1; // GitHub Pages is not cross-origin isolated
} catch { /* older runtime */ }

let current = null;   // { lang, pipe }
let loading = null;   // { lang, promise }
let chain = Promise.resolve();

async function isCached(lang) {
  try {
    const cache = await caches.open(env.cacheKey);
    const keys = await cache.keys();
    const id = MODELS[lang];
    return keys.some((r) => r.url.includes(id) && r.url.includes('decoder_model_merged'));
  } catch { return false; }
}

async function load(lang) {
  if (current?.lang === lang) return current.pipe;
  if (loading?.lang === lang) return loading.promise;
  const promise = (async () => {
    // One model in memory at a time (AC-3).
    if (current) {
      const old = current; current = null;
      try { await old.pipe.dispose(); } catch { /* best effort */ }
    }
    const cached = await isCached(lang);
    const t0 = performance.now();
    const files = new Map();
    let lastPost = 0;
    const pipe = await pipeline('translation', MODELS[lang], {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p) => {
        if (p.status === 'progress' || p.status === 'done') {
          const f = files.get(p.file) || { loaded: 0, total: 0 };
          if (p.total) f.total = p.total;
          f.loaded = p.status === 'done' ? (f.total || f.loaded) : (p.loaded || 0);
          files.set(p.file, f);
          const now = performance.now();
          if (now - lastPost < 120 && p.status !== 'done') return;
          lastPost = now;
          let loaded = 0, total = 0;
          for (const v of files.values()) { loaded += v.loaded; total += v.total; }
          const pct = Math.min(99, Math.floor((loaded / Math.max(total, EXPECTED_BYTES)) * 100));
          postMessage({ type: 'progress', lang, pct, loaded, total, cached });
        }
      },
    });
    current = { lang, pipe };
    postMessage({ type: 'ready', lang, ms: Math.round(performance.now() - t0), cached });
    return pipe;
  })();
  loading = { lang, promise };
  try { return await promise; }
  catch (err) {
    postMessage({ type: 'error', lang, message: String(err?.message || err) });
    throw err;
  } finally {
    if (loading?.promise === promise) loading = null;
  }
}

async function translate({ id, lang, text }) {
  let pipe;
  try { pipe = await load(lang); }
  catch (err) { postMessage({ type: 'failed', id, message: String(err?.message || err) }); return; }
  const t0 = performance.now();
  try {
    // Greedy decoding: about 3× faster than beam search on a phone-class chip,
    // and Opus MT stays fluent on single sentences.
    const out = await pipe(text, { max_new_tokens: 200, num_beams: 1, do_sample: false });
    const en = (Array.isArray(out) ? out[0]?.translation_text : out?.translation_text) || '';
    postMessage({ type: 'result', id, lang, text: en.trim(), ms: Math.round(performance.now() - t0) });
  } catch (err) {
    postMessage({ type: 'failed', id, message: String(err?.message || err) });
  }
}

self.addEventListener('message', (e) => {
  const msg = e.data || {};
  if (msg.type === 'load') {
    // Loads jump the queue only when idle; otherwise they run in order.
    chain = chain.then(() => load(msg.lang)).catch(() => {});
  } else if (msg.type === 'translate') {
    chain = chain.then(() => translate(msg)).catch(() => {});
  } else if (msg.type === 'cached') {
    Promise.all([isCached('ja'), isCached('zh')]).then(([ja, zh]) => postMessage({ type: 'cached', ja, zh }));
  }
});
