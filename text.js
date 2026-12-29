// Turns a PDF page's loose text fragments into sentences, remembering which
// characters of which fragment each sentence came from so it can be highlighted.

const ENDS = /[.!?…:;]["'”’»)\]]*$/;
const ABBR = /(?:^|[\s("“‘])(?:Mr|Mrs|Ms|Dr|St|vs|No|Prof|Jr|Sr|Inc|Ltd|Co|Corp|Fig|Vol|pp|e\.g|i\.e|[A-Z])\.$/;
const segmenters = {};
const segmenter = (lang) => (segmenters[lang] ??= new Intl.Segmenter(lang, { granularity: 'sentence' }));

export class DocText {
  constructor(pdf, lang = 'en') {
    this.pdf = pdf;
    this.lang = lang;
    this.lineCache = new Map();
    this.rawCache = new Map();
    this.cache = new Map();
  }

  memo(map, p, make) {
    if (!map.has(p)) {
      const v = make();
      map.set(p, v);
      v.catch(() => map.delete(p));
    }
    return map.get(p);
  }

  lines(p) {
    return this.memo(this.lineCache, p, async () => {
      if (p < 1 || p > this.pdf.numPages) return { lines: [], height: 1 };
      const page = await this.pdf.getPage(p);
      const { items } = await page.getTextContent();
      const lines = [];
      let line = null;
      items.filter((it) => it.str !== undefined).forEach((it, i) => {
        const h = Math.hypot(it.transform[2], it.transform[3]) || it.height;
        const y = it.transform[5];
        if (it.str.trim()) {
          if (!line || Math.abs(y - line.y) > Math.max(h, line.h) * 0.6) {
            line = { y, h, x: it.transform[4], text: '', map: [] };
            lines.push(line);
          } else if (it.transform[4] > line.end + h * 0.15 && !/\s$/.test(line.text)) {
            line.text += ' ';
            line.map.push(null);
          }
          line.h = Math.max(line.h, h);
          line.end = it.transform[4] + it.width;
        }
        if (!line) return;
        for (let c = 0; c < it.str.length; c++) {
          line.text += it.str[c];
          line.map.push([i, c]);
        }
      });
      const [, y0, , y1] = page.view;
      return { lines, y0, height: y1 - y0 };
    });
  }

  // Page numbers and running titles sit at the edges of the page.
  async bodyLines(p) {
    const [cur, ...near] = await Promise.all([p, p - 2, p - 1, p + 1, p + 2].map((n) => this.lines(n)));
    const edge = (d, l) => (l.y - d.y0) / d.height < 0.1 || (l.y - d.y0) / d.height > 0.9;
    const key = (l) => l.text.replace(/[\d\s]+/g, '').toLowerCase();
    const repeated = new Set(near.flatMap((d) => d.lines.filter((l) => edge(d, l)).map(key)));
    return cur.lines.filter((l) => {
      if (!edge(cur, l)) return true;
      const t = l.text.trim();
      return !(/^[-–—\s]*(page\s*)?\d+(\s*(of|\/)\s*\d+)?[-–—\s]*$/i.test(t) || /^[ivxlc]+$/i.test(t) || repeated.has(key(l)));
    });
  }

  raw(p) {
    return this.memo(this.rawCache, p, async () => {
      const lines = await this.bodyLines(p);
      const gaps = lines.slice(1).map((l, i) => lines[i].y - l.y).filter((g) => g > 0).sort((a, b) => a - b);
      const pitch = gaps[Math.floor(gaps.length / 2)] || 14;
      const blocks = [];
      let b = null;
      lines.forEach((l, i) => {
        const prev = lines[i - 1];
        const runsOn = b && !ENDS.test(b.text.trim()) && /^\s*\p{Ll}/u.test(l.text);
        const resized = prev && Math.abs(prev.h - l.h) > 0.15 * Math.max(prev.h, l.h);
        const jumped = prev && Math.abs(prev.y - l.y) > pitch * 1.7;
        if (!b || ((resized || jumped) && !runsOn)) blocks.push((b = { text: '', map: [], h: l.h }));
        else if (/\p{L}[-\u2010\u00ad]\s*$/u.test(b.text) && /^\p{Ll}/u.test(l.text)) {
          const cut = b.text.replace(/[-\u2010\u00ad]\s*$/, '').length;
          b.text = b.text.slice(0, cut);
          b.map.length = cut;
        } else if (!(prev.text.trim().length === 1 && runsOn && resized)) {
          b.text += ' ';
          b.map.push(null);
        }
        b.text += l.text;
        b.map.push(...l.map);
      });
      return blocks.flatMap((bl) => this.split(bl, p));
    });
  }

  split(block, p) {
    const pieces = [];
    for (const { segment, index } of segmenter(this.lang).segment(block.text)) {
      const last = pieces.at(-1);
      if (last && ABBR.test(last.text.trimEnd())) last.text += segment;
      else pieces.push({ text: segment, at: index });
    }
    // Very long sentences are cut at a comma or space so playback starts quickly.
    const short = pieces.flatMap(({ text, at }) => {
      const out = [];
      while (text.length > 320) {
        let cut = Math.max(text.lastIndexOf(', ', 260), text.lastIndexOf('; ', 260), text.lastIndexOf('— ', 260)) + 1;
        if (cut < 90) cut = text.lastIndexOf(' ', 260);
        if (cut < 90) cut = 260;
        out.push({ text: text.slice(0, cut), at });
        text = text.slice(cut);
        at += cut;
      }
      return [...out, { text, at }];
    });
    return short
      .filter((s) => /[\p{L}\p{N}]/u.test(s.text))
      .map((s) => ({ text: s.text, h: block.h, chars: block.map.slice(s.at, s.at + s.text.length).map((m) => m && [p, ...m]) }));
  }

  async joins(p) {
    if (p < 1 || p >= this.pdf.numPages) return false;
    const [a, b] = await Promise.all([this.raw(p), this.raw(p + 1)]);
    const last = a.at(-1);
    return a.length > 1 && b.length > 1 && !ENDS.test(last.text.trim()) && Math.abs(last.h - b[0].h) < 0.15 * last.h;
  }

  // Sentences that begin on page p. One that runs onto the next page belongs to p.
  page(p) {
    return this.memo(this.cache, p, async () => {
      let list = [...(await this.raw(p))];
      if (await this.joins(p - 1)) list = list.slice(1);
      if (await this.joins(p)) {
        const a = list.pop(), b = (await this.raw(p + 1))[0];
        const hyphen = /\p{L}[-\u2010\u00ad]\s*$/u.test(a.text) && /^\p{Ll}/u.test(b.text);
        const head = hyphen ? a.text.replace(/[-\u2010\u00ad]\s*$/, '') : a.text + ' ';
        const chars = a.chars.slice(0, head.length);
        while (chars.length < head.length) chars.push(null);
        list.push({ ...a, text: head + b.text, chars: [...chars, ...b.chars] });
      }
      return list.map((s) => ({ ...s, say: s.text.normalize('NFKC').replace(/\s+/g, ' ').trim() }));
    });
  }
}
