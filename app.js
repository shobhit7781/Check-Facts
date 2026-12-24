const CHUNK = 12_000;    // characters per request; keep in step with api/extract.js
const MAX_CHUNKS = 4;    // long documents are read up to CHUNK * MAX_CHUNKS characters
const MAX_CLAIMS = 10;
const MAX_WAIT = 90;     // seconds; a longer limit means the daily quota is gone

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

const $ = (id) => document.getElementById(id);
let file = null;
let run = null; // AbortController while a check is in progress
let report = null;

// ── Choosing a file ────────────────────────────────────────────────────────

function setFile(next) {
  if (!next || run) return;
  if (next.type !== 'application/pdf' && !/\.pdf$/i.test(next.name)) {
    showMessage('That file is not a PDF. Choose a file ending in .pdf.', true);
    return;
  }
  file = next;
  $('fileName').textContent = file.name;
  $('fileInfo').textContent = file.size < 1048576
    ? `${Math.max(1, Math.round(file.size / 1024))} KB`
    : `${(file.size / 1048576).toFixed(1)} MB`;
  $('chooseLabel').textContent = 'Choose another';
  $('chooseLabel').classList.add('plain');
  $('check').hidden = false;
  $('status').hidden = true;
}

$('fileInput').addEventListener('change', (e) => {
  setFile(e.target.files[0]);
  e.target.value = ''; // so picking the same file again still fires
});
// Listen on the whole page so a near miss doesn't navigate away to the PDF.
addEventListener('dragover', (e) => { e.preventDefault(); $('picker').classList.add('dragging'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('picker').classList.remove('dragging'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  $('picker').classList.remove('dragging');
  setFile(e.dataTransfer.files[0]);
});

function showMessage(text, isError = false) {
  $('status').hidden = false;
  $('progress').hidden = isError || !run;
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
}

// ── Reading the PDF ────────────────────────────────────────────────────────

async function readPages(pdfFile, signal) {
  if (!window.pdfjsLib) throw new Error('The PDF reader did not load. Check your connection and reload the page.');
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  let pdf;
  try {
    // isEvalSupported: false closes CVE-2024-4367 in this pdf.js version.
    pdf = await pdfjsLib.getDocument({ data: await pdfFile.arrayBuffer(), isEvalSupported: false }).promise;
  } catch (err) {
    throw new Error(err.name === 'PasswordException'
      ? 'This PDF is password protected. Remove the password and try again.'
      : 'This PDF could not be opened. It may be damaged.');
  }
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    signal.throwIfAborted();
    const { items } = await (await pdf.getPage(i)).getTextContent();
    pages.push(items.map((t) => t.str + (t.hasEOL ? ' ' : '')).join('').replace(/\s+/g, ' ').trim());
  }
  pdf.destroy();
  return pages;
}

function splitText(text) {
  const chunks = [];
  let at = 0;
  while (at < text.length && chunks.length < MAX_CHUNKS) {
    let end = Math.min(at + CHUNK, text.length);
    if (end < text.length) {
      const stop = text.lastIndexOf('. ', end);
      if (stop > at + CHUNK / 2) end = stop + 1;
    }
    chunks.push(text.slice(at, end));
    at = end;
  }
  return { chunks: chunks.filter((c) => c.trim()), readTo: at };
}

// Finds the claim's own words in the document, with a little text either side.
function locate(quote, pages) {
  const needle = quote.replace(/\s+/g, ' ').trim();
  if (!needle) return null;
  for (let i = 0; i < pages.length; i++) {
    const at = pages[i].indexOf(needle);
    if (at === -1) continue;
    const end = at + needle.length;
    let before = pages[i].slice(Math.max(0, at - 110), at);
    let after = pages[i].slice(end, end + 110);
    if (at > 110) before = '…' + before.replace(/^\S*\s/, '');
    if (end + 110 < pages[i].length) after = after.replace(/\s\S*$/, '').replace(/[\s.,;:]+$/, '') + '…';
    return { page: i + 1, before, quote: needle, after };
  }
  return null;
}

// ── Talking to the API ─────────────────────────────────────────────────────

function pause(seconds, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, seconds * 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

function fatal(message) {
  return Object.assign(new Error(message), { fatal: true });
}

async function post(path, body, signal) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data) return data;

    if (res.status === 429) {
      const wait = data?.retryAfter || 20;
      if (wait > MAX_WAIT || attempt === 5) throw fatal('The AI service has reached its usage limit. Try again later.');
      const resume = $('message').textContent;
      for (let s = wait; s > 0; s--) {
        showMessage(`Waiting ${s}s for the AI service's rate limit to clear`);
        await pause(1, signal);
      }
      showMessage(resume);
      continue;
    }
    const message = data?.error || 'The server did not answer in time.';
    throw data?.fatal ? fatal(message) : new Error(message);
  }
}

