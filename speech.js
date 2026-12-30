// Two ways to speak: "fast" clips made by the voice worker, and the device's own voices.

export const FAST = [
  { id: 'us-woman', name: 'American woman', path: 'en/en_US/hfc_female/medium/en_US-hfc_female-medium.onnx' },
  { id: 'us-man', name: 'American man', path: 'en/en_US/hfc_male/medium/en_US-hfc_male-medium.onnx' },
  { id: 'gb-woman', name: 'British woman', path: 'en/en_GB/cori/medium/en_GB-cori-medium.onnx' },
  { id: 'gb-man', name: 'British man', path: 'en/en_GB/alan/medium/en_GB-alan-medium.onnx' },
];

// At higher speeds the voice itself talks faster, and playback makes up the rest.
// That sounds clearer than stretching alone and leaves less audio to generate.
// Some browsers go silent when asked to stretch sound more than about 4 times, so at
// the top speeds the clip is also shortened (squeezed) before it's played.
function recipe(speed) {
  if (speed > 10) return { talk: 2, squeeze: 3.3, base: 6 }; // asked for 2, the voice manages about 1.8
  const talk = speed < 0.9 ? 0.8 : speed < 1.25 ? 1 : speed < 2 ? 1.25 : 1.5;
  const squeeze = speed > 5 ? 2 : 1;
  return { talk, squeeze, base: talk * squeeze }; // base: how much faster than normal the sound is
}

// One worker can't make speech fast enough above 10x. Computers with cores to spare get
// a second one; phones don't, because it needs its own copy of the voice in memory.
const CAN_HELP = self.crossOriginIsolated && navigator.hardwareConcurrency >= 10 && matchMedia('(pointer:fine)').matches;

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
    this.workers = [];
    this.voices = [];
    this.calls = [new Map(), new Map()];
    this.jobs = [];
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
  call(msg, i = 0) {
    const calls = this.calls[i];
    if (!this.workers[i]) {
      const w = (this.workers[i] = new Worker(i ? './voice-worker.js?threads=4' : './voice-worker.js', { type: 'module' }));
      w.onmessage = ({ data }) => {
        if (data.type === 'progress') return i || this.host.onProgress(data.pct);
        const c = calls.get(data.id);
        calls.delete(data.id);
        data.type === 'done' ? c?.resolve(data.result) : c?.reject(new Error(data.message));
      };
      w.onerror = (e) => {
        for (const c of calls.values()) c.reject(new Error(e.message || 'The voice could not start'));
        calls.clear();
        this.workers[i] = this.voices[i] = null;
      };
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      this.workers[i].postMessage({ ...msg, id });
    });
  }
  async load(id, i = 0) {
    if (this.voices[i] === id) return;
    const v = FAST.find((f) => f.id === id);
    await this.call({ type: 'load', voice: id, path: v.path }, i);
    this.voices[i] = id;
  }
  // How many workers can take a sentence now. The second starts loading when first needed.
  get crew() {
    if (!CAN_HELP || this.host.speed <= 10 || this.helpFailed) return 1;
    if (this.voices[1] === this.voices[0]) return 2;
    this.helping ??= this.load(this.voices[0], 1).catch(() => { this.helpFailed = true; }).finally(() => { this.helping = null; });
    return 1;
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
  get wanted() {
    return this.cursor && (this.buffered < 25 || this.queue.length < 3) && this.queue.length < 100;
  }
  async make(pos, text, crew) {
    const { talk, squeeze, base } = recipe(this.host.speed);
    const i = crew > 1 && this.calls[1].size < this.calls[0].size ? 1 : 0;
    const line = await this.call({ type: 'speak', text, base: talk, squeeze, tail: 0.25 / base }, i);
    const pace = (line.speech * base * 1000 * crew) / line.totalMs;
    this.pace = this.pace ? this.pace * 0.8 + pace * 0.2 : pace;
    return { ...line, pos, base };
  }
  async pump() {
    if (this.pumping || !this.active) return;
    this.pumping = true;
    const gen = this.gen;
    const jobs = (this.jobs = []); // sentences being made, in reading order
    try {
      while (gen === this.gen && (jobs.length || this.wanted)) {
        const crew = this.crew;
        while (jobs.length < crew && this.wanted) {
          const pos = this.cursor;
          const s = await this.host.sentence(pos);
          const next = await this.host.after(pos);
          if (gen !== this.gen) break;
          this.cursor = next;
          const job = this.make(pos, s.say, crew);
          job.catch(() => {}); // reported below, when its turn comes
          jobs.push(job);
        }
        if (gen !== this.gen) break;
        const line = await jobs[0];
        if (gen !== this.gen) break;
        jobs.shift();
        this.queue.push(line);
        // At the top speeds, gather a little first so reading doesn't stutter.
        const enough = this.host.speed <= 10 || this.buffered > 1.5 || !(jobs.length || this.wanted);
        if (!this.clip && enough) this.advance();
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
      if (this.cursor || this.jobs.length) { this.host.onWait(); this.pump(); } else if (this.active) { this.stop(); this.host.onEnd(); }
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
      this.jobs = [];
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
    this.jobs = [];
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
