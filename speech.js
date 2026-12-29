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

const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=';

class FastEngine {
  constructor(host) {
    this.host = host;
    this.calls = new Map();
    this.seq = 0;
    this.els = [new Audio(), new Audio()];
    for (const el of this.els) {
      el.preservesPitch = el.webkitPreservesPitch = true;
      el.addEventListener('ended', () => el === this.el && this.clip && this.advance());
      el.addEventListener('error', () => el === this.el && this.clip && this.advance());
    }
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
    return this.queue.reduce((t, c) => t + (c.seconds * c.base) / this.host.speed, 0);
  }
  async pump() {
    if (this.pumping || !this.active) return;
    this.pumping = true;
    const gen = this.gen;
    try {
      while (gen === this.gen && this.cursor && (this.buffered < 25 || this.queue.length < 3) && this.queue.length < 60) {
        const pos = this.cursor;
        const s = await this.host.sentence(pos);
        const base = baseFor(this.host.speed);
        const wav = await this.call({ type: 'speak', text: s.say, base, tail: 0.14 / base });
        if (gen !== this.gen) break;
        const pace = (wav.speech * base * 1000) / wav.totalMs;
        this.pace = this.pace ? this.pace * 0.8 + pace * 0.2 : pace;
        this.queue.push({ ...wav, pos, base, url: URL.createObjectURL(wav.blob) });
        this.cursor = await this.host.after(pos);
        if (gen !== this.gen) break;
        this.prime();
        if (!this.clip) this.advance();
      }
    } catch (e) {
      if (gen === this.gen) this.host.onError(e);
    }
    this.pumping = false;
    if (gen !== this.gen && this.active) this.pump();
  }
  prime() {
    const el = this.els[this.el === this.els[0] ? 1 : 0], c = this.queue[0];
    if (c && el.dataset.url !== c.url) { el.dataset.url = c.url; el.src = c.url; }
  }
  advance() {
    if (this.clip) URL.revokeObjectURL(this.clip.url);
    this.clip = this.queue.shift();
    if (!this.clip) {
      if (this.cursor) { this.host.onWait(); this.pump(); } else if (this.active) { this.stop(); this.host.onEnd(); }
      return;
    }
    const el = this.els[this.el === this.els[0] ? 1 : 0];
    if (el.dataset.url !== this.clip.url) { el.dataset.url = this.clip.url; el.src = this.clip.url; }
    this.el = el;
    this.applySpeed();
    this.host.onSentence(this.clip.pos);
    if (!this.paused) this.play();
    this.prime();
    this.pump();
  }
  play() {
    this.el.play().catch((e) => { if (e.name === 'NotAllowedError') this.host.onBlocked(); });
  }
  applySpeed() {
    if (!this.clip) return;
    this.el.defaultPlaybackRate = this.el.playbackRate = this.host.speed / this.clip.base;
  }
  setSpeed() { this.applySpeed(); this.pump(); }
  pause() { this.paused = true; this.el?.pause(); }
  resume() {
    this.paused = false;
    if (this.clip) this.play(); else this.pump();
  }
  progress() { return this.clip ? Math.min(1, this.el.currentTime / this.clip.speech) : 0; }
  stop() {
    this.gen++;
    this.active = this.paused = false;
    for (const el of this.els) el.pause();
    for (const c of [this.clip, ...this.queue]) if (c) URL.revokeObjectURL(c.url);
    this.queue = [];
    this.clip = null;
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
