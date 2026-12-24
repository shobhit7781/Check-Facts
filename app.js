import { boxes, describe, locate, MAX_WORDS, openPdf, passage, pickClaims, readPages, renderPage, splitText } from './proof.js';
import { markUpPdf } from './markup.js';

const MAX_CLAIMS = 5; // each costs roughly 9,000 to 15,000 of Groq's daily tokens
const MAX_WAIT = 90; // seconds; a longer limit means the daily quota is gone

const LABELS = {
  Verified: 'Verified',
  Inaccurate: 'Inaccurate',
  False: 'False',
  Unverified: "Couldn't verify",
  // States a claim passes through before it has a verdict
  Waiting: 'Waiting',
  Checking: 'Checking',
  Skipped: 'Not checked',
};
const PENDING = ['Waiting', 'Checking', 'Skipped'];

const $ = (id) => document.getElementById(id);
let file = null;
let pdf = null;    // promise for the chosen document
let pages = [];    // its text, once read
let run = null;    // AbortController while a check is in progress
let claims = [];   // [{ claim, page, start, end, passage, verdict, ... }]
let relayout = () => {};

// ── Choosing a file ────────────────────────────────────────────────────────

function setView(view) {
  document.body.dataset.view = view;
}

async function setFile(next) {
  if (!next || run) return;
  if (next.type !== 'application/pdf' && !/\.pdf$/i.test(next.name)) {
    showMessage('That file is not a PDF. Choose a file ending in .pdf.', true);
    return;
  }
  file = next;
  claims = [];
  $('proof').replaceChildren();
  $('preview').replaceChildren();
  $('fileName').textContent = file.name;
  $('fileInfo').textContent = file.size < 1048576
    ? `${Math.max(1, Math.round(file.size / 1024))} KB`
    : `${(file.size / 1048576).toFixed(1)} MB`;
  $('chooseLabel').textContent = 'Choose another';
  $('chooseLabel').classList.add('plain');
  $('check').textContent = 'Check this PDF';
  $('file').hidden = false;
  $('check').hidden = true; // until the document is known to be checkable
  $('status').hidden = $('report').hidden = true;
  setView('file');

  // Put the first page of their document where the example was.
  pdf?.then((old) => old.destroy(), () => {});
  const opening = openPdf(file);
  pdf = opening;
  try {
    const doc = await opening;
    const page = await doc.getPage(1);
    const canvas = await renderPage(page, 600);
    if (opening !== pdf) return;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `First page of ${file.name}`);
    $('preview').replaceChildren(canvas);

    // Size is checked here, before anything is sent, to protect the daily quota.
    const read = await readPages(doc);
    if (opening !== pdf) return;
    if (read.tooLong) {
      throw new Error(`This PDF is too long. The limit is ${MAX_WORDS.toLocaleString()} words, so split it or choose a shorter one.`);
    }
    if (read.pages.map((p) => p.text).join('').length < 40) {
      throw new Error('This PDF has no readable text. It is probably a scan, so run it through OCR first.');
    }
    pages = read.pages;
    $('fileInfo').textContent += `, ${read.words.toLocaleString()} words`;
    $('check').hidden = false;
    announce(`${file.name} is ready to check`);
    if (document.activeElement === $('fileInput')) $('check').focus();
  } catch (err) {
    if (opening !== pdf) return;
    showMessage(err.message, true);
  }
}

$('fileInput').addEventListener('change', (e) => {
  setFile(e.target.files[0]);
  e.target.value = ''; // so picking the same file again still fires
});
const dragging = (on) => document.body.classList.toggle('dragging', on && !run);
addEventListener('dragover', (e) => { e.preventDefault(); dragging(true); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) dragging(false); });
addEventListener('drop', (e) => {
  e.preventDefault();
  dragging(false);
  setFile(e.dataTransfer.files[0]);
});

// Spoken by screen readers, from a region that is always on the page.
function announce(text) {
  $('live').textContent = text;
}

function showMessage(text, isError = false) {
  announce(text);
  $('status').hidden = false;
  $('progress').hidden = !run;
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
}

// ── Talking to the API ─────────────────────────────────────────────────────