async function findClaims(chunks, signal) {
  const lists = [];
  for (const [i, text] of chunks.entries()) {
    showMessage(chunks.length > 1 ? `Finding claims, part ${i + 1} of ${chunks.length}` : 'Finding claims');
    $('progress').value = 5 + (i / chunks.length) * 20;
    lists.push((await post('/api/extract', { text }, signal)).claims);
  }
  // Take turns between parts so the first pages don't use up every slot, then
  // put the chosen claims back in document order.
  const picked = [];
  const seen = new Set();
  for (let rank = 0; rank < MAX_CLAIMS; rank++) {
    lists.forEach((list, part) => {
      const c = list[rank];
      if (!c || picked.length === MAX_CLAIMS || seen.has(c.claim.toLowerCase())) return;
      seen.add(c.claim.toLowerCase());
      picked.push({ ...c, part, rank });
    });
  }
  return picked.sort((a, b) => a.part - b.part || a.rank - b.rank);
}

// ── Showing results ────────────────────────────────────────────────────────

// Everything from the PDF or the AI goes in as text, never as HTML.
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function claimItem(r) {
  const kind = r.verdict.toLowerCase();
  const verdict = el('div', `verdict ${kind}`, LABELS[r.verdict]);
  if (r.place) verdict.append(el('small', '', `Page ${r.place.page}`));

  const passage = r.place
    ? el('p', 'passage',
        el('span', 'around', r.place.before),
        el('mark', kind, r.place.quote),
        el('span', 'around', r.place.after))
    : el('p', 'passage', el('mark', kind, r.claim));

  const finding = el('div', 'finding', passage);
  if (r.correctFact) finding.append(el('p', 'correction', r.correctFact));
  if (r.explanation) finding.append(el('p', '', r.explanation));
  if (r.sources?.length) {
    finding.append(el('ul', 'sources', ...r.sources.map((s) => {
      const link = el('a', '', s.title);
      link.href = s.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const host = new URL(s.url).host.replace(/^www\./, '');
      const notes = [s.title.includes(host) ? '' : host, s.confirmed ? '' : 'cited by the AI, not confirmed in its search record'];
      const note = notes.filter(Boolean).join(', ');
      return el('li', '', link, note ? el('span', '', ` (${note})`) : '');
    })));
  } else if (['Verified', 'Inaccurate', 'False'].includes(r.verdict)) {
    finding.append(el('p', 'notice', 'No sources were given for this verdict. Check it yourself before relying on it.'));
  }
  return el('li', `claim ${kind}`, verdict, finding);
}

function summarise(results, total) {
  const n = (v) => results.filter((r) => r.verdict === v).length;
  const parts = [
    [n('Verified'), 'verified'],
    [n('Inaccurate'), 'inaccurate'],
    [n('False'), 'false'],
    [n('Unverified'), "couldn't be verified"],
  ].filter(([count]) => count).map(([count, label]) => `${count}\u00a0${label}`);
  const count = results.length === total ? total : `${results.length} of ${total}`;
  return `${count} ${total === 1 ? 'claim' : 'claims'} checked${parts.length ? ': ' : ''}${parts.join(', ')}`;
}

// ── The check itself ───────────────────────────────────────────────────────

