// Two ways to speak: "fast" clips made by the voice worker, and the device's own voices.

export const FAST = [
  { id: 'us-woman', name: 'American woman', path: 'en/en_US/hfc_female/medium/en_US-hfc_female-medium.onnx' },
  { id: 'us-man', name: 'American man', path: 'en/en_US/hfc_male/medium/en_US-hfc_male-medium.onnx' },
  { id: 'gb-woman', name: 'British woman', path: 'en/en_GB/cori/medium/en_GB-cori-medium.onnx' },
  { id: 'gb-man', name: 'British man', path: 'en/en_GB/alan/medium/en_GB-alan-medium.onnx' },
];

// At higher speeds the voice itself talks faster, and playback makes up the rest.
// That sounds clearer than stretching alone and leaves less audio to generate.
const baseFor = (speed) => (speed < 0.9 ? 0.8 : speed < 1.25 ? 1 : speed < 2 ? 1.25 : 1.5);
// Some browsers go silent when asked to stretch sound more than about 4 times, so
// above 5x the clip is also shortened before it's played.
const squeezeFor = (speed) => (speed > 5 ? 2 : 1);

const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=';

function toWav(parts, rate) {
  const bytes = parts.reduce((n, p) => n + p.byteLength, 0);
  const v = new DataView(new ArrayBuffer(44));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  return new Blob([v, ...parts], { type: 'audio/wav' });
}

class FastEngine {
  constructor(host) {
    this.host = host;
    this.calls = new Map();
    this.seq = 0;
    this.els = [new Audio(), new Audio()];
    for (const el of this.els) {
      el.preservesPitch = el.webkitPreservesPitch = true;
      el.addEventListener('timeupdate', () => el === this.el && this.follow());
      el.addEventListener('ended', () => el === this.el && this.clip && this.advance());
      el.addEventListener('error', () => el === this.el && this.clip && this.advance());
    }
    // Sound carries on in a hidden tab, where timers slow down but timeupdate doesn't.
    setInterval(() => this.clip && !this.paused && this.follow(), 40);
    this.queue = [];
    this.gen = 0;
    this.pace = 0; // seconds of speech made per second of work
  }
  // Phones only allow sound that starts from a tap, so both players are started once here.
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    for (const el of this.els) { el.src = SILENCE; el.play().catch(() => {}); }
  }
  call(msg) {
    if (!this.worker) {
      this.worker = new Worker('./voice-worker.js', { type: 'module' });
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'progress') return this.host.onProgress(data.pct);
        const c = this.calls.get(data.id);
        this.calls.delete(data.id);
        data.type === 'done' ? c?.resolve(data.result) : c?.reject(new Error(data.message));
      };
      this.worker.onerror = (e) => {
        for (const c of this.calls.values()) c.reject(new Error(e.message || 'The voice could not start'));
        this.calls.clear();
        this.worker = null;
        this.voice = null;
      };
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id });
    });
  }
  async load(id) {
    if (this.voice === id) return;
    const v = FAST.find((f) => f.id === id);
    await this.call({ type: 'load', voice: id, path: v.path });
    this.voice = id;
  }
  async start(pos, voice) {
    this.stop();
    const gen = this.gen;
    await this.load(voice);
    if (gen !== this.gen) return;
    this.cursor = pos;
    this.active = true;
    this.pump();
  }
  get buffered() { // seconds of listening ready, at the current speed
    return [...this.queue, ...(this.ready?.lines || [])].reduce((t, c) => t + (c.seconds * c.base) / this.host.speed, 0);
  }
  async pump() {
    if (this.pumping || !this.active) return;
    this.pumping = true;
    const gen = this.gen;
    try {
      while (gen === this.gen && this.cursor && (this.buffered < 25 || this.queue.length < 3) && this.queue.length < 60) {
        const pos = this.cursor;
        const s = await this.host.sentence(pos);
        const talk = baseFor(this.host.speed), squeeze = squeezeFor(this.host.speed);
        const base = talk * squeeze; // how much faster than normal the finished sound is
        const line = await this.call({ type: 'speak', text: s.say, base: talk, squeeze, tail: 0.25 / base });
        const next = await this.host.after(pos);
        if (gen !== this.gen) break;
        const pace = (line.speech * base * 1000) / line.totalMs;
        this.pace = this.pace ? this.pace * 0.8 + pace * 0.2 : pace;
        this.queue.push({ ...line, pos, base });
        this.cursor = next;
        if (!this.clip) this.advance();
      }
    } catch (e) {
      if (gen === this.gen) this.host.onError(e);
    }
    this.pumping = false;
    if (gen !== this.gen && this.active) this.pump();
  }
  // Changing from one clip to the next costs about a tenth of a second, which adds up
  // at high speed. So the sentences that are ready are joined into one longer clip.
  join() {
    const first = this.queue[0];
    if (!first) return null;
    const clip = { base: first.base, lines: [], seconds: 0 };
    while (this.queue.length && this.queue[0].base === clip.base && (clip.seconds * clip.base) / this.host.speed < 8) {
      const line = this.queue.shift();
      clip.lines.push({ ...line, from: clip.seconds });
      clip.seconds += line.pcm.length / line.rate;
    }
    clip.url = URL.createObjectURL(toWav(clip.lines.map((l) => l.pcm), first.rate));
    return clip;
  }
  get spare() { return this.els[this.el === this.els[0] ? 1 : 0]; }
  prime() {
    if (this.ready || !(this.ready = this.join())) return;
    this.spare.src = this.ready.url;
  }
  unprime() {
    if (!this.ready) return;
    URL.revokeObjectURL(this.ready.url);
    this.queue.unshift(...this.ready.lines);
    this.ready = null;
  }
  advance() {
    if (this.clip) URL.revokeObjectURL(this.clip.url);
    this.clip = null;
    this.prime();
    if (!this.ready) {
      if (this.cursor) { this.host.onWait(); this.pump(); } else if (this.active) { this.stop(); this.host.onEnd(); }
      return;
    }
    this.el = this.spare;
    this.clip = this.ready;
    this.ready = this.line = null;
    this.applySpeed();
    this.follow();
    if (!this.paused) this.play();
    this.pump();
  }
  // Keeps the highlight on the sentence being heard, and lines up the next clip.
  follow() {
    if (!this.clip) return;
    const t = this.el.currentTime;
    const line = this.clip.lines.findLast((l) => l.from <= t + 0.01);
    if (line !== this.line) { this.line = line; this.host.onSentence(line.pos); }
    if ((this.clip.seconds - t) / this.el.playbackRate < 0.8) this.prime();
  }
  play() {
    this.el.play().catch((e) => { if (e.name === 'NotAllowedError') this.host.onBlocked(); });
  }
  applySpeed() {
    if (!this.clip) return;
    this.el.defaultPlaybackRate = this.el.playbackRate = Math.min(4, this.host.speed / this.clip.base);
  }
  setSpeed() {
    this.applySpeed();
    this.unprime();
    // Sentences made for a very different speed would sound poor, so make those again.
    const i = this.queue.findIndex((l) => this.host.speed / l.base > 4 || this.host.speed / l.base < 0.6);
    if (i >= 0) {
      this.cursor = this.queue[i].pos;
      this.queue.length = i;
      this.gen++;
    }
    this.pump();
  }
  pause() { this.paused = true; this.el?.pause(); }
  resume() {
    this.paused = false;
    if (this.clip) this.play(); else this.pump();
  }
  progress() { return this.line ? Math.max(0, Math.min(1, (this.el.currentTime - this.line.from) / this.line.speech)) : 0; }
  stop() {
    this.gen++;
    this.active = this.paused = false;
    for (const el of this.els) el.pause();
    for (const c of [this.clip, this.ready]) if (c) URL.revokeObjectURL(c.url);
    this.queue = [];
    this.clip = this.ready = this.line = null;
  }
}

