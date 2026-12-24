// Reading a PDF, finding claims in it, and working out where they sit on the page.

export const CHUNK = 12_000;  // characters per request; keep in step with api/extract.js
export const MAX_WORDS = 3_000;
export const MAX_CHARACTERS = 24_000; // also covers languages written without spaces

export async function openPdf(file) {
  const { pdfjsLib } = window;
  if (!pdfjsLib) throw new Error('The PDF reader did not load. Check your connection and reload the page.');
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  try {
    // isEvalSupported: false closes CVE-2024-4367 in this pdf.js version.
    return await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  } catch (err) {
    throw new Error(err.name === 'PasswordException'
      ? 'This PDF is password protected. Remove the password and try again.'
      : 'This PDF could not be opened. It may be damaged.');
  }
}

// Joins a page's text items into one string, remembering which item and which
// character of it every position came from.
export function joinItems(items) {
  let text = '';
  const from = [];
  const add = (ch, item, at) => {
    if (/\s/.test(ch)) {
      if (!text || text.endsWith(' ')) return;
      ch = ' ';
    }
    text += ch;
    from.push([item, at]);
  };
  items.forEach((item, i) => {
    if (isRaised(item, items[i - 1])) add('^', i, 0);
    for (let at = 0; at < item.str.length; at++) add(item.str[at], i, at);
    if (item.hasEOL) add(' ', i, item.str.length);
  });
  return { text, from, items };
}

export const countWords = (text) => (text.match(/\S+/g) || []).length;

// Small raised figures: a footnote number or an exponent. Without a sign,
// "tall" and note 3 would read as "tall3", and 10 to the 9th as "109".
function isRaised(item, before) {
  if (!item.transform || !before?.transform || !before.str.trim() || !/^\d{1,3}$/.test(item.str.trim())) return false;
  const size = ({ transform: t }) => Math.hypot(t[2], t[3]);
  const lift = item.transform[5] - before.transform[5];
  return size(item) < size(before) * 0.9 && lift > size(before) * 0.15 && lift < size(before);
}

// Reads the document's text, stopping as soon as it is over the size limit.
export async function readPages(pdf) {
  const pages = [];
  let words = 0;
  let characters = 0;
  for (let i = 1; i <= pdf.numPages; i++) {
    const content = await (await pdf.getPage(i)).getTextContent();
    const page = { ...joinItems(content.items), styles: content.styles };
    pages.push(page);
    words += countWords(page.text);
    characters += page.text.length + 1;
    if (words > MAX_WORDS || characters > MAX_CHARACTERS) return { pages, words, tooLong: true };
  }
  return { pages, words, tooLong: false };
}

// Splits the pages into parts of at most CHUNK characters, at sentence ends
// where possible. Each part records the index of the page it starts on.
export function splitText(texts) {
  const text = texts.join('\n');
  const pageAt = (pos) => text.slice(0, pos).split('\n').length - 1;
  const parts = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + CHUNK, text.length);
    if (end < text.length) {
      const stop = text.lastIndexOf('. ', end - 1);
      if (stop > at + CHUNK / 2) end = stop + 1;
    }
    parts.push({ text: text.slice(at, end), page: pageAt(at) });
    at = end;
  }
  return parts.filter((p) => p.text.trim());
}

// A short description of the document, so claims can be read in its context.
export async function describe(pdf, texts) {
  const { info = {} } = await pdf.getMetadata().catch(() => ({}));
  const created = /^D:(\d{4})(\d{2})?/.exec(info.CreationDate || '');
  return [
    info.Title && `Title: ${String(info.Title).slice(0, 150)}`,
    created && `File created: ${created.slice(1).filter(Boolean).join('-')}`,
    `Opening: ${texts.join(' ').trim().slice(0, 500)}`,
  ].filter(Boolean).join('\n');
}

// Chooses which claims to check from the lists found in each part: the most
// important first, taking turns between parts on a tie, without near-repeats.
export function pickClaims(lists, max) {
  const all = lists.flatMap((list, part) => list.map((c, rank) => ({ ...c, part, rank })));
  all.sort((a, b) => b.importance - a.importance || a.rank - b.rank || a.part - b.part);
  const picked = [];
  for (const c of all) {
    if (picked.length === max) break;
    if (!picked.some((p) => sameClaim(p.claim, c.claim))) picked.push(c);
  }
  return picked;
}

// The same figures, and mostly the same words.
export function sameClaim(a, b) {
  const words = (s) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  const figures = (s) => (s.match(/\d+(?:[.,]\d+)*/g) || []).sort().join(' ');
  if (figures(a) !== figures(b)) return false;
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared) >= 0.7;
}

// Letters and digits only, lower case, ligatures expanded. Quotes come back
// from the AI with different punctuation, spacing, accents or line-break hyphens.
function fold(text, skipRaised = false) {
  let folded = '';
  const from = [];
  for (let i = 0; i < text.length; i++) {
    if (skipRaised && text[i] === '^') {
      while (/\d/.test(text[i + 1] || '')) i += 1;
      continue;
    }
    for (const ch of text[i].normalize('NFKD').toLowerCase()) {
      if (!/[\p{L}\p{N}]/u.test(ch)) continue;
      folded += ch;
      from.push(i);
    }
  }
  return { folded, from };
}

