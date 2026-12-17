# Live Translate

Japanese or Mandarin in, English captions out, on **Meta Ray-Ban Display** glasses. Select **Listen**, let the other person talk into the glasses' dictation, and read the English a beat later as a holographic caption that decodes into place.

- Translation runs **on the glasses**: Opus MT (ja→en, zh→en) through Transformers.js in a Web Worker. Each model is about 110 MB. It downloads once, then works offline.
- Kana in the text means Japanese, so the app switches the language for you.
- **Polish** (optional) can send each finished sentence to a hosted model for cleanup. It stays "not set up" until a polish endpoint is configured (`POLISH_ENDPOINT` in `app.js`).
- **Check** opens Diagnostics: a dictation probe, a translator speed test, live timing, mic API and device facts.

No transcripts are saved. Only the language and Polish settings are stored.

Model credits: [Helsinki-NLP Opus MT](https://huggingface.co/Helsinki-NLP), ONNX conversions by [Xenova](https://huggingface.co/Xenova/opus-mt-ja-en). Transformers.js is Apache-2.0 (`vendor/transformers.LICENSE`).
