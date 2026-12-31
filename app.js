import * as pdfjs from './vendor/pdf/pdf.min.mjs';
import { DocText } from './text.js';
import { FAST, makeEngines } from './speech.js';

const $ = (id) => document.getElementById(id);
const PDF = new URL('./vendor/pdf/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = PDF + 'pdf.worker.min.mjs';

/* ---------- Saved PDFs and settings ---------- */

const dbReady = new Promise((resolve, reject) => {
  const r = indexedDB.open('earmark', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('books', { keyPath: 'id' }); r.result.createObjectStore('files'); };
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function db(stores, mode, run) {
  const t = (await dbReady).transaction(stores, mode);
  const req = run(...stores.map((s) => t.objectStore(s)));
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(req?.result); t.onerror = t.onabort = () => reject(t.error); });
}
const settings = { speed: 1, voice: null, night: false, ...JSON.parse(localStorage.getItem('earmark') || '{}') };
const saveSettings = () => localStorage.setItem('earmark', JSON.stringify(settings));

/* ---------- Shelf ---------- */

async function drawShelf() {
  const books = (await db(['books'], 'readonly', (b) => b.getAll())).sort((a, b) => b.opened - a.opened);
  $('books').replaceChildren(...books.map((b) => {
    const li = document.createElement('li');
    li.innerHTML = '<button class="book"><span><b></b><small></small></span></button><button class="plain"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>';
    const [open, del] = li.children;
    const cover = document.createElement(b.cover ? 'img' : 'i');
    if (b.cover) { cover.src = b.cover; cover.alt = ''; }
    open.prepend(cover);
    li.querySelector('b').textContent = b.name;
    li.querySelector('small').textContent = b.pos ? `Page ${b.pos.p} of ${b.pages}` : `${b.pages} pages`;
    open.onclick = () => openBook(b.id);
    del.setAttribute('aria-label', `Remove ${b.name}`);
    del.onclick = async () => {
      if (!confirm(`Remove “${b.name}” and your place in it from this device?`)) return;
      await db(['books', 'files'], 'readwrite', (x, y) => { x.delete(b.id); y.delete(b.id); });
      drawShelf();
    };
    return li;
  }));
}

const openPdf = (buf) => pdfjs.getDocument({
  data: buf, wasmUrl: PDF + 'wasm/', standardFontDataUrl: PDF + 'standard_fonts/', iccUrl: PDF + 'iccs/', isEvalSupported: false,
}).promise;

async function addFiles(files) {
  const added = [];
  for (const f of files) {
    $('shelf-msg').textContent = `Opening ${f.name}`;
    try {
      const buf = await f.arrayBuffer();
      const id = `${f.name}|${f.size}`;
      const doc = await openPdf(buf.slice(0));
      const old = await db(['books'], 'readonly', (b) => b.get(id));
      const page = await doc.getPage(1);
      const vp = page.getViewport({ scale: 1 });
      const c = document.createElement('canvas');
      const view = page.getViewport({ scale: 140 / vp.width });
      c.width = view.width; c.height = view.height;
      await page.render({ canvas: c, viewport: view }).promise.catch(() => {});
      const book = { id, name: f.name.replace(/\.pdf$/i, ''), pages: doc.numPages, cover: c.toDataURL('image/jpeg', 0.75), pos: old?.pos, opened: Date.now() };
      await doc.loadingTask.destroy();
      await db(['books', 'files'], 'readwrite', (b, x) => { b.put(book); x.put(new Blob([buf]), id); });
      added.push(id);
    } catch (e) {
      console.error(e);
      $('shelf-msg').textContent =
        e.name === 'PasswordException' ? `${f.name} is locked with a password. Save an unlocked copy and open that.`
        : e.name === 'QuotaExceededError' ? 'There is no space left for this PDF. Remove one below and try again.'
        : `${f.name} couldn’t be opened. Check that it is a PDF and isn’t damaged.`;
      await drawShelf();
      return;
    }
  }
  $('shelf-msg').textContent = '';
  navigator.storage?.persist?.();
  if (added.length === 1) openBook(added[0]); else drawShelf();
}
$('file').onchange = async (e) => { await addFiles([...e.target.files]); e.target.value = ''; };
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (book) closeBook();
  addFiles([...e.dataTransfer.files]);
});

/* ---------- Pages ---------- */

let book, doc, text, sheets = [], pos = null, following = true, watcher, sheetWidth = 0;

