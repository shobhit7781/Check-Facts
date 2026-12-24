// Builds a copy of the original PDF with the pencil marks drawn on it and the
// notes in a margin added down the right-hand side.

const MARGIN = 236;     // points added to the width of each marked page
const PAD = 16;
const PIXELS = 3;       // canvas pixels per point, so notes stay sharp in print
const INK = '#14202b';
const QUIET = '#465866';
const BLUE = '#1d4e9e';
const RED = '#b8232f';
const COLOURS = { Verified: '#17694a', Inaccurate: '#8a5200', False: RED };

const HAND = "'Nanum Pen Script', 'Segoe Print', cursive";
const TEXT = 'Literata, Georgia, serif';
const UI = "'Schibsted Grotesk', 'Segoe UI', sans-serif";

let library;
function loadPdfLib() {
  library ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/pdf-lib.min.js';
    script.integrity = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';
    script.crossOrigin = 'anonymous';
    script.onload = () => resolve(window.PDFLib);
    script.onerror = () => {
      library = undefined;
      reject(new Error('The PDF writer did not load. Check your connection and try again.'));
    };
    document.head.append(script);
  });
  return library;
}

// claims: [{ claim, page, passage, marks, verdict, correctFact, explanation, sources, caveat }]
// marks are boxes in percentages of the page, as made by boxes() in proof.js.
export async function markUpPdf(file, pdf, claims, labels) {
  const lib = await loadPdfLib();
  await Promise.all([`20px ${HAND}`, `10px ${UI}`, `600 10px ${UI}`, `10px ${TEXT}`, `600 10px ${TEXT}`]
    .map((font) => document.fonts.load(font)));

  let doc;
  try {
    doc = await lib.PDFDocument.load(await file.arrayBuffer());
  } catch (err) {
    console.error(err);
    throw new Error("Marks can't be added to this PDF, because it is protected or damaged. Download the list instead.");
  }

  const footer = `Checked on ${new Date().toLocaleDateString(undefined, { dateStyle: 'long' })} by FactCheck Agent. Verdicts are made by AI and can be wrong.`;
  const placed = claims.filter((c) => c.passage);
  const numbers = [...new Set(placed.map((c) => c.page))].sort((a, b) => a - b);

  for (const [i, number] of numbers.entries()) {
    const own = placed.filter((c) => c.page === number).sort((a, b) => a.top - b.top);
    const view = (await pdf.getPage(number + 1)).getViewport({ scale: 1 });
    const notes = drawNotes(own, labels, { height: view.height, footer: i === 0 ? footer : '' });
    const page = doc.getPages()[number];
    // Positions are worked out as the page is seen, then converted, which
    // takes care of rotated and cropped pages.
    const at = (x, y) => view.convertToPdfPoint(x, y);
    widen(lib, page, at(0, 0), at(view.width + MARGIN, notes.height));
    for (const c of own) for (const box of c.marks) drawMark(lib, page, at, view, box, c.verdict);
    await placeNotes(lib, doc, page, at, view.rotation, view.width, notes);
  }

  // Claims whose words couldn't be found on a page go on a sheet at the end.
  const loose = claims.filter((c) => !c.passage);
  if (loose.length) {
    const notes = drawNotes(loose, labels, { height: 200, width: 420, footer: numbers.length ? '' : footer });
    const page = doc.addPage([420, notes.height]);
    await placeNotes(lib, doc, page, (x, y) => [x, notes.height - y], 0, 0, notes);
  }
  return doc.save();
}

function widen(lib, page, [x1, y1], [x2, y2]) {
  const box = [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)];
  page.setMediaBox(...box);
  page.setCropBox(...box);
}

// ── Pencil marks ───────────────────────────────────────────────────────────

function drawMark(lib, page, at, view, box, verdict) {
  const width = (box.width / 100) * view.width;
  const height = (box.height / 100) * view.height;
  const base = height * 0.86;
  // Points are measured along the line of text, then turned to its angle.
  const turn = (box.angle * Math.PI) / 180;
  const place = ([x, y]) => at(
    (box.left / 100) * view.width + x * Math.cos(turn) - y * Math.sin(turn),
    (box.top / 100) * view.height + x * Math.sin(turn) + y * Math.cos(turn),
  );
  const wobble = (x) => Math.sin((x / width) * 5.5 + box.left) * height * 0.035;

  const lines = [];
  if (verdict === 'Unverified') {
    for (let x = 0; x < width; x += 5.5) lines.push([[x, base], [Math.min(x + 3.2, width), base - 0.3]]);
  } else {
    const line = [];
    const step = verdict === 'Inaccurate' ? 1 : Math.max(width / 24, 1);
    for (let x = 0; x <= width; x += step) {
      const y = verdict === 'False' ? height * (0.6 - 0.08 * (x / width)) + wobble(x)
        : verdict === 'Inaccurate' ? base + Math.sin(x * 1.15) * 1.1
        : base + wobble(x);
      line.push([x, y]);
    }
    lines.push(line);
  }

  const [r, g, b] = (COLOURS[verdict] || QUIET).match(/\w\w/g).map((h) => parseInt(h, 16) / 255);
  const { pushGraphicsState, popGraphicsState, setStrokingRgbColor, setLineWidth, setLineCap, moveTo, lineTo, stroke } = lib;
  page.pushOperators(pushGraphicsState(), setStrokingRgbColor(r, g, b), setLineWidth(1.1), setLineCap(1));
  for (const [start, ...rest] of lines) {
    page.pushOperators(moveTo(...place(start)), ...rest.map((p) => lineTo(...place(p))), stroke());
  }
  page.pushOperators(popGraphicsState());
}

