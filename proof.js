// Reading a PDF, finding claims in it, and working out where they sit on the page.

export const CHUNK = 12_000;  // characters per request; keep in step with api/extract.js
export const MAX_CHUNKS = 4;  // long documents are read up to CHUNK * MAX_CHUNKS characters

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
    for (let at = 0; at < item.str.length; at++) add(item.str[at], i, at);
    if (item.hasEOL) add(' ', i, item.str.length);
  });
  return { text, from, items };
}

// Reads pages until there is as much text as will be checked.
export async function readPages(pdf, signal) {
  const pages = [];
  let length = 0;
  for (let i = 1; i <= pdf.numPages && length <= CHUNK * MAX_CHUNKS; i++) {
    signal.throwIfAborted();
    const page = joinItems((await (await pdf.getPage(i)).getTextContent()).items);
    pages.push(page);
    length += page.text.length + 1;
  }
  return pages;
}

// Splits the pages into parts of at most CHUNK characters, at sentence ends
// where possible. Each part records the index of the page it starts on.
export function splitText(texts) {
  const text = texts.join('\n');
  const pageAt = (pos) => text.slice(0, pos).split('\n').length - 1;
  const parts = [];
  let at = 0;
  while (at < text.length && parts.length < MAX_CHUNKS) {
    let end = Math.min(at + CHUNK, text.length);
    if (end < text.length) {
      const stop = text.lastIndexOf('. ', end - 1);
      if (stop > at + CHUNK / 2) end = stop + 1;
    }
    parts.push({ text: text.slice(at, end), page: pageAt(at) });
    at = end;
  }
  return { parts: parts.filter((p) => p.text.trim()), complete: at >= text.length, lastPage: pageAt(at) + 1 };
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
// from the AI with different punctuation, spacing or line-break hyphens.
function fold(text) {
  let folded = '';
  const from = [];
  for (let i = 0; i < text.length; i++) {
    for (const ch of text[i].normalize('NFKC').toLowerCase()) {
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
  const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
  const order = [...texts.keys()].sort((a, b) => (a < firstPage) - (b < firstPage) || a - b);
  for (const page of order) {
    const text = texts[page];
    const { folded, from } = fold(text);
    for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1)) {
      let start = from[at];
      let end = from[at + needle.length - 1] + 1;
      if (isWord(text[start - 1]) || isWord(text[end])) continue; // "1991" inside "11991"
      // Keep symbols that belong to the figure: $40, 14%
      const lead = quote.trim().match(/^[^\p{L}\p{N}\s]+/u)?.[0];
      const tail = quote.trim().match(/[^\p{L}\p{N}\s]+$/u)?.[0];
      if (lead && text.slice(0, start).endsWith(lead)) start -= lead.length;
      if (tail && text.startsWith(tail, end)) end += tail.length;
      return { page, start, end };
    }
  }
  return null;
}

// The located words with a little of the surrounding text.
export function passage(text, start, end) {
  let before = text.slice(Math.max(0, start - 110), start);
  let after = text.slice(end, end + 110);
  if (start > 110) before = '…' + before.replace(/^\S*\s/, '');
  if (end + 110 < text.length) after = after.replace(/\s\S*$/, '').replace(/[\s.,;:]+$/, '') + '…';
  return { before, quote: text.slice(start, end), after };
}

// Boxes covering text[start..end] on the rendered page, one per line, as
// percentages of the page so they hold at any size.
export function boxes({ from, items }, start, end, viewport) {
  const spans = new Map();
  for (let i = start; i < end; i++) {
    const [item, at] = from[i];
    const span = spans.get(item);
    if (span) span[1] = at;
    else spans.set(item, [at, at]);
  }
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = '20px serif';
  const width = (s) => ctx.measureText(s).width;

  const lines = [];
  for (const [index, [first, last]] of spans) {
    const item = items[index];
    if (!item.str.trim()) continue;
    const m = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
    if (Math.abs(m[1]) > Math.abs(m[0]) * 0.05) continue; // rotated text
    const height = Math.hypot(m[2], m[3]);
    const full = width(item.str) || 1;
    const scale = (item.width * viewport.scale) / full;
    const left = m[4] + width(item.str.slice(0, first)) * scale;
    const right = m[4] + width(item.str.slice(0, last + 1)) * scale;
    const line = lines.at(-1);
    if (line && Math.abs(line.base - m[5]) < height * 0.4) {
      line.left = Math.min(line.left, left);
      line.right = Math.max(line.right, right);
      line.height = Math.max(line.height, height);
    } else {
      lines.push({ left, right, base: m[5], height });
    }
  }
  return lines.map((l) => ({
    left: (l.left / viewport.width) * 100,
    top: ((l.base - l.height * 0.95) / viewport.height) * 100,
    width: ((l.right - l.left) / viewport.width) * 100,
    height: ((l.height * 1.35) / viewport.height) * 100,
  }));
}

// Draws a page sharply at the given CSS width.
export async function renderPage(page, cssWidth) {
  const scale = (cssWidth / page.getViewport({ scale: 1 }).width) * Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return canvas;
}