async function openBook(id) {
  const token = (openBook.token = {});
  const [b, file] = await Promise.all([db(['books'], 'readonly', (x) => x.get(id)), db(['files'], 'readonly', (x) => x.get(id))]);
  let d;
  try { d = await openPdf(await file.arrayBuffer()); } catch { $('shelf-msg').textContent = `${b.name} couldn’t be opened. Remove it and add it again.`; return; }
  if (token !== openBook.token) return d.loadingTask.destroy();
  book = b; doc = d;
  book.opened = Date.now();
  text = new DocText(doc, document.documentElement.lang);
  $('shelf').hidden = true;
  $('reader').hidden = false;
  document.title = b.name;
  $('title').textContent = b.name;
  $('pages').textContent = `of ${doc.numPages}`;
  setStatus('');
  history.pushState({ reader: true }, '');
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  sheets = Array.from({ length: doc.numPages }, (_, i) => {
    const el = document.createElement('div');
    el.className = 'sheet';
    el.dataset.p = i + 1;
    return { el, w: first.width, h: first.height };
  });
  $('sheets').replaceChildren(...sheets.map((s) => s.el));
  layout();
  watcher?.disconnect();
  watcher = new IntersectionObserver((es) => {
    for (const e of es) {
      const p = +e.target.dataset.p;
      e.isIntersecting ? render(p) : release(p);
    }
  }, { root: $('scroll'), rootMargin: '120% 0px' });
  sheets.forEach((s) => watcher.observe(s.el));
  following = true;
  $('follow').hidden = true;
  pos = book.pos || null;
  marked = null;
  returning = !!pos;
  scrollToPage(pos?.p || 1);
  showPage();
  if (pos) mark(pos);
  drawToc();
}

function closeBook() {
  player.stop();
  save();
  watcher?.disconnect();
  sheets.forEach((_, i) => release(i + 1));
  $('sheets').replaceChildren();
  doc?.loadingTask.destroy();
  book = doc = text = pos = null;
  sheets = [];
  document.title = 'Earmark';
  $('reader').hidden = true;
  $('shelf').hidden = false;
  drawShelf();
}
$('back').onclick = () => history.back();
addEventListener('popstate', () => { if (book) closeBook(); });

const save = () => book && db(['books'], 'readwrite', (b) => { b.put({ ...book, pos }); });

function layout() {
  sheetWidth = Math.min($('scroll').clientWidth - (innerWidth < 600 ? 0 : 32), 860);
  for (const s of sheets) {
    s.scale = sheetWidth / s.w;
    s.el.style.width = sheetWidth + 'px';
    s.el.style.height = Math.round(s.h * s.scale) + 'px';
  }
}

async function render(p) {
  const s = sheets[p - 1];
  if (!s || s.busy) return;
  const job = (s.busy = {});
  try {
    const page = await doc.getPage(p);
    if (s.busy !== job) return;
    const natural = page.getViewport({ scale: 1 });
    if (natural.width !== s.w || natural.height !== s.h) {
      const top = s.el.offsetTop, before = s.el.offsetHeight;
      s.w = natural.width; s.h = natural.height;
      s.scale = sheetWidth / s.w;
      s.el.style.height = Math.round(s.h * s.scale) + 'px';
      if (top < $('scroll').scrollTop) $('scroll').scrollTop += s.el.offsetHeight - before;
    }
    const viewport = page.getViewport({ scale: s.scale });
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width * dpr);
    canvas.height = Math.round(viewport.height * dpr);
    const layer = document.createElement('div');
    layer.className = 'text';
    layer.style.setProperty('--total-scale-factor', s.scale);
    const hl = document.createElement('div');
    hl.className = 'hl';
    s.el.replaceChildren(canvas, hl, layer);
    const tl = new pdfjs.TextLayer({ textContentSource: await page.getTextContent(), container: layer, viewport });
    await tl.render();
    if (s.busy !== job) return;
    s.divs = tl.textDivs;
    s.hl = hl;
    if (pos) paint();
    if (returning && following && pos?.p === p) { returning = false; reveal(true); }
    job.task = page.render({ canvas, viewport, transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0] });
    await job.task.promise;
  } catch (e) {
    if (e.name !== 'RenderingCancelledException') console.error(e);
  }
}
function release(p) {
  const s = sheets[p - 1];
  if (!s?.busy) return;
  s.busy.task?.cancel();
  s.busy = s.divs = s.hl = null;
  const c = s.el.querySelector('canvas');
  if (c) c.width = c.height = 0;
  s.el.replaceChildren();
}