// Returns { page, start, end } for a quote, searching from the page its part
// began on so that a repeated phrase matches the right copy.
export function locate(quote, texts, firstPage = 0) {
  const needle = fold(quote).folded;
  if (!needle) return null;
  const order = [...texts.keys()].sort((a, b) => (a < firstPage) - (b < firstPage) || a - b);
  // Second time round, footnote numbers in the middle of the words are ignored.
  for (const skipRaised of [false, true]) {
    for (const page of order) {
      const text = texts[page];
      if (skipRaised && !text.includes('^')) continue;
      const { folded, from } = fold(text, skipRaised);
      for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1)) {
        let start = from[at];
        let end = from[at + needle.length - 1] + 1;
        if (splitsWord(text[start - 1], text[start]) || splitsWord(text[end - 1], text[end])) continue;
        // Keep symbols that belong to the figure: $40, 14%
        const lead = quote.trim().match(/^[^\p{L}\p{N}\s]+/u)?.[0];
        const tail = quote.trim().match(/[^\p{L}\p{N}\s]+$/u)?.[0];
        if (lead && text.slice(0, start).endsWith(lead)) start -= lead.length;
        if (tail && text.startsWith(tail, end)) end += tail.length;
        return { page, start, end };
      }
    }
  }
  return null;
}

// True when two neighbouring characters belong to one word or number, so
// "1991" isn't found inside "11991". Some languages don't put spaces between words.
function splitsWord(a = '', b = '') {
  if (/\p{Nd}/u.test(a) && /\p{Nd}/u.test(b)) return true; // not ², which is a note or a power
  const letter = /\p{L}/u;
  const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
  return letter.test(a) && letter.test(b) && !unspaced.test(a) && !unspaced.test(b);
}

// The located words with a little of the surrounding text.
export function passage(text, start, end) {
  let before = text.slice(Math.max(0, start - 110), start);
  let after = text.slice(end, end + 110);
  if (start > 110) before = '…' + before.replace(/^\S*\s/, '');
  if (end + 110 < text.length) after = after.replace(/\s\S*$/, '').replace(/[\s.,;:]+$/, '') + '…';
  return { before, quote: text.slice(start, end), after };
}

// Boxes covering text[start..end] on the rendered page, one per line. Sizes are
// percentages of the page, so they hold at any scale. For text that doesn't run
// left to right, angle (in degrees) turns the box about its top left corner.
export function boxes({ from, items, styles = {} }, start, end, viewport) {
  const spans = new Map();
  for (let i = start; i < end; i++) {
    const [item, at] = from[i];
    const span = spans.get(item);
    if (span) span[1] = at;
    else spans.set(item, [at, at]);
  }
  const ctx = document.createElement('canvas').getContext('2d');
  const width = (s) => ctx.measureText(s).width;

  const lines = [];
  for (const [index, [first, last]] of spans) {
    const item = items[index];
    if (!item.str.trim()) continue;
    // Letter widths differ between typewriter, sans and serif fonts.
    ctx.font = `20px ${styles[item.fontName]?.fontFamily || 'serif'}`;
    const m = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
    const size = Math.hypot(m[0], m[1]) || 1;
    const [ux, uy] = [m[0] / size, m[1] / size]; // the direction the text runs
    const along = m[4] * ux + m[5] * uy;
    const base = m[5] * ux - m[4] * uy;
    const height = Math.hypot(m[2], m[3]);
    const scale = (item.width * viewport.scale) / (width(item.str) || 1);
    const left = along + width(item.str.slice(0, first)) * scale;
    const right = along + width(item.str.slice(0, last + 1)) * scale;
    const line = lines.at(-1);
    if (line && Math.abs(line.ux - ux) + Math.abs(line.uy - uy) < 0.02 && Math.abs(line.base - base) < Math.max(height, line.height) * 0.5) {
      line.left = Math.min(line.left, left);
      line.right = Math.max(line.right, right);
      line.height = Math.max(line.height, height);
    } else {
      lines.push({ ux, uy, left, right, base, height });
    }
  }
  return lines.map(({ ux, uy, left, right, base, height }) => {
    const top = base - height * 0.95;
    const angle = (Math.atan2(uy, ux) * 180) / Math.PI;
    return {
      left: ((left * ux - top * uy) / viewport.width) * 100,
      top: ((left * uy + top * ux) / viewport.height) * 100,
      width: ((right - left) / viewport.width) * 100,
      height: ((height * 1.35) / viewport.height) * 100,
      angle: Math.abs(angle) < 0.5 ? 0 : angle,
    };
  });
}

// Draws a page sharply at the given CSS width, within the sizes browsers can handle.
export async function renderPage(page, cssWidth) {
  const { width, height } = page.getViewport({ scale: 1 });
  const scale = Math.min(
    (cssWidth / width) * Math.min(window.devicePixelRatio || 1, 2),
    8_000 / Math.max(width, height),
    Math.sqrt(16_000_000 / (width * height)),
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return canvas;
}