class DeviceEngine {
  constructor(host) { this.host = host; this.gen = 0; }
  unlock() {}
  async start(pos, voice) {
    this.stop();
    this.voice = speechSynthesis.getVoices().find((v) => v.voiceURI === voice);
    this.active = true;
    this.pos = pos;
    this.say();
  }
  async say() {
    const gen = ++this.gen, pos = this.pos;
    const s = await this.host.sentence(pos);
    if (gen !== this.gen) return;
    const u = (this.utterance = new SpeechSynthesisUtterance(s.say));
    if (this.voice) { u.voice = this.voice; u.lang = this.voice.lang; }
    u.rate = this.host.speed;
    this.at = 0;
    this.len = s.say.length;
    u.onboundary = (e) => { if (gen === this.gen) this.at = e.charIndex + (e.charLength || 4); };
    u.onend = async () => {
      if (gen !== this.gen) return;
      this.pos = await this.host.after(pos);
      if (gen !== this.gen) return;
      if (this.pos) this.say(); else { this.stop(); this.host.onEnd(); }
    };
    u.onerror = (e) => { if (gen === this.gen && !/interrupted|canceled/.test(e.error)) this.host.onError(new Error('This device’s voice stopped working. Choose another voice.')); };
    this.host.onSentence(pos);
    speechSynthesis.speak(u);
  }
  // Device voices can't change speed mid-sentence, so the sentence starts again.
  setSpeed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (this.active && !this.paused) { this.gen++; speechSynthesis.cancel(); this.say(); } }, 250);
  }
  pause() { this.paused = true; this.gen++; speechSynthesis.cancel(); }
  resume() { this.paused = false; this.say(); }
  progress() { return this.len ? Math.min(1, this.at / this.len) : 0; }
  stop() { this.gen++; this.active = this.paused = false; speechSynthesis.cancel(); }
}

export const makeEngines = (host) => ({ fast: new FastEngine(host), device: new DeviceEngine(host) });