let resizeTimer;
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--deck', $('deck').offsetHeight + 'px');
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!book) return;
    const w = Math.min($('scroll').clientWidth - (innerWidth < 600 ? 0 : 32), 860);
    if (Math.abs(w - sheetWidth) < 2) return;
    const p = currentPage();
    const live = sheets.map((s, i) => s.busy && i + 1).filter(Boolean);
    live.forEach(release);
    layout();
    scrollToPage(p);
    returning = true;
    live.forEach(render);
  }, 200);
}).observe($('reader'));

const currentPage = () => {
  const mid = $('scroll').scrollTop + $('scroll').clientHeight * 0.4;
  let lo = 0, hi = sheets.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; sheets[m].el.offsetTop - $('scroll').offsetTop <= mid ? (lo = m) : (hi = m - 1); }
  return lo + 1;
};
const showPage = () => { if (document.activeElement !== $('page')) $('page').value = currentPage(); };
const scrollToPage = (p) => { const s = sheets[p - 1]; if (s) $('scroll').scrollTop = s.el.offsetTop - $('scroll').offsetTop - 8; };
$('scroll').addEventListener('scroll', () => requestAnimationFrame(() => book && showPage()), { passive: true });
for (const ev of ['wheel', 'touchmove']) $('scroll').addEventListener(ev, () => { if (player.on) { following = false; $('follow').hidden = false; } }, { passive: true });
$('follow').onclick = () => { following = true; $('follow').hidden = true; reveal(true); };

$('goto').onsubmit = (e) => {
  e.preventDefault();
  const p = Math.max(1, Math.min(doc.numPages, parseInt($('page').value) || 1));
  $('page').blur();
  jump(p);
};
$('page').onfocus = () => $('page').select();
$('page').onblur = () => book && showPage();

// Move to a page and make it the place to read from.
async function jump(p) {
  scrollToPage(p);
  showPage();
  const at = await firstFrom(p);
  if (at) { following = true; $('follow').hidden = true; at.p === p ? 0 : scrollToPage(at.p); player.moveTo(at); }
}

/* ---------- Sentence positions: { p: page, i: index on that page } ---------- */

async function firstFrom(p) {
  const t = text;
  for (; t === text && p <= doc.numPages; p++) if ((await t.page(p)).length) return { p, i: 0 };
  return null;
}
async function after({ p, i }) {
  if (!text) return null;
  return i + 1 < (await text.page(p)).length ? { p, i: i + 1 } : firstFrom(p + 1);
}
async function before({ p, i }) {
  if (i > 0) return { p, i: i - 1 };
  while (--p >= 1) { const n = (await text.page(p)).length; if (n) return { p, i: n - 1 }; }
  return null;
}
async function sentence({ p, i }) {
  const list = await text.page(p);
  return list[Math.min(i, list.length - 1)];
}

/* ---------- The highlighter stroke ---------- */

let strokes = [], marked = null, returning = false;
async function mark(at) {
  const s = await sentence(at);
  if (!s || at !== pos) return;
  marked = s;
  paint();
  reveal();
}
function paint() {
  for (const s of sheets) s.hl?.childElementCount && s.hl.replaceChildren();
  strokes = [];
  if (!marked) return;
  // Group the sentence's characters into runs within one text fragment.
  const runs = [];
  marked.chars.forEach((c, n) => {
    if (!c) return;
    const r = runs.at(-1);
    if (r && r.p === c[0] && r.item === c[1] && c[2] === r.to) { r.to++; r.n1 = n + 1; }
    else runs.push({ p: c[0], item: c[1], from: c[2], to: c[2] + 1, n0: n, n1: n + 1 });
  });
  const range = document.createRange();
  for (const r of runs) {
    const s = sheets[r.p - 1], node = s?.divs?.[r.item]?.firstChild;
    if (!node || r.to > node.length) continue;
    range.setStart(node, r.from);
    range.setEnd(node, r.to);
    const b = range.getBoundingClientRect(), o = s.el.getBoundingClientRect();
    if (b.width < 1) continue;
    const last = strokes.at(-1), top = b.top - o.top, left = b.left - o.left;
    if (last && last.p === r.p && Math.abs(last.top - top) < b.height * 0.5 && left >= last.left) {
      last.width = left + b.width - last.left;
      last.n1 = r.n1;
    } else strokes.push({ p: r.p, top, left, width: b.width, height: b.height, n0: r.n0, n1: r.n1 });
  }
  for (const k of strokes) {
    k.el = document.createElement('i');
    Object.assign(k.el.style, { top: k.top - 1 + 'px', left: k.left - 2 + 'px', width: k.width + 4 + 'px', height: k.height + 2 + 'px' });
    sheets[k.p - 1].hl.append(k.el);
  }
  sweep();
}
function sweep() {
  if (!marked) return;
  const n = (player.on ? player.engine.progress() : 0) * marked.text.length;
  for (const k of strokes) k.el.style.setProperty('--f', Math.max(0, Math.min(1, (n - k.n0) / (k.n1 - k.n0))).toFixed(3));
}
function reveal(force) {
  if (!following || !pos) return;
  const box = $('scroll'), view = box.clientHeight;
  const at = strokes[0];
  if (!at) { if (force || Math.abs(currentPage() - pos.p) > 0) scrollToPage(pos.p); return; }
  const y = sheets[at.p - 1].el.offsetTop - box.offsetTop + at.top - box.scrollTop;
  if (force || y < view * 0.08 || y > view * 0.68) {
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    box.scrollTo({ top: box.scrollTop + y - view * 0.22, behavior: calm || Math.abs(y) > view * 1.5 ? 'auto' : 'smooth' });
  }
}