function pause(seconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, seconds * 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

function fatal(message) {
  return Object.assign(new Error(message), { fatal: true });
}

async function post(path, body, signal) {
  let retried = false; // one more try after a passing fault
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      if (retried) throw fatal('The server could not be reached. Check your connection and try again.');
      retried = true;
      await pause(2, signal);
      continue;
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data) return data;

    if (data?.fatal) throw fatal(data.error);
    if (res.status === 429) {
      const wait = data?.retryAfter || 20;
      if (wait > MAX_WAIT) throw fatal('The free AI allowance for today is used up. Try again in a few hours.');
      if (attempt === 10) throw fatal('The AI service is busy with other checks. Try again in a few minutes.');
      const resume = $('message').textContent;
      announce(`Waiting ${wait} seconds for the AI service's rate limit to clear`);
      for (let s = wait; s > 0; s--) {
        $('message').textContent = `Waiting ${s}s for the AI service's rate limit to clear`; // not announced every second
        await pause(1, signal);
      }
      $('message').textContent = resume;
      continue;
    }
    if (res.status >= 500 && data?.retry !== false && !retried) {
      retried = true;
      await pause(2, signal);
      continue;
    }
    throw new Error(data?.error || 'The server did not answer in time.');
  }
}

async function findClaims(parts, about, signal) {
  const lists = [];
  for (const [i, { text }] of parts.entries()) {
    showMessage(parts.length > 1 ? `Finding claims, part ${i + 1} of ${parts.length}` : 'Finding claims');
    $('progress').value = 5 + (i / parts.length) * 20;
    lists.push((await post('/api/extract', { text, about }, signal)).claims);
  }
  return pickClaims(lists, MAX_CLAIMS).map((c) => ({ ...c, firstPage: parts[c.part].page }));
}

// ── Notes ──────────────────────────────────────────────────────────────────

// The text around a claim, so it is judged for what the document meant.
function surroundings(c) {
  return c.passage ? `${c.passage.before}${c.passage.quote}${c.passage.after}`.slice(0, 1000) : '';
}

// Everything from the PDF or the AI goes in as text, never as HTML.
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function details(c) {
  const nodes = [];
  if (c.correctFact) nodes.push(el('p', 'correction', c.correctFact));
  if (c.explanation) nodes.push(el('p', '', c.explanation));
  if (c.sources?.length) {
    nodes.push(el('ul', 'sources', ...c.sources.map((s) => {
      const link = el('a', '', s.title);
      link.href = s.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const host = new URL(s.url).host.replace(/^www\./, '');
      const note = [s.title.includes(host) ? '' : host, s.confirmed ? '' : 'cited by the AI, not confirmed in its search record']
        .filter(Boolean).join(', ');
      const item = el('li', '', link, note ? el('span', '', ` (${note})`) : '');
      if (s.quote) item.append(el('q', '', s.quote));
      return item;
    })));
  }
  if (c.caveat) nodes.push(el('p', 'quiet', c.caveat));
  return nodes;
}

// ── The marked-up pages ────────────────────────────────────────────────────

// Lays out one sheet per page that has claims, with a note beside each mark.
async function buildProof(doc) {
  const proof = $('proof');
  const spreads = [];
  const placed = claims.filter((c) => c.passage);
  const loose = claims.filter((c) => !c.passage);

  for (const c of claims) {
    c.strokes = [];
    c.note = el('article', 'note');
  }
  for (const index of new Set(placed.map((c) => c.page))) {
    const page = await doc.getPage(index + 1);
    const viewport = page.getViewport({ scale: 1 });
    const own = placed.filter((c) => c.page === index);
    const sheet = el('div', 'sheet');
    sheet.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
    sheet.setAttribute('aria-hidden', 'true'); // the notes carry the same content
    for (const c of own) {
      c.marks = boxes(pages[index], c.start, c.end, viewport);
      c.strokes = c.marks.map((box) => {
        const stroke = el('span', 'stroke');
        for (const side of ['left', 'top', 'width', 'height']) stroke.style[side] = `${box[side]}%`;
        if (box.angle) stroke.style.transform = `rotate(${box.angle}deg)`;
        return stroke;
      });
      c.top = c.marks[0]?.top || 0;
      sheet.append(...c.strokes);
      pair(c);
    }
    own.sort((a, b) => a.top - b.top);
    const notes = el('div', 'notes', ...own.map((c) => c.note));
    proof.append(el('section', 'spread', el('h3', 'page-number', `Page ${index + 1}`), sheet, notes));
    spreads.push({ sheet, notes, own, page });
  }
  if (loose.length) {
    proof.append(el('section', 'loose',
      el('h3', 'page-number', 'Not found word for word on a page'), ...loose.map((c) => c.note)));
  }

  // Each note sits level with its mark, or just below the note above it.
  relayout = () => {
    for (const { sheet, notes, own } of spreads) {
      let next = 0;
      for (const c of own) {
        const y = Math.max((c.top / 100) * sheet.offsetHeight - 6, next);
        c.note.style.top = `${y}px`;
        next = y + c.note.offsetHeight + 20;
      }
      notes.style.minHeight = `${next}px`;
    }
  };
  claims.forEach(paint);

  for (const { sheet, page } of spreads) {
    renderPage(page, sheet.offsetWidth).then((canvas) => sheet.prepend(canvas), (err) => console.error(err));
  }
}

