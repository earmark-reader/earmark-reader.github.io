// Turns sentences into WAV clips, entirely on this device.
import * as ort from './vendor/ort.wasm.min.mjs';
import { createPiperPhonemize } from './vendor/piper_phonemize.mjs';

const VENDOR = new URL('./vendor/', import.meta.url).href;
const MODELS = 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/';
const CACHE = 'earmark-voices-v1';

ort.env.wasm.wasmPaths = VENDOR;
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1))
  : 1;

let phonemizerFiles, session, config, loadedVoice;

async function cached(url, onProgress) {
  const cache = await caches.open(CACHE).catch(() => null);
  const hit = await cache?.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(got, total);
  }
  const blob = new Blob(parts);
  if (total && got < total) throw new Error('Download was cut short');
  await cache?.put(url, new Response(blob)).catch(() => {});
  return blob.arrayBuffer();
}

async function load(voice, path, id) {
  if (loadedVoice === voice) return;
  let last = 0;
  const progress = (got, total) => {
    const pct = total ? Math.round((got / total) * 100) : 0;
    if (pct !== last) postMessage({ type: 'progress', id, pct: (last = pct) });
  };
  phonemizerFiles ??= await Promise.all([
    cached(VENDOR + 'piper_phonemize.wasm'),
    cached(VENDOR + 'piper_phonemize.data'),
  ]);
  const [model, json] = await Promise.all([
    cached(MODELS + path, progress),
    cached(MODELS + path + '.json'),
  ]);
  const next = await ort.InferenceSession.create(new Uint8Array(model), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  await session?.release?.();
  session = next;
  config = JSON.parse(new TextDecoder().decode(json));
  phonemizer = null;
  loadedVoice = voice;
}

// The phonemizer is a command-line program compiled to WebAssembly. Starting it
// is the slow part, so one instance is kept and called again for each sentence.
let phonemizer, lines;
async function phonemize(text, retry = true) {
  try {
    phonemizer ??= await createPiperPhonemize({
      wasmBinary: phonemizerFiles[0],
      getPreloadedPackage: () => phonemizerFiles[1],
      locateFile: (f) => VENDOR + f,
      noExitRuntime: true,
      print: (l) => lines.push(l),
      printErr: () => {},
    });
    lines = [];
    phonemizer.callMain([
      '-l', config.espeak.voice,
      '--input', JSON.stringify([{ text }]),
      '--espeak_data', '/espeak-ng-data',
    ]);
    if (!lines.length) throw new Error('No pronunciation returned');
    return lines.flatMap((l) => JSON.parse(l).phoneme_ids);
  } catch (e) {
    phonemizer = null;
    if (retry) return phonemize(text, false);
    throw e;
  }
}

function toWav(pcm, rate, tailSeconds) {
  let a = 0, b = pcm.length - 1, peak = 0;
  while (a < b && Math.abs(pcm[a]) < 0.012) a++;
  while (b > a && Math.abs(pcm[b]) < 0.012) b--;
  a = Math.max(0, a - Math.round(rate * 0.015));
  b = Math.min(pcm.length, b + Math.round(rate * 0.04));
  for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  const gain = peak > 0.05 ? 0.9 / peak : 1;
  const n = b - a, tail = Math.round(rate * tailSeconds);
  const buf = new ArrayBuffer(44 + (n + tail) * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, buf.byteLength - 8, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, (n + tail) * 2, true);
  const out = new Int16Array(buf, 44);
  for (let i = 0; i < n; i++) out[i] = Math.max(-1, Math.min(1, pcm[a + i] * gain)) * 32767;
  return { blob: new Blob([buf], { type: 'audio/wav' }), speech: n / rate, seconds: (n + tail) / rate };
}

async function speak({ text, base, tail }) {
  const t0 = performance.now();
  const ids = await phonemize(text);
  const t1 = performance.now();
  const { noise_scale, length_scale, noise_w } = config.inference;
  // The model rounds every sound up to a whole frame, so about a quarter of a
  // sentence's length doesn't shrink with the setting. Ask for more to compensate.
  const pace = (1 / base - 0.259) / 0.741;
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([noise_scale, length_scale * pace, noise_w]), [3]),
  };
  const { output } = await session.run(feeds);
  const wav = toWav(output.data, config.audio.sample_rate, tail);
  return { ...wav, phonemizeMs: t1 - t0, totalMs: performance.now() - t0 };
}

let chain = Promise.resolve();
onmessage = ({ data }) => {
  chain = chain.then(async () => {
    try {
      const result = data.type === 'load' ? await load(data.voice, data.path, data.id) : await speak(data);
      postMessage({ type: 'done', id: data.id, result });
    } catch (e) {
      postMessage({ type: 'error', id: data.id, message: e?.message || String(e) });
    }
  });
};