// Tap a sentence to read from it.
$('sheets').addEventListener('click', async (e) => {
  if (!getSelection().isCollapsed) return;
  const el = e.target.closest('.sheet');
  if (!el) return;
  const p = +el.dataset.p, item = sheets[p - 1].divs?.indexOf(e.target);
  if (item === undefined || item < 0) return;
  const caret = document.caretPositionFromPoint?.(e.clientX, e.clientY);
  const r = caret ? { node: caret.offsetNode, off: caret.offset } : (() => { const c = document.caretRangeFromPoint?.(e.clientX, e.clientY); return c && { node: c.startContainer, off: c.startOffset }; })();
  const off = r?.node === e.target.firstChild ? r.off : 0;
  for (const q of [p, p - 1]) {
    if (q < 1) continue;
    const list = await text.page(q);
    const i = list.findIndex((s) => s.chars.some((c) => c && c[0] === p && c[1] === item && c[2] >= off));
    if (i >= 0) {
      following = true;
      $('follow').hidden = true;
      return player.moveTo({ p: q, i });
    }
  }
});

/* ---------- Player ---------- */

let statusTimer;
function setStatus(msg, fade) {
  clearTimeout(statusTimer);
  $('status').textContent = msg;
  if (fade) statusTimer = setTimeout(() => ($('status').textContent = ''), 6000);
}

const host = {
  get speed() { return settings.speed; },
  sentence, after,
  onSentence(at) {
    pos = at;
    setStatus('');
    mark(at);
    host.saver ??= setTimeout(() => { host.saver = null; save(); }, 2000);
    navigator.mediaSession && (navigator.mediaSession.playbackState = 'playing');
  },
  onProgress(pct) { setStatus(`Downloading the voice: ${pct}%`); },
  onWait() {
    const top = engines.fast.pace * 0.9;
    setStatus(top && top < settings.speed ? `Catching up. This device keeps up best below ${top.toFixed(1)}×` : 'Preparing the next lines');
  },
  onBlocked() { player.pause(); setStatus('Press play to continue'); },
  onError(e) {
    console.error(e);
    player.stop();
    setStatus(/fetch|network|download/i.test(e.message) ? 'The voice couldn’t download. Check your connection and press play again.' : `Reading stopped: ${e.message}`);
  },
  onEnd() { player.stop(); setStatus('You’ve reached the end'); },
};
const engines = makeEngines(host);