async function check() {
  run = new AbortController();
  const { signal } = run;
  const results = [];
  let claims = [];
  // Replaces a claim on the page as it moves from waiting to its verdict.
  const show = (i, state) => $('claims').children[i].replaceWith(claimItem({ ...claims[i], ...state }));

  report = null;
  $('claims').replaceChildren();
  $('notice').textContent = '';
  for (const id of ['example', 'key', 'report', 'download', 'check', 'choose']) $(id).hidden = true;
  $('stop').hidden = false;
  $('progress').value = 2;
  showMessage('Reading the PDF');

  let closing = '';
  let failed = false;
  try {
    const pages = await readPages(file, signal);
    const text = pages.join('\n');
    if (text.trim().length < 40) {
      throw new Error('This PDF has no readable text. It is probably a scan, so run it through OCR first.');
    }
    const { chunks, readTo } = splitText(text);
    if (readTo < text.length) {
      const lastPage = text.slice(0, readTo).split('\n').length;
      $('notice').textContent = `This is a long document. Only the text up to page ${lastPage} of ${pages.length} is being checked.`;
    }

    claims = (await findClaims(chunks, signal)).map((c) => ({ claim: c.claim, place: locate(c.quote, pages) }));
    if (!claims.length) throw new Error('No checkable claims were found in this PDF.');

    $('claims').append(...claims.map((c) => claimItem({ ...c, verdict: 'Waiting' })));
    $('summary').textContent = summarise(results, claims.length);
    $('report').hidden = false;

    for (const [i, { claim }] of claims.entries()) {
      show(i, { verdict: 'Checking' });
      showMessage(`Checking claim ${i + 1} of ${claims.length}`);
      $('progress').value = 25 + (i / claims.length) * 75;
      let answer;
      try {
        answer = await post('/api/verify', { claim }, signal);
      } catch (err) {
        if (signal.aborted || err.fatal) throw err;
        // A failed check says nothing about the claim, so never call it false.
        answer = { verdict: 'Unverified', explanation: `This check failed: ${err.message}`, correctFact: '', sources: [] };
      }
      results.push(answer);
      show(i, answer);
      $('claims').children[i].classList.add('fresh');
      $('summary').textContent = summarise(results, claims.length);
    }
    closing = 'Finished';
  } catch (err) {
    failed = !signal.aborted;
    closing = failed ? err.message : 'Stopped';
    if (claims.length > results.length) {
      closing = `${closing.replace(/\.$/, '')}. ${claims.length - results.length} of ${claims.length} claims were not checked.`;
    }
  }

  for (let i = results.length; i < claims.length; i++) show(i, { verdict: 'Skipped' });
  run = null;
  $('stop').hidden = true;
  $('check').hidden = $('choose').hidden = false;
  showMessage(closing, failed);
  if (results.length) {
    report = { name: file.name, notice: $('notice').textContent, closing };
    $('download').hidden = false;
  }
}

$('check').addEventListener('click', check);
$('stop').addEventListener('click', () => run?.abort());

// ── Download ───────────────────────────────────────────────────────────────

// A single HTML file that opens anywhere, built from what is on the page.
$('download').addEventListener('click', async () => {
  const css = await fetch('styles.css').then((r) => (r.ok ? r.text() : '')).catch(() => '');
  const doc = document.implementation.createHTMLDocument(`Fact check: ${report.name}`);
  const meta = doc.createElement('meta');
  meta.setAttribute('charset', 'utf-8');
  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.prepend(meta);
  doc.head.append(style);

  const main = el('main', 'page', el('h2', '', report.name), el('p', '', $('summary').textContent),
    el('p', 'notice', `Checked on ${new Date().toLocaleDateString(undefined, { dateStyle: 'long' })}. Verdicts are made by AI and can be wrong.`));
  if (report.notice) main.append(el('p', 'notice', report.notice.replace('is being', 'was')));
  if (report.closing !== 'Finished') main.append(el('p', 'notice', report.closing));
  const list = $('claims').cloneNode(true);
  list.style.marginTop = '32px';
  for (const item of list.children) item.classList.remove('fresh');
  main.append(list);
  doc.body.append(main);

  const url = URL.createObjectURL(new Blob(['<!DOCTYPE html>\n', doc.documentElement.outerHTML], { type: 'text/html' }));
  const link = el('a');
  link.href = url;
  link.download = `${report.name.replace(/\.pdf$/i, '')} fact check.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