// ── Notes ──────────────────────────────────────────────────────────────────

// Notes are drawn as a picture: the fonts built into PDF can't show most
// languages, or the handwriting. Source links stay clickable.
function drawNotes(claims, labels, { height, width = MARGIN, footer }) {
  const measure = document.createElement('canvas').getContext('2d');
  const items = [];
  const links = [];
  let y = PAD;

  const write = (text, { font, size, colour = INK, leading = 1.4, gap = 4, url }) => {
    const cssFont = font.replace('$', `${size}px`);
    measure.font = cssFont;
    for (const line of wrap(measure, text, width - PAD * 2)) {
      y += size * leading;
      items.push({ line, font: cssFont, colour, x: PAD, y: y - size * (leading - 1) * 0.7, underline: Boolean(url), size });
      if (url) links.push({ url, x: PAD, y: y - size * leading, width: measure.measureText(line).width, height: size * leading });
    }
    y += gap;
  };

  for (const c of claims) {
    y = Math.max(y, c.passage ? (c.top / 100) * height - 10 : 0);
    write(labels[c.verdict], { font: `$ ${HAND}`, size: 21, colour: COLOURS[c.verdict] || QUIET, leading: 1, gap: 3 });
    write(c.passage ? c.passage.quote : c.claim, { font: `$ ${TEXT}`, size: 8.5, colour: QUIET });
    if (c.correctFact) write(c.correctFact, { font: `600 $ ${TEXT}`, size: 9.5, colour: RED });
    if (c.explanation) write(c.explanation, { font: `$ ${UI}`, size: 8.5 });
    for (const s of c.sources || []) {
      const site = new URL(s.url).host.replace(/^www\./, '');
      write(s.title.includes(site) ? s.title : `${s.title} (${site})`, { font: `$ ${UI}`, size: 8, colour: BLUE, gap: 1, url: s.url });
      if (!s.confirmed) write('Cited by the AI, not confirmed in its search record', { font: `$ ${UI}`, size: 7.5, colour: QUIET });
      else if (s.quote) write(`“${s.quote}”`, { font: `$ ${TEXT}`, size: 7.5, colour: QUIET });
      else y += 3;
    }
    if (c.caveat) write(c.caveat, { font: `$ ${UI}`, size: 7.5, colour: QUIET });
    y += 14;
  }
  if (footer) {
    y = Math.max(y, height - PAD - 34);
    write(footer, { font: `$ ${UI}`, size: 7, colour: QUIET });
  }

  const total = Math.max(height, y + PAD);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * PIXELS);
  canvas.height = Math.ceil(total * PIXELS);
  const ctx = canvas.getContext('2d');
  ctx.scale(PIXELS, PIXELS);
  ctx.fillStyle = '#eaf1f6';
  ctx.fillRect(0, 0, width, total);
  for (const item of items) {
    ctx.font = item.font;
    ctx.fillStyle = item.colour;
    ctx.fillText(item.line, item.x, item.y);
    if (item.underline) ctx.fillRect(item.x, item.y + 1.4, ctx.measureText(item.line).width, 0.5);
  }
  return { canvas, links, width, height: total };
}

// Breaks text to a width, splitting words that are too long on their own and
// languages written without spaces.
export function wrap(ctx, text, max) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word;
    if (ctx.measureText(joined).width <= max) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const ch of word) {
      if (line && ctx.measureText(line + ch).width > max) {
        lines.push(line);
        line = '';
      }
      line += ch;
    }
  }
  if (line) lines.push(line);
  return lines;
}

async function placeNotes(lib, doc, page, at, rotation, left, notes) {
  const blob = await new Promise((resolve) => notes.canvas.toBlob(resolve, 'image/png'));
  const image = await doc.embedPng(await blob.arrayBuffer());
  const [x, y] = at(left, notes.height);
  page.drawImage(image, { x, y, width: notes.width, height: notes.height, rotate: lib.degrees(rotation) });

  for (const link of notes.links) {
    const [x1, y1] = at(left + link.x, link.y);
    const [x2, y2] = at(left + link.x + link.width, link.y + link.height);
    const hex = [...new TextEncoder().encode(link.url)].map((n) => n.toString(16).padStart(2, '0')).join('');
    page.node.addAnnot(doc.context.register(doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: lib.PDFHexString.of(hex) },
    })));
  }
}