let lock;
const player = {
  on: false, playing: false, engine: engines.fast,
  ui(playing) {
    this.playing = playing;
    $('deck').classList.toggle('playing', playing);
    $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    if (playing) { navigator.wakeLock?.request('screen').then((l) => { lock?.release(); lock = l; if (!this.playing) l.release(); }).catch(() => {}); tick(); }
    else { lock?.release(); lock = null; }
  },
  async play() {
    if (!settings.voice) return chooseVoice();
    if (this.on) { this.engine.resume(); this.ui(true); return; }
    const [kind, ...rest] = settings.voice.split(':');
    this.engine = engines[kind];
    this.engine.unlock();
    this.on = true;
    this.ui(true);
    setStatus('Getting ready');
    const mine = (this.token = {});
    try {
      if (!pos || !(await text.page(pos.p)).length) {
        setStatus('Looking for text');
        pos = await firstFrom(pos?.p || currentPage()) ;
      }
      if (mine !== this.token) return;
      if (!pos) {
        this.stop();
        return setStatus(await firstFrom(1) ? 'There is no more text after this page' : 'This PDF is made of pictures, so there is no text to read. Try a copy with selectable text.');
      }
      if (navigator.mediaSession) navigator.mediaSession.metadata = new MediaMetadata({ title: book.name, artist: 'Earmark', artwork: book.cover ? [{ src: book.cover, type: 'image/jpeg' }] : [] });
      following = true;
      mark(pos);
      setStatus('Getting the voice ready');
      await this.engine.start(pos, rest.join(':'));
    } catch (e) { if (mine === this.token) host.onError(e); }
  },
  pause() { if (this.on) this.engine.pause(); this.ui(false); save(); },
  toggle() { this.playing ? this.pause() : this.play(); },
  stop() { this.token = null; this.engine.stop(); this.on = false; this.ui(false); },
  async moveTo(at) {
    if (!at) return;
    const was = this.playing;
    this.stop();
    pos = at;
    save();
    mark(at);
    setStatus('');
    if (was) this.play();
  },
  async step(d) { if (pos) this.moveTo(await (d > 0 ? after(pos) : before(pos))); },
};
function tick() { if (!player.playing) return; sweep(); requestAnimationFrame(tick); }

$('play').onclick = () => player.toggle();
$('prev').onclick = () => player.step(-1);
$('next').onclick = () => player.step(1);
for (const [name, fn] of [['play', () => player.play()], ['pause', () => player.pause()], ['previoustrack', () => player.step(-1)], ['nexttrack', () => player.step(1)]]) {
  try { navigator.mediaSession?.setActionHandler(name, fn); } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.hidden) save(); else if (player.playing) player.ui(true); });

/* ---------- Speed ---------- */

const SLOWEST = 0.5, FASTEST = 20;
// Each doubling of speed takes the same length of ruler, so everyday speeds get the most room.
const along = (v) => Math.log(v / SLOWEST) / Math.log(FASTEST / SLOWEST);
const trim = (n) => String(+n.toFixed(2));
for (const v of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20]) {
  const i = document.createElement('i');
  i.style.left = along(v) * 100 + '%';
  $('ticks').append(i);
}
for (const v of [1, 2, 3, 5, 10, 20]) {
  const b = document.createElement('button');
  b.textContent = v + '×';
  b.style.left = along(v) * 100 + '%';
  b.dataset.v = v;
  b.setAttribute('aria-label', `${v} times speed`);
  b.onclick = () => setSpeed(v);
  $('marks').append(b);
}
// Device voices ignore high speeds without saying so, so say it for them.
function showLimit() { $('limit').hidden = !(settings.voice?.startsWith('device:') && settings.speed > 3); }
function setSpeed(v) {
  const grain = v < 5 ? 20 : v < 10 ? 10 : 2; // steps of 0.05, then 0.1, then 0.5
  settings.speed = Math.max(SLOWEST, Math.min(FASTEST, Math.round(v * grain) / grain));
  $('speed').value = along(settings.speed);
  $('speed').setAttribute('aria-valuetext', `${trim(settings.speed)} times`);
  $('rate').textContent = trim(settings.speed) + '×';
  $('ruler').style.setProperty('--p', along(settings.speed) * 100 + '%');
  for (const b of $('marks').children) b.setAttribute('aria-pressed', +b.dataset.v === settings.speed);
  saveSettings();
  showLimit();
  if (player.on) player.engine.setSpeed();
}
const nudge = (way) => {
  const v = settings.speed + way * 0.01; // looks just past the current speed, so steps match both ways
  setSpeed(settings.speed + way * (v < 5 ? 0.25 : v < 10 ? 0.5 : 1));
};
$('speed').oninput = (e) => setSpeed(SLOWEST * (FASTEST / SLOWEST) ** e.target.value);
$('speed').onkeydown = (e) => {
  const way = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
  if (way) { nudge(way); e.preventDefault(); }
};

