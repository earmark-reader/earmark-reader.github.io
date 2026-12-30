// Turns sentences into sound, entirely on this device.
import * as ort from './vendor/ort.wasm.min.mjs';
import { createPiperPhonemize } from './vendor/piper_phonemize.mjs';

const VENDOR = new URL('./vendor/', import.meta.url).href;
const MODELS = 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/';
const CACHE = 'earmark-voices-v1';

ort.env.wasm.wasmPaths = VENDOR;
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? +new URL(self.location.href).searchParams.get('threads') || Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1))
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

// Shortens speech without raising its pitch: overlapping slices are taken further
// apart than they're laid down, each nudged to line up with the one before (WSOLA).
function shorten(x, factor, rate) {
  const hop = Math.round(rate * 0.012), size = hop * 2, reach = Math.round(rate * 0.008);
  const frames = Math.floor((x.length - size - reach) / (hop * factor));
  if (factor === 1 || frames < 2) return x;
  const win = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((Math.PI * i) / hop));
  const out = new Float32Array((frames + 1) * hop);
  let at = 0;
  for (let f = 0; f < frames; f++) {
    if (f) {
      const want = at + hop, near = Math.round(f * hop * factor); // want: what would follow on naturally
      let best = -Infinity;
      for (let s = Math.max(0, near - reach); s <= near + reach; s += 2) {
        let dot = 0, power = 1e-6;
        for (let i = 0; i < hop; i += 3) { const v = x[s + i]; dot += v * x[want + i]; power += v * v; }
        const score = dot / Math.sqrt(power);
        if (score > best) { best = score; at = s; }
      }
    }
    for (let i = 0; i < size; i++) out[f * hop + i] += x[at + i] * (f || i >= hop ? win[i] : 1);
  }
  return out;
}

// Trims silence, evens out the volume and adds the pause that follows the sentence.
function finish(pcm, rate, tailSeconds) {
  let a = 0, b = pcm.length - 1, peak = 0;
  while (a < b && Math.abs(pcm[a]) < 0.012) a++;
  while (b > a && Math.abs(pcm[b]) < 0.012) b--;
  a = Math.max(0, a - Math.round(rate * 0.015));
  b = Math.min(pcm.length, b + Math.round(rate * 0.04));
  for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  const gain = peak > 0.05 ? 0.9 / peak : 1;
  const n = b - a, tail = Math.round(rate * tailSeconds);
  const out = new Int16Array(n + tail);
  for (let i = 0; i < n; i++) out[i] = Math.max(-1, Math.min(1, pcm[a + i] * gain)) * 32767;
  return { pcm: out, rate, speech: n / rate, seconds: (n + tail) / rate };
}

async function speak({ text, base, squeeze = 1, tail }) {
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
  const line = finish(shorten(output.data, squeeze, config.audio.sample_rate), config.audio.sample_rate, tail);
  return { ...line, phonemizeMs: t1 - t0, totalMs: performance.now() - t0 };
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