// Pointing at a mark or its note picks out both.
function pair(c) {
  const nodes = [c.note, ...c.strokes];
  for (const node of nodes) {
    node.addEventListener('pointerenter', () => nodes.forEach((n) => n.classList.add('active')));
    node.addEventListener('pointerleave', () => nodes.forEach((n) => n.classList.remove('active')));
  }
  for (const stroke of c.strokes) {
    stroke.addEventListener('click', () => c.note.scrollIntoView({ block: 'center' }));
  }
}

function paint(c) {
  const kind = c.verdict.toLowerCase();
  c.note.className = `note ${kind}`;
  c.note.setAttribute('aria-label', `${LABELS[c.verdict]}: ${c.passage ? c.passage.quote : c.claim}`);
  c.note.replaceChildren(
    el('h4', '', LABELS[c.verdict]),
    el('p', 'quoted', c.passage ? c.passage.quote : c.claim),
    ...details(c),
  );
  c.strokes.forEach((stroke, i) => {
    stroke.className = `stroke ${kind}`;
    stroke.style.setProperty('--n', i);
  });
  relayout();
}

addEventListener('resize', () => relayout());
document.fonts?.addEventListener('loadingdone', () => relayout());

// Updates the heading and returns how many claims have a verdict.
function summarise() {
  const done = claims.filter((c) => !PENDING.includes(c.verdict));
  const parts = [['Verified', 'verified'], ['Inaccurate', 'inaccurate'], ['False', 'false'], ['Unverified', "couldn't be verified"]]
    .map(([verdict, label]) => [done.filter((c) => c.verdict === verdict).length, label])
    .filter(([n]) => n)
    .map(([n, label]) => `${n}\u00a0${label}`);
  const count = done.length === claims.length ? claims.length : `${done.length} of ${claims.length}`;
  $('summary').textContent =
    `${count} ${claims.length === 1 ? 'claim' : 'claims'} checked${parts.length ? ': ' : ''}${parts.join(', ')}`;
  return done.length;
}

// ── The check itself ───────────────────────────────────────────────────────