addEventListener('keydown', (e) => {
  if (!book || document.querySelector('dialog[open]') || e.target.matches('#page,select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === ' ' && !e.target.matches('button')) player.toggle();
  else if (e.key === 'ArrowLeft' && e.target !== $('speed')) player.step(-1);
  else if (e.key === 'ArrowRight' && e.target !== $('speed')) player.step(1);
  else if (e.key === '+' || e.key === '=') nudge(1);
  else if (e.key === '-') nudge(-1);
  else return;
  e.preventDefault();
});

/* ---------- Voices ---------- */

for (const v of FAST) {
  const l = document.createElement('label');
  l.innerHTML = '<input type="radio" name="voice"><span></span>';
  l.firstChild.value = 'fast:' + v.id;
  l.lastChild.textContent = v.name;
  $('fast').append(l);
}
const radios = [...document.querySelectorAll('[name=voice]')];
function listDevice() {
  const mine = navigator.language.slice(0, 2);
  const rank = (v) => (v.lang.startsWith('en') ? 0 : v.lang.startsWith(mine) ? 1 : 2);
  const vs = (window.speechSynthesis?.getVoices() || []).sort((a, b) => rank(a) - rank(b) || a.lang.localeCompare(b.lang));
  $('device').replaceChildren(new Option(vs.length ? 'Pick a device voice' : 'No voices found on this device', ''), ...vs.map((v) => new Option(`${v.name} (${v.lang})`, 'device:' + v.voiceURI)));
  $('device').disabled = !vs.length;
  if (settings.voice?.startsWith('device:')) $('device').value = settings.voice;
}
window.speechSynthesis?.addEventListener?.('voiceschanged', listDevice);
function chooseVoice() {
  listDevice();
  const v = settings.voice || 'fast:us-woman';
  radios.forEach((r) => (r.checked = r.value === v));
  $('voices').returnValue = '';
  $('voices').showModal();
}
$('voice-btn').onclick = chooseVoice;
$('limit').onclick = () => {
  chooseVoice();
  $('device').value = '';
  radios[0].checked = true;
};
$('device').onchange = () => { if ($('device').value) radios.forEach((r) => (r.checked = false)); };
radios.forEach((r) => (r.onchange = () => ($('device').value = '')));
// Handled on the tap itself, because phones only let a tap start sound.
document.querySelector('#voices .solid').onclick = () => {
  const v = radios.find((r) => r.checked)?.value || $('device').value;
  if (!v) return;
  const first = !settings.voice, was = player.playing;
  settings.voice = v;
  saveSettings();
  showLimit();
  if (player.on) player.stop();
  if (first || was) player.play();
};

/* ---------- Chapters and dark pages ---------- */

let chapters = [];
async function drawToc() {
  const d = doc;
  chapters = [];
  $('toc-btn').hidden = true;
  const walk = async (items, depth) => {
    for (const it of items || []) {
      try {
        const dest = typeof it.dest === 'string' ? await d.getDestination(it.dest) : it.dest;
        if (dest) chapters.push({ title: it.title, depth, p: (typeof dest[0] === 'number' ? dest[0] : await d.getPageIndex(dest[0])) + 1 });
      } catch {}
      await walk(it.items, depth + 1);
    }
  };
  await walk(await d.getOutline().catch(() => null), 0);
  if (d !== doc || !chapters.length) return;
  $('toc-btn').hidden = false;
  $('toc-list').replaceChildren(...chapters.map((c) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.append(Object.assign(document.createElement('span'), { textContent: c.title }), Object.assign(document.createElement('span'), { textContent: c.p }));
    b.style.paddingLeft = 0.5 + c.depth + 'rem';
    b.onclick = () => { $('toc').close(); jump(c.p); };
    li.append(b);
    return li;
  }));
}
$('toc-btn').onclick = () => {
  const p = pos?.p || currentPage();
  const here = chapters.findLastIndex((c) => c.p <= p);
  [...$('toc-list').querySelectorAll('button')].forEach((b, i) => (i === here ? b.setAttribute('aria-current', 'true') : b.removeAttribute('aria-current')));
  $('toc').showModal();
  $('toc-list').children[here]?.scrollIntoView({ block: 'center' });
};
function setNight(v) {
  settings.night = v;
  $('sheets').classList.toggle('night', v);
  $('night').setAttribute('aria-pressed', v);
  saveSettings();
}
$('night').onclick = () => setNight(!settings.night);

/* ---------- Start ---------- */

setSpeed(settings.speed);
setNight(settings.night);
drawShelf().catch(() => ($('shelf-msg').textContent = 'This browser is blocking storage, often because of a private window. Open Earmark in a normal window.'));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then((r) => r.update()).catch(() => {});
  // The first visit loads before the helper is in place, so refresh once to let
  // the voice use every core. Skipped if a PDF is already being opened.
  navigator.serviceWorker.ready.then(() => {
    if (self.crossOriginIsolated || sessionStorage.getItem('refreshed') || book || $('shelf-msg').textContent) return;
    sessionStorage.setItem('refreshed', '1');
    location.reload();
  });
}