async function check() {
  run = new AbortController();
  const { signal } = run;
  for (const id of ['downloads', 'downloadError', 'check', 'choose']) $(id).hidden = true;
  $('stop').hidden = false;
  $('stop').focus({ preventScroll: true });
  $('progress').value = 2;
  showMessage('Finding claims');

  const update = (c, state) => { Object.assign(c, state); paint(c); summarise(); };
  let closing = 'Finished';
  let failed = false;
  let started = false; // until then, any earlier results stay on the page
  try {
    const doc = await pdf;
    const texts = pages.map((p) => p.text);
    const parts = splitText(texts);
    const about = await describe(doc, texts);
    const found = await findClaims(parts, about, signal);
    if (!found.length) throw new Error('No checkable claims were found in this PDF.');
    const listed = found.map(({ claim, quote, firstPage }) => {
      const at = locate(quote, texts, firstPage);
      return { claim, verdict: 'Waiting', ...at, passage: at && passage(texts[at.page], at.start, at.end) };
    });
    // Check in reading order; claims with no place on a page go last.
    const placed = listed.filter((c) => c.passage).sort((a, b) => a.page - b.page || a.start - b.start);
    claims = [...placed, ...listed.filter((c) => !c.passage)];

    started = true;
    relayout = () => {};
    $('proof').replaceChildren();
    setView('proof');
    $('report').hidden = false;
    scrollTo(0, 0);
    summarise();
    await buildProof(doc);

    for (const [i, c] of claims.entries()) {
      showMessage(`Checking claim ${i + 1} of ${claims.length}`);
      $('progress').value = 25 + (i / claims.length) * 75;
      update(c, { verdict: 'Checking' });
      let answer;
      try {
        answer = await post('/api/verify', { claim: c.claim, context: surroundings(c), about }, signal);
      } catch (err) {
        if (signal.aborted || err.fatal) throw err;
        // A failed check says nothing about the claim, so never call it false.
        answer = { verdict: 'Unverified', explanation: `This check failed: ${err.message}` };
      }
      update(c, answer);
      announce(`Claim ${i + 1} of ${claims.length}: ${LABELS[c.verdict]}`);
    }
  } catch (err) {
    failed = !signal.aborted;
    closing = failed ? err.message : 'Stopped';
    const left = !started ? [] : claims.filter((c) => PENDING.includes(c.verdict));
    if (left.length) closing = `${closing.replace(/\.$/, '')}. ${left.length} of ${claims.length} claims were not checked.`;
    for (const c of left) {
      c.verdict = 'Skipped';
      if (c.note) paint(c);
    }
  }

  run = null;
  const focused = document.activeElement === $('stop');
  $('stop').hidden = true;
  $('check').textContent = claims.length ? 'Check again' : 'Check this PDF';
  $('check').hidden = $('choose').hidden = false;
  showMessage(closing, failed);
  if (claims.length) {
    if (summarise()) $('downloads').hidden = false;
    announce(`${closing.replace(/\.$/, '')}. ${$('summary').textContent}.`);
  }
  // The button that had the focus is gone, so hand it on.
  if (focused) $(claims.length ? 'summary' : 'check').focus({ preventScroll: true });
}

$('check').addEventListener('click', check);
$('stop').addEventListener('click', () => run?.abort());

// ── Download ───────────────────────────────────────────────────────────────

function reportItem(c) {
  const kind = c.verdict.toLowerCase();
  const verdict = el('div', `verdict ${kind}`, LABELS[c.verdict]);
  if (c.passage) verdict.append(el('small', '', `Page ${c.page + 1}`));
  const words = c.passage
    ? [el('span', 'around', c.passage.before), el('mark', kind, c.passage.quote), el('span', 'around', c.passage.after)]
    : [el('mark', kind, c.claim)];
  return el('li', 'claim', verdict, el('div', 'finding', el('p', 'passage', ...words), ...details(c)));
}

function save(parts, type, ending) {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const link = el('a');
  link.href = url;
  link.download = `${file.name.replace(/\.pdf$/i, '')} ${ending}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The original PDF with the marks and notes added.
$('downloadPdf').addEventListener('click', async () => {
  const button = $('downloadPdf');
  $('downloadError').hidden = true;
  button.disabled = true;
  button.textContent = 'Preparing the PDF';
  try {
    save([await markUpPdf(file, await pdf, claims, LABELS)], 'application/pdf', 'marked up.pdf');
  } catch (err) {
    console.error(err);
    $('downloadError').textContent = err.message;
    $('downloadError').hidden = false;
  }
  button.disabled = false;
  button.textContent = 'Download marked-up PDF';
});

// A single HTML file that opens anywhere.
$('downloadList').addEventListener('click', async () => {
  const css = await fetch('styles.css').then((r) => (r.ok ? r.text() : '')).catch(() => '');
  const doc = document.implementation.createHTMLDocument(`Fact check: ${file.name}`);
  const meta = doc.createElement('meta');
  meta.setAttribute('charset', 'utf-8');
  const viewport = doc.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.prepend(meta, viewport);
  doc.head.append(style);

  const main = el('main', 'printout', el('h2', '', file.name), el('p', '', $('summary').textContent),
    el('p', 'quiet', `Checked on ${new Date().toLocaleDateString(undefined, { dateStyle: 'long' })}. Verdicts are made by AI and can be wrong.`));
  main.append(el('ol', 'claims', ...claims.map(reportItem)));
  doc.body.append(main);

  save(['<!DOCTYPE html>\n', doc.documentElement.outerHTML], 'text/html', 'fact check.html');
});
